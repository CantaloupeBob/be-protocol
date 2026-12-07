import { keccak256, toBytes, type Hex } from "viem";
import { MIN_ORDER_NOTIONAL_USD } from "../../constants.js";
import type { AssetMeta, OrderSpec } from "../../hl/ports.js";
import { roundPrice, roundSize } from "../../hl/rounding.js";
import type { Trigger } from "../../db/schema.js";

/** Estimated notional in USDC at `px`. */
export function notionalOf(
  t: Pick<TradeSpec, "sizeUsdc" | "sizeBase">,
  px: number,
): number {
  return t.sizeBase != null ? Number(t.sizeBase) * px : Number(t.sizeUsdc);
}

/** A problem with the trade itself. `message` is shown to the user as the failure reason. */
export class TradeError extends Error {}

/**
 * What the builders need to know about a trade. A `Trigger` satisfies it, and so
 * does a user command (its id seeds the client order ids; both are uuids, so
 * they never collide).
 */
export type TradeSpec = Partial<Pick<Trigger, "sizeBase">> &
  Pick<
    Trigger,
    | "id"
    | "asset"
    | "isLong"
    | "sizeUsdc"
    | "leverage"
    | "marginMode"
    | "reduceOnly"
    | "maxSlippageBps"
    | "takeProfitPct"
    | "stopLossPct"
  >;

export type OrderKind = "entry" | "take_profit" | "stop_loss" | "close";

/**
 * Deterministic client order id: retrying a trigger or command can never place
 * a second order, and a crashed run can find its order by id.
 */
export function cloidFor(ownerId: string, kind: OrderKind): Hex {
  return `0x${keccak256(toBytes(`${ownerId}:${kind}`)).slice(2, 34)}`;
}

const slippage = (bps: number) => bps / 10_000;

/** Checks that can be done before any money moves. */
export function validateTrade(t: TradeSpec, meta: AssetMeta): void {
  if (meta.isDelisted) throw new TradeError(`${t.asset} is delisted`);
  if (t.leverage > meta.maxLeverage) {
    throw new TradeError(
      `Leverage ${t.leverage}x exceeds ${t.asset} max of ${meta.maxLeverage}x`,
    );
  }
  // A stop below zero (long) can never trigger; reject instead of entering unprotected.
  if (t.isLong && t.stopLossPct !== null && t.stopLossPct >= 100) {
    throw new TradeError("Stop loss must be below 100% for a long position");
  }
}

/**
 * Market-style entry: an IOC limit order `maxSlippageBps` through the reference
 * price. `isLong` means buy, so with `reduceOnly` it closes a short.
 * `sizeUsdc` is notional: size = sizeUsdc / price. `sizeBase` is a fixed unit
 * amount and wins when set, so the exposure doesn't depend on the fire price.
 */
export function buildEntry(
  t: TradeSpec,
  meta: AssetMeta,
  refPx: number,
): OrderSpec {
  const units =
    t.sizeBase != null ? Number(t.sizeBase) : Number(t.sizeUsdc) / refPx;
  const size = roundSize(units, meta.szDecimals);
  if (Number(size) <= 0) {
    throw new TradeError(
      `Order size rounds to zero (${units} ${t.asset} at ${refPx})`,
    );
  }
  const value = Number(size) * refPx;
  if (!t.reduceOnly && value < MIN_ORDER_NOTIONAL_USD) {
    throw new TradeError(
      `Order value $${value.toFixed(2)} is below Hyperliquid's $${MIN_ORDER_NOTIONAL_USD} minimum`,
    );
  }
  const slip = slippage(t.maxSlippageBps);
  return {
    asset: meta.index,
    isBuy: t.isLong,
    price: roundPrice(
      refPx * (t.isLong ? 1 + slip : 1 - slip),
      meta.szDecimals,
      t.isLong ? "up" : "down",
    ),
    size,
    reduceOnly: t.reduceOnly,
    type: { kind: "ioc" },
    cloid: cloidFor(t.id, "entry"),
  };
}

/**
 * Reduce-only take-profit / stop-loss trigger-market orders sized to the fill.
 * `takeProfitPct` / `stopLossPct` are price moves from the entry price, not
 * returns on margin.
 */
export function buildProtective(
  t: TradeSpec,
  meta: AssetMeta,
  entryPx: number,
  filledSize: string,
): { kind: "take_profit" | "stop_loss"; order: OrderSpec }[] {
  const out: { kind: "take_profit" | "stop_loss"; order: OrderSpec }[] = [];
  const closeIsBuy = !t.isLong;
  const slip = slippage(t.maxSlippageBps);

  const add = (
    kind: "take_profit" | "stop_loss",
    pct: number,
    favourable: boolean,
  ) => {
    // long: TP is above entry, SL below; short: the reverse
    const up = t.isLong === favourable;
    const triggerPx = entryPx * (1 + (up ? pct : -pct) / 100);
    if (!(triggerPx > 0)) throw new TradeError(`${kind} price is not positive`);
    out.push({
      kind,
      order: {
        asset: meta.index,
        isBuy: closeIsBuy,
        price: roundPrice(
          triggerPx * (closeIsBuy ? 1 + slip : 1 - slip),
          meta.szDecimals,
          closeIsBuy ? "up" : "down",
        ),
        size: filledSize,
        reduceOnly: true,
        type: {
          kind: "trigger",
          triggerPx: roundPrice(triggerPx, meta.szDecimals),
          tpsl: kind === "take_profit" ? "tp" : "sl",
        },
        cloid: cloidFor(t.id, kind),
      },
    });
  };

  if (t.takeProfitPct !== null) add("take_profit", t.takeProfitPct, true);
  if (t.stopLossPct !== null) add("stop_loss", t.stopLossPct, false);
  return out;
}

/**
 * Reduce-only IOC that closes `percent` of a position (rounded down to the
 * asset's size step) at `refPx` through `maxSlippageBps`. The order is on the
 * opposite side of the position: `szi` is signed (positive long).
 */
export function buildClose(
  c: { id: string; maxSlippageBps: number },
  meta: AssetMeta,
  szi: number,
  percent: number,
  refPx: number,
): OrderSpec {
  const abs = Math.abs(szi);
  const size = roundSize(
    percent >= 100 ? abs : (abs * percent) / 100,
    meta.szDecimals,
  );
  if (Number(size) <= 0) {
    throw new TradeError(
      `Close size rounds to zero (${percent}% of ${abs} ${meta.name})`,
    );
  }
  const isBuy = szi < 0;
  const slip = slippage(c.maxSlippageBps);
  return {
    asset: meta.index,
    isBuy,
    price: roundPrice(
      refPx * (isBuy ? 1 + slip : 1 - slip),
      meta.szDecimals,
      isBuy ? "up" : "down",
    ),
    size,
    reduceOnly: true,
    type: { kind: "ioc" },
    cloid: cloidFor(c.id, "close"),
  };
}
