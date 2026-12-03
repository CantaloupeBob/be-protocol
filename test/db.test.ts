import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

// Needs a Postgres migrated by api-protocol (`npm run db:migrate` there) at TEST_DATABASE_URL.
const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run("Postgres-backed repositories", () => {
  let sql: typeof import("../src/db/client.js").sql;
  let db: typeof import("../src/db/client.js").db;
  let repo: import("../src/modules/triggers/repo.js").DbTriggerRepo;
  let agents: import("../src/modules/triggers/repo.js").DbAgentRepo;
  let log: import("../src/modules/triggers/repo.js").DbExecutionLog;
  let funding: import("../src/modules/funding/funding-store.js").DbFundingStore;

  const user = "0x1111111111111111111111111111111111111111";
  const account = () => `0x${randomUUID().replace(/-/g, "").slice(0, 40)}`;

  beforeAll(async () => {
    ({ sql, db } = await import("../src/db/client.js"));
    const r = await import("../src/modules/triggers/repo.js");
    repo = new r.DbTriggerRepo(db);
    agents = new r.DbAgentRepo(db);
    log = new r.DbExecutionLog(db);
    funding = new (await import("../src/modules/funding/funding-store.js")).DbFundingStore(db);
  });
  afterAll(async () => { await sql.end(); });

  async function seed(over: { expiresAt?: Date; status?: string; asset?: string } = {}) {
    const acct = account();
    const [agent] = await sql`
      insert into agents (user_address, hl_account_address, agent_address, name, encrypted_private_key, private_key_nonce, encrypted_dek, dek_nonce)
      values (${user}, ${acct}, ${account()}, 'ap-test', 'x', 'x', 'x', 'x') returning id`;
    const [trigger] = await sql`
      insert into triggers (user_address, hl_account_address, agent_id, asset, is_long, size_usdc, leverage, max_slippage_bps,
                            condition_type, trigger_price, price_direction, expires_at, status)
      values (${user}, ${acct}, ${agent!.id}, ${over.asset ?? "BTC"}, true, 100, 5, 100, 'price', 100000, 'above',
              ${over.expiresAt?.toISOString() ?? null}, ${over.status ?? "active"}) returning id, version`;
    return { acct, agentId: agent!.id as string, id: trigger!.id as string, version: trigger!.version as number };
  }

  it("claims an active trigger exactly once, and only at the version the engine saw", async () => {
    const t = await seed();
    expect(await repo.claim(t.id, t.version + 5)).toBeNull(); // stale version

    const [first, second] = await Promise.all([repo.claim(t.id, t.version), repo.claim(t.id, t.version)]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    const claimed = (first ?? second)!;
    expect(claimed).toMatchObject({ status: "executing", version: t.version + 1 });
    expect(claimed.triggeredAt).toBeInstanceOf(Date);
  });

  it("won't claim a cancelled trigger", async () => {
    const t = await seed({ status: "cancelled" });
    expect(await repo.claim(t.id, t.version)).toBeNull();
  });

  it("settles only triggers that are executing", async () => {
    const t = await seed();
    await repo.settle(t.id, "executed"); // still active: ignored
    expect((await repo.loadById(t.id))!.status).toBe("active");

    await repo.claim(t.id, t.version);
    await repo.settle(t.id, "failed", "Insufficient free margin");
    expect(await repo.loadById(t.id)).toMatchObject({ status: "failed", failureReason: "Insufficient free margin" });

    const t2 = await seed();
    await repo.claim(t2.id, t2.version);
    await repo.settle(t2.id, "executed");
    const row = (await repo.loadById(t2.id))!;
    expect(row.status).toBe("executed");
    expect(row.executedAt).toBeInstanceOf(Date);
  });

  it("expires due triggers only", async () => {
    const due = await seed({ expiresAt: new Date(Date.now() - 1_000) });
    const later = await seed({ expiresAt: new Date(Date.now() + 3_600_000) });
    const ids = await repo.expireDue();
    expect(ids).toContain(due.id);
    expect(ids).not.toContain(later.id);
    expect((await repo.loadById(due.id))!.status).toBe("expired");
  });

  it("lists active triggers and finds stale executing ones", async () => {
    const t = await seed();
    expect((await repo.loadActive()).map((r) => r.id)).toContain(t.id);
    await repo.claim(t.id, t.version);
    expect((await repo.loadActive()).map((r) => r.id)).not.toContain(t.id);
    expect((await repo.staleExecuting(new Date(Date.now() + 1_000))).map((r) => r.id)).toContain(t.id);
    expect((await repo.staleExecuting(new Date(Date.now() - 60_000))).map((r) => r.id)).not.toContain(t.id);
  });

  it("notifies listeners when a trigger is inserted or updated", async () => {
    const seen: string[] = [];
    const sub = await sql.listen("triggers_changed", (id) => { seen.push(id); });
    const t = await seed();
    await sql`update triggers set leverage = 3 where id = ${t.id}`;
    await new Promise((r) => setTimeout(r, 200));
    await sub.unlisten();
    expect(seen.filter((id) => id === t.id).length).toBeGreaterThanOrEqual(2);
  });

  it("finds only active agents, by id and by Account", async () => {
    const t = await seed();
    expect((await agents.findActiveById(t.agentId))?.hlAccountAddress).toBe(t.acct);
    expect((await agents.findActiveByAccount(t.acct))?.id).toBe(t.agentId);
    await sql`update agents set status = 'revoked', encrypted_private_key = null, private_key_nonce = null, encrypted_dek = null, dek_nonce = null where id = ${t.agentId}`;
    expect(await agents.findActiveById(t.agentId)).toBeUndefined();
    expect(await agents.findActiveByAccount(t.acct)).toBeUndefined();
  });

  it("stores the execution audit trail as JSON", async () => {
    const t = await seed();
    await log.record({ triggerId: t.id, kind: "entry", cloid: "0xabc", request: { a: 1 }, response: { kind: "filled" } });
    const [row] = await sql`select request, response, error from trigger_executions where trigger_id = ${t.id}`;
    expect(row).toEqual({ request: { a: 1 }, response: { kind: "filled" }, error: null });
  });

  describe("funding store", () => {
    const intent = (acct: string, n = 0) => ({
      hlAccountAddress: acct, source: "borrow" as const, amountUsdc: "500", txHash: `0x${acct}${n}`, logIndex: n,
    });

    it("records each event once", async () => {
      const acct = account();
      expect(await funding.insertIntent(intent(acct))).toBe(true);
      expect(await funding.insertIntent(intent(acct))).toBe(false);
      expect(await funding.pendingAccounts()).toContain(acct);
      const [pending] = await funding.pendingFor(acct);
      expect(pending).toMatchObject({ amountUsdc: "500.000000", status: "pending" });
    });

    it("marks swept and skipped intents as no longer pending", async () => {
      const acct = account();
      await funding.insertIntent(intent(acct, 1));
      await funding.insertIntent(intent(acct, 2));
      const [a, b] = await funding.pendingFor(acct);
      await funding.markSwept(a!.id, "500");
      await funding.markSkipped(b!.id, "gone");
      expect(await funding.pendingFor(acct)).toEqual([]);
    });

    it("fails an intent after the attempt limit", async () => {
      const acct = account();
      await funding.insertIntent(intent(acct));
      const [i] = await funding.pendingFor(acct);
      await funding.recordFailure(i!.id, "boom", 3);
      await funding.recordFailure(i!.id, "boom", 3);
      expect(await funding.pendingFor(acct)).toHaveLength(1);
      await funding.recordFailure(i!.id, "boom", 3);
      expect(await funding.pendingFor(acct)).toEqual([]);
      const [row] = await sql`select status, attempts, last_error from funding_intents where id = ${i!.id}`;
      expect(row).toEqual({ status: "failed", attempts: 3, last_error: "boom" });
    });

    it("keeps one cursor per watcher", async () => {
      const name = `cursor-${randomUUID()}`;
      expect(await funding.getCursor(name)).toBeUndefined();
      await funding.setCursor(name, 10);
      await funding.setCursor(name, 25);
      expect(await funding.getCursor(name)).toBe(25);
    });
  });

  describe("commands", () => {
    let commandRepo: import("../src/modules/commands/repo.js").DbCommandRepo;
    const seeded: { agents: string[]; commands: string[] } = { agents: [], commands: [] };

    async function seedCommand(over: { status?: string; type?: string; params?: unknown } = {}) {
      const acct = account();
      const [agent] = await sql`
        insert into agents (user_address, hl_account_address, agent_address, name, encrypted_private_key, private_key_nonce, encrypted_dek, dek_nonce)
        values (${user}, ${acct}, ${account()}, 'ap-test', 'x', 'x', 'x', 'x') returning id`;
      const [c] = await sql`
        insert into commands (user_address, hl_account_address, agent_id, type, params, status)
        values (${user}, ${acct}, ${agent!.id}, ${over.type ?? "cancel_orders"}, ${JSON.stringify(over.params ?? { asset: null })}::jsonb, ${over.status ?? "pending"})
        returning id`;
      seeded.agents.push(agent!.id as string);
      seeded.commands.push(c!.id as string);
      return c!.id as string;
    }
    const row = async (id: string) => (await sql`select * from commands where id = ${id}`)[0]!;
    const foreignPending = async () =>
      Number((await sql`select count(*) as n from commands where status = 'pending' and id <> all(${seeded.commands}::uuid[])`)[0]!.n);

    beforeAll(async () => {
      commandRepo = new (await import("../src/modules/commands/repo.js")).DbCommandRepo(db);
    });
    afterAll(async () => {
      await sql`delete from commands where id = any(${seeded.commands}::uuid[])`;
      await sql`delete from agents where id = any(${seeded.agents}::uuid[])`;
    });

    it("claims a pending command exactly once across concurrent claimers", async (ctx) => {
      const ids = [await seedCommand(), await seedCommand(), await seedCommand()];
      // claimNext takes the oldest pending row of any owner; don't touch rows that aren't ours.
      if ((await foreignPending()) > 0) return ctx.skip();

      const claims = await Promise.all(Array.from({ length: 10 }, () => commandRepo.claimNext()));
      const claimed = claims.filter((c) => c !== null);
      expect(claimed.map((c) => c!.id).sort()).toEqual([...ids].sort()); // each exactly once, none twice
      for (const c of claimed) {
        expect(c).toMatchObject({ status: "running", version: 2 });
        expect(c!.startedAt).toBeInstanceOf(Date);
      }
      expect(await commandRepo.claimNext()).toBeNull();
    });

    it("claims the oldest first", async (ctx) => {
      const first = await seedCommand();
      const second = await seedCommand();
      if ((await foreignPending()) > 0) return ctx.skip();
      expect((await commandRepo.claimNext())!.id).toBe(first);
      expect((await commandRepo.claimNext())!.id).toBe(second);
    });

    it("settles only running commands, recording result or error", async () => {
      const pending = await seedCommand();
      await commandRepo.settle(pending, "done", { result: { summary: "x" } });
      expect(await row(pending)).toMatchObject({ status: "pending", finished_at: null });

      const ok = await seedCommand({ status: "running" });
      await commandRepo.settle(ok, "done", { result: { summary: "Moved 1 USDC", n: 2 } });
      expect(await row(ok)).toMatchObject({ status: "done", result: { summary: "Moved 1 USDC", n: 2 }, error: null, version: 2 });
      expect((await row(ok)).finished_at).not.toBeNull();

      const bad = await seedCommand({ status: "running" });
      await commandRepo.settle(bad, "failed", { error: "No open BTC position to close" });
      expect(await row(bad)).toMatchObject({ status: "failed", error: "No open BTC position to close", result: null });

      await commandRepo.settle(ok, "failed", { error: "late" }); // already settled: ignored
      expect(await row(ok)).toMatchObject({ status: "done", error: null });
    });

    it("finds stale running commands only", async () => {
      const running = await seedCommand({ status: "running" });
      const pending = await seedCommand();
      const stale = (await commandRepo.staleRunning(new Date(Date.now() + 1_000))).map((c) => c.id);
      expect(stale).toContain(running);
      expect(stale).not.toContain(pending);
      expect((await commandRepo.staleRunning(new Date(Date.now() - 60_000))).map((c) => c.id)).not.toContain(running);
    });

    it("notifies listeners when a command is inserted", async () => {
      const seen: string[] = [];
      const sub = await sql.listen("commands_created", (id) => { seen.push(id); });
      const id = await seedCommand({ status: "failed" });
      await new Promise((r) => setTimeout(r, 200));
      await sub.unlisten();
      expect(seen).toContain(id);
    });
  });

  it("lets only one process hold the leader lock", async () => {
    const { LeaderLock } = await import("../src/core/leader-lock.js");
    const { logger } = await import("../src/core/logger.js");
    const key = 900_000 + Math.floor(Math.random() * 100_000);
    const a = new LeaderLock(sql, key, logger);
    const b = new LeaderLock(sql, key, logger);
    expect(await a.tryAcquire()).toBe(true);
    expect(await b.tryAcquire()).toBe(false);
    await a.release();
    expect(await b.tryAcquire()).toBe(true);
    await b.release();
  });
});
