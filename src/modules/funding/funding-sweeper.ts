import type { Address } from "viem";
import type { EventBus } from "../../core/event-bus.js";
import type { Logger } from "../../core/logger.js";
import {
  FUNDING_GIVE_UP_MS,
  FUNDING_LANDING_WAIT_MS,
  FUNDING_MAX_ATTEMPTS,
  FUNDING_POLL_INTERVAL_MS,
} from "../../constants.js";
import type { Agent, FundingIntent } from "../../db/schema.js";
import type { HlInfo, TraderFactory } from "../../hl/ports.js";
import { agentPrivateKey } from "../agents/keystore.js";
import type { AgentRepo } from "../triggers/repo.js";
import type { FundingSource, FundingStore } from "./funding-store.js";

export interface SweeperDeps {
  bus: EventBus;
  log: Logger;
  store: FundingStore;
  agents: Pick<AgentRepo, "findActiveByAccount">;
  info: HlInfo;
  traders: TraderFactory;
  keyOf?: (agent: Agent) => `0x${string}`;
  now?: () => number;
  /** Only handle intents from these sources (the funder forwarder owns the rest). */
  sources?: FundingSource[];
}

/** USDC has 6 decimals; floor so we never try to move more than is there. */
export function formatUsdc(n: number): string {
  const floored = Math.floor(n * 1e6 + 1e-6) / 1e6;
  return floored.toFixed(6).replace(/\.?0+$/, "");
}

/**
 * Moves margin that a borrow (or `depositHlCoreMargin(toPerp=false)`) left in
 * Core spot over to the Account's perp balance, once the Account's agent is
 * approved. The agent signs the transfer; its destination is always the
 * Account itself.
 *
 * It only ever moves what a funding intent records (capped at what is in
 * spot), never "whatever is in spot". So it can't fight a user who is
 * deliberately moving funds back out of Core.
 */
export class FundingSweeper {
  private timer?: ReturnType<typeof setInterval>;
  private busy = new Set<string>();
  private readonly keyOf: (agent: Agent) => `0x${string}`;
  private readonly now: () => number;

  constructor(private readonly d: SweeperDeps) {
    this.keyOf = d.keyOf ?? agentPrivateKey;
    this.now = d.now ?? Date.now;
    d.bus.on("funding.changed", ({ hlAccount }) => this.sweepAccount(hlAccount));
  }

  start(): void {
    this.timer = setInterval(
      () => void this.sweepAll().catch((err) => this.d.log.error({ err }, "funding sweep failed")),
      FUNDING_POLL_INTERVAL_MS,
    );
    void this.sweepAll().catch((err) => this.d.log.error({ err }, "funding sweep failed"));
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async sweepAll(): Promise<void> {
    for (const account of await this.d.store.pendingAccounts(this.d.sources)) await this.sweepAccount(account);
  }

  async sweepAccount(account: string): Promise<void> {
    if (this.busy.has(account)) return;
    this.busy.add(account);
    try {
      await this.sweep(account as Address);
    } catch (err) {
      this.d.log.error({ err, account }, "funding sweep failed for account");
    } finally {
      this.busy.delete(account);
    }
  }

  private async sweep(account: Address): Promise<void> {
    const intents = await this.d.store.pendingFor(account, this.d.sources);
    if (intents.length === 0) return;
    const log = this.d.log.child({ account });

    // Without an approved agent there is nothing to sign with; the funds are safe in spot meanwhile.
    const agent = await this.d.agents.findActiveByAccount(account);
    if (!agent) return log.debug("waiting for an agent");
    if (!(await this.d.info.isAgentApproved(account, agent.agentAddress as Address))) {
      return log.debug("waiting for the agent to be approved on Hyperliquid");
    }

    let available = await this.d.info.spotUsdcAvailable(account);
    const token = await this.d.info.usdcToken();
    const trader = this.d.traders.forAgent(this.keyOf(agent));

    for (const intent of intents) {
      const age = this.now() - intent.createdAt.getTime();
      const want = Number(intent.amountUsdc);

      if (available < want && age < FUNDING_LANDING_WAIT_MS) return; // still landing
      if (available < 0.000001) {
        if (age >= FUNDING_GIVE_UP_MS) await this.skip(intent, "Nothing left in Core spot to move");
        continue;
      }

      const amount = formatUsdc(Math.min(want, available));
      try {
        await trader.sendSpotToPerp({ account, token, amount });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn({ err, intent: intent.id }, "spot to perp transfer failed");
        await this.d.store.recordFailure(intent.id, message, FUNDING_MAX_ATTEMPTS);
        return; // retry next round; don't move later intents ahead of this one
      }
      await this.d.store.markSwept(intent.id, amount);
      available -= Number(amount);
      log.info({ usdc: amount, intent: intent.id }, "moved margin from Core spot to perp");
    }
  }

  private async skip(intent: FundingIntent, reason: string) {
    await this.d.store.markSkipped(intent.id, reason);
    this.d.log.info({ intent: intent.id, account: intent.hlAccountAddress }, reason);
  }
}
