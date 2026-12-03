import type { ISubscription } from "@nktkas/hyperliquid";
import type { EventBus } from "../core/event-bus.js";
import type { Logger } from "../core/logger.js";
import {
  FEED_RESUBSCRIBE_BACKOFF_MS,
  FEED_STALE_MS,
  FEED_WATCHDOG_INTERVAL_MS,
} from "../constants.js";
import type { FeedRegistry } from "../modules/triggers/engine/engine.js";

/** The slice of the SDK's SubscriptionClient the feed needs. */
export interface MarkPriceSource {
  activeAssetCtx(
    params: { coin: string },
    listener: (event: { coin: string; ctx: { markPx: string } }) => void,
  ): Promise<ISubscription>;
}

interface AssetState {
  refs: number;
  sub?: ISubscription;
  lastTickAt: number;
  stale: boolean;
}

/**
 * Live mark prices, one subscription per asset that has triggers. Publishes
 * `price.tick`, and `feed.stale` / `feed.recovered` when an asset goes quiet
 * for longer than `staleMs` (the engine then won't fire on it).
 *
 * The SDK reconnects and resubscribes after socket drops; the watchdog covers
 * everything it can't, such as a silent subscription.
 */
export class PriceFeed implements FeedRegistry {
  private assets = new Map<string, AssetState>();
  private watchdog?: ReturnType<typeof setInterval>;

  constructor(
    private readonly source: MarkPriceSource,
    private readonly bus: EventBus,
    private readonly log: Logger,
    private readonly opts: { staleMs?: number; now?: () => number; backoffMs?: number } = {},
  ) {}

  private get now() {
    return this.opts.now ?? Date.now;
  }

  start(): void {
    this.watchdog = setInterval(() => this.checkStale(), FEED_WATCHDOG_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    clearInterval(this.watchdog);
    const subs = [...this.assets.values()].map((s) => s.sub);
    this.assets.clear();
    await Promise.allSettled(subs.map((s) => s?.unsubscribe()));
  }

  acquire(asset: string): void {
    const existing = this.assets.get(asset);
    if (existing) {
      existing.refs++;
      return;
    }
    const state: AssetState = { refs: 1, lastTickAt: this.now(), stale: false };
    this.assets.set(asset, state);
    void this.subscribe(asset, state);
  }

  release(asset: string): void {
    const state = this.assets.get(asset);
    if (!state || --state.refs > 0) return;
    this.assets.delete(asset);
    void state.sub?.unsubscribe().catch((err) => this.log.warn({ err, asset }, "unsubscribe failed"));
  }

  /** Assets currently subscribed to, with seconds since their last tick. */
  status(): Record<string, { refs: number; stale: boolean; sinceTickMs: number }> {
    const now = this.now();
    return Object.fromEntries(
      [...this.assets].map(([a, s]) => [a, { refs: s.refs, stale: s.stale, sinceTickMs: now - s.lastTickAt }]),
    );
  }

  private async subscribe(asset: string, state: AssetState): Promise<void> {
    try {
      const sub = await this.source.activeAssetCtx({ coin: asset }, (ev) => this.onCtx(asset, state, ev.ctx.markPx));
      if (this.assets.get(asset) !== state) {
        // released (or the feed stopped) while we were subscribing
        await sub.unsubscribe().catch(() => {});
        return;
      }
      state.sub = sub;
      this.log.debug({ asset }, "subscribed to price feed");
    } catch (err) {
      this.log.warn({ err, asset }, "price subscription failed; retrying");
      setTimeout(() => {
        if (this.assets.get(asset) === state) void this.subscribe(asset, state);
      }, this.opts.backoffMs ?? FEED_RESUBSCRIBE_BACKOFF_MS);
    }
  }

  private onCtx(asset: string, state: AssetState, markPx: string): void {
    const px = Number(markPx);
    if (!(px > 0) || !Number.isFinite(px)) return;
    const ts = this.now();
    state.lastTickAt = ts;
    if (state.stale) {
      state.stale = false;
      this.log.info({ asset }, "price feed recovered");
      this.bus.emit("feed.recovered", { asset });
    }
    this.bus.emit("price.tick", { asset, px, ts });
  }

  private checkStale(): void {
    const now = this.now();
    for (const [asset, state] of this.assets) {
      if (state.stale || now - state.lastTickAt <= (this.opts.staleMs ?? FEED_STALE_MS)) continue;
      state.stale = true;
      this.log.warn({ asset, sinceTickMs: now - state.lastTickAt }, "price feed is stale; triggers on it are paused");
      this.bus.emit("feed.stale", { asset });
    }
  }
}
