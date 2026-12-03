import { Heap } from "./heap.js";
import type { Fired } from "./types.js";

interface Entry extends Fired {
  /** Price level (`price` triggers) or threshold in bps (`price_move`). */
  threshold: number;
}

/** Whether a heap entry still refers to the trigger version currently registered. */
export type IsLive = (entry: Fired) => boolean;

/**
 * `price` triggers for one asset. A min-heap holds the "above" levels and a
 * max-heap the "below" levels, so each tick only compares against the heap
 * tops instead of scanning every trigger.
 */
export class PriceTriggers {
  private above = new Heap<Entry>((a, b) => a.threshold < b.threshold);
  private below = new Heap<Entry>((a, b) => a.threshold > b.threshold);

  add(t: Fired & { level: number; direction: "above" | "below" }): void {
    const entry = { id: t.id, version: t.version, threshold: t.level };
    (t.direction === "above" ? this.above : this.below).push(entry);
  }

  /** Pops and returns every live trigger the new price satisfies. */
  onPrice(px: number, isLive: IsLive): Fired[] {
    const fired: Fired[] = [];
    drain(this.above, (e) => px >= e.threshold, isLive, fired);
    drain(this.below, (e) => px <= e.threshold, isLive, fired);
    return fired;
  }

  clear(): void {
    this.above.clear();
    this.below.clear();
  }
}

/** Both directions of `price_move` triggers sharing one window length. */
export class MoveTriggers {
  private up = new Heap<Entry>((a, b) => a.threshold < b.threshold);
  private down = new Heap<Entry>((a, b) => a.threshold < b.threshold);
  // Monotonic deques: `mins` is increasing in px, `maxs` decreasing, so the
  // window minimum/maximum is always at the front.
  private mins = new Deque<Sample>();
  private maxs = new Deque<Sample>();

  constructor(readonly windowMs: number) {}

  add(t: Fired & { moveBps: number; direction: "up" | "down" }): void {
    const entry = { id: t.id, version: t.version, threshold: t.moveBps };
    (t.direction === "up" ? this.up : this.down).push(entry);
  }

  /**
   * Records the tick and pops every live trigger whose move within the window
   * has been reached. An "up" move is measured from the window's lowest price
   * to now, a "down" move from its highest price to now.
   */
  onPrice(ts: number, px: number, isLive: IsLive): Fired[] {
    const cutoff = ts - this.windowMs;
    while (this.mins.size > 0 && this.mins.front()!.ts < cutoff) this.mins.shift();
    while (this.maxs.size > 0 && this.maxs.front()!.ts < cutoff) this.maxs.shift();
    while (this.mins.size > 0 && this.mins.back()!.px >= px) this.mins.pop();
    while (this.maxs.size > 0 && this.maxs.back()!.px <= px) this.maxs.pop();
    this.mins.push({ ts, px });
    this.maxs.push({ ts, px });

    const low = this.mins.front()!.px;
    const high = this.maxs.front()!.px;
    const upBps = ((px - low) / low) * 10_000;
    const downBps = ((high - px) / high) * 10_000;

    const fired: Fired[] = [];
    drain(this.up, (e) => upBps >= e.threshold, isLive, fired);
    drain(this.down, (e) => downBps >= e.threshold, isLive, fired);
    return fired;
  }

  /** Forget price history (after a feed gap) so a move is never measured across it. */
  resetWindow(): void {
    this.mins.clear();
    this.maxs.clear();
  }

  /** Drops registered triggers but keeps the price history (used when rebuilding the heaps). */
  clearTriggers(): void {
    this.up.clear();
    this.down.clear();
  }
}

/** Pops dead entries off the top, then fires and pops live ones while `satisfied`. */
function drain(
  heap: Heap<Entry>,
  satisfied: (e: Entry) => boolean,
  isLive: IsLive,
  out: Fired[],
): void {
  for (;;) {
    const top = heap.peek();
    if (!top) return;
    if (!isLive(top)) {
      heap.pop();
      continue;
    }
    if (!satisfied(top)) return;
    heap.pop();
    out.push({ id: top.id, version: top.version });
  }
}

interface Sample {
  ts: number;
  px: number;
}

/** Array-backed deque with amortised O(1) operations at both ends. */
class Deque<T> {
  private items: T[] = [];
  private head = 0;

  get size(): number {
    return this.items.length - this.head;
  }
  front(): T | undefined {
    return this.items[this.head];
  }
  back(): T | undefined {
    return this.items[this.items.length - 1];
  }
  push(v: T): void {
    this.items.push(v);
  }
  pop(): T | undefined {
    const v = this.size > 0 ? this.items.pop() : undefined;
    if (this.size === 0) this.clear();
    return v;
  }
  shift(): T | undefined {
    if (this.size === 0) return undefined;
    const v = this.items[this.head];
    this.head++;
    // compact occasionally so the backing array doesn't grow without bound
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return v;
  }
  clear(): void {
    this.items = [];
    this.head = 0;
  }
}
