import { describe, expect, it } from "vitest";
import { AssetBucket } from "../src/modules/triggers/engine/asset-bucket.js";
import { Heap } from "../src/modules/triggers/engine/heap.js";
import type { EngineCondition, EngineTrigger } from "../src/modules/triggers/engine/types.js";

function rng(seed: number) {
  // mulberry32
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const trig = (id: string, condition: EngineCondition, version = 1): EngineTrigger => ({
  id, version, asset: "BTC", condition,
});
const ids = (fired: { id: string }[]) => fired.map((f) => f.id).sort();

describe("Heap", () => {
  it("pops in order", () => {
    const rand = rng(1);
    const h = new Heap<number>((a, b) => a < b);
    const values = Array.from({ length: 500 }, () => Math.floor(rand() * 1000));
    values.forEach((v) => h.push(v));
    const out: number[] = [];
    while (h.size) out.push(h.pop()!);
    expect(out).toEqual([...values].sort((a, b) => a - b));
  });
});

describe("price triggers", () => {
  it("fire at or beyond the level, in either direction, exactly once", () => {
    const b = new AssetBucket();
    b.upsert(trig("a", { type: "price", level: 100, direction: "above" }));
    b.upsert(trig("b", { type: "price", level: 90, direction: "below" }));
    b.upsert(trig("c", { type: "price", level: 110, direction: "above" }));

    expect(b.onTick(0, 95)).toEqual([]);
    expect(ids(b.onTick(1, 100))).toEqual(["a"]);
    expect(b.onTick(2, 105)).toEqual([]); // a is gone, c not reached
    expect(ids(b.onTick(3, 89))).toEqual(["b"]);
    expect(ids(b.onTick(4, 120))).toEqual(["c"]);
    expect(b.size).toBe(0);
  });

  it("fires several triggers crossed by one big tick", () => {
    const b = new AssetBucket();
    for (const [id, level] of [["a", 100], ["b", 101], ["c", 102], ["d", 200]] as const) {
      b.upsert(trig(id, { type: "price", level, direction: "above" }));
    }
    expect(ids(b.onTick(0, 150))).toEqual(["a", "b", "c"]);
    expect(b.size).toBe(1);
  });

  it("ignores removed and superseded versions", () => {
    const b = new AssetBucket();
    b.upsert(trig("a", { type: "price", level: 100, direction: "above" }));
    b.upsert(trig("b", { type: "price", level: 100, direction: "above" }));
    b.remove("a");
    // replace b with a version that needs a higher price
    b.upsert(trig("b", { type: "price", level: 200, direction: "above" }, 2));

    expect(b.onTick(0, 150)).toEqual([]);
    expect(b.onTick(1, 200)).toEqual([{ id: "b", version: 2 }]);
  });
});

describe("price_move triggers", () => {
  const down10 = (id: string) => trig(id, { type: "price_move", moveBps: 10, windowMs: 1000, direction: "down" });
  const up10 = (id: string) => trig(id, { type: "price_move", moveBps: 10, windowMs: 1000, direction: "up" });

  it("fires when the move within the window is reached", () => {
    const b = new AssetBucket();
    b.upsert(down10("d"));
    expect(b.onTick(0, 10_000)).toEqual([]);
    expect(b.onTick(500, 9_995)).toEqual([]); // 5 bps
    expect(ids(b.onTick(900, 9_990))).toEqual(["d"]); // 10 bps from the high
  });

  it("measures up moves from the window low", () => {
    const b = new AssetBucket();
    b.upsert(up10("u"));
    b.onTick(0, 10_000);
    b.onTick(300, 9_900); // new low
    expect(b.onTick(600, 9_905)).toEqual([]); // ~5 bps above the low
    expect(ids(b.onTick(700, 9_950))).toEqual(["u"]); // ~50 bps above the low
  });

  it("does not count a move that happened outside the window", () => {
    const b = new AssetBucket();
    b.upsert(down10("d"));
    b.onTick(0, 10_000);
    // the high ages out before the price drops
    expect(b.onTick(1_500, 9_980)).toEqual([]);
  });

  it("forgets history across a feed gap", () => {
    const b = new AssetBucket();
    b.upsert(down10("d"));
    b.onTick(0, 10_000);
    b.resetWindows();
    expect(b.onTick(100, 9_900)).toEqual([]);
  });

  it("keeps windows of different lengths independent", () => {
    const b = new AssetBucket();
    b.upsert(trig("fast", { type: "price_move", moveBps: 10, windowMs: 100, direction: "down" }));
    b.upsert(trig("slow", { type: "price_move", moveBps: 10, windowMs: 10_000, direction: "down" }));
    b.onTick(0, 10_000);
    expect(ids(b.onTick(5_000, 9_980))).toEqual(["slow"]);
  });
});

describe("bookkeeping", () => {
  it("survives heavy churn without growing unboundedly or misfiring", () => {
    const b = new AssetBucket();
    for (let v = 1; v <= 5_000; v++) {
      b.upsert(trig("a", { type: "price", level: 1_000_000 + v, direction: "above" }, v));
    }
    expect(b.size).toBe(1);
    expect(b.onTick(0, 1_000_000 + 4_999)).toEqual([]);
    expect(b.onTick(1, 1_000_000 + 5_000)).toEqual([{ id: "a", version: 5_000 }]);
  });
});

/** The straightforward O(n) implementation the engine must agree with. */
class Naive {
  triggers = new Map<string, EngineTrigger>();
  samples = new Map<number, { ts: number; px: number }[]>(); // per windowMs

  /** History exists exactly while a live trigger uses the window. */
  private sync() {
    const active = new Set<number>();
    for (const t of this.triggers.values()) {
      if (t.condition.type === "price_move") active.add(t.condition.windowMs);
    }
    for (const w of this.samples.keys()) if (!active.has(w)) this.samples.delete(w);
    for (const w of active) if (!this.samples.has(w)) this.samples.set(w, []);
  }

  upsert(t: EngineTrigger) {
    this.triggers.set(t.id, t);
    this.sync();
  }
  remove(id: string) {
    this.triggers.delete(id);
    this.sync();
  }
  resetWindows() { for (const s of this.samples.values()) s.length = 0; }

  tick(ts: number, px: number): string[] {
    for (const [w, s] of this.samples) {
      s.push({ ts, px });
      this.samples.set(w, s.filter((x) => x.ts >= ts - w));
    }
    const fired: string[] = [];
    for (const t of this.triggers.values()) {
      const c = t.condition;
      let hit = false;
      if (c.type === "price") {
        hit = c.direction === "above" ? px >= c.level : px <= c.level;
      } else {
        const win = this.samples.get(c.windowMs)!;
        const low = Math.min(...win.map((x) => x.px));
        const high = Math.max(...win.map((x) => x.px));
        hit = c.direction === "up"
          ? ((px - low) / low) * 10_000 >= c.moveBps
          : ((high - px) / high) * 10_000 >= c.moveBps;
      }
      if (hit) fired.push(t.id);
    }
    for (const id of fired) this.triggers.delete(id);
    this.sync();
    return fired.sort();
  }
}

describe("differential test against a naive scan", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("seed %i", (seed) => {
    const rand = rng(seed);
    const bucket = new AssetBucket();
    const naive = new Naive();
    const windows = [100, 500, 2_000];
    let nextId = 0;
    let version = 1;
    let px = 10_000;
    let ts = 0;

    const randomTrigger = (id: string): EngineTrigger => {
      version++;
      if (rand() < 0.5) {
        const level = px * (1 + (rand() - 0.5) * 0.02);
        return trig(id, { type: "price", level, direction: rand() < 0.5 ? "above" : "below" }, version);
      }
      return trig(id, {
        type: "price_move",
        moveBps: 1 + Math.floor(rand() * 30),
        windowMs: windows[Math.floor(rand() * windows.length)]!,
        direction: rand() < 0.5 ? "up" : "down",
      }, version);
    };

    // Windows only record history while a trigger needs them, so register the
    // triggers whose history matters up front, then churn.
    for (let i = 0; i < 60; i++) {
      const t = randomTrigger(`t${nextId++}`);
      bucket.upsert(t);
      naive.upsert(t);
    }

    for (let step = 0; step < 3_000; step++) {
      const r = rand();
      if (r < 0.05) {
        const t = randomTrigger(`t${Math.floor(rand() * nextId)}`);
        // only edit triggers that are still registered, as the sync layer does
        if (bucket.has(t.id)) { bucket.upsert(t); naive.upsert(t); }
      } else if (r < 0.08) {
        const id = `t${Math.floor(rand() * nextId)}`;
        bucket.remove(id); naive.remove(id);
      } else if (r < 0.09) {
        bucket.resetWindows(); naive.resetWindows();
      } else if (r < 0.12) {
        const t = randomTrigger(`t${nextId++}`);
        // a fresh move window only has history from now on, matching the naive model
        bucket.upsert(t); naive.upsert(t);
      }

      ts += 1 + Math.floor(rand() * 200);
      px *= 1 + (rand() - 0.5) * 0.0015;
      expect(ids(bucket.onTick(ts, px)), `seed ${seed} step ${step}`).toEqual(naive.tick(ts, px));
    }
  });
});
