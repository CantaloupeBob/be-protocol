import { describe, expect, it } from "vitest";
import { AccountQueue } from "../src/core/account-queue.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("AccountQueue", () => {
  it("runs work for one account one at a time, in order, regardless of address case", async () => {
    const q = new AccountQueue();
    const log: string[] = [];
    const job = (name: string) => async () => { log.push(`${name}:start`); await tick(); log.push(`${name}:end`); return name; };
    const results = await Promise.all([q.run("0xAbC", job("a")), q.run("0xabc", job("b")), q.run("0xABC", job("c"))]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(log).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  });

  it("runs different accounts in parallel", async () => {
    const q = new AccountQueue();
    const log: string[] = [];
    const job = (name: string) => async () => { log.push(`${name}:start`); await tick(); log.push(`${name}:end`); };
    await Promise.all([q.run("0x1", job("a")), q.run("0x2", job("b"))]);
    expect(log.slice(0, 2)).toEqual(["a:start", "b:start"]);
  });

  it("a failing job rejects its caller but doesn't block the next one", async () => {
    const q = new AccountQueue();
    const failed = q.run("0x1", async () => { throw new Error("boom"); });
    const next = q.run("0x1", async () => "ok");
    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ok");
  });

  it("idle() waits for queued work, including work queued meanwhile, and forgets finished accounts", async () => {
    const q = new AccountQueue();
    expect(q.busy).toBe(false);
    let done = 0;
    void q.run("0x1", async () => { await tick(); done++; void q.run("0x1", async () => { await tick(); done++; }); });
    expect(q.busy).toBe(true);
    await q.idle();
    expect(done).toBe(2);
    expect(q.busy).toBe(false);
  });
});
