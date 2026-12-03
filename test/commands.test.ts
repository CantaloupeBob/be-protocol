import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Address } from "viem";
import { AccountQueue } from "../src/core/account-queue.js";
import { COMMAND_MAX_PENDING_MS } from "../src/constants.js";
import type { Command } from "../src/db/schema.js";
import { HlRejectedError } from "../src/hl/ports.js";
import { CommandExecutor } from "../src/modules/commands/executor.js";
import { parseCommand } from "../src/modules/commands/params.js";
import { CommandWorker } from "../src/modules/commands/worker.js";
import { OrderExecutor } from "../src/modules/triggers/executor.js";
import { cloidFor } from "../src/modules/triggers/order-builder.js";
import {
  ACCOUNT, FakeAgentRepo, FakeCommandRepo, FakeExecutionLog, FakeInfo, FakeTraders, FakeTriggerRepo,
  USER, makeAgent, makeCommand, makeTrigger, newBus, silentLog,
} from "./fakes.js";

const ETH = { name: "ETH", index: 1, szDecimals: 4, maxLeverage: 25, isDelisted: false };
const OTHER_ACCOUNT = "0x4444444444444444444444444444444444444444" as Address;

const OPEN = {
  asset: "BTC", isLong: true, sizeUsdc: "1000", leverage: 5, marginMode: "cross",
  maxSlippageBps: 100, takeProfitPct: null, stopLossPct: null,
};
const CLOSE = { asset: "BTC", percent: 100, maxSlippageBps: 100, cancelOrders: false };

type Type = Command["type"];
const cmd = (type: Type, params: unknown, over: Partial<Command> = {}) => makeCommand({ type, params, ...over });

function setup() {
  const repo = new FakeCommandRepo();
  const agents = new FakeAgentRepo();
  agents.agents.set("agent-1", makeAgent());
  const info = new FakeInfo();
  info.meta.ETH = ETH;
  info.mids.ETH = 2_000;
  const traders = new FakeTraders();
  const owners = { owner: USER as Address | null, ownerOf: async () => owners.owner };
  const queue = new AccountQueue();
  const executor = new CommandExecutor({ agents, info, traders, owners, keyOf: () => "0xdeadbeef" });
  let notify: (payload: string) => void = () => {};
  const listen = async (_channel: string, cb: (payload: string) => void) => {
    notify = cb;
    return { unlisten: async () => {} };
  };
  const worker = new CommandWorker({ repo, executor, queue, listen, log: silentLog });
  /** Inserts commands (as the API would) and lets the worker finish them. */
  const run = async (...cs: Command[]) => {
    cs.forEach((c) => repo.add(c));
    notify(cs[0]!.id);
    await worker.idle();
    return cs.map((c) => repo.rows.get(c.id)!);
  };
  return { repo, agents, info, traders, owners, queue, executor, worker, run, trader: traders.trader };
}

describe("commands", () => {
  let s: ReturnType<typeof setup>;
  beforeEach(async () => {
    s = setup();
    await s.worker.start();
  });
  afterEach(async () => { await s.worker.stop(); });

  describe("open_position", () => {
    it("sets leverage, enters through the mid price, and places TP/SL sized to the fill", async () => {
      const [c] = await s.run(cmd("open_position", { ...OPEN, takeProfitPct: 10, stopLossPct: 5 }));

      expect(s.trader.leverage).toEqual([{ asset: 3, isCross: true, leverage: 5 }]);
      expect(s.trader.orders.map((o) => o.type.kind)).toEqual(["ioc", "trigger", "trigger"]);
      expect(s.trader.orders[0]).toMatchObject({ isBuy: true, size: "0.01", price: "101000", reduceOnly: false, cloid: cloidFor(c!.id, "entry") });
      expect(s.trader.orders[1]).toMatchObject({ reduceOnly: true, isBuy: false, size: "0.01", cloid: cloidFor(c!.id, "take_profit"), type: { triggerPx: "111100" } });
      expect(s.trader.orders[2]).toMatchObject({ cloid: cloidFor(c!.id, "stop_loss"), type: { triggerPx: "95950" } });

      expect(c).toMatchObject({ status: "done", error: null });
      expect(c!.finishedAt).toBeInstanceOf(Date);
      expect(c!.result).toEqual({
        summary: "Opened long 0.01 BTC at 101000 (5x cross); TP 111100, SL 95950 placed",
        asset: "BTC", isLong: true, leverage: 5, marginMode: "cross",
        size: "0.01", avgPx: "101000", oid: 1,
        protective: [
          { kind: "take_profit", triggerPx: "111100", oid: 2 },
          { kind: "stop_loss", triggerPx: "95950", oid: 2 },
        ],
        warnings: [],
      });
      expect(s.traders.keys).toEqual(["0xdeadbeef"]);
    });

    it("opens a short isolated position without TP/SL", async () => {
      const [c] = await s.run(cmd("open_position", { ...OPEN, isLong: false, marginMode: "isolated" }));
      expect(s.trader.leverage).toEqual([{ asset: 3, isCross: false, leverage: 5 }]);
      expect(s.trader.orders).toHaveLength(1);
      expect(s.trader.orders[0]).toMatchObject({ isBuy: false, price: "99000" });
      expect(c).toMatchObject({ status: "done" });
      expect(c!.result).toMatchObject({ isLong: false, protective: [] });
    });

    it("reports a partial fill and sizes TP/SL to what filled", async () => {
      s.trader.respond = (o) =>
        o.type.kind === "ioc" ? { kind: "filled", totalSz: "0.004", avgPx: "100500", oid: 9 } : { kind: "resting", oid: 2 };
      const [c] = await s.run(cmd("open_position", { ...OPEN, stopLossPct: 5 }));
      expect(s.trader.orders[1]).toMatchObject({ size: "0.004" });
      expect(c!.result).toMatchObject({ size: "0.004", avgPx: "100500" });
      expect((c!.result as { summary: string }).summary).toMatch(/partially filled \(0.004 of 0.01 requested\)/);
    });

    it("is done with a warning when a take profit can't be placed", async () => {
      s.trader.respond = (o) =>
        o.type.kind === "ioc"
          ? { kind: "filled", totalSz: o.size, avgPx: o.price, oid: 1 }
          : o.type.kind === "trigger" && o.type.tpsl === "tp"
            ? { kind: "rejected", message: "price too far" }
            : { kind: "resting", oid: 2 };
      const [c] = await s.run(cmd("open_position", { ...OPEN, takeProfitPct: 10, stopLossPct: 5 }));
      expect(c).toMatchObject({ status: "done" });
      expect(c!.result).toMatchObject({ warnings: ["take_profit not placed: price too far"] });
      expect(s.trader.orders).toHaveLength(3); // the stop loss was still attempted
    });

    describe("fails without sending an order", () => {
      const fails = async (reason: RegExp, c: Command = cmd("open_position", OPEN)) => {
        const [row] = await s.run(c);
        expect(row).toMatchObject({ status: "failed", result: null });
        expect(row!.error).toMatch(reason);
        expect(s.trader.orders).toEqual([]);
        expect(s.trader.leverage).toEqual([]);
      };
      it("when free margin is short", async () => {
        s.info.state.withdrawable = 100;
        await fails(/Insufficient free margin: about 204.00 USDC needed, 100.00 available/);
      });
      it("when the asset is unknown, delisted, or leverage is too high", async () => {
        await fails(/NOPE is not a tradable asset/, cmd("open_position", { ...OPEN, asset: "NOPE" }));
        s.info.meta.BTC = { ...s.info.meta.BTC!, isDelisted: true };
        await fails(/BTC is delisted/);
        s.info.meta.BTC = { ...s.info.meta.BTC!, isDelisted: false, maxLeverage: 3 };
        await fails(/Leverage 5x exceeds BTC max of 3x/);
      });
      it("when the order is under the $10 minimum", async () => {
        await fails(/minimum/, cmd("open_position", { ...OPEN, sizeUsdc: "5" }));
      });
      it("when the agent was deleted, replaced, or is not approved", async () => {
        s.info.approved = false;
        await fails(/not approved/);
        s.info.approved = true;
        s.agents.agents.clear();
        s.agents.agents.set("agent-2", makeAgent({ id: "agent-2" }));
        await fails(/changed since this command was created/);
        s.agents.agents.clear();
        await fails(/agent was deleted/);
      });
      it("when the Account changed owner", async () => {
        s.owners.owner = "0x9999999999999999999999999999999999999999";
        await fails(/no longer owned/);
      });
      it("when the params are malformed", async () => {
        await fails(/Invalid command parameters \(asset: /, cmd("open_position", { ...OPEN, asset: 5 }));
        await fails(/Invalid command parameters \(leverage/, cmd("open_position", { ...OPEN, leverage: 0 }));
        await fails(/Invalid command parameters \(sizeUsdc/, cmd("open_position", { ...OPEN, sizeUsdc: "-1" }));
      });
    });

    it("fails with the exchange's reason when the entry is rejected, and places no TP/SL", async () => {
      s.trader.respond = () => ({ kind: "rejected", message: "Order could not immediately match" });
      const [c] = await s.run(cmd("open_position", { ...OPEN, takeProfitPct: 10 }));
      expect(c).toMatchObject({ status: "failed", error: "Order rejected: Order could not immediately match" });
      expect(s.trader.orders.map((o) => o.type.kind)).toEqual(["ioc"]);
    });

    it("fails when leverage can't be set", async () => {
      s.trader.updateLeverage = async () => { throw new Error("cannot lower leverage with an open position"); };
      const [c] = await s.run(cmd("open_position", OPEN));
      expect(c!.error).toMatch(/Could not set leverage: cannot lower/);
      expect(s.trader.orders).toEqual([]);
    });

    describe("when the entry request itself errors", () => {
      beforeEach(() => {
        s.trader.throwOnOrder = (o) => (o.type.kind === "ioc" ? new Error("socket hang up") : undefined);
      });

      it("fails safely if the exchange never saw the order (and never re-sends)", async () => {
        const [c] = await s.run(cmd("open_position", OPEN));
        expect(c).toMatchObject({ status: "failed" });
        expect(c!.error).toMatch(/socket hang up.*no order was placed/);
        expect(s.trader.orders).toEqual([]);
      });

      it("recognises an order that did land, by client order id", async () => {
        const c = cmd("open_position", { ...OPEN, takeProfitPct: 10 });
        s.info.cloids.set(cloidFor(c.id, "entry"), { found: true, status: "filled" });
        const [row] = await s.run(c);
        expect(row).toMatchObject({ status: "done" });
        expect(row!.result).toMatchObject({ orderStatus: "filled", protective: [] });
        expect((row!.result as { summary: string }).summary).toMatch(/filled on Hyperliquid after a request error/);
        expect(s.trader.orders).toEqual([]);
      });

      it("says so when the order state can't be confirmed", async () => {
        s.info.orderStatusByCloid = async () => { throw new Error("info down"); };
        const [c] = await s.run(cmd("open_position", OPEN));
        expect(c!.error).toMatch(/could not be confirmed; check the Account/);
      });
    });
  });

  describe("close_position", () => {
    const longPosition = (szi = 0.5) => {
      s.info.state = { accountValue: 0, withdrawable: 0, positions: [{ coin: "BTC", szi, leverage: { type: "cross", value: 5 } }] };
    };

    it("closes a long with a reduce-only sell through the mid price", async () => {
      longPosition();
      const [c] = await s.run(cmd("close_position", CLOSE));
      expect(s.trader.orders).toEqual([
        expect.objectContaining({ isBuy: false, reduceOnly: true, size: "0.5", price: "99000", type: { kind: "ioc" } }),
      ]);
      expect(s.trader.orders[0]!.cloid).toBe(cloidFor(c!.id, "close"));
      expect(s.trader.leverage).toEqual([]);
      expect(c).toMatchObject({ status: "done" });
      expect(c!.result).toEqual({
        summary: "Closed long BTC position: sold 0.5 at 99000",
        asset: "BTC", percent: 100, requestedSize: "0.5", size: "0.5", avgPx: "99000", oid: 1,
        positionClosed: true, cancelled: [], warnings: [],
      });
    });

    it("closes a short with a buy, and a percentage rounds down to the size step", async () => {
      longPosition(-0.12345);
      await s.run(cmd("close_position", { ...CLOSE, percent: 25 }));
      // 0.12345 * 25% = 0.0308625 -> 0.03086
      expect(s.trader.orders[0]).toMatchObject({ isBuy: true, size: "0.03086", price: "101000", reduceOnly: true });
    });

    it("fails when there is no position, or the amount rounds to zero", async () => {
      const [none] = await s.run(cmd("close_position", CLOSE));
      expect(none).toMatchObject({ status: "failed", error: "No open BTC position to close" });

      longPosition(0.00001);
      const [tiny] = await s.run(cmd("close_position", { ...CLOSE, percent: 10 }));
      expect(tiny!.error).toMatch(/Close size rounds to zero/);
      expect(s.trader.orders).toEqual([]);
    });

    it("cancels the asset's resting orders (TP/SL) after a full close, and only that asset's perp orders", async () => {
      longPosition();
      s.info.orders = [{ coin: "BTC", oid: 11 }, { coin: "ETH", oid: 12 }, { coin: "BTC", oid: 13 }, { coin: "@107", oid: 14 }];
      const [c] = await s.run(cmd("close_position", { ...CLOSE, cancelOrders: true }));
      expect(s.trader.cancels).toEqual([[{ asset: 3, oid: 11 }, { asset: 3, oid: 13 }]]);
      expect(c!.result).toMatchObject({
        positionClosed: true,
        cancelled: [{ asset: "BTC", oid: 11 }, { asset: "BTC", oid: 13 }],
      });
      expect((c!.result as { summary: string }).summary).toMatch(/cancelled 2 open orders/);
    });

    it("does not cancel orders after a partial close (percent < 100)", async () => {
      longPosition();
      s.info.orders = [{ coin: "BTC", oid: 11 }];
      const [c] = await s.run(cmd("close_position", { ...CLOSE, percent: 50, cancelOrders: true }));
      expect(s.trader.cancels).toEqual([]);
      expect(c!.result).toMatchObject({ positionClosed: false, size: "0.25", cancelled: [] });
    });

    it("does not cancel orders when the close only partially fills, and says so", async () => {
      longPosition();
      s.info.orders = [{ coin: "BTC", oid: 11 }];
      s.trader.respond = (o) => ({ kind: "filled", totalSz: "0.2", avgPx: o.price, oid: 5 });
      const [c] = await s.run(cmd("close_position", { ...CLOSE, cancelOrders: true }));
      expect(c).toMatchObject({ status: "done" });
      expect(s.trader.cancels).toEqual([]);
      expect(c!.result).toMatchObject({ positionClosed: false, size: "0.2", requestedSize: "0.5" });
      const summary = (c!.result as { summary: string }).summary;
      expect(summary).toMatch(/Reduced long BTC/);
      expect(summary).toMatch(/only 0.2 of 0.5 requested was filled/);
      expect(summary).toMatch(/open orders were kept/);
    });

    it("stays done (with a warning) if cancelling the leftover orders fails", async () => {
      longPosition();
      s.info.orders = [{ coin: "BTC", oid: 11 }];
      s.trader.throwOnCancel = new Error("socket hang up");
      const [c] = await s.run(cmd("close_position", { ...CLOSE, cancelOrders: true }));
      expect(c).toMatchObject({ status: "done" });
      expect(c!.result).toMatchObject({ positionClosed: true, warnings: ["open orders were not cancelled: socket hang up"] });
    });

    it("fails when the exchange rejects the close, and on a transport error looks the order up by cloid", async () => {
      longPosition();
      s.trader.respond = () => ({ kind: "rejected", message: "Order could not immediately match" });
      const [rejected] = await s.run(cmd("close_position", CLOSE));
      expect(rejected).toMatchObject({ status: "failed", error: "Order rejected: Order could not immediately match" });

      s.trader.throwOnOrder = () => new Error("socket hang up");
      const [lost] = await s.run(cmd("close_position", CLOSE));
      expect(lost!.error).toMatch(/no order was placed/);

      const c = cmd("close_position", CLOSE);
      s.info.cloids.set(cloidFor(c.id, "close"), { found: true, status: "filled" });
      const [found] = await s.run(c);
      expect(found).toMatchObject({ status: "done" });
      expect(found!.result).toMatchObject({ orderStatus: "filled", positionClosed: false });
    });
  });

  describe("cancel_orders", () => {
    beforeEach(() => {
      s.info.orders = [{ coin: "BTC", oid: 11 }, { coin: "ETH", oid: 12 }, { coin: "@107", oid: 14 }];
    });

    it("cancels every perp order when asset is null", async () => {
      const [c] = await s.run(cmd("cancel_orders", { asset: null }));
      expect(s.trader.cancels).toEqual([[{ asset: 3, oid: 11 }, { asset: 1, oid: 12 }]]); // spot order untouched
      expect(c).toMatchObject({ status: "done" });
      expect(c!.result).toEqual({
        summary: "Cancelled 2 orders for the Account",
        asset: null,
        cancelled: [{ asset: "BTC", oid: 11 }, { asset: "ETH", oid: 12 }],
        failed: [],
      });
    });

    it("cancels one asset's orders", async () => {
      const [c] = await s.run(cmd("cancel_orders", { asset: "ETH" }));
      expect(s.trader.cancels).toEqual([[{ asset: 1, oid: 12 }]]);
      expect(c!.result).toMatchObject({ summary: "Cancelled 1 order for ETH", cancelled: [{ asset: "ETH", oid: 12 }] });
    });

    it("fails when there is nothing to cancel", async () => {
      s.info.orders = [];
      const [all] = await s.run(cmd("cancel_orders", { asset: null }));
      expect(all).toMatchObject({ status: "failed", error: "No open orders to cancel for the Account" });
      s.info.orders = [{ coin: "BTC", oid: 11 }];
      const [one] = await s.run(cmd("cancel_orders", { asset: "ETH" }));
      expect(one).toMatchObject({ status: "failed", error: "No open orders to cancel for ETH" });
      expect(s.trader.cancels).toEqual([]);
    });

    it("is done when some cancels fail, failed when all do", async () => {
      s.trader.cancelRespond = () => ({ cancelled: [11], failed: [{ oid: 12, message: "already filled" }] });
      const [some] = await s.run(cmd("cancel_orders", { asset: null }));
      expect(some).toMatchObject({ status: "done" });
      expect(some!.result).toMatchObject({ failed: [{ asset: "ETH", oid: 12, message: "already filled" }] });
      expect((some!.result as { summary: string }).summary).toMatch(/1 could not be cancelled \(already filled\)/);

      s.trader.cancelRespond = (o) => ({ cancelled: [], failed: o.map((x) => ({ oid: x.oid, message: "already filled" })) });
      const [none] = await s.run(cmd("cancel_orders", { asset: null }));
      expect(none).toMatchObject({ status: "failed", error: "Could not cancel any order: already filled" });
    });

    it("reports a crash of the request as an unexpected error", async () => {
      s.trader.throwOnCancel = new Error("socket hang up");
      const [c] = await s.run(cmd("cancel_orders", { asset: null }));
      expect(c).toMatchObject({ status: "failed", error: "Unexpected error: socket hang up" });
    });
  });

  describe("transfer", () => {
    it("moves spot to perp, to the Account itself", async () => {
      s.info.spot = 500;
      const [c] = await s.run(cmd("transfer", { direction: "spot_to_perp", amountUsdc: "100.5" }));
      expect(s.trader.transfers).toEqual([{ account: ACCOUNT, token: "USDC:0xabc", amount: "100.5" }]);
      expect(s.trader.perpToSpot).toEqual([]);
      expect(c).toMatchObject({ status: "done" });
      expect(c!.result).toEqual({
        summary: "Moved 100.5 USDC from spot to perp", direction: "spot_to_perp", amountUsdc: "100.5", account: ACCOUNT,
      });
    });

    it("moves perp to spot, to the Account itself", async () => {
      s.info.state.withdrawable = 300;
      const [c] = await s.run(cmd("transfer", { direction: "perp_to_spot", amountUsdc: "300" }));
      expect(s.trader.perpToSpot).toEqual([{ account: ACCOUNT, token: "USDC:0xabc", amount: "300" }]);
      expect(s.trader.transfers).toEqual([]);
      expect(c!.result).toMatchObject({ summary: "Moved 300 USDC from perp to spot" });
    });

    it("always targets the command's Account, whichever Account that is", async () => {
      s.agents.agents.set("agent-1", makeAgent({ hlAccountAddress: OTHER_ACCOUNT }));
      s.info.spot = 50;
      await s.run(cmd("transfer", { direction: "spot_to_perp", amountUsdc: "10" }, { hlAccountAddress: OTHER_ACCOUNT }));
      expect(s.trader.transfers.map((t) => t.account)).toEqual([OTHER_ACCOUNT]);
    });

    it("rejects a command that names any other destination", async () => {
      s.info.spot = 500;
      const attacker = "0x6666666666666666666666666666666666666666";
      const [c] = await s.run(cmd("transfer", { direction: "spot_to_perp", amountUsdc: "10", destination: attacker }));
      expect(c).toMatchObject({ status: "failed" });
      expect(c!.error).toMatch(/Invalid command parameters/);
      expect(s.trader.transfers).toEqual([]);
      expect(s.trader.perpToSpot).toEqual([]);
    });

    it("fails when the amount exceeds the source balance", async () => {
      s.info.spot = 50;
      const [a] = await s.run(cmd("transfer", { direction: "spot_to_perp", amountUsdc: "50.01" }));
      expect(a).toMatchObject({ status: "failed" });
      expect(a!.error).toMatch(/exceeds the available spot balance: 50.01 USDC requested, 50.000000 available/);

      s.info.state.withdrawable = 10;
      const [b] = await s.run(cmd("transfer", { direction: "perp_to_spot", amountUsdc: "11" }));
      expect(b!.error).toMatch(/exceeds the available perp balance/);
      expect(s.trader.transfers).toEqual([]);
      expect(s.trader.perpToSpot).toEqual([]);
    });

    it("distinguishes a refusal from a request that may have gone through", async () => {
      s.info.spot = 500;
      s.trader.failTransfer = new HlRejectedError("Insufficient balance");
      const [refused] = await s.run(cmd("transfer", { direction: "spot_to_perp", amountUsdc: "10" }));
      expect(refused!.error).toBe("Transfer rejected: Insufficient balance");

      s.trader.failTransfer = new Error("socket hang up");
      const [unknown] = await s.run(cmd("transfer", { direction: "spot_to_perp", amountUsdc: "10" }));
      expect(unknown!.error).toMatch(/socket hang up.*may not have completed, check the Account's balances/);
    });
  });

  describe("worker", () => {
    it("fails an expired command instead of running it late", async () => {
      const old = cmd("open_position", OPEN, { createdAt: new Date(Date.now() - COMMAND_MAX_PENDING_MS - 1_000) });
      const [c] = await s.run(old);
      expect(c).toMatchObject({ status: "failed" });
      expect(c!.error).toMatch(/Expired/);
      expect(s.trader.orders).toEqual([]);
    });

    it("clips long error messages", async () => {
      s.trader.respond = () => ({ kind: "rejected", message: "x".repeat(2_000) });
      const [c] = await s.run(cmd("open_position", OPEN));
      expect(c!.error!.length).toBe(500);
      expect(c!.error!.endsWith("…")).toBe(true);
    });

    it("runs each command exactly once even when woken repeatedly", async () => {
      const c = s.repo.add(cmd("open_position", OPEN));
      for (let i = 0; i < 5; i++) s.worker.wake();
      await s.worker.idle();
      expect(s.repo.rows.get(c.id)!.status).toBe("done");
      expect(s.trader.orders).toHaveLength(1);
    });

    it("keeps a command that arrives mid-drain", async () => {
      s.trader.delayMs = 5;
      const a = s.repo.add(cmd("open_position", OPEN));
      s.worker.wake();
      const b = s.repo.add(cmd("open_position", OPEN, { hlAccountAddress: OTHER_ACCOUNT }));
      s.agents.agents.set("agent-x", makeAgent({ id: "agent-x", hlAccountAddress: OTHER_ACCOUNT }));
      s.repo.rows.set(b.id, { ...b, agentId: "agent-x" });
      s.worker.wake();
      await s.worker.idle();
      expect([a.id, b.id].map((id) => s.repo.rows.get(id)!.status)).toEqual(["done", "done"]);
    });

    it("picks up commands that were already pending at start", async () => {
      const early = setup();
      const c = early.repo.add(cmd("close_position", CLOSE));
      await early.worker.start();
      await early.worker.idle();
      expect(early.repo.rows.get(c.id)!.status).toBe("failed"); // no position, but it ran
      await early.worker.stop();
    });

    it("stops claiming after stop()", async () => {
      await s.worker.stop();
      const c = s.repo.add(cmd("open_position", OPEN));
      s.worker.wake();
      await s.worker.idle();
      expect(s.repo.rows.get(c.id)!.status).toBe("pending");
    });
  });

  describe("shared per-Account queue", () => {
    function withTriggers() {
      const bus = newBus();
      const triggers = new FakeTriggerRepo();
      const executor = new OrderExecutor({
        bus, log: silentLog, triggers, executions: new FakeExecutionLog(), agents: s.agents, info: s.info,
        traders: s.traders, owners: s.owners, queue: s.queue, keyOf: () => "0xdeadbeef",
      });
      return { bus, triggers, executor };
    }

    it("never interleaves a user command with a trigger on the same Account", async () => {
      s.trader.delayMs = 15;
      const { bus, triggers, executor } = withTriggers();
      const t = triggers.add(makeTrigger());
      const c = s.repo.add(cmd("open_position", OPEN));

      bus.emit("trigger.fired", { id: t.id, version: 1, px: 100_000, ts: 0 });
      s.worker.wake();
      await Promise.all([executor.idle(), s.worker.idle()]);

      expect(triggers.rows.get(t.id)!.status).toBe("executed");
      expect(s.repo.rows.get(c.id)!.status).toBe("done");
      expect(s.trader.calls).toEqual([
        "leverage:start", "leverage:end", "order:ioc:start", "order:ioc:end",
        "leverage:start", "leverage:end", "order:ioc:start", "order:ioc:end",
      ]);
    });

    it("lets different Accounts run side by side", async () => {
      s.trader.delayMs = 15;
      s.agents.agents.set("agent-x", makeAgent({ id: "agent-x", hlAccountAddress: OTHER_ACCOUNT }));
      const { bus, triggers, executor } = withTriggers();
      const t = triggers.add(makeTrigger());
      s.repo.add(cmd("open_position", OPEN, { hlAccountAddress: OTHER_ACCOUNT, agentId: "agent-x" }));

      bus.emit("trigger.fired", { id: t.id, version: 1, px: 100_000, ts: 0 });
      s.worker.wake();
      await Promise.all([executor.idle(), s.worker.idle()]);
      expect(s.trader.calls.slice(0, 2)).toEqual(["leverage:start", "leverage:start"]);
    });

    it("executor.idle() also waits for queued commands", async () => {
      s.trader.delayMs = 10;
      const { executor } = withTriggers();
      const c = s.repo.add(cmd("open_position", OPEN));
      s.worker.wake();
      await executor.idle();
      expect(s.repo.rows.get(c.id)!.status).toBe("done");
    });
  });

  describe("recoverInterrupted", () => {
    const running = (type: Type, params: unknown) => cmd(type, params, { status: "running", startedAt: new Date(0) });

    it("settles interrupted orders by their client order id", async () => {
      const placed = s.repo.add(running("open_position", OPEN));
      const unplaced = s.repo.add(running("open_position", OPEN));
      const closing = s.repo.add(running("close_position", CLOSE));
      s.info.cloids.set(cloidFor(placed.id, "entry"), { found: true, status: "filled" });
      s.info.cloids.set(cloidFor(closing.id, "close"), { found: true, status: "filled" });

      expect(await s.worker.recoverInterrupted(new Date())).toBe(3);

      expect(s.repo.rows.get(placed.id)).toMatchObject({ status: "done" });
      expect(s.repo.rows.get(placed.id)!.result).toMatchObject({
        recovered: true, orderStatus: "filled",
        summary: expect.stringMatching(/entry order is filled.*take profit \/ stop loss may be missing/),
      });
      expect(s.repo.rows.get(closing.id)).toMatchObject({ status: "done" });
      expect(s.repo.rows.get(closing.id)!.result).toMatchObject({ summary: expect.stringMatching(/close order is filled.*open orders were not cancelled/) });
      expect(s.repo.rows.get(unplaced.id)).toMatchObject({
        status: "failed", error: "Interrupted by a restart; no order was found on Hyperliquid",
      });
    });

    it("fails with 'check the Account' when the exchange can't be asked, and never re-sends", async () => {
      const c = s.repo.add(running("open_position", OPEN));
      s.info.orderStatusByCloid = async () => { throw new Error("info down"); };
      await s.worker.recoverInterrupted(new Date());
      expect(s.repo.rows.get(c.id)).toMatchObject({ status: "failed", error: "Interrupted by a restart; check the Account" });
      expect(s.trader.orders).toEqual([]);
    });

    it("fails transfers and cancels instead of re-running them", async () => {
      s.info.spot = 500;
      s.info.orders = [{ coin: "BTC", oid: 1 }];
      const t = s.repo.add(running("transfer", { direction: "spot_to_perp", amountUsdc: "10" }));
      const k = s.repo.add(running("cancel_orders", { asset: null }));
      await s.worker.recoverInterrupted(new Date());
      for (const c of [t, k]) {
        expect(s.repo.rows.get(c.id)).toMatchObject({ status: "failed", error: "Interrupted by a restart; check the Account" });
      }
      expect(s.trader.transfers).toEqual([]);
      expect(s.trader.cancels).toEqual([]);
      expect(s.trader.calls).toEqual([]);
    });

    it("leaves commands this process is still running alone", async () => {
      s.trader.delayMs = 20;
      const c = s.repo.add(cmd("open_position", OPEN));
      s.worker.wake();
      await new Promise((r) => setTimeout(r, 10)); // claimed, mid-flight
      expect(s.repo.rows.get(c.id)!.status).toBe("running");
      expect(await s.worker.recoverInterrupted(new Date())).toBe(0);
      await s.worker.idle();
      expect(s.repo.rows.get(c.id)!.status).toBe("done");
    });
  });
});

describe("parseCommand", () => {
  it("fills optional TP/SL and asset with null", () => {
    const { takeProfitPct, stopLossPct, ...rest } = OPEN;
    void takeProfitPct; void stopLossPct;
    expect(parseCommand({ type: "open_position", params: rest })).toMatchObject({
      ok: true, value: { params: { takeProfitPct: null, stopLossPct: null } },
    });
    expect(parseCommand({ type: "cancel_orders", params: {} })).toMatchObject({ ok: true, value: { params: { asset: null } } });
  });

  it("rejects out-of-range values", () => {
    expect(parseCommand({ type: "close_position", params: { ...CLOSE, percent: 0 } })).toMatchObject({ ok: false });
    expect(parseCommand({ type: "close_position", params: { ...CLOSE, percent: 100.5 } })).toMatchObject({ ok: false });
    expect(parseCommand({ type: "transfer", params: { direction: "evm", amountUsdc: "1" } })).toMatchObject({ ok: false });
    expect(parseCommand({ type: "transfer", params: { direction: "perp_to_spot", amountUsdc: "0" } })).toMatchObject({ ok: false });
    expect(parseCommand({ type: "open_position", params: null })).toMatchObject({ ok: false });
  });
});
