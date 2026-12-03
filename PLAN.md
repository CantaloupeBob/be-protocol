# be-protocol: execution backend plan

> **Status.** The backend described here is built (see `README.md`): price feed, trigger engine, executor, funding
> watcher/sweeper, leader lock and health endpoint, with 96 tests plus a live read-only testnet smoke test.
> **Working assumption (revise if wrong):** an agent can move USDC between Core spot and perp for the Account via
> `agentSendAsset` (destination = the Account itself). It has not been verified on-chain for a contract Account. If it
> fails, the fallback is the operator-callable `Account.sweepSpotToPerp` described in 0.2b, and only
> `FundingSweeper` / `AgentTrader.sendSpotToPerp` change.
> **Not built yet:** the command worker and frontend endpoints (section 5), metrics/alerts, notifications.

Scope: the off-chain executor that (1) moves bridged loan funds into the user's HL perp account,
(2) watches prices and fires triggers, (3) places orders with the user's approved agent key, and
(4) services frontend-initiated fund movements. Liquidations are out of scope.

SDK: `@nktkas/hyperliquid` (`ExchangeClient`, `InfoClient`, `SubscriptionClient`, `HttpTransport`,
`WebSocketTransport`). Check exact method signatures against the installed version before coding.

---

## 0. Findings that change the design

These come from reading `Account.sol`, `AccountFactory.sol` and `api-protocol`. Items 1-3 need a
decision before any code is written.

### 0.1 The HL user is the Account contract, not the user's EOA (RESOLVED in api-protocol)
- `Account.enableTradingOnHlCore()` calls `CoreWriterLib.addApiWallet`, so the agent is approved
  for the **Account contract's address** on HyperCore. All balances, positions and orders live under that address.
- `api-protocol` keys everything on `userAddress`, the EOA that signs EIP-712. `isAgentApproved(user, agent)`
  queries `extraAgents` with that EOA, so it will return `false` for contract-based accounts.
- **Done:** `agents.hl_account_address` and `triggers.hl_account_address` (NOT NULL, migration `0001`).
  - Agents and triggers can only be created for an Account the signer owns, verified on-chain via
    `AccountFactory.accountToUser` on create (and on trigger update). No Account means no agent and no triggers.
  - One live agent per Account (a user with several Accounts can run one per Account).
  - All HL reads (`extraAgents`, `clearinghouseState`, open orders) use the Account address.
  - `user_address` stays for auth and ownership only. The executor trades, reads state and checks approval for
    `hl_account_address`.
  - Not covered: the backend should also re-check `accountToUser` before executing, since the owner can change after a trigger is created.

### 0.2 Spot-to-perp: the HL API can do it with the agent, but it needs verification
- `usdClassTransfer` is an EIP-712 user-signed action. A contract can't sign it and an agent can't either.
- The SDK has `agentSendAsset`, an agent-signed L1 `sendAsset` with `sourceDex` / `destinationDex` of `"spot"` or `""` (perp).
  - That would be the path for requirement #1, and it matches your point that it needs trading enabled and an approved agent.
  - **Spike before building on it:** confirm on testnet that `agentSendAsset` spot to perp works for a
    contract-owned account, and confirm whether `destination` can be restricted to the account itself.
  - **Security:** if the agent can send to arbitrary destinations, a leaked agent key can drain funds.
    The executor must hard-code `destination = hlAccountAddress` and use only the transfer types it needs.
  - If agents can send elsewhere, consider the contract fallback in 0.2b.
- **0.2b Contract fallback:** `Account.sweepSpotToPerp(amount)` using `CoreWriterLib.transferUsdClass(amount, true)`,
  callable by an `operator` role, so the keeper sends an EVM tx instead of an HL API call.
- **0.2c Alternative:** `agentSetAbstraction("u")` (unified account). Spot USDC then backs perps directly and no
  transfer is needed. It changes the accounting assumptions in `getHlCoreBalances` and `sweepPerpToSpot`, so don't
  adopt it without a contract review.
- Note: after the first activation, `borrow()` already bridges margin straight to perp via
  `bridgeUsdcToCoreFor(..., DEFAULT_PERP_DEX)` when `coreUserExists`. The sweep is mainly needed for the **first
  borrow** (Core user not yet activated, so funds land in spot) and for `depositHlCoreMargin(toPerp=false)`.

### 0.3 The user has no way to get funds back out (RESOLVED in the contracts)
- Before: `bridgeUsdcToEvm` and `sweepPerpToSpot` were `onlyCreditor` (liquidation hooks), so the owner had no exit path, and
  USDC bridged back lands **in the Account**, where only `sendUsdc` (`onlyCreditor`) could move it.
- `repay()` and `withdrawCol()` are **unchanged**. Added owner-only functions on `Account`:
  - `withdrawPerpToSpot(uint64 amount)`: free perp to Core spot (capped at `freePerp()`; value-neutral for the loan).
  - `bridgeHlCoreToEvm(uint256 amount)`: Core spot to the Account's EVM balance. With debt outstanding it is checked against
    LTV via the new `Creditor.validateCoreWithdrawal`. Core actions land asynchronously, so for `CORE_EXIT_WINDOW` (1 min)
    the submitted amount is subtracted from the spot balance `getHlCoreBalances()` reports. That blocks bridging out and
    then borrowing or bridging again against the same Core funds in one transaction.
  - `withdrawUsdc(uint256 amount)`: Account EVM USDC to the owner (blocked during liquidation), after which the owner calls `repay`.
- User flow, each step a separate tx and at least one Core block apart:
  `withdrawPerpToSpot` -> `bridgeHlCoreToEvm` -> `withdrawUsdc` -> `repay` / `repayWithdraw`.
  These are owner transactions from the frontend, so the backend needs **no** spot-to-EVM endpoint (see section 5).
- Caveat: CoreWriter's bridge to EVM needs the account to hold a little HYPE on Core for transfer gas. The existing
  liquidation path has the same requirement.

### 0.4 The Account emits no events (RESOLVED in the contracts)
Events now emitted (declared in `IAccount`) for the backend to index:

| Event | Backend use |
|---|---|
| `Borrowed(creditor, borrowAmount, marginAmount, marginToPerp)` | `marginToPerp=false` and `marginAmount>0` means margin sits in Core spot: start the sweep state machine |
| `HlCoreMarginDeposited(amount, toPerp)` | same, for `depositHlCoreMargin(toPerp=false)` |
| `TradingEnabled(apiWallet, apiWalletName)` | agent submitted to Core; poll `extraAgents` until approved, then sweep |
| `HlCorePerpToSpot(amount)` / `HlCoreBridgedToEvm(amount)` | Core fund movements (owner and liquidation paths); refresh balances |
| `UsdcWithdrawn(to, amount)` | exit completed |
| `CollateralDeposited` / `CollateralWithdrawn` / `CollateralSeized` / `Repaid` | loan state for the UI / indexer |

`AccountFactory.CreateAccount(accountOwner, account)` now has **both fields indexed**, so the owner EOA to Account lookup
(finding 0.1) is a single `getLogs` topic filter.

### 0.5 HL WebSocket limits shape the funding watcher
- HL allows only about 10 unique users across user-specific subscriptions per connection/IP.
- So **don't** subscribe to `spotState` / `userEvents` per account.
- Use EVM events as the trigger plus batched `info` polling for confirmation, with bounded concurrency and backoff.
- WS is for market data only (prices).

### 0.6 Smaller things worth knowing
- Agents expire (90 days default, up to 180 via `"<name> valid_until <ms>"`). The executor must treat an expired agent
  as not approved and surface it. The frontend should set `valid_until` when it calls `enableTradingOnHlCore`.
- `agents.encrypted_*` is decrypted with the same `MASTER_KEY` the API holds. Prefer a sealed box
  (`crypto_box_seal`): the API gets only a public key, and only the executor holds the secret key.
  The API can then no longer decrypt agent keys, which is a cheap, large reduction in blast radius.
- `triggers.sizeUsdc` is **notional** USDC (decided; documented in the API schema and README): margin required = `sizeUsdc / leverage`.
- "Collateral asset" in your item 2 maps to the trigger's HL perp `asset` (the coin we price off), not the EVM `colAsset`.
  Buckets are keyed by `asset`.

---

## 1. Architecture

One Node/TS service (`be-protocol`) with modules that talk through an in-process typed event bus. Postgres is the source of truth.

```mermaid
flowchart TD
  API[api-protocol] -->|writes triggers, agents, commands| PG[(Postgres)]
  PG -->|LISTEN/NOTIFY + periodic reconcile| Sync[TriggerStore sync]
  WS[HL WebSocket] --> Feed[PriceFeed]
  Feed -->|price.tick| Bus{{EventBus}}
  Sync -->|trigger.added/updated/cancelled| Bus
  Bus --> Engine[TriggerEngine: per-asset buckets]
  Engine -->|trigger.fired| Bus
  Bus --> Exec[OrderExecutor]
  Exec -->|claim row, sign with agent key| HL[HL Exchange API]
  Exec -->|status + execution log| PG
  EVM[HyperEVM events] --> Fund[FundingWatcher]
  Fund -->|account.needs_sweep| Bus
  Bus --> Sweeper[FundingSweeper]
  Sweeper --> HL
  PG -->|commands table| Cmd[CommandWorker]
  Cmd --> HL
```

### Layout
```
be-protocol/src/
  main.ts  config.ts  constants.ts
  core/      event-bus.ts  scheduler.ts  leader-lock.ts  logger.ts  metrics.ts
  db/        client.ts  repositories/   (schema shared with api-protocol, see 4)
  hl/        transports.ts  meta-cache.ts  price-feed.ts  account-info.ts
             exchange-factory.ts  rounding.ts  nonce.ts
  chain/     hyperevm-client.ts  account-events.ts
  modules/
    agents/    keystore.ts (load + decrypt + memzero)  approval-watcher.ts
    triggers/  trigger-store.ts  engine.ts  executor.ts  order-builder.ts  expiry.ts
               buckets/ { asset-bucket.ts  price-bucket.ts  move-bucket.ts  heap.ts }
    funding/   funding-state.ts  funding-watcher.ts  funding-sweeper.ts
    commands/  command-worker.ts  handlers/ { perp-to-spot  close-position  cancel-orders }
    reconcile/ startup-recovery.ts
  http/      health.ts  metrics.ts   (internal only)
```

Rules: modules never import each other's internals. They communicate via bus events and repositories.
`hl/` is the only place that touches the SDK, so it can be mocked in tests.

### Event bus
Typed wrapper over `EventEmitter`. Topics are events, not commands.

| Topic | Payload |
|---|---|
| `price.tick` | `{asset, px, ts}` |
| `feed.stale` / `feed.recovered` | `{asset}` |
| `trigger.added` / `updated` / `cancelled` | `{id, asset, version}` |
| `trigger.fired` | `{id, version, px, ts}` |
| `trigger.settled` | `{id, status, reason?}` |
| `account.needs_sweep` | `{hlAccount}` |
| `agent.approved` / `agent.expired` | `{hlAccount, agentId}` |

Handlers must not throw into the emitter: wrap each in try/catch with logging. The executor consumes `trigger.fired`
through a bounded per-account queue.

---

## 2. Trigger engine (requirement 2)

### Price feed
- `PriceFeed` owns the `WebSocketTransport` and a **refcounted subscription per asset**.
  - The engine calls `feed.acquire(asset)` when the first active trigger for that asset appears and `release(asset)` when the last one goes.
  - Default stream is `activeAssetCtx({coin})` (mark/oracle price). It can be swapped for `bbo` or `trades` on assets that have
    `price_move` triggers and need finer granularity.
  - A single `allMids` subscription is a simpler alternative. Keep it behind the same `PriceFeed` interface and choose by measuring.
- Watchdog: if no tick for an asset in `N` s, emit `feed.stale` and **block firing** for that asset.
  - On recovery, reset the move windows, so a move can never be measured across a gap.
- The SDK reconnects and resubscribes; still treat every reconnect as a gap.

### Per-asset bucket (`AssetBucket`)
```
AssetBucket(asset)
  priceAbove : min-heap by triggerPrice        fires when px >= top
  priceBelow : max-heap by triggerPrice        fires when px <= top
  moves      : Map<windowMs, MoveBucket>
  index      : Map<triggerId, {version, kind}> lazy-deletion table
```
- **Price triggers:** each tick compares `px` only to the heap tops, so the hot path is O(1) with O(log n) per fire. No scan.
  Pop and fire while the condition holds.
- **Lazy deletion:** cancel and update remove the id from `index`. Heap entries whose `(id, version)` doesn't match the index are
  discarded when they reach the top.
- **Move triggers:** `MoveBucket` is keyed by `windowMs`. It keeps a monotonic deque of `(ts, px)` for sliding-window min and max.
  - Up move = `(px - windowMin) / windowMin * 1e4`, down move uses the window max.
  - Triggers in the bucket sit in a min-heap by `moveBps` per direction. Compare the observed move to the top only.
  - Memory is bounded by the largest window per asset.
- **Fire semantics (one-shot):** `engine.fire(id)` emits `trigger.fired` and removes the trigger from the bucket.
  The DB claim in the executor is the real arbiter.
- **Level already crossed at creation:** `price` triggers compare against current price. Decide between firing immediately or
  rejecting in the API (open question 3). Default recommendation: reject in the API, so a typo doesn't open a position instantly.

### Keeping buckets in sync with the DB
- On boot: load all `status='active'` rows and build buckets.
- Afterwards: API-side changes arrive through Postgres `LISTEN/NOTIFY`.
  - Add a DB trigger on `triggers` that does `pg_notify('triggers', id::text)` on insert/update.
  - On notify, re-read the row and apply by `version`.
- Safety net: a full reconcile every ~30 s (diff by `id, version`), which also catches missed notifications.
- Expiry: a 1 s sweep over a min-heap of `expiresAt` marks rows `expired` (status guarded `WHERE status='active'`).

### Scale note
Cost per tick is O(1) per bucket regardless of trigger count. The only linear work is loading triggers at boot.

---

## 3. Order executor

1. **Claim:** `UPDATE triggers SET status='executing', triggered_at=now() WHERE id=$1 AND version=$2 AND status='active' RETURNING *`.
   Zero rows means the trigger was edited or cancelled in the meantime, so abort.
2. **Preflight:**
   - the agent is `active` and still approved for `hlAccountAddress` (not expired);
   - the feed is fresh;
   - `clearinghouseState` has enough free margin;
   - the asset is still tradable (meta cache);
   - reduce-only: a position exists on the correct side.
3. **Build the order** (`order-builder.ts`):
   - resolve the asset index from meta;
   - `updateLeverage({asset, isCross, leverage})`, and be careful when a position is already open at a different leverage;
   - size from `sizeUsdc` and the reference price, rounded to `szDecimals`;
   - price rounded to HL's tick rules (at most 5 significant figures);
   - market-like order = IOC limit at `px * (1 ± maxSlippageBps)`;
   - `cloid` = deterministic 128-bit value derived from `trigger.id`.
4. **Sign and send:** `ExchangeClient({transport, wallet: privateKeyToAccount(key)})`.
   - The key comes from `keystore.load(agentId)`: decrypt, use, then `memzero`. Don't cache plaintext for long.
   - One `NonceManager` per agent address (HL requires increasing nonces).
5. **TP/SL:** the entry fill price isn't known up front. After the fill, place reduce-only trigger orders (TP and SL) at
   `entryPx * (1 ± pct)`, or use `grouping: "normalTpSl"` with a reference price. Pick one; both are workable.
6. **Result:** write `executed` or `failed` with `failure_reason`, and append a row to a new `trigger_executions` audit table
   (cloid, request hash, response, fill px/sz, attempts).
7. **Idempotency and recovery:** on a network error or timeout, query `orderStatus` by `cloid` before retrying. On startup,
   reconcile every `executing` row older than a threshold the same way.
8. **Concurrency:** serialize per `hlAccountAddress` (one queue per account) so leverage updates and orders don't interleave.

---

## 4. Funding sweeper (requirement 1)

Goal: once a loan's margin is on Core **spot** and the agent is approved, move it to perp automatically.

### State per Account (`account_funding` table)
`unknown -> awaiting_core -> awaiting_agent -> ready -> sweeping -> done`

| Transition | Signal |
|---|---|
| any -> `awaiting_core` | `Borrowed` / `MarginDeposited(toPerp=false)` event (or polling fallback) |
| `awaiting_core` -> `awaiting_agent` | `spotClearinghouseState` shows USDC (bridge latency is seconds to minutes) |
| `awaiting_agent` -> `ready` | agent exists in DB **and** `extraAgents(hlAccount)` includes it, unexpired |
| `ready` -> `sweeping` -> `done` | transfer issued, then `clearinghouseState` shows the perp balance up |

### Detection
- `FundingWatcher` follows the account list from `AccountFactory.CreateAccount` (viem `watchContractEvent` plus a backfill from a stored block cursor).
- It also watches the Account events from 0.4.
- Without events, poll every known account on a schedule (batched, bounded concurrency).
- `awaiting_agent` accounts are re-checked every ~15 s. The API can also expose a signed `POST /v1/funding/sweep` "hint" that the
  frontend calls right after `enableTradingOnHlCore` confirms, for instant pickup.

### Action
- Amount = available spot USDC (`total - hold`) minus a small dust reserve.
- Preferred path: `agentSendAsset` with `sourceDex: "spot"`, `destinationDex: ""`, and `destination = hlAccountAddress`.
- Fallback: an EVM tx to `Account.sweepSpotToPerp` from an operator key. That key needs its own signer module, gas
  management and nonce handling.
- Idempotent: the sweeper always moves what is currently in spot. Re-running is harmless.
- Policy flag `autoSweep` per account (default on), so users who deliberately keep spot funds can opt out. Prefer tracking
  `expectedMargin` from events, so only loan margin is swept.
- Treat "agent exists in DB but not approved on HL" as a normal waiting state, not an error.

---

## 5. Frontend-initiated actions and endpoints

`api-protocol` stays the only public surface (same EIP-712 auth). It writes **commands** that `be-protocol` executes, so the
frontend never talks to the executor directly and the API never holds execution keys.

New `commands` table: `id, hl_account, type, params, status(pending|running|done|failed), result, error, created_at, version`.

**Status:** the backend half is built (`src/modules/commands/`). The worker handles `open_position`, `close_position`,
`cancel_orders` and `transfer` (spot <-> perp), woken by `NOTIFY commands_created` plus a 2 s poll, sharing the trigger
executor's per-Account queue. Interrupted commands are settled by `cloid` lookup or failed, never re-run. The API
creates the rows. `hl-state` / `exit-plan` reads and the `/funding/sweep` kick are not built. `transfer` assumes
`agentSendAsset` works for contract Accounts in both directions (unverified on testnet). Account discovery is not done here: `idx-protocol` (Ponder) indexes `CreateAccount` / `OwnershipTransferred` and the API reads it.

| Method | Path | Signed action | Purpose |
|---|---|---|---|
| GET | `/accounts/:hlAccount/hl-state` | none | spot, perp, withdrawable, positions, open orders, agent approval and expiry |
| GET | `/accounts/:hlAccount/exit-plan` | none | how much can leave perp now (`accountValue - marginUsed`), and whether open positions block it |
| POST | `/funding/sweep` | `funding:sweep` | kick the sweeper now |
| POST | `/transfers/perp-to-spot` | `transfer:create` | optional agent-signed path; the owner can also call `Account.withdrawPerpToSpot` directly |
| (none) | spot to EVM, `withdrawUsdc`, `repay` | n/a | owner contract txs from the frontend (see 0.3); the backend only reports state via `hl-state` / `exit-plan` |
| POST | `/positions/close` | `position:close` | reduce-only market close for an asset (also supports closing everything) |
| POST | `/orders/cancel-all` | `order:cancel` | cancel open and TP/SL orders |
| GET | `/commands/:id` | none | poll status (or SSE later) |
| GET | `/triggers/:id/executions` | none | audit trail from `trigger_executions` |

Repay-and-withdraw flow (frontend orchestrates):
```
close positions + cancel orders -> Account.withdrawPerpToSpot -> Account.bridgeHlCoreToEvm
  -> Account.withdrawUsdc -> Account.repay / repayWithdraw   (repay and withdrawCol unchanged)
```
Every step needs the owner's wallet, so none of it goes through the backend. The agent-signed commands are for closing
positions, cancelling orders and the optional perp-to-spot.

---

## 6. Contract changes

| Change | Status |
|---|---|
| Events on `Account` (see 0.4); indexed `CreateAccount` | done |
| `Account.withdrawPerpToSpot`, `bridgeHlCoreToEvm`, `withdrawUsdc` (owner-only); `repay` / `withdrawCol` untouched | done |
| `Creditor.validateCoreWithdrawal`, `isInLiquidation` (+ `ICreditor`) | done |
| `operator`-callable `sweepSpotToPerp` | only if the `agentSendAsset` spike (0.2) fails |
| Enforce or recommend `valid_until` in the agent name | open (frontend-side) |

Covered by `protocol/test/CoreExitTest.t.sol`; the full suite (61 tests) passes on the mainnet fork.

---

## 7. Data model changes (shared with api-protocol)

- `agents.hl_account_address`, `triggers.hl_account_address`; index on `(hl_account_address, status)`.
- `trigger_executions` (audit), `account_funding` (state machine), `commands` (frontend actions), `chain_cursors` (event backfill).
- DB `NOTIFY` trigger on `triggers`.
- Share the schema: extract `packages/shared` (drizzle schema + `crypto.ts`) as an npm workspace used by both services. A copy will drift.
- Postgres roles: the API role gets no access to `encrypted_*` reads; the executor role gets read-only on them.

---

## 8. Operational concerns

- **HA:** exactly one active engine. Use a Postgres advisory lock for leader election; followers stay warm.
  If you need to scale, shard by asset with the claim query keeping it safe.
- **Observability:** structured logs with `triggerId` and `hlAccount`; metrics for tick lag, fire-to-ack latency, failures by reason,
  feed staleness, number of triggers per bucket, sweep latency.
  Alerts on `feed.stale`, repeated failures and expired agents with open triggers.
- **Agent revoked or expired with active triggers:** the API cancels on delete; on expiry, the executor marks triggers `failed`
  with reason `agent_expired` and emits an event (a notification channel is a later add-on).
- **Rate limits:** HL limits per IP and per address. Info polling for funding must be bounded. Use the WS `post` channel or batching if needed.
- **Testing:** unit tests for heaps and move windows (property-test against a naive scan); a replay harness that feeds recorded ticks;
  testnet e2e (borrow, sweep, trigger, order, close).
- **Mainnet/testnet:** one `HL_NETWORK` switch (same as the API), with chain IDs and RPC URLs in config.

---

## 9. Phases

0. **Spikes (1 to 2 days):** testnet checks that `agentSendAsset` spot to perp and perp to spot work for a contract account, whether
   its destination is restricted, whether spot to EVM works from the agent, and whether unified mode is viable.
   Decide the contract changes.
1. **Foundation:** shared package, DB migrations, config, logger, bus, `hl/` wrappers, keystore, startup recovery.
2. **Price feed + engine:** `PriceFeed`, buckets, trigger store sync, expiry, with unit and replay tests.
3. **Executor:** claim, preflight, order builder, TP/SL, audit log, idempotency by cloid.
4. **Funding:** watcher, state machine, sweeper, hint endpoint.
5. **Commands and endpoints:** command worker, handlers, new API routes, `hl-state` and `exit-plan`.
6. **Hardening:** HA lock, metrics and alerts, sealed-box key change, load and failure testing.

---

## 10. Decisions and open questions

Decided:
1. `sizeUsdc` is notional USDC (the API never defined it; margin = `sizeUsdc / leverage`).
2. A `price` trigger whose level is already reached is rejected by the API (`400`, message and `details.currentPrice`). The
   check uses HL's mid price and re-runs on update only when `condition` or `asset` changes. Implemented in `api-protocol`.
3. Deleting the agent is rejected (`409`) while the account has open positions or resting orders (incl. TP/SL), or a trigger
   is `executing`. Fails closed (`502`) if HL can't be queried. Implemented in `api-protocol`.
4. A trigger that fires without enough free margin fails immediately (no retry window).
5. The sweeper only moves margin recorded by `Borrowed` / `HlCoreMarginDeposited` events (never "whatever is in spot"), so
   it can't undo a user's `withdrawPerpToSpot`. Sweeping can't be disabled per Account.
6. Take-profit / stop-loss percentages are price moves from the entry fill price.

Still open:
1. Notifications to the user on trigger results: poll only, or SSE / WS from the API?
