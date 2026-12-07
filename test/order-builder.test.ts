import { describe, expect, it } from "vitest";
import { roundPrice, roundSize } from "../src/hl/rounding.js";
import { buildClose, buildEntry, buildProtective, cloidFor, TradeError, validateTrade, type TradeSpec } from "../src/modules/triggers/order-builder.js";
import { BTC, makeTrigger } from "./fakes.js";

describe("roundPrice", () => {
  it("keeps at most 5 significant figures", () => {
    expect(roundPrice(1234.5678, 0)).toBe("1234.6");
    expect(roundPrice(12.345678, 0)).toBe("12.346");
    expect(roundPrice(0.0123456, 0)).toBe("0.012346");
  });

  it("limits decimals to 6 - szDecimals", () => {
    expect(roundPrice(0.0123456, 3)).toBe("0.012");
    expect(roundPrice(1.23456, 5)).toBe("1.2");
  });

  it("allows integer prices of any size", () => {
    expect(roundPrice(1234567.4, 5)).toBe("1234567");
    expect(roundPrice(100000, 5)).toBe("100000");
  });

  it("rounds in the requested direction and never emits exponents", () => {
    expect(roundPrice(100_010.2, 5, "up")).toBe("100011");
    expect(roundPrice(100_010.8, 5, "down")).toBe("100010");
    expect(roundPrice(1.15, 0, "nearest")).toBe("1.15");
    expect(roundPrice(0.00000123, 0)).not.toMatch(/e/i);
  });

  it("is not fooled by binary floating point", () => {
    expect(roundPrice(1.1, 0, "up")).toBe("1.1");
    expect(roundPrice(1.15, 0, "down")).toBe("1.15");
  });

  it("rejects non-positive prices", () => {
    expect(() => roundPrice(0, 0)).toThrow(RangeError);
    expect(() => roundPrice(-1, 0)).toThrow(RangeError);
  });
});

describe("roundSize", () => {
  it("rounds down to szDecimals", () => {
    expect(roundSize(0.019999999, 5)).toBe("0.01999");
    expect(roundSize(1.5, 0)).toBe("1");
    expect(roundSize(0.3, 5)).toBe("0.3");
    expect(roundSize(0.00001, 5)).toBe("0.00001");
  });
});

describe("cloidFor", () => {
  it("is a stable, distinct 128-bit id per trigger and kind", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(cloidFor(id, "entry")).toMatch(/^0x[0-9a-f]{32}$/);
    expect(cloidFor(id, "entry")).toBe(cloidFor(id, "entry"));
    expect(new Set([cloidFor(id, "entry"), cloidFor(id, "take_profit"), cloidFor(id, "stop_loss")]).size).toBe(3);
  });
});

describe("buildEntry", () => {
  it("sizes by notional and pushes the limit price through by the slippage", () => {
    const t = makeTrigger({ sizeUsdc: "1000", maxSlippageBps: 100, isLong: true });
    const o = buildEntry(t, BTC, 100_000);
    expect(o).toMatchObject({
      asset: 3, isBuy: true, reduceOnly: false, size: "0.01", price: "101000", type: { kind: "ioc" },
    });
    expect(o.cloid).toBe(cloidFor(t.id, "entry"));
  });

  it("sells below the reference price for shorts", () => {
    const o = buildEntry(makeTrigger({ isLong: false, maxSlippageBps: 50 }), BTC, 100_000);
    expect(o).toMatchObject({ isBuy: false, price: "99500" });
  });

  it("rejects orders below the minimum value", () => {
    expect(() => buildEntry(makeTrigger({ sizeUsdc: "5" }), BTC, 100_000)).toThrow(/minimum/);
    // reduce-only orders are exempt
    expect(buildEntry(makeTrigger({ sizeUsdc: "5", reduceOnly: true }), BTC, 100_000).size).toBe("0.00005");
  });

  it("rejects sizes that round to zero", () => {
    expect(() => buildEntry(makeTrigger({ sizeUsdc: "0.01", reduceOnly: true }), BTC, 100_000)).toThrow(/zero/);
  });
});

describe("buildProtective", () => {
  const order = (kind: string, list: ReturnType<typeof buildProtective>) => list.find((p) => p.kind === kind)!.order;

  it("places take profit above and stop loss below a long, reduce-only on the sell side", () => {
    const t = makeTrigger({ isLong: true, takeProfitPct: 10, stopLossPct: 5, maxSlippageBps: 100 });
    const p = buildProtective(t, BTC, 100_000, "0.01");
    expect(order("take_profit", p)).toMatchObject({
      isBuy: false, reduceOnly: true, size: "0.01", type: { kind: "trigger", triggerPx: "110000", tpsl: "tp" },
    });
    expect(order("stop_loss", p)).toMatchObject({
      isBuy: false, reduceOnly: true, type: { kind: "trigger", triggerPx: "95000", tpsl: "sl" },
    });
  });

  it("mirrors for shorts and buys back", () => {
    const t = makeTrigger({ isLong: false, takeProfitPct: 10, stopLossPct: 5 });
    const p = buildProtective(t, BTC, 100_000, "0.01");
    expect(order("take_profit", p)).toMatchObject({ isBuy: true, type: { triggerPx: "90000" } });
    expect(order("stop_loss", p)).toMatchObject({ isBuy: true, type: { triggerPx: "105000" } });
  });

  it("builds only what was asked for", () => {
    expect(buildProtective(makeTrigger(), BTC, 100_000, "0.01")).toEqual([]);
  });
});

describe("validateTrade", () => {
  it("rejects delisted assets, excess leverage and impossible stops", () => {
    expect(() => validateTrade(makeTrigger(), { ...BTC, isDelisted: true })).toThrow(TradeError);
    expect(() => validateTrade(makeTrigger({ leverage: 50 }), BTC)).toThrow(/max of 40x/);
    expect(() => validateTrade(makeTrigger({ isLong: true, stopLossPct: 100 }), BTC)).toThrow(/below 100%/);
    expect(() => validateTrade(makeTrigger({ isLong: false, stopLossPct: 150 }), BTC)).not.toThrow();
  });
});

describe("sizeBase", () => {
  it("sizes by units regardless of the fire price", () => {
    const t = makeTrigger({ sizeUsdc: null, sizeBase: "0.25" });
    expect(buildEntry(t, BTC, 100_000).size).toBe("0.25");
    expect(buildEntry(t, BTC, 50_000).size).toBe("0.25");
  });
});

describe("TradeSpec", () => {
  it("is satisfied by a Trigger and by a plain spec (commands), with the same orders", () => {
    const t = makeTrigger({ takeProfitPct: 10, stopLossPct: 5 });
    const spec: TradeSpec = {
      id: t.id, asset: t.asset, isLong: t.isLong, sizeUsdc: t.sizeUsdc, leverage: t.leverage, marginMode: t.marginMode,
      reduceOnly: t.reduceOnly, maxSlippageBps: t.maxSlippageBps, takeProfitPct: 10, stopLossPct: 5,
    };
    expect(buildEntry(spec, BTC, 100_000)).toEqual(buildEntry(t, BTC, 100_000));
    expect(buildProtective(spec, BTC, 100_000, "0.01")).toEqual(buildProtective(t, BTC, 100_000, "0.01"));
    expect(() => validateTrade(spec, BTC)).not.toThrow();
  });

  it("derives distinct client order ids per owner and kind", () => {
    const ids = new Set(["entry", "take_profit", "stop_loss", "close"].map((k) => cloidFor("same-id", k as "entry")));
    expect(ids.size).toBe(4);
    expect(cloidFor("a", "close")).not.toBe(cloidFor("b", "close"));
  });
});

describe("buildClose", () => {
  const c = { id: "cmd-1", maxSlippageBps: 100 };
  it("sells a long, reduce-only, below the reference price", () => {
    expect(buildClose(c, BTC, 0.5, 100, 100_000)).toEqual({
      asset: 3, isBuy: false, price: "99000", size: "0.5", reduceOnly: true, type: { kind: "ioc" }, cloid: cloidFor("cmd-1", "close"),
    });
  });
  it("buys back a short above the reference price and rounds the size down", () => {
    expect(buildClose(c, BTC, -0.12345, 25, 100_000)).toMatchObject({ isBuy: true, price: "101000", size: "0.03086" });
  });
  it("refuses a size that rounds to zero", () => {
    expect(() => buildClose(c, BTC, 0.00001, 10, 100_000)).toThrow(TradeError);
  });
});
