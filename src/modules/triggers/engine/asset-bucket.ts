import { MoveTriggers, PriceTriggers } from "./buckets.js";
import type { EngineTrigger, Fired } from "./types.js";

/** Rebuild the heaps once this many stale entries (beyond one per live trigger) have piled up. */
const REBUILD_SLACK = 64;

/**
 * Every active trigger for one asset. Triggers sit in heaps, so a tick costs
 * O(1) per heap plus O(log n) for each trigger that fires; nothing is scanned.
 *
 * `triggers` is the source of truth for what is registered. Removing or
 * updating a trigger only touches it; the stale heap entries left behind are
 * discarded when they reach the top of their heap (lazy deletion), and the
 * heaps are rebuilt if stale entries far from the top start to accumulate.
 *
 * A `price_move` window records price history only while at least one live
 * trigger uses that window length; when the last one goes, its history goes too.
 */
export class AssetBucket {
  private triggers = new Map<string, EngineTrigger>();
  private price = new PriceTriggers();
  private moves = new Map<number, MoveTriggers>(); // windowMs -> triggers + price history
  private liveByWindow = new Map<number, number>(); // windowMs -> live trigger count
  private stale = 0;

  get size(): number {
    return this.triggers.size;
  }

  has(id: string): boolean {
    return this.triggers.has(id);
  }

  /** Adds a trigger, or replaces it if the id is already registered. */
  upsert(t: EngineTrigger): void {
    const previous = this.triggers.get(t.id);
    this.triggers.set(t.id, t);
    this.track(t);
    this.register(t);
    if (previous) {
      this.untrack(previous);
      this.stale++;
      this.maybeRebuild();
    }
  }

  remove(id: string): boolean {
    const previous = this.triggers.get(id);
    if (!previous) return false;
    this.triggers.delete(id);
    this.untrack(previous);
    this.stale++;
    this.maybeRebuild();
    return true;
  }

  /** Feeds a tick; returns the triggers it fires. They are unregistered. */
  onTick(ts: number, px: number): Fired[] {
    const isLive = (e: Fired) => this.triggers.get(e.id)?.version === e.version;
    const fired = this.price.onPrice(px, isLive);
    for (const bucket of this.moves.values()) fired.push(...bucket.onPrice(ts, px, isLive));
    for (const f of fired) {
      const t = this.triggers.get(f.id);
      if (!t) continue;
      this.triggers.delete(f.id);
      this.untrack(t);
    }
    return fired;
  }

  resetWindows(): void {
    for (const bucket of this.moves.values()) bucket.resetWindow();
  }

  private register(t: EngineTrigger): void {
    const c = t.condition;
    if (c.type === "price") {
      this.price.add({ id: t.id, version: t.version, level: c.level, direction: c.direction });
      return;
    }
    this.moves
      .get(c.windowMs)!
      .add({ id: t.id, version: t.version, moveBps: c.moveBps, direction: c.direction });
  }

  private track(t: EngineTrigger): void {
    const c = t.condition;
    if (c.type !== "price_move") return;
    if (!this.moves.has(c.windowMs)) this.moves.set(c.windowMs, new MoveTriggers(c.windowMs));
    this.liveByWindow.set(c.windowMs, (this.liveByWindow.get(c.windowMs) ?? 0) + 1);
  }

  private untrack(t: EngineTrigger): void {
    const c = t.condition;
    if (c.type !== "price_move") return;
    const left = (this.liveByWindow.get(c.windowMs) ?? 1) - 1;
    if (left > 0) {
      this.liveByWindow.set(c.windowMs, left);
    } else {
      this.liveByWindow.delete(c.windowMs);
      this.moves.delete(c.windowMs);
    }
  }

  private maybeRebuild(): void {
    if (this.stale <= this.triggers.size + REBUILD_SLACK) return;
    this.price.clear();
    for (const bucket of this.moves.values()) bucket.clearTriggers();
    for (const t of this.triggers.values()) this.register(t);
    this.stale = 0;
  }
}
