import { COMMAND_MAX_PENDING_MS, COMMANDS_NOTIFY_CHANNEL, COMMANDS_POLL_INTERVAL_MS, FAILURE_REASON_MAX_CHARS } from "../../constants.js";
import type { AccountQueue } from "../../core/account-queue.js";
import type { Logger } from "../../core/logger.js";
import type { Command } from "../../db/schema.js";
import { TradeError } from "../triggers/order-builder.js";
import type { Listen } from "../triggers/trigger-sync.js";
import type { CommandExecutor } from "./executor.js";
import { CommandFailure } from "./executor.js";
import type { CommandRepo } from "./repo.js";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const clip = (s: string) => (s.length > FAILURE_REASON_MAX_CHARS ? `${s.slice(0, FAILURE_REASON_MAX_CHARS - 1)}…` : s);

export interface CommandWorkerDeps {
  repo: CommandRepo;
  executor: CommandExecutor;
  /** Shared with the trigger executor, so a command and a trigger never interleave on one Account. */
  queue: AccountQueue;
  listen: Listen;
  log: Logger;
  now?: () => number;
}

/**
 * Executes the commands the API inserts. A `commands_created` NOTIFY wakes it
 * immediately and a short poll is the safety net, so a missed notification
 * (dropped connection, API wrote while we were down) costs at most a couple of seconds.
 *
 * The DB claim (`pending -> running`) makes execution exactly-once across processes; the
 * shared per-Account queue keeps it from interleaving with triggers and other commands.
 */
export class CommandWorker {
  private timer?: ReturnType<typeof setInterval>;
  private listener?: { unlisten(): Promise<void> };
  private draining?: Promise<void>;
  private again = false;
  private stopped = true;
  private inflight = new Set<Promise<void>>();
  /** Ids this process has claimed and not finished; never treated as interrupted. */
  private active = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly d: CommandWorkerDeps) {
    this.now = d.now ?? Date.now;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.listener = await this.d.listen(COMMANDS_NOTIFY_CHANNEL, () => this.wake());
    this.timer = setInterval(() => this.wake(), COMMANDS_POLL_INTERVAL_MS);
    this.wake(); // anything that arrived while we were down
  }

  /** Stops claiming new commands; in-flight ones keep running (await `idle()`). */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.listener?.unlisten();
    this.listener = undefined;
  }

  /** Resolves once everything claimed so far has finished and nothing new is being claimed. */
  async idle(): Promise<void> {
    do {
      await this.draining;
      while (this.inflight.size > 0) await Promise.allSettled([...this.inflight]);
    } while (this.draining || this.inflight.size > 0);
  }

  /** Claims and dispatches whatever is pending. Concurrent calls coalesce into one extra pass. */
  wake(): void {
    if (this.stopped) return;
    if (this.draining) {
      this.again = true;
      return;
    }
    const pass = this.drain()
      .catch((err) => this.d.log.error({ err }, "command claim failed"))
      .finally(() => {
        if (this.draining === pass) this.draining = undefined;
      });
    this.draining = pass;
  }

  private async drain(): Promise<void> {
    do {
      this.again = false;
      for (;;) {
        if (this.stopped) return;
        const cmd = await this.d.repo.claimNext();
        if (!cmd) break;
        this.dispatch(cmd);
      }
    } while (this.again && !this.stopped);
  }

  private dispatch(cmd: Command): void {
    const log = this.d.log.child({ commandId: cmd.id, account: cmd.hlAccountAddress, type: cmd.type });
    log.info("command claimed");
    this.active.add(cmd.id);
    const p = this.d.queue
      .run(cmd.hlAccountAddress, () => this.process(cmd, log))
      .catch((err) => log.error({ err }, "could not settle command; it stays running until restart recovery"));
    this.inflight.add(p);
    void p.finally(() => {
      this.inflight.delete(p);
      this.active.delete(cmd.id);
    });
  }

  private async process(cmd: Command, log: Logger): Promise<void> {
    const waited = this.now() - cmd.createdAt.getTime();
    if (waited > COMMAND_MAX_PENDING_MS) {
      const error = "Expired: the command waited too long to run, so it was not executed";
      log.warn({ waitedMs: waited }, "command expired before it could run");
      return this.d.repo.settle(cmd.id, "failed", { error });
    }
    try {
      const result = await this.d.executor.execute(cmd, log);
      await this.d.repo.settle(cmd.id, "done", { result });
      log.info({ summary: result.summary }, "command done");
    } catch (err) {
      const error = clip(err instanceof TradeError ? err.message : `Unexpected error: ${message(err)}`);
      if (err instanceof TradeError) log.warn({ error }, "command failed");
      else log.error({ err }, "command crashed");
      await this.d.repo.settle(cmd.id, "failed", {
        error,
        result: err instanceof CommandFailure ? err.result : undefined,
      });
    }
  }

  /**
   * Settles commands left `running` by a crash (run at startup, and periodically as a safety net).
   * Orders are looked up by their deterministic client order id; anything else is failed rather
   * than re-run. Commands this process is still working on are skipped.
   */
  async recoverInterrupted(before: Date): Promise<number> {
    const stuck = (await this.d.repo.staleRunning(before)).filter((c) => !this.active.has(c.id));
    for (const cmd of stuck) {
      const log = this.d.log.child({ commandId: cmd.id, account: cmd.hlAccountAddress, type: cmd.type });
      const s = await this.d.executor.recover(cmd);
      if (s.status === "done") await this.d.repo.settle(cmd.id, "done", { result: s.result });
      else await this.d.repo.settle(cmd.id, "failed", { error: clip(s.error), result: s.result });
      log.warn({ outcome: s.status }, "recovered interrupted command");
    }
    return stuck.length;
  }
}
