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
export function toIntent(log: AccountLog, funderMode = false): NewIntent | null {
  const base = { hlAccountAddress: log.address, txHash: log.txHash, logIndex: log.logIndex };
  if (log.event === "Borrowed") {
    // In funder mode the contract sends margin to the funder EOA, which pays it out on Core (see FunderForwarder).
    if (log.marginAmount === 0n || (log.marginToPerp && !funderMode)) return null;
    return { ...base, source: "borrow", amountUsdc: formatUnits(log.marginAmount, USDC_DECIMALS) };
  }
  // In funder mode deposits are paid out by the funder too, whatever the contract reports.
  if (log.amount === 0n || (log.toPerp && !funderMode)) return null;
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
    private readonly chunkBlocks: number = EVM_LOG_CHUNK_BLOCKS,
    private readonly pollIntervalMs: number = EVM_POLL_INTERVAL_MS,
    private readonly funderMode = false,
  ) {}

  start(): void {
    this.running = true;
    const loop = async () => {
      try {
        await this.poll();
      } catch (err) {
        this.log.error({ err }, "account event poll failed");
      }
      if (this.running) this.timer = setTimeout(loop, this.pollIntervalMs);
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
      const to = Math.min(from + this.chunkBlocks - 1, latest);
      const logs = await this.source.accountLogs(from, to);
      await this.accounts.prefetch?.(logs.map((l) => l.address));
      for (const log of logs) {
        const intent = toIntent(log, this.funderMode);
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
