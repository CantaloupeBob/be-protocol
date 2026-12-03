import { z } from "zod";
import type { Command } from "../../db/schema.js";

/**
 * `commands.params` per command type. The API already validated these; the backend
 * re-checks because it is the one moving money, and fails a malformed command
 * with a clear error instead of acting on it.
 */

const Asset = z.string().min(1).max(32);
const PositiveDecimal = z
  .string()
  .regex(/^\d+(\.\d+)?$/, "must be a positive decimal string")
  .refine((v) => Number(v) > 0, "must be greater than 0");
// Above 100% a sell's limit price would be <= 0.
const SlippageBps = z.number().int().min(0).max(9_999);
const Pct = z.number().positive().finite();

export const OpenPositionParams = z.object({
  asset: Asset,
  isLong: z.boolean(),
  /** Notional USDC; margin = size / leverage. */
  sizeUsdc: PositiveDecimal,
  leverage: z.number().int().min(1),
  marginMode: z.enum(["cross", "isolated"]),
  maxSlippageBps: SlippageBps,
  takeProfitPct: Pct.nullable().default(null),
  stopLossPct: Pct.nullable().default(null),
});

export const ClosePositionParams = z.object({
  asset: Asset,
  percent: z.number().gt(0).max(100),
  maxSlippageBps: SlippageBps,
  cancelOrders: z.boolean(),
});

export const CancelOrdersParams = z.object({
  /** null = every asset. */
  asset: Asset.nullable().default(null),
});

/**
 * Strict on purpose: the destination of a transfer is always the Account, so a
 * `destination` (or anything else unexpected) is a malformed command, not something to ignore.
 */
export const TransferParams = z.strictObject({
  direction: z.enum(["spot_to_perp", "perp_to_spot"]),
  amountUsdc: PositiveDecimal,
});

export type OpenPositionParams = z.infer<typeof OpenPositionParams>;
export type ClosePositionParams = z.infer<typeof ClosePositionParams>;
export type CancelOrdersParams = z.infer<typeof CancelOrdersParams>;
export type TransferParams = z.infer<typeof TransferParams>;

export type ParsedCommand =
  | { type: "open_position"; params: OpenPositionParams }
  | { type: "close_position"; params: ClosePositionParams }
  | { type: "cancel_orders"; params: CancelOrdersParams }
  | { type: "transfer"; params: TransferParams };

const schemas = {
  open_position: OpenPositionParams,
  close_position: ClosePositionParams,
  cancel_orders: CancelOrdersParams,
  transfer: TransferParams,
} as const;

/** Parses a command's params for its type; `error` is a short user-facing message. */
export function parseCommand(c: Pick<Command, "type" | "params">): { ok: true; value: ParsedCommand } | { ok: false; error: string } {
  const parsed = schemas[c.type].safeParse(c.params);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 3)
      .map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message))
      .join("; ");
    return { ok: false, error: `Invalid command parameters (${detail})` };
  }
  return { ok: true, value: { type: c.type, params: parsed.data } as ParsedCommand };
}
