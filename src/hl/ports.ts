import type { Address, Hex } from "viem";

/**
 * The backend's view of Hyperliquid. Everything above this layer depends on
 * these interfaces, not the SDK, so it can be tested with fakes.
 */

export interface AssetMeta {
  name: string;
  /** Position in the exchange's perp universe; what orders and leverage updates are keyed by. */
  index: number;
  szDecimals: number;
  maxLeverage: number;
  isDelisted: boolean;
}

export interface PerpPosition {
  coin: string;
  /** Signed size: positive long, negative short. */
  szi: number;
  leverage: { type: "cross" | "isolated"; value: number };
}

export interface PerpState {
  accountValue: number;
  /** USDC that could be withdrawn or used as margin for a new position. */
  withdrawable: number;
  positions: PerpPosition[];
}

export type CloidStatus = { found: false } | { found: true; status: string };

export interface OpenOrder {
  coin: string;
  oid: number;
}

/** The exchange answered a request and refused it (as opposed to a transport failure, where the outcome is unknown). */
export class HlRejectedError extends Error {}

export interface HlInfo {
  assetMeta(name: string): Promise<AssetMeta | undefined>;
  perpState(account: Address): Promise<PerpState>;
  /** Core spot USDC not held by open orders. 0 if the Core account doesn't exist yet. */
  spotUsdcAvailable(account: Address): Promise<number>;
  /** `"USDC:0x…"`, the token identifier transfers use. */
  usdcToken(): Promise<string>;
  /** Whether `agent` is currently an approved, unexpired agent of `account`. */
  isAgentApproved(account: Address, agent: Address): Promise<boolean>;
  orderStatusByCloid(account: Address, cloid: Hex): Promise<CloidStatus>;
  /** Current mid price of a perp (`allMids`). Throws if the asset has no mid. */
  midPrice(asset: string): Promise<number>;
  /**
   * The Account's resting orders, **including** untriggered trigger orders (TP/SL). Uses `frontendOpenOrders`,
   * which is documented to return trigger orders with their trigger info; the plain `openOrders` is documented
   * as basic resting orders only, so it is not relied on for TP/SL. Spot orders are included by the exchange
   * too (their coin is `@<n>` or `BASE/QUOTE`); callers filter to perps by asset metadata.
   */
  openOrders(account: Address): Promise<OpenOrder[]>;
}

export type OrderType =
  | { kind: "ioc" }
  | { kind: "trigger"; triggerPx: string; tpsl: "tp" | "sl" };

export interface OrderSpec {
  asset: number;
  isBuy: boolean;
  /** Limit price (for IOC orders) or the worst acceptable price (for trigger-market orders). */
  price: string;
  size: string;
  reduceOnly: boolean;
  type: OrderType;
  cloid: Hex;
}

export type OrderOutcome =
  | { kind: "filled"; totalSz: string; avgPx: string; oid: number }
  | { kind: "resting"; oid: number }
  /** The exchange answered and refused (e.g. no liquidity, insufficient margin). */
  | { kind: "rejected"; message: string };

export interface CancelOutcome {
  cancelled: number[];
  failed: { oid: number; message: string }[];
}

/** Signs and sends actions with one agent key, on behalf of an Account. */
export interface AgentTrader {
  updateLeverage(p: { asset: number; isCross: boolean; leverage: number }): Promise<void>;
  /** Transport failures throw; an answer from the exchange never does. */
  placeOrder(order: OrderSpec): Promise<OrderOutcome>;
  /**
   * Moves USDC from the Account's Core spot to its perp account. `account` is
   * both source and destination, so the agent can never send funds elsewhere.
   */
  sendSpotToPerp(p: { account: Address; token: string; amount: string }): Promise<void>;
  /** The reverse of `sendSpotToPerp`; `account` is again both source and destination. */
  sendPerpToSpot(p: { account: Address; token: string; amount: string }): Promise<void>;
  /**
   * Cancels resting orders (including TP/SL trigger orders) by exchange order id. Per-order refusals (e.g. already
   * filled) are reported in `failed`; transport failures throw.
   */
  cancelOrders(orders: { asset: number; oid: number }[]): Promise<CancelOutcome>;
}

/**
 * Testnet workaround: EVM -> Core bridging is broken there, so a funder EOA that already holds USDC on Core perp
 * pays borrowers' margin out on Core instead.
 */
export interface FunderTrader {
  /** Moves USDC from the funder's perp balance to `destination`'s perp balance. */
  sendPerpUsdc(p: { destination: Address; token: string; amount: string }): Promise<void>;
}

export interface TraderFactory {
  forAgent(privateKey: Hex): AgentTrader;
  forFunder(privateKey: Hex): FunderTrader;
}
