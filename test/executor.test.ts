import { beforeEach, describe, expect, it } from "vitest";
import { OrderExecutor } from "../src/modules/triggers/executor.js";
import { cloidFor } from "../src/modules/triggers/order-builder.js";
import {
  ACCOUNT, FakeAgentRepo, FakeExecutionLog, FakeInfo, FakeTraders, FakeTriggerRepo,
  USER, makeAgent, makeTrigger, newBus, silentLog,
} from "./fakes.js";

function setup() {
  const bus = newBus();
  const triggers = new FakeTriggerRepo();
  const executions = new FakeExecutionLog();
  const agents = new FakeAgentRepo();
  agents.agents.set("agent-1", makeAgent());
  const info = new FakeInfo();
  const traders = new FakeTraders();
  const owners = { owner: USER as string | null, ownerOf: async () => owners.owner as `0x${string}` | null };
  const settled: { id: string; status: string; reason?: string }[] = [];
  bus.on("trigger.settled", (e) => { settled.push(e); });
  const executor = new OrderExecutor({
    bus, log: silentLog, triggers, executions, agents, info, traders, owners,
    keyOf: () => "0xdeadbeef",
  });
  const fire = async (t: ReturnType<typeof makeTrigger>, px = 100_000, version = t.version) => {
    bus.emit("trigger.fired", { id: t.id, version, px, ts: Date.now() });
    await executor.idle();
  };
  return { bus, triggers, executions, agents, info, traders, owners, settled, executor, fire };
}

describe("OrderExecutor", () => {
  let s: ReturnType<typeof setup>;
  beforeEach(() => { s = setup(); });

  it("sets leverage, enters, and places TP and SL sized to the fill", async () => {
    const t = s.triggers.add(makeTrigger({ takeProfitPct: 10, stopLossPct: 5 }));
    await s.fire(t);

    const { trader } = s.traders;
    expect(trader.leverage).toEqual([{ asset: 3, isCross: true, leverage: 5 }]);
    expect(trader.orders.map((o) => o.type.kind)).toEqual(["ioc", "trigger", "trigger"]);
    expect(trader.orders[0]).toMatchObject({ isBuy: true, size: "0.01", price: "101000", cloid: cloidFor(t.id, "entry") });
    // protective orders are sized to the fill and anchored on the fill price
    expect(trader.orders[1]).toMatchObject({ reduceOnly: true, isBuy: false, size: "0.01", type: { triggerPx: "111100" } });
    expect(trader.orders[2]).toMatchObject({ type: { triggerPx: "95950" } });

    expect(s.triggers.rows.get(t.id)).toMatchObject({ status: "executed", failureReason: null });
    expect(s.settled).toEqual([{ id: t.id, status: "executed", reason: undefined }]);
    expect(s.executions.kinds()).toEqual(["leverage", "entry", "take_profit", "stop_loss"]);
    expect(s.traders.keys).toEqual(["0xdeadbeef"]);
  });

  it("does nothing when the trigger changed since the engine fired it", async () => {
    const t = s.triggers.add(makeTrigger({ version: 2 }));
    await s.fire(t, 100_000, 1);
    expect(s.traders.trader.orders).toEqual([]);
    expect(s.triggers.rows.get(t.id)!.status).toBe("active");
  });

  it("runs a trigger only once even if it fires twice", async () => {
    const t = s.triggers.add(makeTrigger());
    s.bus.emit("trigger.fired", { id: t.id, version: 1, px: 100_000, ts: 0 });
    s.bus.emit("trigger.fired", { id: t.id, version: 1, px: 100_000, ts: 0 });
    await s.executor.idle();
    expect(s.traders.trader.orders).toHaveLength(1);
  });

  describe("fails before touching the exchange", () => {
    const failsWith = async (reason: RegExp, t = s.triggers.add(makeTrigger())) => {
      await s.fire(t);
      const row = s.triggers.rows.get(t.id)!;
      expect(row.status).toBe("failed");
      expect(row.failureReason).toMatch(reason);
      expect(s.traders.trader.orders).toEqual([]);
      expect(s.traders.trader.leverage).toEqual([]);
    };

    it("when the agent was deleted", async () => {
      s.agents.agents.clear();
      await failsWith(/agent was deleted/);
    });
    it("when the agent is no longer approved on Hyperliquid", async () => {
      s.info.approved = false;
      await failsWith(/not approved/);
    });
    it("when the Account changed owner", async () => {
      s.owners.owner = "0x9999999999999999999999999999999999999999";
      await failsWith(/no longer owned/);
    });
    it("when free margin is short", async () => {
      s.info.state.withdrawable = 100;
      await failsWith(/Insufficient free margin: about 204.00 USDC needed, 100.00 available/);
    });
    it("when the asset is unknown or the order is too small", async () => {
      await failsWith(/not a tradable asset/, s.triggers.add(makeTrigger({ asset: "NOPE" })));
      await failsWith(/minimum/, s.triggers.add(makeTrigger({ sizeUsdc: "5" })));
    });
    it("when a reduce-only trigger has nothing to reduce", async () => {
      await failsWith(/No open short BTC position to reduce/, s.triggers.add(makeTrigger({ reduceOnly: true })));
    });
  });

  it("reduce-only triggers skip the margin check and leverage update", async () => {
    s.info.state = { accountValue: 0, withdrawable: 0, positions: [{ coin: "BTC", szi: -0.5, leverage: { type: "cross", value: 5 } }] };
    const t = s.triggers.add(makeTrigger({ reduceOnly: true, isLong: true }));
    await s.fire(t);
    expect(s.triggers.rows.get(t.id)!.status).toBe("executed");
    expect(s.traders.trader.leverage).toEqual([]);
    expect(s.traders.trader.orders[0]).toMatchObject({ reduceOnly: true, isBuy: true });
  });

  it("fails with the exchange's reason when the entry is rejected, and places no TP/SL", async () => {
    s.traders.trader.respond = () => ({ kind: "rejected", message: "Order could not immediately match" });
    const t = s.triggers.add(makeTrigger({ takeProfitPct: 10 }));
    await s.fire(t);
    expect(s.triggers.rows.get(t.id)).toMatchObject({
      status: "failed", failureReason: "Order rejected: Order could not immediately match",
    });
    expect(s.traders.trader.orders.map((o) => o.type.kind)).toEqual(["ioc"]);
    expect(s.executions.kinds()).toEqual(["leverage", "entry"]);
  });

  it("fails when leverage can't be set, and logs the attempt", async () => {
    s.traders.trader.updateLeverage = async () => { throw new Error("cannot lower leverage with an open position"); };
    const t = s.triggers.add(makeTrigger());
    await s.fire(t);
    expect(s.triggers.rows.get(t.id)!.failureReason).toMatch(/Could not set leverage: cannot lower/);
    expect(s.executions.records[0]).toMatchObject({ kind: "leverage", error: expect.stringMatching(/cannot lower/) });
  });

  it("reports a failed take-profit as a warning on an executed trigger", async () => {
    s.traders.trader.respond = (o) =>
      o.type.kind === "ioc"
        ? { kind: "filled", totalSz: o.size, avgPx: o.price, oid: 1 }
        : o.type.kind === "trigger" && o.type.tpsl === "tp"
          ? { kind: "rejected", message: "price too far" }
          : { kind: "resting", oid: 2 };
    const t = s.triggers.add(makeTrigger({ takeProfitPct: 10, stopLossPct: 5 }));
    await s.fire(t);
    expect(s.triggers.rows.get(t.id)).toMatchObject({
      status: "executed", failureReason: "Entry filled, but take_profit not placed: price too far",
    });
    expect(s.traders.trader.orders).toHaveLength(3); // the stop loss was still attempted
  });

  describe("when the entry request itself errors", () => {
    beforeEach(() => {
      s.traders.trader.throwOnOrder = (o) => (o.type.kind === "ioc" ? new Error("socket hang up") : undefined);
    });

    it("fails safely if the exchange never saw the order", async () => {
      const t = s.triggers.add(makeTrigger());
      await s.fire(t);
      expect(s.triggers.rows.get(t.id)).toMatchObject({ status: "failed" });
      expect(s.triggers.rows.get(t.id)!.failureReason).toMatch(/socket hang up.*no order was placed/);
    });

    it("recognises an order that did land, instead of failing or re-sending", async () => {
      const t = s.triggers.add(makeTrigger());
      s.info.cloids.set(cloidFor(t.id, "entry"), { found: true, status: "filled" });
      await s.fire(t);
      expect(s.triggers.rows.get(t.id)).toMatchObject({ status: "executed" });
      expect(s.triggers.rows.get(t.id)!.failureReason).toMatch(/filled on Hyperliquid after a request error/);
      expect(s.traders.trader.orders).toEqual([]);
    });
  });

  it("serialises executions per Account but not across Accounts", async () => {
    s.traders.trader.delayMs = 15;
    const a = s.triggers.add(makeTrigger());
    const b = s.triggers.add(makeTrigger());
    s.bus.emit("trigger.fired", { id: a.id, version: 1, px: 100_000, ts: 0 });
    s.bus.emit("trigger.fired", { id: b.id, version: 1, px: 100_000, ts: 0 });
    await s.executor.idle();

    // same Account: leverage/order/leverage/order never overlap
    expect(s.traders.trader.calls).toEqual([
      "leverage:start", "leverage:end", "order:ioc:start", "order:ioc:end",
      "leverage:start", "leverage:end", "order:ioc:start", "order:ioc:end",
    ]);

    s.traders.trader.calls.length = 0;
    const other = makeTrigger({ hlAccountAddress: "0x4444444444444444444444444444444444444444" });
    s.triggers.add(other);
    const c = s.triggers.add(makeTrigger());
    s.bus.emit("trigger.fired", { id: c.id, version: 1, px: 100_000, ts: 0 });
    s.bus.emit("trigger.fired", { id: other.id, version: 1, px: 100_000, ts: 0 });
    await s.executor.idle();
    expect(s.traders.trader.calls.slice(0, 2)).toEqual(["leverage:start", "leverage:start"]);
  });

  describe("recoverInterrupted", () => {
    it("settles triggers a crash left executing, using the entry's client order id", async () => {
      const placed = s.triggers.add(makeTrigger({ status: "executing" }));
      const unplaced = s.triggers.add(makeTrigger({ status: "executing" }));
      s.info.cloids.set(cloidFor(placed.id, "entry"), { found: true, status: "filled" });

      expect(await s.executor.recoverInterrupted(new Date())).toBe(2);
      expect(s.triggers.rows.get(placed.id)).toMatchObject({ status: "executed" });
      expect(s.triggers.rows.get(placed.id)!.failureReason).toMatch(/entry order is filled/);
      expect(s.triggers.rows.get(unplaced.id)).toMatchObject({
        status: "failed", failureReason: "Interrupted by a restart before an order was placed",
      });
    });
  });
});

void ACCOUNT;
