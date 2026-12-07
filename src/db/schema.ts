import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  doublePrecision,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/*
 * Contract with the execution backend:
 *   - hl_account_address: the protocol Account contract. This is the Hyperliquid
 *     account: balances, positions and orders live under it, the agent is
 *     approved for it, and the backend trades on its behalf. user_address is
 *     only the Account's owner (the EOA that signs API requests).
 *   - agents: keys are envelope-encrypted (see src/lib/crypto.ts).
 *   - triggers: pick up status = 'active' rows and own the transitions to
 *     executing / executed / failed. The API only creates, edits (while
 *     active) and cancels. Addresses are checksummed; prices and sizes are
 *     exact decimal strings.
 */

export const agentStatus = pgEnum("agent_status", [
  "active",
  "revoked", // key material destroyed
]);

export const triggerStatus = pgEnum("trigger_status", [
  "active",
  "executing",
  "executed",
  "failed",
  "cancelled",
  "expired",
]);

export const conditionType = pgEnum("trigger_condition_type", [
  "price", // fire when mark price crosses `triggerPrice`
  "price_move", // fire when price moves `moveBps` within `moveWindowMs`
]);

export const priceDirection = pgEnum("price_direction", ["above", "below"]);
export const moveDirection = pgEnum("move_direction", ["up", "down"]);
export const marginMode = pgEnum("margin_mode", ["cross", "isolated"]);

export const nonces = pgTable(
  "nonces",
  {
    nonce: text("nonce").primaryKey(),
    userAddress: text("user_address").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [index("nonces_user_idx").on(t.userAddress)],
);

export const agents = pgTable(
  "agents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userAddress: text("user_address").notNull(),
    // The Account the agent is approved for on Hyperliquid.
    hlAccountAddress: text("hl_account_address").notNull(),
    agentAddress: text("agent_address").notNull().unique(),
    // Name the client registers with Hyperliquid's approveAgent action.
    name: text("name").notNull(),
    status: agentStatus("status").notNull().default("active"),

    // Envelope-encrypted private key (base64). Nulled once revoked.
    encryptedPrivateKey: text("encrypted_private_key"),
    privateKeyNonce: text("private_key_nonce"),
    encryptedDek: text("encrypted_dek"),
    dekNonce: text("dek_nonce"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("agents_user_idx").on(t.userAddress),
    // One live agent per Account.
    uniqueIndex("agents_one_live_per_account")
      .on(t.hlAccountAddress)
      .where(sql`${t.status} = 'active'`),
    check(
      "agents_key_present_unless_revoked",
      sql`${t.status} = 'revoked' or (${t.encryptedPrivateKey} is not null and ${t.privateKeyNonce} is not null and ${t.encryptedDek} is not null and ${t.dekNonce} is not null)`,
    ),
  ],
);

export const triggers = pgTable(
  "triggers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userAddress: text("user_address").notNull(),
    // The Account the trade executes on; always the same Account as the agent's.
    hlAccountAddress: text("hl_account_address").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    status: triggerStatus("status").notNull().default("active"),

    // ── Trade parameters ──
    asset: text("asset").notNull(), // Hyperliquid coin name, e.g. "BTC"
    isLong: boolean("is_long").notNull(),
    // Notional position size in USDC (not margin): margin required = sizeUsdc / leverage.
    sizeUsdc: numeric("size_usdc", { precision: 30, scale: 6 }),
    // Position size in whole base-asset units (e.g. BTC); exactly one of sizeUsdc/sizeBase is set.
    sizeBase: numeric("size_base", { precision: 30, scale: 10 }),
    leverage: integer("leverage").notNull(),
    marginMode: marginMode("margin_mode").notNull().default("cross"),
    reduceOnly: boolean("reduce_only").notNull().default(false),
    maxSlippageBps: integer("max_slippage_bps").notNull(),
    takeProfitPct: doublePrecision("take_profit_pct"),
    stopLossPct: doublePrecision("stop_loss_pct"),

    // ── Trigger condition (flat columns so the watcher can query them) ──
    conditionType: conditionType("condition_type").notNull(),
    // conditionType = 'price'
    triggerPrice: numeric("trigger_price", { precision: 38, scale: 12 }),
    priceDirection: priceDirection("price_direction"),
    // conditionType = 'price_move'
    moveBps: integer("move_bps"),
    moveWindowMs: integer("move_window_ms"),
    moveDirection: moveDirection("move_direction"),

    expiresAt: timestamp("expires_at", { withTimezone: true }),

    // Bumped on every API update so the backend can detect stale reads.
    version: integer("version").notNull().default(1),

    // ── Written by the execution backend ──
    triggeredAt: timestamp("triggered_at", { withTimezone: true }),
    executedAt: timestamp("executed_at", { withTimezone: true }),
    failureReason: text("failure_reason"),

    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
  },
  (t) => [
    index("triggers_user_idx").on(t.userAddress, t.status),
    index("triggers_account_idx").on(t.hlAccountAddress, t.status),
    index("triggers_watch_idx").on(t.status, t.asset),
    check(
      "triggers_condition_fields",
      sql`(${t.conditionType} = 'price' and ${t.triggerPrice} is not null and ${t.priceDirection} is not null and ${t.moveBps} is null and ${t.moveWindowMs} is null and ${t.moveDirection} is null)
       or (${t.conditionType} = 'price_move' and ${t.moveBps} is not null and ${t.moveWindowMs} is not null and ${t.moveDirection} is not null and ${t.triggerPrice} is null and ${t.priceDirection} is null)`,
    ),
  ],
);

export type Agent = typeof agents.$inferSelect;
export type Trigger = typeof triggers.$inferSelect;
export type NewTrigger = typeof triggers.$inferInsert;

/*
 * Tables below are written only by the execution backend (be-protocol); the API never touches them.
 */

export const executionKind = pgEnum("execution_kind", [
  "leverage",
  "entry",
  "take_profit",
  "stop_loss",
]);

/** Audit trail: every request the backend signs for a trigger, with the exchange's answer. */
export const triggerExecutions = pgTable(
  "trigger_executions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    triggerId: uuid("trigger_id")
      .notNull()
      .references(() => triggers.id),
    kind: executionKind("kind").notNull(),
    cloid: text("cloid"),
    request: jsonb("request").notNull(),
    response: jsonb("response"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("trigger_executions_trigger_idx").on(t.triggerId)],
);

export const fundingSource = pgEnum("funding_source", ["borrow", "deposit"]);
export const fundingStatus = pgEnum("funding_status", [
  "pending", // margin is (or will be) in Core spot and still has to move to perp
  "swept",
  "skipped", // nothing left in spot to move (e.g. the user already moved it)
  "failed",
]);

/**
 * Margin that `Account.borrow` / `depositHlCoreMargin(toPerp=false)` left in Core
 * spot. The sweeper moves exactly this (never more), so it can't fight a user
 * who is deliberately moving funds back out. One row per emitted event.
 */
export const fundingIntents = pgTable(
  "funding_intents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    hlAccountAddress: text("hl_account_address").notNull(),
    source: fundingSource("source").notNull(),
    amountUsdc: numeric("amount_usdc", { precision: 30, scale: 6 }).notNull(),
    txHash: text("tx_hash").notNull(),
    logIndex: integer("log_index").notNull(),
    status: fundingStatus("status").notNull().default("pending"),
    sweptUsdc: numeric("swept_usdc", { precision: 30, scale: 6 }),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("funding_intents_event_idx").on(t.txHash, t.logIndex),
    index("funding_intents_pending_idx").on(t.status, t.hlAccountAddress),
  ],
);

/** Last HyperEVM block fully processed per log watcher. */
export const chainCursors = pgTable("chain_cursors", {
  name: text("name").primaryKey(),
  lastBlock: bigint("last_block", { mode: "number" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type FundingIntent = typeof fundingIntents.$inferSelect;

/** Test-token faucet: one row per drip, used for the per-address cooldown. Written only by the API. */
export const faucetDrips = pgTable(
  "faucet_drips",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userAddress: text("user_address").notNull(),
    amount: numeric("amount", { precision: 30, scale: 8 }).notNull(),
    txHash: text("tx_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("faucet_drips_user_idx").on(t.userAddress, t.createdAt)],
);

/*
 * Commands: things a user asks the agent to do *right now* (open or close a position, cancel orders, move funds
 * between Core spot and perp). The API validates and inserts a `pending` row; be-protocol claims it
 * (pending -> running), signs with the Account's agent, and writes `result` / `error` and the final status.
 * The API never touches a command after creating it. Triggers are the same idea with a price condition attached.
 */
export const commandType = pgEnum("command_type", [
  "open_position",
  "close_position",
  "cancel_orders",
  "transfer",
]);

export const commandStatus = pgEnum("command_status", ["pending", "running", "done", "failed"]);

export const commands = pgTable(
  "commands",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userAddress: text("user_address").notNull(),
    // The protocol Account the command executes on (the Hyperliquid user).
    hlAccountAddress: text("hl_account_address").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    type: commandType("type").notNull(),
    // Validated by the API (see modules/commands/commands.schemas.ts); decimal values are exact strings.
    params: jsonb("params").notNull(),
    status: commandStatus("status").notNull().default("pending"),
    // Written by the backend: what happened (fills, cancelled order ids, ...). Human readable `error` on failure.
    result: jsonb("result"),
    error: text("error"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("commands_status_idx").on(t.status, t.createdAt),
    index("commands_user_idx").on(t.userAddress, t.createdAt),
    index("commands_account_idx").on(t.hlAccountAddress, t.status),
  ],
);

export type Command = typeof commands.$inferSelect;
export type NewCommand = typeof commands.$inferInsert;
