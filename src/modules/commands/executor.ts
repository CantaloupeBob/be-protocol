import type { Address, Hex } from "viem";
import { COMMAND_INTERRUPTED_ERROR, MARGIN_BUFFER } from "../../constants.js";
import type { Logger } from "../../core/logger.js";
import type { Agent, Command } from "../../db/schema.js";
import {
  HlRejectedError,
  type AgentTrader,
  type AssetMeta,
  type HlInfo,
  type OrderOutcome,
  type OrderSpec,
  type TraderFactory,
} from "../../hl/ports.js";
import { agentPrivateKey } from "../agents/keystore.js";
import {
  buildClose,
  buildEntry,
  buildProtective,
  cloidFor,
  TradeError,
  validateTrade,
  type TradeSpec,
} from "../triggers/order-builder.js";
import type { AccountOwners } from "../triggers/executor.js";
import type { AgentRepo } from "../triggers/repo.js";
import {
  parseCommand,
  type CancelOrdersParams,
  type ClosePositionParams,
  type OpenPositionParams,
  type TransferParams,
} from "./params.js";

/** What a successful command writes to `commands.result`: a one-line `summary` plus type-specific details. */
export type CommandResult = { summary: string } & Record<string, unknown>;

/** A command that could not be (fully) carried out. `message` is shown to the user; `result` may carry details. */
export class CommandFailure extends TradeError {
  constructor(
    message: string,
    readonly result?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type Settlement =
  | { status: "done"; result: CommandResult }
  | { status: "failed"; error: string; result?: Record<string, unknown> };

export interface CommandExecutorDeps {
  agents: AgentRepo;
  info: HlInfo;
  traders: TraderFactory;
  owners: AccountOwners;
  /** Decrypts an agent's key. Overridable for tests. */
  keyOf?: (agent: Agent) => Hex;
}

interface Ctx {
  cmd: Command;
  account: Address;
  trader: AgentTrader;
  log: Logger;
}

type Placed = OrderOutcome | { kind: "lookup"; status: string; cause: string };

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const num = (s: string) => Number(s);

/**
 * Carries out one command on an Account with its agent. Throws `CommandFailure`
 * (user-facing message) when the command can't or didn't happen. It does not
 * touch the DB or the queue: `CommandWorker` owns claiming, serialising and settling.
 */
export class CommandExecutor {
  private readonly keyOf: (agent: Agent) => Hex;

  constructor(private readonly d: CommandExecutorDeps) {
    this.keyOf = d.keyOf ?? agentPrivateKey;
  }

  async execute(cmd: Command, log: Logger): Promise<CommandResult> {
    const parsed = parseCommand(cmd);
    if (!parsed.ok) throw new CommandFailure(parsed.error);
    const ctx = await this.preflight(cmd, log);
    const { type, params } = parsed.value;
    switch (type) {
      case "open_position":
        return this.openPosition(ctx, params);
      case "close_position":
        return this.closePosition(ctx, params);
      case "cancel_orders":
        return this.cancelOrders(ctx, params);
      case "transfer":
        return this.transfer(ctx, params);
    }
  }

  /** The same safety checks the trigger executor makes before it signs anything. */
  private async preflight(cmd: Command, log: Logger): Promise<Ctx> {
    const account = cmd.hlAccountAddress as Address;
    const agent = await this.d.agents.findActiveByAccount(account);
    if (!agent) throw new CommandFailure("The agent was deleted");
    if (agent.id !== cmd.agentId) throw new CommandFailure("The Account's agent changed since this command was created");
    if (!(await this.d.info.isAgentApproved(account, agent.agentAddress as Address))) {
      throw new CommandFailure("The agent is not approved on Hyperliquid for this Account (revoked or expired)");
    }
    const owner = await this.d.owners.ownerOf(account);
    if (owner?.toLowerCase() !== cmd.userAddress.toLowerCase()) {
      throw new CommandFailure("The Account is no longer owned by the user who created this command");
    }
    return { cmd, account, trader: this.d.traders.forAgent(this.keyOf(agent)), log };
  }

  private async metaOf(asset: string): Promise<AssetMeta> {
    const meta = await this.d.info.assetMeta(asset);
    if (!meta) throw new CommandFailure(`${asset} is not a tradable asset`);
    return meta;
  }

  private async midOf(asset: string): Promise<number> {
    const mid = await this.d.info.midPrice(asset);
    if (!(mid > 0)) throw new CommandFailure(`No current price for ${asset}`);
    return mid;
  }

  /**
   * Sends an order. If the request itself fails we can't tell whether the exchange saw it, so ask by
   * client order id (deterministic per command) before deciding it failed; never re-send.
   */
  private async place(ctx: Ctx, order: OrderSpec): Promise<Placed> {
    try {
      return await ctx.trader.placeOrder(order);
    } catch (err) {
      const status = await this.d.info.orderStatusByCloid(ctx.account, order.cloid).catch(() => undefined);
      if (status?.found) return { kind: "lookup", status: status.status, cause: message(err) };
      throw new CommandFailure(
        status
          ? `Request to Hyperliquid failed (${message(err)}); no order was placed`
          : `Request to Hyperliquid failed (${message(err)}) and the order state could not be confirmed; check the Account`,
      );
    }
  }

  // ── open_position ──────────────────────────────────────────────────────────────

  private async openPosition(ctx: Ctx, p: OpenPositionParams): Promise<CommandResult> {
    const { cmd, account, trader } = ctx;
    const spec: TradeSpec = {
      id: cmd.id,
      asset: p.asset,
      isLong: p.isLong,
      sizeUsdc: p.sizeUsdc,
      leverage: p.leverage,
      marginMode: p.marginMode,
      reduceOnly: false,
      maxSlippageBps: p.maxSlippageBps,
      takeProfitPct: p.takeProfitPct,
      stopLossPct: p.stopLossPct,
    };
    const meta = await this.metaOf(p.asset);
    validateTrade(spec, meta);

    const state = await this.d.info.perpState(account);
    const required = (num(p.sizeUsdc) / p.leverage) * MARGIN_BUFFER;
    if (state.withdrawable < required) {
      throw new CommandFailure(
        `Insufficient free margin: about ${required.toFixed(2)} USDC needed, ${state.withdrawable.toFixed(2)} available`,
      );
    }

    const mid = await this.midOf(p.asset);
    const entry = buildEntry(spec, meta, mid);
    buildProtective(spec, meta, mid, entry.size); // fail before entering if TP/SL can't be built

    try {
      await trader.updateLeverage({ asset: meta.index, isCross: p.marginMode === "cross", leverage: p.leverage });
    } catch (err) {
      throw new CommandFailure(`Could not set leverage: ${message(err)}`);
    }

    const side = p.isLong ? "long" : "short";
    const placed = await this.place(ctx, entry);
    if (placed.kind === "lookup") {
      const warning = `Entry order is ${placed.status} on Hyperliquid after a request error (${placed.cause}); take profit / stop loss were not placed`;
      return { summary: `Open ${side} ${p.asset}: ${warning}`, asset: p.asset, isLong: p.isLong, orderStatus: placed.status, protective: [], warnings: [warning] };
    }
    if (placed.kind === "rejected") throw new CommandFailure(`Order rejected: ${placed.message}`);
    if (placed.kind === "resting") {
      const warning = `Entry order is resting (oid ${placed.oid}); take profit / stop loss were not placed`;
      return { summary: `Open ${side} ${p.asset}: ${warning}`, asset: p.asset, isLong: p.isLong, oid: placed.oid, protective: [], warnings: [warning] };
    }

    ctx.log.info({ avgPx: placed.avgPx, size: placed.totalSz }, "entry filled");
    const warnings: string[] = [];
    const protective: { kind: "take_profit" | "stop_loss"; triggerPx: string; oid: number | null }[] = [];
    try {
      for (const { kind, order } of buildProtective(spec, meta, num(placed.avgPx), placed.totalSz)) {
        const triggerPx = order.type.kind === "trigger" ? order.type.triggerPx : order.price;
        try {
          const r = await trader.placeOrder(order);
          if (r.kind === "rejected") warnings.push(`${kind} not placed: ${r.message}`);
          else protective.push({ kind, triggerPx, oid: r.kind === "resting" && r.oid > 0 ? r.oid : null });
        } catch (err) {
          warnings.push(`${kind} not placed: ${message(err)}`);
        }
      }
    } catch (err) {
      warnings.push(`take profit / stop loss not placed: ${message(err)}`);
    }

    const partial = num(placed.totalSz) < num(entry.size);
    const summary = [
      `Opened ${side} ${placed.totalSz} ${p.asset} at ${placed.avgPx} (${p.leverage}x ${p.marginMode})`,
      partial ? `partially filled (${placed.totalSz} of ${entry.size} requested)` : null,
      protective.length ? `${protective.map((x) => (x.kind === "take_profit" ? "TP" : "SL") + ` ${x.triggerPx}`).join(", ")} placed` : null,
      warnings.length ? `warnings: ${warnings.join("; ")}` : null,
    ]
      .filter(Boolean)
      .join("; ");
    return {
      summary,
      asset: p.asset,
      isLong: p.isLong,
      leverage: p.leverage,
      marginMode: p.marginMode,
      size: placed.totalSz,
      avgPx: placed.avgPx,
      oid: placed.oid,
      protective,
      warnings,
    };
  }

  // ── close_position ─────────────────────────────────────────────────────────────

  private async closePosition(ctx: Ctx, p: ClosePositionParams): Promise<CommandResult> {
    const { cmd, account, trader } = ctx;
    const meta = await this.metaOf(p.asset);
    const state = await this.d.info.perpState(account);
    const position = state.positions.find((x) => x.coin === p.asset && x.szi !== 0);
    if (!position) throw new CommandFailure(`No open ${p.asset} position to close`);

    const mid = await this.midOf(p.asset);
    const order = buildClose({ id: cmd.id, maxSlippageBps: p.maxSlippageBps }, meta, position.szi, p.percent, mid);
    const side = position.szi > 0 ? "long" : "short";

    const placed = await this.place(ctx, order);
    if (placed.kind === "lookup") {
      const warning = `Close order is ${placed.status} on Hyperliquid after a request error (${placed.cause}); open orders were not cancelled`;
      return { summary: `Close ${side} ${p.asset}: ${warning}`, asset: p.asset, percent: p.percent, orderStatus: placed.status, positionClosed: false, cancelled: [], warnings: [warning] };
    }
    if (placed.kind === "rejected") throw new CommandFailure(`Order rejected: ${placed.message}`);
    if (placed.kind === "resting") {
      const warning = `Close order is resting (oid ${placed.oid}) instead of filling; open orders were not cancelled`;
      return { summary: `Close ${side} ${p.asset}: ${warning}`, asset: p.asset, percent: p.percent, oid: placed.oid, positionClosed: false, cancelled: [], warnings: [warning] };
    }

    const requested = num(order.size);
    const filled = num(placed.totalSz);
    const fullyFilled = filled >= requested - 1e-12;
    const positionClosed = p.percent >= 100 && fullyFilled;
    const warnings: string[] = [];
    let cancelled: { asset: string; oid: number }[] = [];
    let note: string | null = null;

    if (p.cancelOrders && p.percent >= 100) {
      if (positionClosed) {
        try {
          const r = await this.cancelOpen(ctx, p.asset);
          cancelled = r.cancelled;
          r.failed.forEach((f) => warnings.push(`order ${f.oid} not cancelled: ${f.message}`));
          if (cancelled.length) note = `cancelled ${cancelled.length} open order${cancelled.length === 1 ? "" : "s"}`;
        } catch (err) {
          warnings.push(`open orders were not cancelled: ${message(err)}`);
        }
      } else {
        note = `position was only partly closed, so open orders were kept`;
      }
    }

    const summary = [
      `${positionClosed ? "Closed" : "Reduced"} ${side} ${p.asset} position: ${order.isBuy ? "bought" : "sold"} ${placed.totalSz} at ${placed.avgPx}`,
      !fullyFilled ? `only ${placed.totalSz} of ${order.size} requested was filled` : null,
      note,
      warnings.length ? `warnings: ${warnings.join("; ")}` : null,
    ]
      .filter(Boolean)
      .join("; ");
    return {
      summary,
      asset: p.asset,
      percent: p.percent,
      requestedSize: order.size,
      size: placed.totalSz,
      avgPx: placed.avgPx,
      oid: placed.oid,
      positionClosed,
      cancelled,
      warnings,
    };
  }

  // ── cancel_orders ──────────────────────────────────────────────────────────────

  private async cancelOrders(ctx: Ctx, p: CancelOrdersParams): Promise<CommandResult> {
    const r = await this.cancelOpen(ctx, p.asset);
    const what = p.asset ?? "the Account";
    if (r.targets === 0) throw new CommandFailure(`No open orders to cancel for ${what}`);
    if (r.cancelled.length === 0) {
      throw new CommandFailure(`Could not cancel any order: ${r.failed[0]?.message ?? "unknown error"}`, { failed: r.failed });
    }
    const summary =
      `Cancelled ${r.cancelled.length} order${r.cancelled.length === 1 ? "" : "s"} for ${what}` +
      (r.failed.length ? `; ${r.failed.length} could not be cancelled (${r.failed[0]!.message})` : "");
    return { summary, asset: p.asset, cancelled: r.cancelled, failed: r.failed };
  }

  /**
   * Cancels the Account's resting orders (incl. TP/SL) for `asset`, or all perp assets if null.
   * Non-perp (spot) orders are never touched. `targets` is how many orders were found.
   */
  private async cancelOpen(ctx: Ctx, asset: string | null) {
    const open = await this.d.info.openOrders(ctx.account);
    const index = new Map<string, number>();
    for (const coin of new Set(open.map((o) => o.coin))) {
      if (asset !== null && coin !== asset) continue;
      const meta = await this.d.info.assetMeta(coin);
      if (meta) index.set(coin, meta.index);
    }
    const targets = open.filter((o) => index.has(o.coin));
    if (targets.length === 0) return { targets: 0, cancelled: [], failed: [] as { asset: string; oid: number; message: string }[] };

    const coinOf = new Map(targets.map((o) => [o.oid, o.coin]));
    const outcome = await ctx.trader.cancelOrders(targets.map((o) => ({ asset: index.get(o.coin)!, oid: o.oid })));
    return {
      targets: targets.length,
      cancelled: outcome.cancelled.map((oid) => ({ asset: coinOf.get(oid)!, oid })),
      failed: outcome.failed.map((f) => ({ asset: coinOf.get(f.oid)!, oid: f.oid, message: f.message })),
    };
  }

  // ── transfer ───────────────────────────────────────────────────────────────────

  private async transfer(ctx: Ctx, p: TransferParams): Promise<CommandResult> {
    const { account, trader } = ctx;
    const toPerp = p.direction === "spot_to_perp";
    const available = toPerp
      ? await this.d.info.spotUsdcAvailable(account)
      : (await this.d.info.perpState(account)).withdrawable;
    if (num(p.amountUsdc) - 1e-9 > available) {
      throw new CommandFailure(
        `Amount exceeds the available ${toPerp ? "spot" : "perp"} balance: ${p.amountUsdc} USDC requested, ${available.toFixed(6)} available`,
      );
    }
    const token = await this.d.info.usdcToken();
    // Not idempotent and has no client id: never retried or re-run after a restart.
    try {
      // `account` is both source and destination: funds can only move between the Account's own balances.
      if (toPerp) await trader.sendSpotToPerp({ account, token, amount: p.amountUsdc });
      else await trader.sendPerpToSpot({ account, token, amount: p.amountUsdc });
    } catch (err) {
      throw new CommandFailure(
        err instanceof HlRejectedError
          ? `Transfer rejected: ${message(err)}`
          : `Transfer request failed (${message(err)}); it may not have completed, check the Account's balances before retrying`,
      );
    }
    const from = toPerp ? "spot" : "perp";
    const to = toPerp ? "perp" : "spot";
    return {
      summary: `Moved ${p.amountUsdc} USDC from ${from} to ${to}`,
      direction: p.direction,
      amountUsdc: p.amountUsdc,
      account,
    };
  }

  // ── restart recovery ───────────────────────────────────────────────────────────

  /**
   * Decides what a command left `running` by a crash turned into. Orders carry deterministic client
   * order ids, so the exchange can say whether one exists; that is the only thing we ever act on.
   * Cancels and transfers have no such id and are never re-run, so they are failed as interrupted.
   */
  async recover(cmd: Command): Promise<Settlement> {
    const account = cmd.hlAccountAddress as Address;
    if (cmd.type === "open_position" || cmd.type === "close_position") {
      const opening = cmd.type === "open_position";
      const status = await this.d.info
        .orderStatusByCloid(account, cloidFor(cmd.id, opening ? "entry" : "close"))
        .catch(() => undefined);
      if (status?.found) {
        const warning = opening
          ? "take profit / stop loss may be missing"
          : "open orders were not cancelled";
        return {
          status: "done",
          result: {
            summary: `Interrupted by a restart; the ${opening ? "entry" : "close"} order is ${status.status} on Hyperliquid; ${warning}. Check the Account`,
            recovered: true,
            orderStatus: status.status,
            warnings: [warning],
          },
        };
      }
      if (status) return { status: "failed", error: "Interrupted by a restart; no order was found on Hyperliquid" };
    }
    return { status: "failed", error: COMMAND_INTERRUPTED_ERROR };
  }
}
