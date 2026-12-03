import { formatUnits } from "viem";
import type { AccountLog, AccountRegistry, LogSource } from "../../chain/hyperevm.js";
import type { EventBus } from "../../core/event-bus.js";
import type { Logger } from "../../core/logger.js";
import { ACCOUNT_EVENTS_CURSOR, EVM_LOG_CHUNK_BLOCKS, EVM_POLL_INTERVAL_MS } from "../../constants.js";
import type { FundingStore, NewIntent } from "./funding-store.js";

const USDC_DECIMALS = 6;

/**
 * The part of an Account event the sweeper cares about: margin that was left in
 * Core spot (rather than going straight to perp). Everything else is ignored.
 */
export function toIntent(log: AccountLog): NewIntent | null {
  const base = { hlAccountAddress: log.address, txHash: log.txHash, logIndex: log.logIndex };
  if (log.event === "Borrowed") {
    if (log.marginAmount === 0n || log.marginToPerp) return null;
    return { ...base, source: "borrow", amountUsdc: formatUnits(log.marginAmount, USDC_DECIMALS) };
  }
  if (log.amount === 0n || log.toPerp) return null;
  return { ...base, source: "deposit", amountUsdc: formatUnits(log.amount, USDC_DECIMALS) };
}

/**
 * Follows `Borrowed` / `HlCoreMarginDeposited` on HyperEVM and records a
 * funding intent for each one that left USDC in Core spot. Progress is kept
 * in `chain_cursors`, so a restart neither misses nor repeats events (and
 * replays are harmless: intents are unique per log).
 *
 * The events are matched by signature across all addresses, so every emitter
 * is checked against the AccountFactory before it counts.
 */
export class FundingWatcher {
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;

  constructor(
    private readonly source: LogSource,
    private readonly accounts: AccountRegistry,
    private readonly store: FundingStore,
    private readonly bus: EventBus,
    private readonly log: Logger,
    private readonly startBlock?: number,
  ) {}

  start(): void {
    this.running = true;
    const loop = async () => {
      try {
        await this.poll();
      } catch (err) {
        this.log.error({ err }, "account event poll failed");
      }
      if (this.running) this.timer = setTimeout(loop, EVM_POLL_INTERVAL_MS);
    };
    void loop();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
  }

  /** Processes every block since the cursor. Returns the number of new intents. */
  async poll(): Promise<number> {
    const latest = await this.source.latestBlock();
    const cursor = await this.store.getCursor(ACCOUNT_EVENTS_CURSOR);
    let from = cursor !== undefined ? cursor + 1 : (this.startBlock ?? latest);
    let created = 0;

    while (from <= latest) {
      const to = Math.min(from + EVM_LOG_CHUNK_BLOCKS - 1, latest);
      for (const log of await this.source.accountLogs(from, to)) {
        const intent = toIntent(log);
        if (!intent) continue;
        if (!(await this.accounts.isAccount(log.address))) {
          this.log.warn({ emitter: log.address, tx: log.txHash }, "ignoring Account-shaped event from a non-Account");
          continue;
        }
        if (await this.store.insertIntent(intent)) {
          created++;
          this.log.info({ account: intent.hlAccountAddress, usdc: intent.amountUsdc, source: intent.source }, "funding intent recorded");
          this.bus.emit("funding.changed", { hlAccount: intent.hlAccountAddress });
        }
      }
      // Advance only after the whole chunk is stored; a crash replays it harmlessly.
      await this.store.setCursor(ACCOUNT_EVENTS_CURSOR, to);
      from = to + 1;
    }
    return created;
  }
}
