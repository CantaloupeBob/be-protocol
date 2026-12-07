import type { Address, Hex } from "viem";
import type { EventBus } from "../../core/event-bus.js";
import { AccountQueue } from "../../core/account-queue.js";
import type { Logger } from "../../core/logger.js";
import { FAILURE_REASON_MAX_CHARS, MARGIN_BUFFER } from "../../constants.js";
import type { Agent, Trigger } from "../../db/schema.js";
import type { AgentTrader, HlInfo, OrderOutcome, OrderSpec, TraderFactory } from "../../hl/ports.js";
import { agentPrivateKey } from "../agents/keystore.js";
import { buildEntry, buildProtective, cloidFor, notionalOf, TradeError, validateTrade } from "./order-builder.js";
import type { AgentRepo, ExecutionLog, TriggerRepo } from "./repo.js";

export interface AccountOwners {
  ownerOf(account: Address): Promise<Address | null>;
}

export interface ExecutorDeps {
  bus: EventBus;
  log: Logger;
  triggers: TriggerRepo;
  executions: ExecutionLog;
  agents: AgentRepo;
  info: HlInfo;
  traders: TraderFactory;
  owners: AccountOwners;
  /** Per-Account serialisation. Pass one shared instance so other signers (commands) queue behind/ahead of triggers. */
  queue?: AccountQueue;
  /** Decrypts an agent's key. Overridable for tests. */
  keyOf?: (agent: Agent) => Hex;
}

type Kind = "leverage" | "entry" | "take_profit" | "stop_loss";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const clip = (s: string) => (s.length > FAILURE_REASON_MAX_CHARS ? `${s.slice(0, FAILURE_REASON_MAX_CHARS - 1)}…` : s);

/**
 * Turns `trigger.fired` into orders on the Account, signed with its agent.
 *
 * The DB claim is what makes execution exactly-once: only one process wins
 * `active -> executing` for a given trigger version. Executions are then
 * serialised per Account so leverage updates and orders never interleave.
 * Every request and answer is written to `trigger_executions`.
 */
export class OrderExecutor {
  private readonly queue: AccountQueue;
  private inflight = new Set<Promise<void>>();
  private readonly keyOf: (agent: Agent) => Hex;

  constructor(private readonly d: ExecutorDeps) {
    this.keyOf = d.keyOf ?? agentPrivateKey;
    this.queue = d.queue ?? new AccountQueue();
    d.bus.on("trigger.fired", (e) => {
      // Tracked so shutdown (and tests) can wait for claims that are still in flight.
      const p = this.onFired(e);
      this.inflight.add(p);
      void p.finally(() => this.inflight.delete(p)).catch(() => {});
      return p;
    });
  }

  /** Resolves once every claim and queued execution so far has finished. */
  async idle(): Promise<void> {
    do {
      while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
      await this.queue.idle();
    } while (this.inflight.size > 0 || this.queue.busy);
  }

  private async onFired(e: { id: string; version: number; px: number }): Promise<void> {
    const claimed = await this.d.triggers.claim(e.id, e.version);
    if (!claimed) {
      this.d.log.info({ triggerId: e.id }, "trigger changed or was cancelled before it could run; skipped");
      return;
    }
    void this.queue
      .run(claimed.hlAccountAddress, () => this.run(claimed, e.px))
      .catch((err) => this.d.log.error({ err, triggerId: claimed.id }, "could not settle trigger"));
  }

  private async run(t: Trigger, px: number): Promise<void> {
    const log = this.d.log.child({ triggerId: t.id, account: t.hlAccountAddress, asset: t.asset });
    try {
      const warning = await this.execute(t, px, log);
      await this.d.triggers.settle(t.id, "executed", warning ? clip(warning) : undefined);
      log.info({ warning }, "trigger executed");
      this.d.bus.emit("trigger.settled", { id: t.id, status: "executed", reason: warning });
    } catch (err) {
      const reason = clip(err instanceof TradeError ? err.message : `Unexpected error: ${message(err)}`);
      if (!(err instanceof TradeError)) log.error({ err }, "trigger execution crashed");
      else log.warn({ reason }, "trigger failed");
      await this.d.triggers.settle(t.id, "failed", reason);
      this.d.bus.emit("trigger.settled", { id: t.id, status: "failed", reason });
    }
  }

  /** Returns a warning when the entry worked but something around it didn't. Throws TradeError to fail. */
  private async execute(t: Trigger, px: number, log: Logger): Promise<string | undefined> {
    const account = t.hlAccountAddress as Address;

    const agent = await this.d.agents.findActiveById(t.agentId);
    if (!agent) throw new TradeError("The agent was deleted");
    if (!(await this.d.info.isAgentApproved(account, agent.agentAddress as Address))) {
      throw new TradeError("The agent is not approved on Hyperliquid for this Account (revoked or expired)");
    }
    if ((await this.d.owners.ownerOf(account)) !== t.userAddress) {
      throw new TradeError("The Account is no longer owned by the user who created this trigger");
    }

    const meta = await this.d.info.assetMeta(t.asset);
    if (!meta) throw new TradeError(`${t.asset} is not a tradable asset`);
    validateTrade(t, meta);

    const state = await this.d.info.perpState(account);
    if (t.reduceOnly) {
      const position = state.positions.find((p) => p.coin === t.asset);
      const reduces = position !== undefined && (t.isLong ? position.szi < 0 : position.szi > 0);
      if (!reduces) {
        throw new TradeError(`No open ${t.isLong ? "short" : "long"} ${t.asset} position to reduce`);
      }
    } else {
      const required = (notionalOf(t, px) / t.leverage) * MARGIN_BUFFER;
      if (state.withdrawable < required) {
        throw new TradeError(
          `Insufficient free margin: about ${required.toFixed(2)} USDC needed, ${state.withdrawable.toFixed(2)} available`,
        );
      }
    }

    const entry = buildEntry(t, meta, px);
    buildProtective(t, meta, px, entry.size); // fail before entering if TP/SL can't be built

    const trader = this.d.traders.forAgent(this.keyOf(agent));

    if (!t.reduceOnly) {
      const request = { asset: meta.index, isCross: t.marginMode === "cross", leverage: t.leverage };
      try {
        await trader.updateLeverage(request);
        await this.d.executions.record({ triggerId: t.id, kind: "leverage", request });
      } catch (err) {
        await this.d.executions.record({ triggerId: t.id, kind: "leverage", request, error: message(err) });
        throw new TradeError(`Could not set leverage: ${message(err)}`);
      }
    }

    const outcome = await this.sendEntry(t, entry, trader, account);
    if (typeof outcome === "string") return outcome; // outcome unknown but an order exists: warning only
    if (outcome.kind === "rejected") throw new TradeError(`Order rejected: ${outcome.message}`);
    if (outcome.kind === "resting") {
      return `Entry order is resting (oid ${outcome.oid}); take profit / stop loss were not placed`;
    }

    log.info({ avgPx: outcome.avgPx, size: outcome.totalSz }, "entry filled");
    const warnings: string[] = [];
    for (const { kind, order } of buildProtective(t, meta, Number(outcome.avgPx), outcome.totalSz)) {
      try {
        const result = await trader.placeOrder(order);
        await this.d.executions.record({ triggerId: t.id, kind, cloid: order.cloid, request: order, response: result });
        if (result.kind === "rejected") warnings.push(`${kind} not placed: ${result.message}`);
      } catch (err) {
        await this.d.executions.record({ triggerId: t.id, kind, cloid: order.cloid, request: order, error: message(err) });
        warnings.push(`${kind} not placed: ${message(err)}`);
      }
    }
    return warnings.length ? `Entry filled, but ${warnings.join("; ")}` : undefined;
  }

  /**
   * Sends the entry. If the request itself fails we can't tell whether the
   * exchange saw it, so ask by client order id (deterministic per trigger)
   * before deciding it failed.
   */
  private async sendEntry(
    t: Trigger,
    entry: OrderSpec,
    trader: AgentTrader,
    account: Address,
  ): Promise<OrderOutcome | string> {
    try {
      const outcome = await trader.placeOrder(entry);
      await this.d.executions.record({ triggerId: t.id, kind: "entry", cloid: entry.cloid, request: entry, response: outcome });
      return outcome;
    } catch (err) {
      await this.d.executions.record({ triggerId: t.id, kind: "entry", cloid: entry.cloid, request: entry, error: message(err) });
      const status = await this.d.info.orderStatusByCloid(account, entry.cloid).catch(() => undefined);
      if (status?.found) {
        return `Entry order is ${status.status} on Hyperliquid after a request error (${message(err)}); take profit / stop loss were not placed`;
      }
      throw new TradeError(
        status
          ? `Request to Hyperliquid failed (${message(err)}); no order was placed`
          : `Request to Hyperliquid failed (${message(err)}) and the order state could not be confirmed; check the Account`,
      );
    }
  }

  /**
   * Run once at startup: triggers left `executing` by a crash. The entry's
   * client order id is deterministic, so the exchange can tell us whether it
   * was ever placed.
   */
  async recoverInterrupted(before: Date): Promise<number> {
    const stuck = await this.d.triggers.staleExecuting(before);
    for (const t of stuck) {
      const account = t.hlAccountAddress as Address;
      const status = await this.d.info.orderStatusByCloid(account, cloidFor(t.id, "entry")).catch(() => undefined);
      if (status?.found) {
        await this.d.triggers.settle(
          t.id,
          "executed",
          clip(`Interrupted by a restart; the entry order is ${status.status} on Hyperliquid. Take profit / stop loss may be missing`),
        );
      } else {
        await this.d.triggers.settle(
          t.id,
          "failed",
          status ? "Interrupted by a restart before an order was placed" : "Interrupted by a restart; the order state could not be confirmed",
        );
      }
      this.d.log.warn({ triggerId: t.id, orderFound: status?.found }, "recovered interrupted trigger");
    }
    return stuck.length;
  }
}
