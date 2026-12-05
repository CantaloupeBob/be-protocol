import { beforeEach, describe, expect, it } from "vitest";
import type { Address } from "viem";
import type { AccountLog, AccountRegistry, LogSource } from "../src/chain/hyperevm.js";
import type { FundingIntent } from "../src/db/schema.js";
import { FUNDING_GIVE_UP_MS, FUNDING_LANDING_WAIT_MS } from "../src/constants.js";
import type { FundingSource, FundingStore, NewIntent } from "../src/modules/funding/funding-store.js";
import { FunderForwarder } from "../src/modules/funding/funder-forwarder.js";
import { FundingSweeper, formatUsdc } from "../src/modules/funding/funding-sweeper.js";
import { FundingWatcher, toIntent } from "../src/modules/funding/funding-watcher.js";
import {
  ACCOUNT, FakeAgentRepo, FakeInfo, FakeTraders, makeAgent, newBus, silentLog,
} from "./fakes.js";

class FakeFundingStore implements FundingStore {
  cursor = new Map<string, number>();
  intents: FundingIntent[] = [];
  private n = 0;
  async getCursor(name: string) { return this.cursor.get(name); }
  async setCursor(name: string, block: number) { this.cursor.set(name, block); }
  async insertIntent(i: NewIntent) {
    if (this.intents.some((x) => x.txHash === i.txHash && x.logIndex === i.logIndex)) return false;
    this.intents.push({
      id: `i${++this.n}`, ...i, status: "pending", sweptUsdc: null, attempts: 0, lastError: null,
      createdAt: new Date(), updatedAt: new Date(),
    });
    return true;
  }
  async pendingAccounts(sources?: FundingSource[]) {
    return [...new Set(this.intents.filter((i) => i.status === "pending" && (!sources || sources.includes(i.source))).map((i) => i.hlAccountAddress))];
  }
  async pendingFor(account: string, sources?: FundingSource[]) {
    return this.intents.filter((i) => i.hlAccountAddress === account && i.status === "pending" && (!sources || sources.includes(i.source)));
  }
  private find(id: string) { return this.intents.find((i) => i.id === id)!; }
  async markSwept(id: string, swept: string) { Object.assign(this.find(id), { status: "swept", sweptUsdc: swept }); }
  async markSkipped(id: string, reason: string) { Object.assign(this.find(id), { status: "skipped", lastError: reason }); }
  async recordFailure(id: string, error: string, max: number) {
    const i = this.find(id);
    i.attempts++; i.lastError = error;
    if (i.attempts >= max) i.status = "failed";
  }
}

const borrowLog = (over: Partial<Extract<AccountLog, { event: "Borrowed" }>> = {}): AccountLog => ({
  event: "Borrowed", address: ACCOUNT, txHash: "0xaa", logIndex: 0, blockNumber: 10,
  marginAmount: 500_000_000n, marginToPerp: false, ...over,
});

describe("toIntent", () => {
  it("records margin that landed in Core spot", () => {
    expect(toIntent(borrowLog())).toEqual({
      hlAccountAddress: ACCOUNT, txHash: "0xaa", logIndex: 0, source: "borrow", amountUsdc: "500",
    });
    expect(toIntent({
      event: "HlCoreMarginDeposited", address: ACCOUNT, txHash: "0xbb", logIndex: 2, blockNumber: 1,
      amount: 1_500_000n, toPerp: false,
    })).toMatchObject({ source: "deposit", amountUsdc: "1.5" });
  });

  it("in funder mode records borrow margin even though the contract reports it as going to perp", () => {
    expect(toIntent(borrowLog({ marginToPerp: true }), true)).toMatchObject({ source: "borrow", amountUsdc: "500" });
    expect(toIntent(borrowLog({ marginAmount: 0n }), true)).toBeNull();
    expect(toIntent({
      event: "HlCoreMarginDeposited", address: ACCOUNT, txHash: "0xbb", logIndex: 0, blockNumber: 1, amount: 3_000_000n, toPerp: true,
    }, true)).toMatchObject({ source: "deposit", amountUsdc: "3" });
  });

  it("ignores margin that already went to perp, and zero margin", () => {
    expect(toIntent(borrowLog({ marginToPerp: true }))).toBeNull();
    expect(toIntent(borrowLog({ marginAmount: 0n }))).toBeNull();
    expect(toIntent({
      event: "HlCoreMarginDeposited", address: ACCOUNT, txHash: "0xbb", logIndex: 0, blockNumber: 1,
      amount: 1n, toPerp: true,
    })).toBeNull();
  });
});

describe("FundingWatcher", () => {
  function setup(logs: AccountLog[], head = 100, accounts: Address[] = [ACCOUNT], chunkBlocks?: number) {
    const store = new FakeFundingStore();
    const requests: [number, number][] = [];
    const source: LogSource = {
      latestBlock: async () => head,
      accountLogs: async (from, to) => { requests.push([from, to]); return logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to); },
    };
    const registry: AccountRegistry = {
      ownerOf: async () => null,
      isAccount: async (a) => accounts.includes(a),
    };
    const bus = newBus();
    const changed: string[] = [];
    bus.on("funding.changed", (e) => { changed.push(e.hlAccount); });
    const watcher = new FundingWatcher(source, registry, store, bus, silentLog, 0, chunkBlocks);
    return { store, requests, watcher, changed };
  }

  it("records intents, advances the cursor, and never double-counts a replay", async () => {
    const { store, watcher, changed } = setup([borrowLog()]);
    expect(await watcher.poll()).toBe(1);
    expect(store.cursor.get("account_events")).toBe(100);
    expect(changed).toEqual([ACCOUNT]);

    store.cursor.clear(); // simulate a lost cursor: the unique (tx, log) key protects us
    expect(await watcher.poll()).toBe(0);
    expect(store.intents).toHaveLength(1);
  });

  it("scans in bounded chunks from the cursor", async () => {
    const { store, watcher, requests } = setup([], 1_200);
    store.cursor.set("account_events", 99);
    await watcher.poll();
    expect(requests).toEqual([[100, 599], [600, 1099], [1100, 1200]]);
  });

  it("honours a smaller chunk size for RPCs that cap eth_getLogs ranges", async () => {
    const { store, watcher, requests } = setup([], 25, [ACCOUNT], 10);
    store.cursor.set("account_events", 4);
    await watcher.poll();
    expect(requests).toEqual([[5, 14], [15, 24], [25, 25]]);
  });

  it("ignores Account-shaped events emitted by anything that isn't an Account", async () => {
    const impostor = "0x5555555555555555555555555555555555555555" as Address;
    const { store, watcher } = setup([borrowLog({ address: impostor })]);
    expect(await watcher.poll()).toBe(0);
    expect(store.intents).toEqual([]);
    expect(store.cursor.get("account_events")).toBe(100);
  });
});

describe("FundingSweeper", () => {
  let store: FakeFundingStore;
  let info: FakeInfo;
  let traders: FakeTraders;
  let agents: FakeAgentRepo;
  let clock: number;
  let sweeper: FundingSweeper;

  const addIntent = async (amount: string, ageMs = 0, n = store.intents.length) => {
    await store.insertIntent({ hlAccountAddress: ACCOUNT, source: "borrow", amountUsdc: amount, txHash: `0x${n}`, logIndex: 0 });
    store.intents[store.intents.length - 1]!.createdAt = new Date(clock - ageMs);
  };
  const status = () => store.intents.map((i) => i.status);

  beforeEach(() => {
    store = new FakeFundingStore();
    info = new FakeInfo();
    traders = new FakeTraders();
    agents = new FakeAgentRepo();
    agents.agents.set("a", makeAgent());
    clock = 1_000_000_000;
    sweeper = new FundingSweeper({
      bus: newBus(), log: silentLog, store, agents, info, traders, keyOf: () => "0xdeadbeef", now: () => clock,
    });
  });

  it("moves the intent's amount from spot to perp, to the Account itself", async () => {
    await addIntent("500");
    info.spot = 800; // more than the intent: only the intent's share moves
    await sweeper.sweepAll();
    expect(traders.trader.transfers).toEqual([{ account: ACCOUNT, token: "USDC:0xabc", amount: "500" }]);
    expect(store.intents[0]).toMatchObject({ status: "swept", sweptUsdc: "500" });
  });

  it("does not move spot funds that no intent accounts for", async () => {
    info.spot = 800;
    await sweeper.sweepAll();
    expect(traders.trader.transfers).toEqual([]);
  });

  it("waits for an agent, then for the agent to be approved", async () => {
    await addIntent("500");
    info.spot = 500;
    agents.agents.clear();
    await sweeper.sweepAll();
    agents.agents.set("a", makeAgent());
    info.approved = false;
    await sweeper.sweepAll();
    expect(traders.trader.transfers).toEqual([]);
    expect(status()).toEqual(["pending"]);

    info.approved = true;
    await sweeper.sweepAll();
    expect(status()).toEqual(["swept"]);
  });

  it("waits for bridged funds to land, then sweeps what arrived (net of Core's activation fee)", async () => {
    await addIntent("500");
    info.spot = 0;
    await sweeper.sweepAll();
    info.spot = 499; // 1 USDC activation fee taken
    await sweeper.sweepAll();
    expect(status()).toEqual(["pending"]); // still within the landing window

    clock += FUNDING_LANDING_WAIT_MS;
    await sweeper.sweepAll();
    expect(traders.trader.transfers.map((t) => t.amount)).toEqual(["499"]);
    expect(store.intents[0]).toMatchObject({ status: "swept", sweptUsdc: "499" });
  });

  it("does not double-spend one balance across several intents", async () => {
    await addIntent("300", 0, 1);
    await addIntent("300", 0, 2);
    info.spot = 400;
    await sweeper.sweepAll();
    // the first is covered; the second must wait for its own funds
    expect(traders.trader.transfers.map((t) => t.amount)).toEqual(["300"]);
    expect(status()).toEqual(["swept", "pending"]);
  });

  it("gives up on an intent whose funds are gone (the user moved them back out)", async () => {
    await addIntent("500", FUNDING_GIVE_UP_MS + 1);
    info.spot = 0;
    await sweeper.sweepAll();
    expect(store.intents[0]).toMatchObject({ status: "skipped", lastError: "Nothing left in Core spot to move" });
  });

  it("retries a failed transfer and eventually marks it failed", async () => {
    await addIntent("500");
    info.spot = 500;
    traders.trader.failTransfer = new Error("exchange said no");
    for (let i = 0; i < 10; i++) await sweeper.sweepAll();
    expect(store.intents[0]).toMatchObject({ status: "failed", attempts: 10, lastError: "exchange said no" });
  });

  it("is triggered immediately by funding.changed", async () => {
    const bus = newBus();
    const s = new FundingSweeper({ bus, log: silentLog, store, agents, info, traders, keyOf: () => "0xdeadbeef", now: () => clock });
    await addIntent("100");
    info.spot = 100;
    bus.emit("funding.changed", { hlAccount: ACCOUNT });
    await new Promise((r) => setTimeout(r, 10));
    expect(status()).toEqual(["swept"]);
    void s;
  });
});

describe("formatUsdc", () => {
  it("floors to 6 decimals and trims zeros", () => {
    expect(formatUsdc(499)).toBe("499");
    expect(formatUsdc(0.1234567)).toBe("0.123456");
    expect(formatUsdc(1.0000004)).toBe("1");
    expect(formatUsdc(2.5)).toBe("2.5");
  });
});

describe("FunderForwarder", () => {
  const FUNDER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
  let store: FakeFundingStore;
  let info: FakeInfo;
  let traders: FakeTraders;
  let forwarder: FunderForwarder;

  const addIntent = (amount: string, source: FundingSource = "borrow", n = store.intents.length) =>
    store.insertIntent({ hlAccountAddress: ACCOUNT, source, amountUsdc: amount, txHash: `0x${n}`, logIndex: 0 });

  beforeEach(() => {
    store = new FakeFundingStore();
    info = new FakeInfo();
    traders = new FakeTraders();
    forwarder = new FunderForwarder({ bus: newBus(), log: silentLog, store, info, traders, funderKey: FUNDER_KEY });
  });

  it("pays the borrow margin from the funder's perp balance to the Account's perp balance", async () => {
    await addIntent("10");
    await forwarder.forwardAll();
    expect(traders.funderPayouts).toEqual([{ destination: ACCOUNT, token: "USDC:0xabc", amount: "10" }]);
    expect(store.intents[0]).toMatchObject({ status: "swept", sweptUsdc: "10" });
  });

  it("leaves the intent pending while the funder's perp balance is too low", async () => {
    await addIntent("10");
    info.state = { accountValue: 5, withdrawable: 5, positions: [] };
    await forwarder.forwardAll();
    expect(traders.funderPayouts).toEqual([]);
    expect(store.intents[0]!.status).toBe("pending");
  });

  it("counts a refused payout as an attempt and keeps order", async () => {
    await addIntent("10");
    await addIntent("20");
    traders.failFunder = new Error("rejected");
    await forwarder.forwardAll();
    expect(store.intents.map((i) => i.attempts)).toEqual([1, 0]);
    expect(store.intents.map((i) => i.status)).toEqual(["pending", "pending"]);
  });

  it("pays deposit intents too", async () => {
    await addIntent("3", "deposit");
    await forwarder.forwardAll();
    expect(traders.funderPayouts).toEqual([{ destination: ACCOUNT, token: "USDC:0xabc", amount: "3" }]);
  });

  it("makes the sweeper skip borrow intents when it is limited to deposits", async () => {
    await addIntent("10");
    const agents = new FakeAgentRepo();
    agents.agents.set("a", makeAgent());
    info.spot = 10;
    const sweeper = new FundingSweeper({
      bus: newBus(), log: silentLog, store, agents, info, traders, keyOf: () => "0xdeadbeef", sources: ["deposit"],
    });
    await sweeper.sweepAll();
    expect(traders.trader.transfers).toEqual([]);
  });
});
