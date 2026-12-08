import { formatUnits } from "viem";
import type { AccountLog, AccountRegistry, LogSource } from "../../chain/hyperevm.js";
import type { EventBus } from "../../core/event-bus.js";
import type { Logger } from "../../core/logger.js";
import { ACCOUNT_EVENTS_CURSOR, EVM_LOG_CHUNK_BLOCKS, EVM_POLL_INTERVAL_MS } from "../../constants.js";
import type { FundingStore, NewIntent } from "./funding-store.js";

const USDC_DECIMALS = 6;
/** Most recent blocks the tip scan covers per pass; older ones are left to the cursor-based poll. */
const TIP_MAX_BLOCKS = 100;
const CATCH_UP_DELAY_MS = 100;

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
  private chunkBlocks: number;
  private failures = 0;
  private tipTimer?: ReturnType<typeof setTimeout>;
  private tipBlock?: number;

  constructor(
    private readonly source: LogSource,
    private readonly accounts: AccountRegistry,
    private readonly store: FundingStore,
    private readonly bus: EventBus,
    private readonly log: Logger,
    private readonly startBlock?: number,
    chunkBlocks: number = EVM_LOG_CHUNK_BLOCKS,
    private readonly pollIntervalMs: number = EVM_POLL_INTERVAL_MS,
    private readonly funderMode = false,
  ) {
    this.chunkBlocks = chunkBlocks;
  }

  start(): void {
    this.running = true;
    const loop = async () => {
      let delay = this.pollIntervalMs;
      try {
        await this.poll();
        this.failures = 0;
      } catch (err) {
        // Back off on errors (notably 429s) so a rate-limited RPC can recover; the cursor keeps progress.
        this.failures++;
        delay = Math.min(this.pollIntervalMs * 2 ** this.failures, 15_000);
        this.log.error({ err, retryInMs: delay }, "account event poll failed");
      }
      if (this.running) this.timer = setTimeout(loop, delay);
    };
    void loop();
    const tipLoop = async () => {
      try {
        await this.scanTip();
      } catch (err) {
        this.log.warn({ err }, "account event tip scan failed");
      }
      if (this.running) this.tipTimer = setTimeout(tipLoop, this.pollIntervalMs * 2);
    };
    void tipLoop();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    clearTimeout(this.tipTimer);
  }

  private async record(logs: AccountLog[]): Promise<number> {
    let created = 0;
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
    return created;
  }

  /**
   * Scans only the newest blocks, independent of the cursor, so fresh events are picked up even while `poll` is still
   * working through a backlog. Overlap with `poll` is harmless: intents are unique per log.
   */
  async scanTip(): Promise<number> {
    const latest = await this.source.latestBlock();
    const from = this.tipBlock === undefined ? latest : Math.max(this.tipBlock + 1, latest - TIP_MAX_BLOCKS + 1);
    let created = 0;
    for (let start = from; start <= latest; start += this.chunkBlocks) {
      const to = Math.min(start + this.chunkBlocks - 1, latest);
      created += await this.record(await this.source.accountLogs(start, to));
      this.tipBlock = to;
    }
    return created;
  }

  /** Processes every block since the cursor. Returns the number of new intents. */
  async poll(): Promise<number> {
    const latest = await this.source.latestBlock();
    const cursor = await this.store.getCursor(ACCOUNT_EVENTS_CURSOR);
    let from = cursor !== undefined ? cursor + 1 : (this.startBlock ?? latest);
    let created = 0;
    if (latest - from > this.chunkBlocks * 5) {
      this.log.info({ cursor: from - 1, latest, behind: latest - from + 1, chunk: this.chunkBlocks }, "account event watcher is catching up");
    }

    while (from <= latest) {
      const to = Math.min(from + this.chunkBlocks - 1, latest);
      let logs: AccountLog[];
      try {
        logs = await this.source.accountLogs(from, to);
      } catch (err) {
        // Providers cap eth_getLogs ranges (e.g. 10 blocks on Alchemy free tier); shrink and retry.
        const limit = parseRangeLimit(err);
        if (limit === undefined || limit >= to - from + 1) throw err;
        this.log.warn({ from, to, limit }, "log range rejected by RPC; reducing chunk size");
        this.chunkBlocks = limit;
        continue;
      }
      created += await this.record(logs);
      // Advance only after the whole chunk is stored; a crash replays it harmlessly.
      await this.store.setCursor(ACCOUNT_EVENTS_CURSOR, to);
      from = to + 1;
      // Pace catch-up so a small chunk size doesn't burst past the provider's rate limit.
      if (from <= latest) await new Promise((r) => setTimeout(r, CATCH_UP_DELAY_MS));
    }
    return created;
  }
}

/** Extracts the max block range from provider errors like "up to a 10 block range" or "[0x1, 0xa]". */
export function parseRangeLimit(err: unknown): number | undefined {
  const text = [(err as any)?.details, (err as any)?.shortMessage, (err as any)?.message].filter(Boolean).join("\n");
  if (!/block range|range.*(too large|exceed|limit)|limit exceeded/i.test(text)) return undefined;
  const hex = text.match(/\[(0x[0-9a-f]+),\s*(0x[0-9a-f]+)\]/i);
  if (hex) {
    const n = Number(BigInt(hex[2]!) - BigInt(hex[1]!) + 1n);
    if (n > 0) return n;
  }
  const num = text.match(/(?:up to|max(?:imum)?(?: of)?|limit(?: of)?)\s*(?:a\s*)?(\d+)\s*block/i);
  if (num) return Math.max(1, Number(num[1]));
  return 1;
}
