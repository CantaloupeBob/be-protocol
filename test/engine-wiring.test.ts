import { describe, expect, it } from "vitest";
import { EventBus } from "../src/core/event-bus.js";
import { TriggerEngine, type FeedRegistry } from "../src/modules/triggers/engine/engine.js";

const silent = { error: () => {} };

function setup() {
  const bus = new EventBus(silent);
  const subscribed = new Map<string, number>();
  const feed: FeedRegistry = {
    acquire: (a) => subscribed.set(a, (subscribed.get(a) ?? 0) + 1),
    release: (a) => subscribed.set(a, (subscribed.get(a) ?? 0) - 1),
  };
  const engine = new TriggerEngine(bus, feed);
  const fired: { id: string; version: number; px: number }[] = [];
  bus.on("trigger.fired", (e) => { fired.push(e); });
  return { bus, engine, subscribed, fired };
}

const above = (id: string, asset: string, level: number, version = 1) => ({
  id, version, asset, condition: { type: "price" as const, level, direction: "above" as const },
});

describe("TriggerEngine", () => {
  it("subscribes to an asset only while it has triggers", () => {
    const { engine, subscribed, bus } = setup();
    engine.upsert(above("a", "BTC", 100));
    engine.upsert(above("b", "BTC", 200));
    engine.upsert(above("c", "ETH", 10));
    expect(subscribed.get("BTC")).toBe(1);
    expect(subscribed.get("ETH")).toBe(1);

    engine.remove("a");
    expect(subscribed.get("BTC")).toBe(1);
    engine.remove("b");
    expect(subscribed.get("BTC")).toBe(0);

    // firing the last trigger releases the asset too
    bus.emit("price.tick", { asset: "ETH", px: 11, ts: 1 });
    expect(subscribed.get("ETH")).toBe(0);
    expect(engine.size).toBe(0);
  });

  it("emits trigger.fired with the version it saw, only for the ticked asset", () => {
    const { engine, bus, fired } = setup();
    engine.upsert(above("a", "BTC", 100, 3));
    engine.upsert(above("e", "ETH", 100));

    bus.emit("price.tick", { asset: "BTC", px: 99, ts: 1 });
    expect(fired).toEqual([]);
    bus.emit("price.tick", { asset: "BTC", px: 101, ts: 2 });
    expect(fired).toEqual([{ id: "a", version: 3, px: 101, ts: 2 }]);
    expect(engine.has("a")).toBe(false);
    expect(engine.has("e")).toBe(true);
  });

  it("moves a trigger to the new asset's bucket when its asset is edited", () => {
    const { engine, bus, fired, subscribed } = setup();
    engine.upsert(above("a", "BTC", 100));
    engine.upsert(above("a", "ETH", 100, 2));
    expect(subscribed.get("BTC")).toBe(0);
    expect(subscribed.get("ETH")).toBe(1);

    bus.emit("price.tick", { asset: "BTC", px: 500, ts: 1 });
    expect(fired).toEqual([]);
    bus.emit("price.tick", { asset: "ETH", px: 500, ts: 2 });
    expect(fired.map((f) => f.id)).toEqual(["a"]);
  });

  it("does not measure a price_move across a stale feed", () => {
    const { engine, bus, fired } = setup();
    engine.upsert({
      id: "m", version: 1, asset: "BTC",
      condition: { type: "price_move", moveBps: 10, windowMs: 60_000, direction: "down" },
    });
    bus.emit("price.tick", { asset: "BTC", px: 10_000, ts: 0 });
    bus.emit("feed.stale", { asset: "BTC" });
    bus.emit("feed.recovered", { asset: "BTC" });
    bus.emit("price.tick", { asset: "BTC", px: 9_900, ts: 10_000 });
    expect(fired).toEqual([]);
  });

  it("keeps working when a subscriber throws", () => {
    const { engine, bus } = setup();
    bus.on("trigger.fired", () => { throw new Error("boom"); });
    const seen: string[] = [];
    bus.on("trigger.fired", (e) => { seen.push(e.id); });
    engine.upsert(above("a", "BTC", 1));
    bus.emit("price.tick", { asset: "BTC", px: 2, ts: 1 });
    expect(seen).toEqual(["a"]);
  });
});
