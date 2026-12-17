# Broker pallet E2E tests: implementation plan

Tracks issue #299 (parent #301). Covers every dispatchable of `pallet_broker` on the Polkadot and Kusama
coretime chains, the events each emits, and its error paths.

## 1. Sources of truth

| What | Where | Notes |
| --- | --- | --- |
| Deployed broker logic | `pallet-broker` 0.28.0 (crates.io) | Version pinned in `runtimes/Cargo.toml`. The local `polkadot-sdk` checkout is newer and differs (see 1.1). |
| Runtime config | `runtimes/system-parachains/coretime/coretime-{polkadot,kusama}/src/{coretime,lib}.rs` | Local checkout at spec 2_005_000. Live: Polkadot 2_005_003, Kusama 2_005_001. |
| Relay side | `polkadot-sdk/polkadot/runtime/parachains/src/coretime/mod.rs` | `request_core_count`, `assign_core`, `CoreAssigned`, `RevenueInfoRequested`. |
| Live state | coretime RPC endpoints in `pet-chain-endpoints.json` | Used to choose fixtures. Re-check against the fork block in use. |

Confirmed facts:

- `AdminOrigin = EnsureRoot<AccountId>` on both chains (`coretime.rs`, `impl pallet_broker::Config`).
- Both chains expose 29 calls: the 27 in the issue plus `remove_potential_renewal` (index 27) and
  `force_transfer` (index 28). All 29 are in scope.
- `BaseCallFilter = EverythingBut<IsFilteredBrokerCall>`:
  - Polkadot filters `purchase_credit` and `interlace`.
  - Kusama filters `purchase_credit`.
  - Root bypasses the filter, but both calls need a `Signed` origin, so their happy paths cannot run
    on chains that filter them. Test them as `system.CallFiltered` failures there.
- `SovereignAccountOf(task)` = `LocationToAccountId(Location(1, Parachain(task)))`, the sibling account.
- Constants: `TimeslicePeriod` 80 relay blocks; `MaxLeasedCores` 55 (Polkadot) / 50 (Kusama);
  `MaxReservedCores` 50; `MaxAutoRenewals` 100; `MinimumCreditPurchase` 0.1 DOT / 0.1 KSM.
- Price adapter is `MinimumPrice`: lead-in factor starts at 100x end price and falls to 1x at the end
  of lead-in.
- The coretime chains have no scheduler pallet. They do have `Utility` (index 40) and `DryRunApi`.
- `configure`, `notify_core_count`, `notify_revenue` and `swap_leases` emit no events. Assert on
  storage instead, and on the tick events that follow in the next block where there are any.

### 1.1 Deployed broker vs local SDK

The runtimes checkout pins pallet-broker 0.28.0, but the pinned blocks (spec 2005003 Polkadot, 2005001
Kusama) run a broker matching 0.29.0: `TaskNotInWorkload` is present, while `AutoRenewalAlreadyEnabled`
and `SaleInfo.sale_index` are absent. From 0.28.0 to 0.29.0, only `enable_auto_renew` and the
auto-renewal step of the tick changed. Write tests against 0.29.0. Differences that matter:

- No `AutoRenewalAlreadyEnabled` error.
- `claim_revenue` returns `Pays::No` unconditionally and skips missing history entries.
- `pool` does not unpool a provisionally pooled region first.
- `enable_auto_renew` renews immediately only if the potential renewal at `sale.region_begin` is
  complete and contains the task. Otherwise the hint must point at a complete renewal containing the
  task (`NotAllowed` if none, `TaskNotInWorkload` if another task's); with no hint, `TaskNotInWorkload`.
- Revenue arrives only through `RevenueInbox` (`notify_revenue`). There is no `OnDemandRevenue`.
- `SaleInfoRecord` has no `sale_index`.

If the runtime is upgraded to a newer broker, revisit these.

## 2. Mechanisms

Each mechanism below has a status. "Validated" means confirmed against source; "spike" means it must
be proven on a fork run before tests rely on it (rule 6).

### M1. Root calls via relay XCM (validated in prior art)

Same pattern as `sendXcmFromRelayToPeople` in `people.ts`: schedule `xcmPallet.send` on the relay
with Root origin, carrying `UnpaidExecution` + `Transact { originKind: SuperUser }` to
`Parachain(1005)`. Then `relay.dev.newBlock()` followed by `coretime.dev.newBlock()`.

A failed `Transact` dispatch does not fail the XCM. The executor stores the error in
`transact_status` and continues (`xcm-executor/src/lib.rs`, `Transact` arm). So:

- Happy paths must assert the broker event or storage change, never only
  `messageQueue.Processed { success: true }`.
- Admin error paths use M2.

### M2. Root error paths via `DryRunApi.dry_run_call` (spike)

Call `api.call.dryRunApi.dryRunCall({ system: 'Root' }, call, 5)` on the coretime chain. Read
`executionResult`: when it is `Err`, assert `dispatchError.asModule` against `api.errors.broker.<X>`.
This gives the exact module error for Root-only calls without a scheduler. The spike must confirm
that PJS decodes the result and that chopsticks runs the API at the fork head.

### M3. Moving relay time (spike)

The broker reads time from `RelaychainDataProvider` (`parachainSystem.lastRelayChainBlockNumber`).
Chopsticks accepts `relayParentNumber` in `dev.newBlock`, which sets the relay parent number in the
validation data inherent. This exists in `chopsticks-core` `rpc/dev/new-block.js`, but no suite uses
it yet.

`do_tick` commits at most one timeslice per block (`next_timeslice_to_commit` returns
`last_committed + 1`). A relay jump alone therefore does not cross a sale boundary quickly. To force
a sale rotation, combine M3 with M4: set `Status.lastCommittedTimeslice = sale.regionBegin - 1`,
then produce one block with a relay parent where the current timeslice is past
`regionBegin - advanceNotice`.

The spike must confirm:

1. `parachainSystem` accepts a forward jump of thousands of relay blocks.
2. `lastRelayChainBlockNumber` reflects it.
3. The tick runs cleanly after the jump.

### M4. Storage injection (validated pattern)

Use `client.dev.setStorage({ Broker: { ... } })` for `Regions`, `InstaPoolContribution`,
`InstaPoolHistory`, `PotentialRenewals`, `Leases`, `Reservations`, `Status`, `SaleInfo` and
`AutoRenewals`. Use it for:

- expired records the cleanup calls need;
- full lists for the `TooMany*` errors;
- funding test accounts and the broker pallet account (`py/broke`).

Comment each injection with what it sets up and why it cannot be reached by dispatch in a test.

### M5. Acting as a task's sovereign account (spike)

`enable_auto_renew` and `disable_auto_renew` require `who == SovereignAccountOf(task)`. Send
`utility.dispatchAs({ system: { Signed: sovereign } }, broker.enableAutoRenew(...))` with Root via
M1. The inner call runs with a Signed origin, so the call filter applies, but these calls are not
filtered. Derive the sovereign account by encoding `b"sibl" ++ u32_le(task)` padded to 32 bytes.
Check it against the live `AutoRenewals` entries, which are paid by those accounts.

## 3. Live state that shapes the tests

Observed on 2026-11-22. Tests must read state, not assume it, because known-good blocks move.

- Both chains are in the interlude: relay block < `saleInfo.saleStart`. `purchase` at the fork head
  fails with `TooEarly` until M3 moves the relay past `saleStart`.
  - Polkadot: sale start 33,992,390; relay 33,989,775.
  - Kusama: sale start 36,267,831; relay 36,206,846.
- The current sale has cores left (Polkadot 36/69, Kusama 15/132). End price is 10 DOT / 1 KSM.
  The lead-in price can be up to 100x that, so fund buyers well above it, or jump to the end of
  lead-in so the price equals `endPrice`.
- `Leases` is empty. `Reservations` has 11 entries (Polkadot) and 8 (Kusama).
- Many `AutoRenewals` exist, all with `nextRenewal == saleInfo.regionEnd`. They are fixtures for
  `disable_auto_renew` and re-enabling.
- `PotentialRenewals` has 150 (Polkadot) and 250 (Kusama) entries. Use them for `renew`,
  `drop_renewal` and `remove_potential_renewal`.

## 4. Files

| File | Content |
| --- | --- |
| `packages/shared/src/broker.ts` | All tests and the tree builder `baseBrokerE2ETests(relayChain, coretimeChain, testConfig, brokerCfg)`. |
| `packages/shared/src/index.ts` | `export * from './broker.js'` |
| `packages/polkadot/src/coretimePolkadot.broker.e2e.test.ts` | `registerTestTree(baseBrokerE2ETests(polkadot, coretimePolkadot, { testSuiteName: 'Polkadot Coretime Broker' }, { interlace: 'filtered' }))` |
| `packages/kusama/src/coretimeKusama.broker.e2e.test.ts` | Same with `kusama`, `coretimeKusama`, `{ interlace: 'enabled' }` |

Per-chain differences go in an explicit config object, as `ProxyTestConfig` does. Do not detect
them at runtime: the config states what the runtime filters, and a test fails if that drifts.

Setup follows `basePeopleChainE2ETests`:

- `createNetworks(relayChain, coretimeChain)` and `captureSnapshot(coretime, relay)` in `beforeAll`;
- restore and `setHead` in `beforeEach`;
- disconnect and teardown in `afterAll`.

Accounts are `testAccounts.alice/bob/charlie`, funded per test with M4.

Small helpers allowed in `broker.ts`, each with a docstring:

- `sendXcmFromRelayToCoretime(relayClient, call)`: M1. Mirrors the people helper.
- `dryRunAsRoot(coretimeClient, call)`: M2. Returns the decoded result; the test does the asserting.
- `brokerSovereignAccount(task)`: M5 derivation.

Do not hide event checks in helpers (rule 5).

## 5. Test catalogue

Every test follows the repo conventions:

- A docstring with numbered steps, repeated as `/// N.` comments in the body.
- `checkEvents` / `checkSystemEvents` snapshots of whole events, with volatile values redacted
  (region `begin`/`end`, prices, block numbers, relay numbers).
- Events cast with `api.events.broker.<E>.is(...)`, and relevant fields asserted with `expect`.
- Failures asserted via `ExtrinsicFailed` → `dispatchError.asModule` → `api.errors.broker.<E>.is`.

### 5.1 Admin calls (Root via M1, errors via M2)

| # | Test | Happy-path assertions | Error paths |
| --- | --- | --- | --- |
| A1 | `configure` | `Configuration` equals the new record (no event) | `InvalidConfig` (`leadinLength: 0`) |
| A2 | `reserve` then `unreserve` | `ReservationMade { index, workload }`; `ReservationCancelled { index, workload }`; `Reservations` length | `UnknownReservation` (index = length); `TooManyReservations` (fill to 50 via M4) |
| A3 | `force_reserve` | `ReservationMade`; `ForceReservations` contains workload; `Workplan[(lastCommitted+1, core)]` set when before `regionBegin` | `NoSales` (remove `SaleInfo` via M4); `TooManyReservations` |
| A4 | `set_lease`, `swap_leases`, `remove_lease` | `Leased { task, until }`; `Leases` tasks swapped (no event); `LeaseRemoved { task }` | `AlreadyExpired` (`until <= current timeslice`); `LeaseNotFound`; `TooManyLeases` (fill via M4) |
| A5 | `start_sales` | `CoreCountRequested`, `SalesStarted { price, coreCount }`, `SaleInitialized`; new `SaleInfo` and `Status`; relay receives `coretime.request_core_count` (see X1) | `Uninitialized` (remove `Configuration` via M4) |
| A6 | `request_core_count` | `CoreCountRequested { coreCount }`; relay side per X1 | none beyond origin |
| A7 | `notify_core_count` | `CoreCountInbox` set; next block `CoreCountChanged { coreCount }` and `Status.coreCount` updated | none beyond origin |
| A8 | `notify_revenue` | `RevenueInbox` set; next block `ClaimsReady` when history has private contributions, else `HistoryDropped`; `HistoryIgnored` when payout already set | none beyond origin |
| A9 | `remove_assignment` | after a provisional `assign`, `AssignmentRemoved { regionId }`; `Workplan` entry gone | `AssignmentNotFound` |
| A10 | `remove_potential_renewal` | `PotentialRenewalRemoved { core, timeslice }` on a live record | `UnknownRenewal` |
| A11 | `force_transfer` | `Transferred { regionId, duration, oldOwner, owner }`; `Regions[id].owner` | `UnknownRegion` |
| A12 | Admin calls reject signed origins | each of the 14 Root-only calls, signed by Alice, fails with `BadOrigin` (`dispatchError.isBadOrigin`) | n/a |

A12 is one test that loops over a literal list of calls. The list stays visible in the test body.

### 5.2 Market

| # | Test | Steps and assertions | Error paths |
| --- | --- | --- | --- |
| B1 | Full sale lifecycle | 1. `start_sales` via M1 → `SalesStarted`, `SaleInitialized`. 2. Move relay past `saleStart + leadinLength` (M3). 3. Alice `purchase` → `Purchased { who, regionId, price, duration }`; Alice balance down by `price`; `Regions[regionId].owner == Alice`; `SaleInfo.coresSold` up by 1. | `TooEarly` (before `saleStart`); `Overpriced` (`priceLimit < price`); `SoldOut` (set `coresSold = coresOffered` via M4); `NoSales` (remove `SaleInfo`) |
| B2 | `renew` | Pick a live `PotentialRenewals[{ core, when: sale.regionBegin }]` with a complete workload; Alice `renew(core)` → `Renewed { who, oldCore, core, price, begin, duration, workload }`; next `Renewable` record written | `NotAllowed` (core without a record) |
| B3 | `transfer` | Purchase, then transfer to Bob → `Transferred`; owner is Bob | `NotOwner` (Charlie); `UnknownRegion` |
| B4 | `partition` | Write a region, partition at offset `regionLength/2` (the pivot is an offset from `begin`) → `Partitioned { oldRegionId, newRegionIds }`; the first part keeps the old ID and ends at the pivot, the second begins at the pivot; `paid` cleared on both | `PivotTooEarly` (offset 0); `PivotTooLate` (`begin + offset >= end`); `NotOwner` |
| B5 | `interlace` (Kusama) | Purchase, interlace with half mask → `Interlaced { oldRegionId, newRegionIds }` | `ExteriorPivot`, `VoidPivot`, `CompletePivot`, `NotOwner` |
| B5' | `interlace` (Polkadot) | Signed call fails with `system.CallFiltered` | n/a |

### 5.3 Assignment and pool

| # | Test | Steps and assertions | Error paths |
| --- | --- | --- | --- |
| C1 | `assign` provisional then final | Purchase; `assign(.., Provisional)` → `Assigned { regionId, task, duration }`, `Workplan` entry; `assign(.., Final)` on a full-length region → `Assigned` and `Renewable { core, price, begin, workload }`; `PotentialRenewals[{ core, when: end }]` written; `Regions` entry removed | `NotOwner`; `UnknownRegion` |
| C2 | `pool` | Purchase; `pool(.., payee: Bob, Final)` → `Pooled { regionId, duration }`; `InstaPoolContribution[regionId]` with payee Bob; `InstaPoolIo` deltas at begin and end | `NotOwner`; `UnknownRegion` |
| C3 | Revenue claim | 1. Inject via M4 an `InstaPoolContribution` and an `InstaPoolHistory` entry at a committed timeslice with `privateContributions > 0`, and fund `py/broke`. 2. `notify_revenue` via M1 with `until` mapping to that timeslice. 3. Next block → `ClaimsReady { when, systemPayout, privatePayout }`. 4. `claim_revenue(regionId, n)` → `RevenueClaimBegun`, `RevenueClaimItem`, `RevenueClaimPaid { who, amount, next }`; payee balance up by `amount`. | `NoClaimTimeslices` (`maxTimeslices = 0`); `UnknownContribution` |
| C4 | `purchase_credit` | Signed call fails with `system.CallFiltered` on both chains | n/a |

### 5.4 Auto-renewal

| # | Test | Steps and assertions | Error paths |
| --- | --- | --- | --- |
| D1 | Disable then re-enable on a live record | 1. Pick a live `AutoRenewals` entry `{ core, task }`. 2. `disable_auto_renew` as the sovereign account (M5) → `AutoRenewalDisabled { core, task }`; entry gone. 3. `enable_auto_renew(core, task, workloadEndHint)` as sovereign → `AutoRenewalEnabled { core, task }`; entry back. Pick the hint from `PotentialRenewals` state at the fork block. | n/a |
| D2 | Wrong caller | Alice calls `enable_auto_renew` and `disable_auto_renew` for a task she is not sovereign of → `NoPermission` | n/a |
| D3 | State errors | As sovereign: `disable` with no entry → `AutoRenewalNotEnabled`; `enable` with no renewal record and no hint → `TaskNotInWorkload`; with a hint pointing at no record → `NotAllowed` | n/a |
| D4 | Renewal at rotation (stretch) | Force a sale rotation (M3 + M4) and assert `Renewed` or `AutoRenewalFailed` for the sovereign | n/a |

M5 dispatches through `utility.dispatchAs`, so errors surface in `utility.DispatchedAs { result }`,
not in `ExtrinsicFailed`. Assert on that event's `result.asErr.asModule`. D2 uses a real signed
extrinsic, so it uses the `ExtrinsicFailed` path.

### 5.5 Cleanup

All four accept any origin; tests sign with Charlie.

| # | Test | Setup (M4) | Happy path | Error paths |
| --- | --- | --- | --- | --- |
| E1 | `drop_region` | `Regions` entry with `end <= Status.lastCommittedTimeslice` | `RegionDropped { regionId, duration }`; entry gone | `StillValid` (a just-purchased region); `UnknownRegion` |
| E2 | `drop_contribution` | `InstaPoolContribution` whose `begin + length + contributionTimeout < lastCommitted` | `ContributionDropped { regionId }` | `StillValid`; `UnknownContribution` |
| E3 | `drop_history` | `InstaPoolHistory[when]` with `when + contributionTimeout < lastCommitted` | `HistoryDropped { when, revenue }` | `StillValid`; `NoHistory` |
| E4 | `drop_renewal` | `PotentialRenewals[{ core, when }]` with `when <= lastCommitted` | `PotentialRenewalDropped { core, when }` | `StillValid` (live record at `regionBegin`); `UnknownRenewal` |

Before injecting, check whether live state already holds expired records. If it does, still inject
fixed ones, so the tests do not depend on the fork block.

### 5.6 Cross-chain

| # | Test | Steps and assertions |
| --- | --- | --- |
| X1 | Core count request reaches the relay | 1. `request_core_count(n)` via M1. 2. `coretime.dev.newBlock()` emits `CoreCountRequested` and queues UMP. 3. `relay.dev.newBlock()` processes it: `messageQueue.Processed { origin: Ump(Para 1005), success: true }`. 4. Relay `configuration.pendingConfigs` holds `schedulerParams.numCores == n`. Confirm the field name in the relay runtime. |
| X2 | Core assignment reaches the relay (stretch) | Final `assign`, then force the commit of `region.begin` (M3 + M4). Coretime sends `coretime.assign_core`; relay emits `coretime.CoreAssigned { core }`. |

## 6. Order of work

1. **Spike** (throwaway script or `.skip` test on a Polkadot fork) for M2, M3 and M5, plus the
   `setStorage` encoding of `Regions` and `PotentialRenewals` keys. Record the results in the PR
   description. If M3 fails, B1 and the rotation stretch goals fall back to pure storage setup of
   `SaleInfo` and `Status`. If M2 fails, admin error paths assert "no broker event and unchanged
   storage" after an XCM that includes `ExpectTransactStatus(Success)`, which turns a failed
   dispatch into `messageQueue.Processed { success: false }`.
2. **Scaffolding**: `broker.ts` with the tree, helpers and per-network files. A1 and A12 come first,
   since they prove M1 and the origin path end to end.
3. **Market** (B1 to B5), since C, D and E reuse purchased regions.
4. **Admin** (A2 to A11), then **cross-chain** X1.
5. **Assignment and pool** (C1 to C4), **auto-renewal** (D1 to D3), **cleanup** (E1 to E4).
6. **Stretch**: D4, X2.
7. `yarn lint`, `yarn test coretimePolkadot.broker` and `yarn test coretimeKusama.broker`, then
   `-u` once. Review every snapshot for unredacted volatile values.

## 7. Risks

- **Phase drift**: known-good blocks advance weekly, so the sale phase changes. Tests that need a
  sale in progress must establish it (B1's `start_sales` + M3, or M4), not inherit it.
- **Price**: lead-in pricing can reach 100x `endPrice`. Fund buyers per test, and assert the
  debited amount equals the `price` field of `Purchased`, not a constant.
- **Block cost**: M1 needs a relay block plus a coretime block per admin call. Batch setup calls
  with `utility.batchAll` inside one Transact where a test needs several.
- **Runtime upgrade to a newer broker**: section 1.1 differences change `claim_revenue`, `pool` and
  auto-renew behaviour and add `AutoRenewalAlreadyEnabled`. Snapshot diffs will flag it.
- **DMP/UMP noise**: `createNetworks` clears DMP queues on creation. Filter relay events by
  `Ump(Para 1005)` origin in X1.
