# be-protocol

Execution backend for the protocol. It watches Hyperliquid prices, fires the
triggers that `api-protocol` stores, places the orders with each Account's
agent key, and moves bridged loan margin from Core spot to perp.

See `PLAN.md` for the design and the reasoning behind it.

Stack: Node 22+, TypeScript, `@nktkas/hyperliquid`, viem, Drizzle + Postgres, pino, vitest.

## What it does
```
Hyperliquid WS ──> PriceFeed ──price.tick──> TriggerEngine ──trigger.fired──> OrderExecutor ──> Hyperliquid
                   (1 sub per asset)         (heaps per asset)               (claim, preflight, entry, TP/SL)
Postgres NOTIFY ─> TriggerSync ──────────────────^
API inserts `commands` ─NOTIFY + 2 s poll─> CommandWorker ──(same per-Account queue)──> Hyperliquid
HyperEVM logs ──> FundingWatcher ──> funding_intents ──> FundingSweeper ──> Hyperliquid (agent: spot -> perp)
```
- **Triggers.** Only assets that have active triggers are subscribed. Each asset's triggers sit in heaps (above/below
  levels, and `price_move` windows), so a tick costs O(1) per heap, not a scan of every trigger. A silent feed goes stale
  after 5 s and nothing fires on it; move windows are reset across the gap.
- **Execution.** `active -> executing` is an atomic, version-checked DB update, so a trigger runs at most once even
  across processes. Per Account, executions are serialised. Order ids (`cloid`) are derived from the trigger id, so a
  retry or crash can ask the exchange what happened instead of guessing. Every request and answer is in `trigger_executions`.
- **Funding.** `Account.borrow` (first borrow) and `depositHlCoreMargin(toPerp=false)` leave margin in Core spot. The
  watcher records those events as intents; the sweeper moves **exactly that amount** (never "whatever is in spot") to
  perp with `agentSendAsset` once the agent is approved. So it can't fight a user who is moving funds back out.
- **Commands.** Things a user wants done *now*, written by `api-protocol` to `commands` (`pending`) and executed here with the
  Account's agent: `open_position`, `close_position`, `cancel_orders`, `transfer` (spot <-> perp). The worker claims
  `pending -> running` atomically (`FOR UPDATE SKIP LOCKED`), runs the same safety checks as a trigger (agent active, is the
  command's agent, approved on Hyperliquid, Account still owned by `userAddress`), then settles `done` (`result.summary` + details)
  or `failed` (`error`, a short user-facing message). The per-Account queue is **shared with the trigger executor**, so a
  command and a trigger on one Account never interleave. Orders carry `cloid`s derived from the command id, so a restart can ask
  the exchange what happened; cancels and transfers can't be looked up, so a restart fails them ("Interrupted by a restart; check
  the Account") instead of re-running them. A command that waited more than 5 minutes is failed as expired, not run late.
- **Account discovery** is not done here: `idx-protocol` (a Ponder indexer) follows `CreateAccount` / `OwnershipTransferred` and the API reads it.
- **One active instance.** A Postgres advisory lock; a second instance stands by, and a lost lock exits the process.

## Setup
```
npm install
cp <env below> .env
npm run dev                 # health: http://localhost:3100/health
npm test                    # unit tests (fakes)
```
The schema and migrations belong to `api-protocol` (`npm run db:migrate` there). `src/db/schema.ts` and
`src/lib/crypto.ts` are byte-identical copies; after changing them in `api-protocol` run `npm run sync-shared`
(a test fails if they drift).

DB-backed tests need a migrated Postgres:
```
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/api_protocol npm test
```
Read-only check of the Hyperliquid integration against testnet (no keys, no orders): `npx tsx scripts/smoke-testnet.ts`.

## Environment
| Variable | |
|---|---|
| `DATABASE_URL` | required; a direct (non-pooled) connection, since `LISTEN/NOTIFY` and the advisory lock need a session |
| `MASTER_KEY` | required; the same key `api-protocol` encrypts agent keys with |
| `ACCOUNT_FACTORY_ADDRESS` | required; the deployed `AccountFactory` |
| `HL_NETWORK` | `Testnet` (default) or `Mainnet` |
| `HYPEREVM_RPC_URL` | optional; defaults to the public RPC for `HL_NETWORK` |
| `EVM_START_BLOCK` | optional; first block to scan on a fresh database (default: the chain head, so older borrows are not swept) |
| `HEALTH_PORT`, `LOG_LEVEL` | optional (3100, info) |

## Behaviour worth knowing
- `sizeUsdc` is **notional**; margin needed = `sizeUsdc / leverage` (+2% buffer). `isLong` means *buy*, so with `reduceOnly` it closes a short.
- A trigger fails immediately (no retry) on insufficient free margin, a missing position to reduce, an order under Hyperliquid's $10 minimum, a revoked/expired agent, or an Account that changed owner. The reason is in `failure_reason`.
- `takeProfitPct` / `stopLossPct` are **price moves from the entry fill price**, not returns on margin. They are placed as reduce-only
  trigger-market orders after the fill. If the entry fills but a TP/SL can't be placed, the trigger is `executed` with a
  warning in `failure_reason` (check it).
- Entry orders are IOC limits `maxSlippageBps` through the mark price at fire time.
- On restart, triggers left `executing` are settled by asking the exchange for the entry order by `cloid`.
- Commands reuse the trigger semantics: `open_position` is a trigger firing immediately (margin check, leverage, IOC entry at the
  current mid +/- `maxSlippageBps`, then reduce-only TP/SL from the fill price). `close_position` sends a reduce-only IOC for
  `|szi| * percent / 100` (rounded down; fails if that is zero or there is no position) and, with `cancelOrders` at 100% and a full
  fill, cancels the asset's resting orders (TP/SL included). `transfer` is an agent-signed `agentSendAsset` whose destination is
  **always the Account itself**; it checks the source balance first. It assumes `agentSendAsset` works for contract Accounts both ways.
- Open orders come from `frontendOpenOrders` (includes untriggered TP/SL trigger orders). Spot orders are never cancelled by `cancel_orders`.
- Margin bridged to perp directly by `borrow` (Account already activated) needs no sweep; only margin that landed in spot does.

## Not built yet
- `hl-state` / `exit-plan` read endpoints.
- Metrics/alerting beyond logs and `/health`; notifications to users.
- A testnet end-to-end run with a real Account, agent and order (only read-only paths were exercised live).
