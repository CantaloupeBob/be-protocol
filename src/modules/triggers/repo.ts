import { and, eq, lte, lt, sql as dsql } from "drizzle-orm";
import type { db as Db } from "../../db/client.js";
import {
  agents,
  triggerExecutions,
  triggers,
  type Agent,
  type Trigger,
} from "../../db/schema.js";

export type DbClient = typeof Db;

export interface TriggerRepo {
  loadActive(): Promise<Trigger[]>;
  loadById(id: string): Promise<Trigger | undefined>;
  /** Atomically takes an `active` trigger at exactly `version`; null if it changed or was cancelled. */
  claim(id: string, version: number): Promise<Trigger | null>;
  settle(id: string, status: "executed" | "failed", reason?: string): Promise<void>;
  /** Marks active triggers past `expiresAt` as expired; returns their ids. */
  expireDue(): Promise<string[]>;
  /** `executing` rows last touched before `before`: left behind by a crash. */
  staleExecuting(before: Date): Promise<Trigger[]>;
}

export interface ExecutionRecord {
  triggerId: string;
  kind: "leverage" | "entry" | "take_profit" | "stop_loss";
  cloid?: string;
  request: unknown;
  response?: unknown;
  error?: string;
}

export interface ExecutionLog {
  record(e: ExecutionRecord): Promise<void>;
}

export interface AgentRepo {
  findActiveById(id: string): Promise<Agent | undefined>;
  findActiveByAccount(account: string): Promise<Agent | undefined>;
}

export class DbTriggerRepo implements TriggerRepo {
  constructor(private readonly db: DbClient) {}

  loadActive() {
    return this.db.select().from(triggers).where(eq(triggers.status, "active"));
  }

  async loadById(id: string) {
    const [row] = await this.db.select().from(triggers).where(eq(triggers.id, id));
    return row;
  }

  async claim(id: string, version: number) {
    const now = new Date();
    const [row] = await this.db
      .update(triggers)
      .set({ status: "executing", triggeredAt: now, updatedAt: now, version: version + 1 })
      .where(and(eq(triggers.id, id), eq(triggers.version, version), eq(triggers.status, "active")))
      .returning();
    return row ?? null;
  }

  async settle(id: string, status: "executed" | "failed", reason?: string) {
    const now = new Date();
    await this.db
      .update(triggers)
      .set({
        status,
        failureReason: reason ?? null,
        executedAt: status === "executed" ? now : null,
        updatedAt: now,
        version: dsql`${triggers.version} + 1`,
      })
      .where(and(eq(triggers.id, id), eq(triggers.status, "executing")));
  }

  async expireDue() {
    const now = new Date();
    const rows = await this.db
      .update(triggers)
      .set({ status: "expired", updatedAt: now, version: dsql`${triggers.version} + 1` })
      .where(and(eq(triggers.status, "active"), lte(triggers.expiresAt, now)))
      .returning({ id: triggers.id });
    return rows.map((r) => r.id);
  }

  staleExecuting(before: Date) {
    return this.db
      .select()
      .from(triggers)
      .where(and(eq(triggers.status, "executing"), lt(triggers.updatedAt, before)));
  }
}

export class DbExecutionLog implements ExecutionLog {
  constructor(private readonly db: DbClient) {}

  async record(e: ExecutionRecord) {
    await this.db.insert(triggerExecutions).values({
      triggerId: e.triggerId,
      kind: e.kind,
      cloid: e.cloid,
      request: e.request ?? {},
      response: e.response ?? null,
      error: e.error,
    });
  }
}

export class DbAgentRepo implements AgentRepo {
  constructor(private readonly db: DbClient) {}

  async findActiveById(id: string) {
    const [row] = await this.db
      .select()
      .from(agents)
      .where(and(eq(agents.id, id), eq(agents.status, "active")));
    return row;
  }

  async findActiveByAccount(account: string) {
    const [row] = await this.db
      .select()
      .from(agents)
      .where(and(eq(agents.hlAccountAddress, account), eq(agents.status, "active")));
    return row;
  }
}
