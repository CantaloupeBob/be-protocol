import type { Address, Hex } from "viem";
import { EventBus } from "../src/core/event-bus.js";
import type { Agent, Command, Trigger } from "../src/db/schema.js";
import type {
  AgentTrader,
  AssetMeta,
  CancelOutcome,
  CloidStatus,
  HlInfo,
  OpenOrder,
  OrderOutcome,
  OrderSpec,
  PerpState,
  TraderFactory,
} from "../src/hl/ports.js";
import type { CommandRepo } from "../src/modules/commands/repo.js";
import type { AgentRepo, ExecutionLog, ExecutionRecord, TriggerRepo } from "../src/modules/triggers/repo.js";

export const silentLog = (() => {
  const l: any = {
    error() {}, warn() {}, info() {}, debug() {}, trace() {}, fatal() {},
    child: () => l,
  };
  return l;
})();

export const newBus = () => new EventBus(silentLog);

export const USER = "0x1111111111111111111111111111111111111111" as Address;
export const ACCOUNT = "0x2222222222222222222222222222222222222222" as Address;
export const AGENT_ADDR = "0x3333333333333333333333333333333333333333" as Address;

export const BTC: AssetMeta = { name: "BTC", index: 3, szDecimals: 5, maxLeverage: 40, isDelisted: false };

let counter = 0;
export function makeTrigger(over: Partial<Trigger> = {}): Trigger {
  const n = ++counter;
  const now = new Date();
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    userAddress: USER,
    hlAccountAddress: ACCOUNT,
    agentId: "agent-1",
    status: "active",
    asset: "BTC",
    isLong: true,
    sizeUsdc: "1000.000000",
    sizeBase: null,
    leverage: 5,
    marginMode: "cross",
    reduceOnly: false,
    maxSlippageBps: 100,
    takeProfitPct: null,
    stopLossPct: null,
    conditionType: "price",
    triggerPrice: "100000.000000000000",
    priceDirection: "above",
    moveBps: null,
    moveWindowMs: null,
    moveDirection: null,
    expiresAt: null,
    version: 1,
    triggeredAt: null,
    executedAt: null,
    failureReason: null,
    createdAt: now,
    updatedAt: now,
    cancelledAt: null,
    ...over,
  };
}

let commandCounter = 0;
export function makeCommand(over: Partial<Command> = {}): Command {
  const n = ++commandCounter;
  const now = new Date();
  return {
    id: `11111111-0000-4000-8000-${String(n).padStart(12, "0")}`,
    userAddress: USER,
    hlAccountAddress: ACCOUNT,
    agentId: "agent-1",
    type: "open_position",
    params: {
      asset: "BTC", isLong: true, sizeUsdc: "1000", leverage: 5, marginMode: "cross",
      maxSlippageBps: 100, takeProfitPct: null, stopLossPct: null,
    },
    status: "pending",
    result: null,
    error: null,
    version: 1,
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    updatedAt: now,
    ...over,
  };
}

export class FakeCommandRepo implements CommandRepo {
  rows = new Map<string, Command>();
  add(c: Command) { this.rows.set(c.id, c); return c; }
  async claimNext() {
    const next = [...this.rows.values()].filter((c) => c.status === "pending").sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
    if (!next) return null;
    const claimed = { ...next, status: "running" as const, version: next.version + 1, startedAt: new Date() };
    this.rows.set(next.id, claimed);
    return claimed;
  }
  async settle(id: string, status: "done" | "failed", o: { result?: unknown; error?: string } = {}) {
    const c = this.rows.get(id)!;
    if (c.status !== "running") return;
    this.rows.set(id, { ...c, status, result: (o.result ?? null) as Command["result"], error: o.error ?? null, finishedAt: new Date(), version: c.version + 1 });
  }
  async staleRunning() { return [...this.rows.values()].filter((c) => c.status === "running"); }
}

export class FakeTriggerRepo implements TriggerRepo {
  rows = new Map<string, Trigger>();
  add(t: Trigger) { this.rows.set(t.id, t); return t; }
  async loadActive() { return [...this.rows.values()].filter((t) => t.status === "active"); }
  async loadById(id: string) { return this.rows.get(id); }
  async claim(id: string, version: number) {
    const t = this.rows.get(id);
    if (!t || t.status !== "active" || t.version !== version) return null;
    const claimed = { ...t, status: "executing" as const, version: version + 1, triggeredAt: new Date() };
    this.rows.set(id, claimed);
    return claimed;
  }
  async settle(id: string, status: "executed" | "failed", reason?: string) {
    const t = this.rows.get(id)!;
    this.rows.set(id, { ...t, status, failureReason: reason ?? null, version: t.version + 1 });
  }
  async expireDue() {
    const due = [...this.rows.values()].filter((t) => t.status === "active" && t.expiresAt && t.expiresAt <= new Date());
    due.forEach((t) => this.rows.set(t.id, { ...t, status: "expired" }));
    return due.map((t) => t.id);
  }
  async staleExecuting() { return [...this.rows.values()].filter((t) => t.status === "executing"); }
}

export class FakeExecutionLog implements ExecutionLog {
  records: ExecutionRecord[] = [];
  async record(e: ExecutionRecord) { this.records.push(e); }
  kinds() { return this.records.map((r) => r.kind); }
}

export class FakeAgentRepo implements AgentRepo {
  agents = new Map<string, Agent>();
  async findActiveById(id: string) { return this.agents.get(id); }
  async findActiveByAccount(account: string) {
    return [...this.agents.values()].find((a) => a.hlAccountAddress.toLowerCase() === account.toLowerCase() && a.status === "active");
  }
}

export function makeAgent(over: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1", userAddress: USER, hlAccountAddress: ACCOUNT, agentAddress: AGENT_ADDR,
    name: "ap-test", status: "active",
    encryptedPrivateKey: "x", privateKeyNonce: "x", encryptedDek: "x", dekNonce: "x",
    createdAt: new Date(), revokedAt: null, ...over,
  };
}

export class FakeInfo implements HlInfo {
  meta: Record<string, AssetMeta> = { BTC };
  state: PerpState = { accountValue: 10_000, withdrawable: 10_000, positions: [] };
  spot = 0;
  approved = true;
  cloids = new Map<string, CloidStatus>();
  failSpot = false;
  mids: Record<string, number> = { BTC: 100_000 };
  orders: OpenOrder[] = [];
  async assetMeta(name: string) { return this.meta[name]; }
  async perpState() { return this.state; }
  async spotUsdcAvailable() { if (this.failSpot) throw new Error("info down"); return this.spot; }
  async usdcToken() { return "USDC:0xabc"; }
  async isAgentApproved() { return this.approved; }
  async orderStatusByCloid(_a: Address, cloid: Hex): Promise<CloidStatus> {
    return this.cloids.get(cloid) ?? { found: false };
  }
  async midPrice(asset: string) {
    const mid = this.mids[asset];
    if (mid === undefined) throw new Error(`No mid price for ${asset}`);
    return mid;
  }
  async openOrders() { return this.orders; }
}

export class FakeTrader implements AgentTrader {
  calls: string[] = [];
  orders: OrderSpec[] = [];
  leverage: { asset: number; isCross: boolean; leverage: number }[] = [];
  transfers: { account: Address; token: string; amount: string }[] = [];
  /** Answers by order kind; default is a full fill at the order's price. */
  respond: (o: OrderSpec) => OrderOutcome | Promise<OrderOutcome> = (o) =>
    o.type.kind === "ioc"
      ? { kind: "filled", totalSz: o.size, avgPx: o.price, oid: 1 }
      : { kind: "resting", oid: 2 };
  throwOnOrder?: (o: OrderSpec) => Error | undefined;
  delayMs = 0;
  failTransfer?: Error;
  /** perp -> spot transfers (spot -> perp ones are in `transfers`). */
  perpToSpot: { account: Address; token: string; amount: string }[] = [];
  cancels: { asset: number; oid: number }[][] = [];
  /** Answers a cancel request; default cancels everything. */
  cancelRespond: (orders: { asset: number; oid: number }[]) => CancelOutcome = (orders) => ({ cancelled: orders.map((o) => o.oid), failed: [] });
  throwOnCancel?: Error;

  private async pause() { if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs)); }

  async updateLeverage(p: { asset: number; isCross: boolean; leverage: number }) {
    this.calls.push("leverage:start"); await this.pause(); this.calls.push("leverage:end");
    this.leverage.push(p);
  }
  async placeOrder(o: OrderSpec) {
    this.calls.push(`order:${o.type.kind}:start`); await this.pause(); this.calls.push(`order:${o.type.kind}:end`);
    const err = this.throwOnOrder?.(o);
    if (err) throw err;
    this.orders.push(o);
    return this.respond(o);
  }
  async sendSpotToPerp(p: { account: Address; token: string; amount: string }) {
    if (this.failTransfer) throw this.failTransfer;
    this.transfers.push(p);
  }
  async sendPerpToSpot(p: { account: Address; token: string; amount: string }) {
    if (this.failTransfer) throw this.failTransfer;
    this.perpToSpot.push(p);
  }
  async cancelOrders(orders: { asset: number; oid: number }[]) {
    this.calls.push("cancel:start"); await this.pause(); this.calls.push("cancel:end");
    if (this.throwOnCancel) throw this.throwOnCancel;
    this.cancels.push(orders);
    return this.cancelRespond(orders);
  }
}

export class FakeTraders implements TraderFactory {
  constructor(public trader = new FakeTrader()) {}
  keys: Hex[] = [];
  funderPayouts: { destination: Address; token: string; amount: string }[] = [];
  failFunder?: Error;
  forAgent(key: Hex) { this.keys.push(key); return this.trader; }
  forFunder(key: Hex) {
    this.keys.push(key);
    return {
      sendPerpUsdc: async (p: { destination: Address; token: string; amount: string }) => {
        if (this.failFunder) throw this.failFunder;
        this.funderPayouts.push(p);
      },
    };
  }
}
