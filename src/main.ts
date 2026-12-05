import { createEvmClient, EvmAccounts, EvmLogSource } from "./chain/hyperevm.js";
import { config } from "./config.js";
import {
  FUNDER_ADDRESS,
  LEADER_LOCK_KEY,
  LEADER_RETRY_MS,
  STALE_EXECUTING_MS,
} from "./constants.js";
import { AccountQueue } from "./core/account-queue.js";
import { EventBus } from "./core/event-bus.js";
import { LeaderLock } from "./core/leader-lock.js";
import { logger } from "./core/logger.js";
import { db, sql } from "./db/client.js";
import { startHealthServer } from "./http/health.js";
import { createHyperliquidClients } from "./hl/clients.js";
import { SdkInfo } from "./hl/info.js";
import { PriceFeed } from "./hl/price-feed.js";
import { SdkTraderFactory } from "./hl/trader.js";
import { initCrypto } from "./lib/crypto.js";
import { CommandExecutor } from "./modules/commands/executor.js";
import { DbCommandRepo } from "./modules/commands/repo.js";
import { CommandWorker } from "./modules/commands/worker.js";
import { FunderForwarder, FUNDER_SOURCES } from "./modules/funding/funder-forwarder.js";
import { DbFundingStore } from "./modules/funding/funding-store.js";
import { FundingSweeper } from "./modules/funding/funding-sweeper.js";
import { FundingWatcher } from "./modules/funding/funding-watcher.js";
import { TriggerEngine } from "./modules/triggers/engine/engine.js";
import { OrderExecutor } from "./modules/triggers/executor.js";
import { DbAgentRepo, DbExecutionLog, DbTriggerRepo } from "./modules/triggers/repo.js";
import { TriggerSync } from "./modules/triggers/trigger-sync.js";

const startedAt = Date.now();
await initCrypto(config.masterKey);

// Only one instance may act at a time (two would race on funding transfers).
const lock = new LeaderLock(sql, LEADER_LOCK_KEY, logger);
while (!(await lock.tryAcquire())) {
  logger.info("another instance is active; standing by");
  await new Promise((r) => setTimeout(r, LEADER_RETRY_MS));
}
logger.info({ network: config.isTestnet ? "testnet" : "mainnet" }, "acquired leadership; starting");
lock.watch(() => process.exit(1));

const clients = createHyperliquidClients(config.isTestnet);
const bus = new EventBus(logger);
const evm = createEvmClient(config.evmRpcUrl);
const accounts = new EvmAccounts(evm, config.accountFactoryAddress);
const info = new SdkInfo(clients.info);
const traders = new SdkTraderFactory(clients.http);

const triggerRepo = new DbTriggerRepo(db);
const agentRepo = new DbAgentRepo(db);
// One queue for everything that signs for an Account, so triggers and user commands never interleave.
const accountQueue = new AccountQueue();

// ── trigger pipeline: prices -> engine -> executor ──
const feed = new PriceFeed(clients.subscriptions, bus, logger);
const engine = new TriggerEngine(bus, feed);
const executor = new OrderExecutor({
  bus,
  log: logger,
  triggers: triggerRepo,
  executions: new DbExecutionLog(db),
  agents: agentRepo,
  info,
  traders,
  owners: accounts,
  queue: accountQueue,
});
const recoverStale = () =>
  executor
    .recoverInterrupted(new Date(Date.now() - STALE_EXECUTING_MS))
    .then((n) => n > 0 && logger.warn({ recovered: n }, "settled interrupted triggers"))
    .catch((err) => logger.error({ err }, "recovery failed"));
await recoverStale();
const recoveryTimer = setInterval(recoverStale, STALE_EXECUTING_MS);

// ── commands: API-created user actions (open/close position, cancel orders, transfers) ──
const commandWorker = new CommandWorker({
  repo: new DbCommandRepo(db),
  executor: new CommandExecutor({ agents: agentRepo, info, traders, owners: accounts }),
  queue: accountQueue,
  listen: (c, cb) => sql.listen(c, cb),
  log: logger,
});
const recoverStaleCommands = () =>
  commandWorker
    .recoverInterrupted(new Date(Date.now() - STALE_EXECUTING_MS))
    .then((n) => n > 0 && logger.warn({ recovered: n }, "settled interrupted commands"))
    .catch((err) => logger.error({ err }, "command recovery failed"));
await recoverStaleCommands();
const commandRecoveryTimer = setInterval(recoverStaleCommands, STALE_EXECUTING_MS);

const sync = new TriggerSync(triggerRepo, engine, bus, (c, cb) => sql.listen(c, cb), logger);
feed.start();
await sync.start();
await commandWorker.start();

// ── funding: Account events -> intents -> spot-to-perp transfers ──
const fundingStore = new DbFundingStore(db);
const watcher = new FundingWatcher(
  new EvmLogSource(evm),
  accounts,
  fundingStore,
  bus,
  logger,
  config.evmStartBlock,
  config.evmLogChunkBlocks,
  config.evmPollIntervalMs,
  Boolean(config.funderPrivateKey),
);
// With a funder configured it pays out borrow and deposit margin, so the spot-to-perp sweeper stays idle.
const sweeper = new FundingSweeper({ bus, log: logger, store: fundingStore, agents: agentRepo, info, traders });
const forwarder = config.funderPrivateKey
  ? new FunderForwarder({ bus, log: logger, store: fundingStore, info, traders, funderKey: config.funderPrivateKey })
  : undefined;
if (forwarder && forwarder.funder.toLowerCase() !== FUNDER_ADDRESS.toLowerCase()) {
  throw new Error(`FUNDER_PRIVATE_KEY is for ${forwarder.funder}, but Account.borrow pays ${FUNDER_ADDRESS}`);
}
if (forwarder) logger.info({ funder: forwarder.funder, sources: FUNDER_SOURCES }, "funder forwarding enabled");
watcher.start();
if (forwarder) forwarder.start();
else sweeper.start();

const health = startHealthServer(config.healthPort, () => ({
  status: "ok",
  uptimeS: Math.round((Date.now() - startedAt) / 1000),
  triggers: { total: engine.size, byAsset: engine.stats() },
  feeds: feed.status(),
}));
logger.info({ healthPort: config.healthPort }, "be-protocol running");

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, "shutting down");
  health.close();
  watcher.stop();
  sweeper.stop();
  forwarder?.stop();
  clearInterval(recoveryTimer);
  clearInterval(commandRecoveryTimer);
  await sync.stop();
  await commandWorker.stop(); // no new commands are claimed
  await feed.stop(); // no new prices, so nothing new fires
  await commandWorker.idle();
  await executor.idle(); // let in-flight executions finish
  clients.ws.close();
  await lock.release();
  await sql.end();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
