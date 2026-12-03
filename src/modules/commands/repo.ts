import { and, asc, eq, lt, sql as dsql } from "drizzle-orm";
import type { db as Db } from "../../db/client.js";
import { commands, type Command } from "../../db/schema.js";

export interface CommandRepo {
  /** Atomically takes the oldest `pending` command (`pending -> running`); null if there is none. */
  claimNext(): Promise<Command | null>;
  /** Finishes a `running` command. No-op if it is not running (e.g. already settled). */
  settle(id: string, status: "done" | "failed", outcome?: { result?: unknown; error?: string }): Promise<void>;
  /** `running` rows last touched before `before`: left behind by a crash. */
  staleRunning(before: Date): Promise<Command[]>;
}

export class DbCommandRepo implements CommandRepo {
  constructor(private readonly db: typeof Db) {}

  async claimNext() {
    const now = new Date();
    // FOR UPDATE SKIP LOCKED: concurrent claimers (or processes) never take the same row, and the
    // status guard re-checks the row if another claimer committed between the subquery and the update.
    const next = this.db
      .select({ id: commands.id })
      .from(commands)
      .where(eq(commands.status, "pending"))
      .orderBy(asc(commands.createdAt))
      .limit(1)
      .for("update", { skipLocked: true });
    const [row] = await this.db
      .update(commands)
      .set({ status: "running", startedAt: now, updatedAt: now, version: dsql`${commands.version} + 1` })
      .where(and(eq(commands.status, "pending"), eq(commands.id, dsql`(${next})`)))
      .returning();
    return row ?? null;
  }

  async settle(id: string, status: "done" | "failed", outcome: { result?: unknown; error?: string } = {}) {
    const now = new Date();
    await this.db
      .update(commands)
      .set({
        status,
        result: outcome.result ?? null,
        error: outcome.error ?? null,
        finishedAt: now,
        updatedAt: now,
        version: dsql`${commands.version} + 1`,
      })
      .where(and(eq(commands.id, id), eq(commands.status, "running")));
  }

  staleRunning(before: Date) {
    return this.db
      .select()
      .from(commands)
      .where(and(eq(commands.status, "running"), lt(commands.updatedAt, before)));
  }
}
