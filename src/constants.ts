/** Static, non-secret values. Env-driven settings live in config.ts. */

/** A price feed that has been silent this long is stale: no triggers fire on it. */
export const FEED_STALE_MS = 5_000;
export const FEED_WATCHDOG_INTERVAL_MS = 1_000;
export const FEED_RESUBSCRIBE_BACKOFF_MS = 2_000;

// Trigger store
export const TRIGGER_RECONCILE_INTERVAL_MS = 30_000;
export const TRIGGER_EXPIRY_INTERVAL_MS = 1_000;
/** `executing` rows older than this at boot were interrupted by a crash. */
export const STALE_EXECUTING_MS = 60_000;
export const TRIGGERS_NOTIFY_CHANNEL = "triggers_changed";

// Orders
/** Hyperliquid rejects non-reduce-only orders below this notional (USD). */
export const MIN_ORDER_NOTIONAL_USD = 10;
/** Perp prices: at most 5 significant figures and at most this minus szDecimals decimals. */
export const PERP_MAX_PRICE_DECIMALS = 6;
export const PRICE_MAX_SIG_FIGS = 5;
/** Safety buffer on the margin check so a fill's fees/slippage don't fail the order. */
export const MARGIN_BUFFER = 1.02;
export const HL_META_TTL_MS = 60_000;
export const FAILURE_REASON_MAX_CHARS = 500;

// Funding
export const FUNDING_POLL_INTERVAL_MS = 10_000;
export const FUNDING_MAX_ATTEMPTS = 10;
/**
 * Bridged margin lands in Core spot a little after the EVM transaction. Until an
 * intent is this old, wait for the full amount; after it, sweep what is there
 * (Core takes a fee when it activates a new account, so less can be normal).
 */
export const FUNDING_LANDING_WAIT_MS = 60_000;
/** A pending intent with nothing in Core spot to move for this long is given up on. */
export const FUNDING_GIVE_UP_MS = 60 * 60_000;
/** Default `eth_getLogs` block range per request; override with EVM_LOG_CHUNK_BLOCKS (e.g. 10 on Alchemy's free tier). */
export const EVM_LOG_CHUNK_BLOCKS = 500;
export const EVM_POLL_INTERVAL_MS = 3_000;
export const ACCOUNT_EVENTS_CURSOR = "account_events";

// Commands (user-initiated actions the API writes to `commands`)
export const COMMANDS_NOTIFY_CHANNEL = "commands_created";
/** Safety net for a missed NOTIFY (dropped connection, API inserted while we were down). */
export const COMMANDS_POLL_INTERVAL_MS = 2_000;
/**
 * A command is something the user wants *now*. One that waited longer than this
 * (backend was down, or stuck behind other work) is failed, not executed late.
 */
export const COMMAND_MAX_PENDING_MS = 5 * 60_000;
export const COMMAND_INTERRUPTED_ERROR = "Interrupted by a restart; check the Account";

// Leader election
export const LEADER_LOCK_KEY = 7_315_421_907;
export const LEADER_RETRY_MS = 5_000;

/** Must match the funder hard-coded in `Account.borrow` (testnet workaround for broken EVM -> Core bridging). */
export const FUNDER_ADDRESS = "0xadDC5336169ef173709b47A604c144bE0b4fD539";
