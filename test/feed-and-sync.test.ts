import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PriceFeed, type MarkPriceSource } from "../src/hl/price-feed.js";
import { toEngineTrigger, TriggerSync } from "../src/modules/triggers/trigger-sync.js";
import { TriggerEngine } from "../src/modules/triggers/engine/engine.js";
import { FakeTriggerRepo, makeTrigger, newBus, silentLog } from "./fakes.js";

describe("PriceFeed", () => {
  type Listener = (e: { coin: string; ctx: { markPx: string } }) => void;
  let listeners: Map<string, Listener>;
  let unsubscribed: string[];
  let clock: number;
  let source: MarkPriceSource;

  beforeEach(() => {
    vi.useFakeTimers();
    listeners = new Map();
    unsubscribed = [];
    clock = 0;
    source = {
      activeAssetCtx: async ({ coin }, listener) => {
        listeners.set(coin, listener);
        return { unsubscribe: async () => { unsubscribed.push(coin); } };
      },
    };
  });
  afterEach(() => vi.useRealTimers());

  const makeFeed = () => {
    const bus = newBus();
    const events: string[] = [];
    bus.on("price.tick", (e) => { events.push(`tick:${e.asset}:${e.px}`); });
    bus.on("feed.stale", (e) => { events.push(`stale:${e.asset}`); });
    bus.on("feed.recovered", (e) => { events.push(`recovered:${e.asset}`); });
    const feed = new PriceFeed(source, bus, silentLog, { staleMs: 5_000, now: () => clock, backoffMs: 10 });
    return { feed, events };
  };
  const tick = (coin: string, px: string) => listeners.get(coin)!({ coin, ctx: { markPx: px } });

  it("publishes mark prices and ignores garbage", async () => {
    const { feed, events } = makeFeed();
    feed.acquire("BTC");
    await vi.advanceTimersByTimeAsync(0);
    tick("BTC", "100000.5");
    tick("BTC", "nope");
    tick("BTC", "0");
    expect(events).toEqual(["tick:BTC:100000.5"]);
  });

  it("subscribes once per asset and unsubscribes with the last release", async () => {
    const { feed } = makeFeed();
    feed.acquire("BTC");
    feed.acquire("BTC");
    await vi.advanceTimersByTimeAsync(0);
    feed.release("BTC");
    expect(unsubscribed).toEqual([]);
    feed.release("BTC");
    await vi.advanceTimersByTimeAsync(0);
    expect(unsubscribed).toEqual(["BTC"]);
  });

  it("cleans up a subscription that resolves after the asset was released", async () => {
    const { feed } = makeFeed();
    feed.acquire("BTC");
    feed.release("BTC");
    await vi.advanceTimersByTimeAsync(0);
    expect(unsubscribed).toEqual(["BTC"]);
  });

  it("flags an asset stale once, and recovered on the next tick", async () => {
    const { feed, events } = makeFeed();
    feed.start();
    feed.acquire("BTC");
    await vi.advanceTimersByTimeAsync(0);
    tick("BTC", "1");

    clock = 6_000;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(events.filter((e) => e.startsWith("stale"))).toEqual(["stale:BTC"]); // only once

    tick("BTC", "2");
    expect(events.slice(-2)).toEqual(["recovered:BTC", "tick:BTC:2"]);
    await feed.stop();
  });

  it("retries a failed subscription", async () => {
    let attempts = 0;
    source = {
      activeAssetCtx: async ({ coin }, listener) => {
        if (++attempts < 3) throw new Error("ws closed");
        listeners.set(coin, listener);
        return { unsubscribe: async () => {} };
      },
    };
    const { feed } = makeFeed();
    feed.acquire("BTC");
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts).toBe(3);
    expect(listeners.has("BTC")).toBe(true);
  });
});

describe("TriggerSync", () => {
  function setup() {
    const bus = newBus();
    const repo = new FakeTriggerRepo();
    const subscribed = new Map<string, number>();
    const engine = new TriggerEngine(bus, {
      acquire: (a) => subscribed.set(a, (subscribed.get(a) ?? 0) + 1),
      release: (a) => subscribed.set(a, (subscribed.get(a) ?? 0) - 1),
    });
    let notify: (id: string) => void = () => {};
    const sync = new TriggerSync(repo, engine, bus, async (_c, cb) => { notify = cb; return { unlisten: async () => {} }; }, silentLog);
    return { bus, repo, engine, sync, subscribed, notify: (id: string) => notify(id) };
  }

  it("maps rows to engine triggers", () => {
    expect(toEngineTrigger(makeTrigger({ id: "a", triggerPrice: "95000.500000000000", priceDirection: "below" }))).toMatchObject({
      id: "a", asset: "BTC", condition: { type: "price", level: 95000.5, direction: "below" },
    });
    expect(toEngineTrigger(makeTrigger({
      conditionType: "price_move", triggerPrice: null, priceDirection: null,
      moveBps: 10, moveWindowMs: 1000, moveDirection: "down",
    })).condition).toEqual({ type: "price_move", moveBps: 10, windowMs: 1000, direction: "down" });
  });

  it("loads active triggers on start and ignores the rest", async () => {
    const { repo, engine, sync } = setup();
    const active = repo.add(makeTrigger());
    repo.add(makeTrigger({ status: "cancelled" }));
    await sync.start();
    expect(engine.has(active.id)).toBe(true);
    expect(engine.size).toBe(1);
    await sync.stop();
  });

  it("applies API edits, cancellations and new triggers from notifications", async () => {
    const { repo, engine, sync, notify } = setup();
    await sync.start();

    const t = repo.add(makeTrigger());
    notify(t.id);
    await vi.waitFor(() => expect(engine.has(t.id)).toBe(true));

    repo.rows.set(t.id, { ...t, status: "cancelled", version: 2 });
    notify(t.id);
    await vi.waitFor(() => expect(engine.has(t.id)).toBe(false));
    await sync.stop();
  });

  it("repairs a missed notification at the next reconcile", async () => {
    const { repo, engine, sync } = setup();
    await sync.start();
    const t = repo.add(makeTrigger()); // no notification
    expect(engine.has(t.id)).toBe(false);
    await sync.reconcile();
    expect(engine.has(t.id)).toBe(true);

    repo.rows.set(t.id, { ...t, status: "cancelled" });
    await sync.reconcile();
    expect(engine.has(t.id)).toBe(false);
    await sync.stop();
  });

  it("puts a fired-but-unclaimed trigger back so it isn't lost", async () => {
    const { repo, engine, sync, bus } = setup();
    const t = repo.add(makeTrigger({ triggerPrice: "100", priceDirection: "above" }));
    await sync.start();
    bus.emit("price.tick", { asset: "BTC", px: 101, ts: 1 }); // fires; nobody claims it
    expect(engine.has(t.id)).toBe(false);
    await sync.reconcile();
    expect(engine.has(t.id)).toBe(true);
    await sync.stop();
  });

  it("expires due triggers and drops them from the engine", async () => {
    const { repo, engine, sync } = setup();
    const t = repo.add(makeTrigger({ expiresAt: new Date(Date.now() - 1_000) }));
    await sync.start();
    expect(engine.has(t.id)).toBe(true);
    await sync.expire();
    expect(engine.has(t.id)).toBe(false);
    expect(repo.rows.get(t.id)!.status).toBe("expired");
    await sync.stop();
  });
});
