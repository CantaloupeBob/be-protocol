import type postgres from "postgres";
import type { Logger } from "./logger.js";

type Sql = ReturnType<typeof postgres>;
type Reserved = Awaited<ReturnType<Sql["reserve"]>>;

/**
 * Single-active-instance guard using a Postgres session advisory lock.
 *
 * The lock lives as long as the reserved connection. If that connection dies
 * the lock is silently gone and a second instance could take over, so a
 * heartbeat checks it and calls `onLost` (the process should exit: fail-stop
 * beats two instances both sweeping funds).
 */
export class LeaderLock {
  private conn?: Reserved;
  private heartbeat?: ReturnType<typeof setInterval>;

  constructor(
    private readonly sql: Sql,
    private readonly key: number,
    private readonly log: Logger,
  ) {}

  async tryAcquire(): Promise<boolean> {
    const conn = await this.sql.reserve();
    const [row] = await conn`select pg_try_advisory_lock(${this.key}) as ok`;
    if (!row?.ok) {
      conn.release();
      return false;
    }
    this.conn = conn;
    return true;
  }

  watch(onLost: () => void, intervalMs = 5_000): void {
    this.heartbeat = setInterval(async () => {
      try {
        const [row] = await this.conn!`select pg_try_advisory_lock(${this.key}) as ok`;
        // Re-taking a lock we hold succeeds (it's re-entrant); failing means we lost it.
        if (!row?.ok) throw new Error("advisory lock no longer held");
      } catch (err) {
        this.log.fatal({ err }, "lost leadership");
        onLost();
      }
    }, intervalMs);
  }

  async release(): Promise<void> {
    clearInterval(this.heartbeat);
    if (!this.conn) return;
    try {
      await this.conn`select pg_advisory_unlock(${this.key})`;
    } finally {
      this.conn.release();
      this.conn = undefined;
    }
  }
}
