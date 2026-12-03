import { PERP_MAX_PRICE_DECIMALS, PRICE_MAX_SIG_FIGS } from "../constants.js";

/** Plain decimal string (no exponent) with trailing zeros trimmed. */
function plain(n: number, decimals: number): string {
  const s = n.toFixed(decimals);
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/**
 * Formats a perp price to Hyperliquid's tick rules: at most 5 significant
 * figures and at most `6 - szDecimals` decimals (integers are always valid).
 * `direction` picks which way to round, so a slippage-protected limit price is
 * never made less aggressive than intended.
 */
export function roundPrice(
  px: number,
  szDecimals: number,
  direction: "up" | "down" | "nearest" = "nearest",
): string {
  if (!(px > 0) || !Number.isFinite(px)) throw new RangeError(`Invalid price: ${px}`);
  const sigDecimals = PRICE_MAX_SIG_FIGS - 1 - Math.floor(Math.log10(px));
  const decimals = Math.max(0, Math.min(sigDecimals, PERP_MAX_PRICE_DECIMALS - szDecimals));
  const f = 10 ** decimals;
  // The epsilon absorbs binary floating-point noise like 1.15 * 100 = 114.99999999999999
  const scaled = px * f;
  const rounded =
    direction === "up"
      ? Math.ceil(scaled - 1e-9)
      : direction === "down"
        ? Math.floor(scaled + 1e-9)
        : Math.round(scaled);
  return plain(rounded / f, decimals);
}

/** Rounds a size down to the asset's `szDecimals` (never over-sizes an order). */
export function roundSize(sz: number, szDecimals: number): string {
  if (!(sz >= 0) || !Number.isFinite(sz)) throw new RangeError(`Invalid size: ${sz}`);
  const f = 10 ** szDecimals;
  return plain(Math.floor(sz * f + 1e-9) / f, szDecimals);
}
