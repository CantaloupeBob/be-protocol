import type { EventBus } from "../../../core/event-bus.js";
import { AssetBucket } from "./asset-bucket.js";
import type { EngineTrigger } from "./types.js";

/** Reference-counted access to live prices, so we only subscribe to assets that have triggers. */
export interface FeedRegistry {
  acquire(asset: string): void;
  release(asset: string): void;
}

/**
 * Routes price ticks to per-asset buckets and announces triggers that fire.
 * It holds no I/O: prices arrive as `price.tick` events and results leave as
 * `trigger.fired` events. The DB claim in the executor, not the engine, is
 * what decides whether a fired trigger is actually executed.
 */
export class TriggerEngine {
  private buckets = new Map<string, AssetBucket>();
  /** id -> asset, to find a trigger's bucket on remove or when its asset changes. */
  private assetOf = new Map<string, string>();

  constructor(
    private readonly bus: EventBus,
    private readonly feed: FeedRegistry,
  ) {
    bus.on("price.tick", ({ asset, px, ts }) => this.onTick(asset, px, ts));
    // A gap in the feed must not be bridged by a price_move window.
    bus.on("feed.stale", ({ asset }) => this.buckets.get(asset)?.resetWindows());
  }

  get size(): number {
    return this.assetOf.size;
  }

  /** Assets that currently have registered triggers, with their counts. */
  stats(): Record<string, number> {
    return Object.fromEntries([...this.buckets].map(([asset, b]) => [asset, b.size]));
  }

  has(id: string): boolean {
    return this.assetOf.has(id);
  }

  upsert(t: EngineTrigger): void {
    const previousAsset = this.assetOf.get(t.id);
    if (previousAsset !== undefined && previousAsset !== t.asset) this.remove(t.id);

    let bucket = this.buckets.get(t.asset);
    if (!bucket) {
      bucket = new AssetBucket();
      this.buckets.set(t.asset, bucket);
      this.feed.acquire(t.asset);
    }
    bucket.upsert(t);
    this.assetOf.set(t.id, t.asset);
  }

  remove(id: string): void {
    const asset = this.assetOf.get(id);
    if (asset === undefined) return;
    this.assetOf.delete(id);
    const bucket = this.buckets.get(asset);
    if (!bucket) return;
    bucket.remove(id);
    this.releaseIfEmpty(asset, bucket);
  }

  private onTick(asset: string, px: number, ts: number): void {
    const bucket = this.buckets.get(asset);
    if (!bucket) return;
    for (const f of bucket.onTick(ts, px)) {
      this.assetOf.delete(f.id);
      this.bus.emit("trigger.fired", { id: f.id, version: f.version, px, ts });
    }
    this.releaseIfEmpty(asset, bucket);
  }

  private releaseIfEmpty(asset: string, bucket: AssetBucket): void {
    if (bucket.size > 0) return;
    this.buckets.delete(asset);
    this.feed.release(asset);
  }
}
