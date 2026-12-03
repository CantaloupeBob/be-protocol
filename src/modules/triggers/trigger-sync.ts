import type { EventBus } from "../../core/event-bus.js";
import type { Logger } from "../../core/logger.js";
import {
  TRIGGER_EXPIRY_INTERVAL_MS,
  TRIGGER_RECONCILE_INTERVAL_MS,
  TRIGGERS_NOTIFY_CHANNEL,
} from "../../constants.js";
import type { Trigger } from "../../db/schema.js";
import type { TriggerEngine } from "./engine/engine.js";
import type { EngineTrigger } from "./engine/types.js";
import type { TriggerRepo } from "./repo.js";

export type Listen = (
  channel: string,
  onNotify: (payload: string) => void,
) => Promise<{ unlisten(): Promise<void> }>;

/** Maps a DB row onto what the engine matches on. Rows are validated by the API's check constraint. */
export function toEngineTrigger(t: Trigger): EngineTrigger {
  const condition =
    t.conditionType === "price"
      ? ({
          type: "price",
          level: Number(t.triggerPrice),
          direction: t.priceDirection!,
        } as const)
      : ({
          type: "price_move",
          moveBps: t.moveBps!,
          windowMs: t.moveWindowMs!,
          direction: t.moveDirection!,
        } as const);
  return { id: t.id, version: t.version, asset: t.asset, condition };
}

/**
 * Keeps the engine's view of active triggers equal to the database:
 *  - loads everything at start;
 *  - applies API edits immediately via Postgres LISTEN/NOTIFY;
 *  - reconciles periodically, so a missed notification (e.g. a dropped
 *    connection) is repaired within seconds rather than never;
 *  - expires triggers past their `expiresAt`.
 */
export class TriggerSync {
  private versions = new Map<string, number>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private listener?: { unlisten(): Promise<void> };

  constructor(
    private readonly repo: TriggerRepo,
    private readonly engine: TriggerEngine,
    private readonly bus: EventBus,
    private readonly listen: Listen,
    private readonly log: Logger,
  ) {
    // A fired trigger is gone from the engine; if it isn't claimed (e.g. the DB
    // hiccuped) the next reconcile must be able to put it back.
    bus.on("trigger.fired", ({ id }) => {
      this.versions.delete(id);
    });
  }

  async start(): Promise<void> {
    this.listener = await this.listen(TRIGGERS_NOTIFY_CHANNEL, (id) => {
      void this.refresh(id).catch((err) => this.log.error({ err, id }, "trigger refresh failed"));
    });
    await this.reconcile();
    this.timers.push(
      setInterval(
        () => void this.reconcile().catch((err) => this.log.error({ err }, "trigger reconcile failed")),
        TRIGGER_RECONCILE_INTERVAL_MS,
      ),
      setInterval(
        () => void this.expire().catch((err) => this.log.error({ err }, "trigger expiry failed")),
        TRIGGER_EXPIRY_INTERVAL_MS,
      ),
    );
  }

  async stop(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.timers = [];
    await this.listener?.unlisten();
  }

  /** Re-reads one trigger after a change notification. */
  async refresh(id: string): Promise<void> {
    const row = await this.repo.loadById(id);
    if (row?.status === "active") this.apply(row);
    else this.drop(id);
  }

  async reconcile(): Promise<void> {
    const rows = await this.repo.loadActive();
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.id);
      if (!this.engine.has(row.id) || this.versions.get(row.id) !== row.version) this.apply(row);
    }
    for (const id of [...this.versions.keys()]) if (!seen.has(id)) this.drop(id);
    this.log.debug({ active: rows.length }, "triggers reconciled");
  }

  async expire(): Promise<void> {
    for (const id of await this.repo.expireDue()) {
      this.drop(id);
      this.log.info({ triggerId: id }, "trigger expired");
    }
  }

  private apply(row: Trigger): void {
    this.engine.upsert(toEngineTrigger(row));
    this.versions.set(row.id, row.version);
  }

  private drop(id: string): void {
    this.engine.remove(id);
    this.versions.delete(id);
  }
}
