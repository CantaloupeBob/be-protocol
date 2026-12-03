import type { ExchangeClient } from "@nktkas/hyperliquid";
import { ApiRequestError } from "@nktkas/hyperliquid/api/exchange";
import { describe, expect, it, vi } from "vitest";
import { HlRejectedError } from "../src/hl/ports.js";
import { SdkTrader } from "../src/hl/trader.js";
import { SdkInfo } from "../src/hl/info.js";
import { ACCOUNT } from "./fakes.js";

const trader = (exchange: object) => new SdkTrader(exchange as ExchangeClient);

describe("SdkTrader transfers", () => {
  it("spot to perp and perp to spot both send to the Account itself, between its own balances", async () => {
    const agentSendAsset = vi.fn(async () => ({}));
    const t = trader({ agentSendAsset });
    await t.sendSpotToPerp({ account: ACCOUNT, token: "USDC:0xabc", amount: "5" });
    await t.sendPerpToSpot({ account: ACCOUNT, token: "USDC:0xabc", amount: "7" });
    expect(agentSendAsset.mock.calls).toEqual([
      [{ destination: ACCOUNT, sourceDex: "spot", destinationDex: "", token: "USDC:0xabc", amount: "5" }],
      [{ destination: ACCOUNT, sourceDex: "", destinationDex: "spot", token: "USDC:0xabc", amount: "7" }],
    ]);
  });

  it("turns an exchange refusal into HlRejectedError and lets transport errors through", async () => {
    const refusing = trader({ agentSendAsset: async () => { throw new ApiRequestError({ status: "err", response: "nope" }, "nope"); } });
    await expect(refusing.sendPerpToSpot({ account: ACCOUNT, token: "t", amount: "1" })).rejects.toBeInstanceOf(HlRejectedError);
    const down = trader({ agentSendAsset: async () => { throw new Error("socket hang up"); } });
    await expect(down.sendSpotToPerp({ account: ACCOUNT, token: "t", amount: "1" })).rejects.toThrow("socket hang up");
  });
});

describe("SdkTrader.cancelOrders", () => {
  const orders = [{ asset: 3, oid: 11 }, { asset: 1, oid: 12 }];

  it("cancels by asset index and order id", async () => {
    const cancel = vi.fn(async () => ({}));
    expect(await trader({ cancel }).cancelOrders(orders)).toEqual({ cancelled: [11, 12], failed: [] });
    expect(cancel).toHaveBeenCalledWith({ cancels: [{ a: 3, o: 11 }, { a: 1, o: 12 }] });
  });

  it("does nothing for an empty list", async () => {
    const cancel = vi.fn();
    expect(await trader({ cancel }).cancelOrders([])).toEqual({ cancelled: [], failed: [] });
    expect(cancel).not.toHaveBeenCalled();
  });

  it("splits a partly failed bulk answer per order", async () => {
    const response = { status: "ok", response: { type: "cancel", data: { statuses: ["success", { error: "Order was never placed, already canceled, or filled" }] } } };
    const t = trader({ cancel: async () => { throw new ApiRequestError(response, "cancel failed"); } });
    expect(await t.cancelOrders(orders)).toEqual({
      cancelled: [11],
      failed: [{ oid: 12, message: "Order was never placed, already canceled, or filled" }],
    });
  });

  it("reports every order failed when the refusal has no per-order detail; transport errors throw", async () => {
    const refusing = trader({ cancel: async () => { throw new ApiRequestError({ status: "err", response: "nope" }, "nope"); } });
    expect(await refusing.cancelOrders(orders)).toEqual({
      cancelled: [],
      failed: [{ oid: 11, message: "nope" }, { oid: 12, message: "nope" }],
    });
    await expect(trader({ cancel: async () => { throw new Error("socket hang up"); } }).cancelOrders(orders)).rejects.toThrow("socket hang up");
  });
});

describe("SdkInfo additions", () => {
  it("reads the mid price from allMids and fails for an asset without one", async () => {
    const info = new SdkInfo({ allMids: async () => ({ BTC: "100000.5" }) } as never);
    expect(await info.midPrice("BTC")).toBe(100000.5);
    await expect(info.midPrice("NOPE")).rejects.toThrow("No mid price for NOPE");
  });

  it("lists open orders via frontendOpenOrders (which includes resting TP/SL trigger orders)", async () => {
    const frontendOpenOrders = vi.fn(async () => [
      { coin: "BTC", oid: 1, isTrigger: true, orderType: "Stop Market" },
      { coin: "@107", oid: 2 },
    ]);
    const info = new SdkInfo({ frontendOpenOrders } as never);
    expect(await info.openOrders(ACCOUNT)).toEqual([{ coin: "BTC", oid: 1 }, { coin: "@107", oid: 2 }]);
    expect(frontendOpenOrders).toHaveBeenCalledWith({ user: ACCOUNT });
  });
});
