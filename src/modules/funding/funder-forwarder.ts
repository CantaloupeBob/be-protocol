import type { Address } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import type { EventBus } from "../../core/event-bus.js";
import type { Logger } from "../../core/logger.js";
import { FUNDING_MAX_ATTEMPTS, FUNDING_POLL_INTERVAL_MS } from "../../constants.js";
import type { HlInfo, TraderFactory } from "../../hl/ports.js";
import type { FundingSource, FundingStore } from "./funding-store.js";
import { formatUsdc } from "./funding-sweeper.js";

export const FUNDER_SOURCES: FundingSource[] = ["borrow", "deposit"];

export interface ForwarderDeps {
  bus: EventBus;
  log: Logger;
  store: FundingStore;
  info: HlInfo;
  traders: TraderFactory;
  funderKey: `0x${string}`;
}

/**
 * Testnet workaround for EVM -> Core bridging not crediting accounts. `Account.borrow` sends the margin to the funder
 * EOA on HyperEVM; for each such `Borrowed` intent this pays the same amount on Core, from the funder's perp balance to
 * the borrower Account's perp balance. From the user's side the margin shows up in perp, as the real bridge would do.
 *
 * Intents are paid oldest first and only for the amount recorded. If the funder's perp balance is short, the intent
 * stays pending and is retried. Only the funder's own key is used and the destination is always the Account that
 * emitted the event (verified against the AccountFactory by the watcher).
 */
export class FunderForwarder {
  private timer?: ReturnType<typeof setInterval>;
  private busy = new Set<string>();
  readonly funder: Address;

  constructor(private readonly d: ForwarderDeps) {
    this.funder = privateKeyToAddress(d.funderKey);
    d.bus.on("funding.changed", ({ hlAccount }) => this.forwardAccount(hlAccount));
  }

  start(): void {
    const tick = () => void this.forwardAll().catch((err) => this.d.log.error({ err }, "funder forward failed"));
    this.timer = setInterval(tick, FUNDING_POLL_INTERVAL_MS);
    tick();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  async forwardAll(): Promise<void> {
    for (const account of await this.d.store.pendingAccounts(FUNDER_SOURCES)) await this.forwardAccount(account);
  }

  async forwardAccount(account: string): Promise<void> {
    if (this.busy.has(account)) return;
    this.busy.add(account);
    try {
      await this.forward(account as Address);
    } catch (err) {
      this.d.log.error({ err, account }, "funder forward failed for account");
    } finally {
      this.busy.delete(account);
    }
  }

  private async forward(account: Address): Promise<void> {
    const intents = await this.d.store.pendingFor(account, FUNDER_SOURCES);
    if (intents.length === 0) return;
    const log = this.d.log.child({ account, funder: this.funder });
    const token = await this.d.info.usdcToken();
    const funder = this.d.traders.forFunder(this.d.funderKey);

    for (const intent of intents) {
      const amount = formatUsdc(Number(intent.amountUsdc));
      const { withdrawable } = await this.d.info.perpState(this.funder);
      if (withdrawable < Number(amount)) {
        log.warn({ intent: intent.id, usdc: amount, withdrawable }, "funder perp balance too low; will retry");
        return;
      }
      try {
        await funder.sendPerpUsdc({ destination: account, token, amount });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn({ err, intent: intent.id }, "funder transfer failed");
        await this.d.store.recordFailure(intent.id, message, FUNDING_MAX_ATTEMPTS);
        return; // keep order: don't pay later intents ahead of this one
      }
      await this.d.store.markSwept(intent.id, amount);
      log.info({ usdc: amount, intent: intent.id }, "funder paid margin to the Account's perp balance on Core");
    }
  }
}
