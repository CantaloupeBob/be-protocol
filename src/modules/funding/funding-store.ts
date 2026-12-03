import { and, asc, eq, sql as dsql } from "drizzle-orm";
import type { db as Db } from "../../db/client.js";
import { chainCursors, fundingIntents, type FundingIntent } from "../../db/schema.js";

export interface NewIntent {
  hlAccountAddress: string;
  source: "borrow" | "deposit";
  /** USDC, decimal string. */
  amountUsdc: string;
  txHash: string;
  logIndex: number;
}

export interface FundingStore {
  getCursor(name: string): Promise<number | undefined>;
  setCursor(name: string, block: number): Promise<void>;
  /** False if this exact event was already recorded. */
  insertIntent(i: NewIntent): Promise<boolean>;
  pendingAccounts(): Promise<string[]>;
  /** Oldest first. */
  pendingFor(account: string): Promise<FundingIntent[]>;
  markSwept(id: string, sweptUsdc: string): Promise<void>;
  markSkipped(id: string, reason: string): Promise<void>;
  /** Counts the attempt; fails the intent once `maxAttempts` is reached. */
  recordFailure(id: string, error: string, maxAttempts: number): Promise<void>;
}

export class DbFundingStore implements FundingStore {
  constructor(private readonly db: typeof Db) {}

  async getCursor(name: string) {
    const [row] = await this.db.select().from(chainCursors).where(eq(chainCursors.name, name));
    return row?.lastBlock;
  }

  async setCursor(name: string, block: number) {
    await this.db
      .insert(chainCursors)
      .values({ name, lastBlock: block })
      .onConflictDoUpdate({ target: chainCursors.name, set: { lastBlock: block, updatedAt: new Date() } });
  }

  async insertIntent(i: NewIntent) {
    const rows = await this.db
      .insert(fundingIntents)
      .values(i)
      .onConflictDoNothing({ target: [fundingIntents.txHash, fundingIntents.logIndex] })
      .returning({ id: fundingIntents.id });
    return rows.length > 0;
  }

  async pendingAccounts() {
    const rows = await this.db
      .selectDistinct({ account: fundingIntents.hlAccountAddress })
      .from(fundingIntents)
      .where(eq(fundingIntents.status, "pending"));
    return rows.map((r) => r.account);
  }

  pendingFor(account: string) {
    return this.db
      .select()
      .from(fundingIntents)
      .where(and(eq(fundingIntents.hlAccountAddress, account), eq(fundingIntents.status, "pending")))
      .orderBy(asc(fundingIntents.createdAt));
  }

  async markSwept(id: string, sweptUsdc: string) {
    await this.db
      .update(fundingIntents)
      .set({ status: "swept", sweptUsdc, lastError: null, updatedAt: new Date() })
      .where(eq(fundingIntents.id, id));
  }

  async markSkipped(id: string, reason: string) {
    await this.db
      .update(fundingIntents)
      .set({ status: "skipped", lastError: reason, updatedAt: new Date() })
      .where(eq(fundingIntents.id, id));
  }

  async recordFailure(id: string, error: string, maxAttempts: number) {
    await this.db
      .update(fundingIntents)
      .set({
        attempts: dsql`${fundingIntents.attempts} + 1`,
        lastError: error,
        status: dsql`case when ${fundingIntents.attempts} + 1 >= ${maxAttempts} then 'failed'::funding_status else ${fundingIntents.status} end`,
        updatedAt: new Date(),
      })
      .where(eq(fundingIntents.id, id));
  }
}
