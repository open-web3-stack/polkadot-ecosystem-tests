/**
 * E2E tests for the broker pallet on the coretime system parachains, Polkadot and Kusama.
 *
 * Tests are defined here, parametrized over relay/parachain datatypes, and each per-network module
 * instantiates them with the appropriate chains.
 *
 * The broker's `AdminOrigin` is `EnsureRoot` on both chains, and the coretime chains have no scheduler.
 * Root-only calls are therefore dispatched from the relay chain, via an XCM `Transact` with a `SuperUser`
 * origin kind. The coretime chains accept both the relay chain and Asset Hub as superuser locations; the relay
 * is used here because the broker also sends XCM to it (core count requests, core assignments), which some
 * tests observe.
 *
 * A failed dispatch inside an XCM `Transact` does not fail the XCM program: the executor records the error and
 * carries on. Root happy paths are thus asserted through their broker events or storage changes, and Root error
 * paths through `DryRunApi.dry_run_call`, which returns the dispatch error directly.
 *
 * @module
 */

import { sendTransaction } from '@acala-network/chopsticks-testing'

import { type Chain, captureSnapshot, createNetworks, testAccounts } from '@e2e-test/networks'
import type { Client, RootTestTree } from '@e2e-test/shared'

import type { SubmittableExtrinsic } from '@polkadot/api/types'
import type { Result, u16, u32, Vec } from '@polkadot/types'
import type {
  PalletBrokerScheduleItem,
  PolkadotRuntimeParachainsConfigurationHostConfiguration,
  XcmRuntimeApisDryRunCallDryRunEffects,
  XcmRuntimeApisDryRunError,
} from '@polkadot/types/lookup'
import type { ITuple } from '@polkadot/types/types'
import { stringToU8a, u8aConcat } from '@polkadot/util'
import type { HexString } from '@polkadot/util/types'
import { encodeAddress } from '@polkadot/util-crypto'

import { assert, expect } from 'vitest'

import {
  checkEvents,
  checkSystemEvents,
  createXcmTransactSend,
  scheduleInlineCallWithOrigin,
  type TestConfig,
  testCallsViaForceBatch,
} from './helpers/index.js'

/// -------
/// Types
/// -------

/**
 * Per-chain broker settings that change which tests apply.
 *
 * Both coretime runtimes filter `purchase_credit` through their `BaseCallFilter`. Polkadot also filters
 * `interlace`; Kusama does not.
 */
export interface BrokerTestConfig {
  interlace: 'enabled' | 'filtered'
}

/// -------
/// Helpers
/// -------

/**
 * A core mask covering all 80 parts of a core.
 */
const FULL_CORE_MASK = '0xffffffffffffffffffff'

/**
 * Send an XCM message from the relay chain to the coretime parachain, with a `Transact` that executes `call`
 * there as `Root`.
 *
 * The relay's `xcmPallet.send` is itself dispatched as `Root` through the relay scheduler, in the relay's next
 * block. The caller must then build a relay block, followed by a coretime block, for the call to execute.
 */
async function sendXcmFromRelayToCoretime(
  relayClient: Client<any, any>,
  coretimeClient: Client<any, any>,
  call: HexString,
) {
  const xcmTx = createXcmTransactSend(
    relayClient,
    {
      parents: 0,
      interior: {
        X1: [{ Parachain: coretimeClient.config.paraId }],
      },
    },
    call,
    'SuperUser',
  )

  await scheduleInlineCallWithOrigin(
    relayClient,
    xcmTx.method.toHex(),
    { system: 'Root' },
    relayClient.config.properties.schedulerBlockProvider,
  )
}

/**
 * Dry-run `call` on the coretime chain with a `Root` origin, without building a block.
 *
 * Returns the runtime API's result unchanged, so the caller can assert on the dispatch outcome and emitted
 * events.
 */
async function dryRunAsRoot(
  coretimeClient: Client<any, any>,
  call: SubmittableExtrinsic<'promise'>,
): Promise<Result<XcmRuntimeApisDryRunCallDryRunEffects, XcmRuntimeApisDryRunError>> {
  return (await coretimeClient.api.call.dryRunApi.dryRunCall({ System: 'Root' }, call.method.toHex(), 5)) as any
}

/**
 * Dry-run `call` on the coretime chain with a Signed origin for `account`, without building a block.
 *
 * The account needs no key, so this reaches calls only a keyless account may make, such as a parachain's
 * sovereign account. Returns the runtime API's result unchanged.
 */
async function dryRunAsSigned(
  coretimeClient: Client<any, any>,
  account: string,
  call: SubmittableExtrinsic<'promise'>,
): Promise<Result<XcmRuntimeApisDryRunCallDryRunEffects, XcmRuntimeApisDryRunError>> {
  return (await coretimeClient.api.call.dryRunApi.dryRunCall(
    { System: { Signed: account } },
    call.method.toHex(),
    5,
  )) as any
}

/// -------
/// Tests: admin calls
/// -------

/**
 * Test `configure`.
 *
 * 1. read the current broker configuration
 * 2. build a new configuration that differs from it only in `renewalBump`
 * 3. dispatch `configure` with the new configuration as `Root`, from the relay chain via XCM
 * 4. check that the coretime chain processed the XCM message from its parent
 * 5. check that the stored configuration equals the new one
 * 6. dry-run `configure` as `Root` with a zero lead-in length, and check it fails with `InvalidConfig`
 */
async function configureTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  // 1. read the current broker configuration
  const configBeforeOpt = await api.query.broker.configuration()
  assert(configBeforeOpt.isSome, 'broker configuration should be set on a live coretime chain')
  const configBefore = configBeforeOpt.unwrap()

  // 2. build a new configuration that differs from it only in `renewalBump`

  // `renewalBump` is a `Perbill`; adding 1% keeps it valid and makes the change visible.
  const newRenewalBump = configBefore.renewalBump.toNumber() + 10_000_000
  const newConfig = { ...(configBefore.toJSON() as Record<string, unknown>), renewalBump: newRenewalBump }

  // 3. dispatch `configure` with the new configuration as `Root`, from the relay chain via XCM
  const configureTx = api.tx.broker.configure(newConfig as any)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, configureTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // 4. check that the coretime chain processed the XCM message from its parent

  // The message ID and weight depend on the encoded configuration, which follows live chain state.
  await checkSystemEvents(coretimeClient, 'messageQueue')
    .redact({ hex: true, number: 1 })
    .toMatchSnapshot('coretime events after configure via XCM')

  const events = await api.query.system.events()
  const processedEvents = events.filter(({ event }) => event.section === 'messageQueue' && event.method === 'Processed')
  expect(processedEvents.length, 'exactly one XCM message should be processed').toBe(1)
  const processed = processedEvents[0].event
  assert(api.events.messageQueue.Processed.is(processed))
  // PJS types this event with the relay chain's message origin; on a parachain it decodes to cumulus'
  // `AggregateMessageOrigin`, where DMP messages come from `Parent`.
  expect(processed.data.origin.toJSON()).toEqual({ parent: null })
  expect(processed.data.success.isTrue).toBe(true)

  // 5. check that the stored configuration equals the new one

  // `configure` emits no event, so the stored configuration is the only evidence that the `Transact`
  // dispatch succeeded.
  const configAfter = (await api.query.broker.configuration()).unwrap()
  expect(configAfter.renewalBump.toNumber()).toBe(newRenewalBump)
  expect(configAfter.toJSON()).toEqual(newConfig)

  // 6. dry-run `configure` as `Root` with a zero lead-in length, and check it fails with `InvalidConfig`
  const invalidConfigureTx = api.tx.broker.configure({ ...newConfig, leadinLength: 0 } as any)
  const dryRunResult = await dryRunAsRoot(coretimeClient, invalidConfigureTx)
  assert(dryRunResult.isOk, 'dry run API call should succeed')

  const executionResult = dryRunResult.asOk.executionResult
  assert(executionResult.isErr, '`configure` with a zero lead-in length should fail')
  const dispatchError = executionResult.asErr.error
  assert(dispatchError.isModule)
  expect(api.errors.broker.InvalidConfig.is(dispatchError.asModule)).toBe(true)
}

/**
 * Test that every `Root`-only broker call rejects a signed origin.
 *
 * 1. build each of the 14 calls guarded by `AdminOrigin`, with arguments that are otherwise irrelevant, since
 *    the origin is checked first
 * 2. submit them from Alice in a `utility.forceBatch`, so each is dispatched and fails independently
 * 3. check that each call failed with `BadOrigin`
 */
async function adminCallsRejectSignedOriginTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const alice = testAccounts.alice

  // 1. build each of the 14 calls guarded by `AdminOrigin`
  const configuration = (await api.query.broker.configuration()).unwrap()
  const schedule = [{ mask: FULL_CORE_MASK, assignment: 'Pool' }]
  const regionId = { begin: 0, core: 0, mask: FULL_CORE_MASK }

  const adminCalls = [
    api.tx.broker.configure(configuration),
    api.tx.broker.reserve(schedule),
    api.tx.broker.unreserve(0),
    api.tx.broker.setLease(2000, 0),
    api.tx.broker.startSales(1, 0),
    api.tx.broker.requestCoreCount(1),
    api.tx.broker.notifyCoreCount(1),
    api.tx.broker.notifyRevenue({ until: 0, amount: 0 }),
    api.tx.broker.forceReserve(schedule, 0),
    api.tx.broker.removeLease(2000),
    api.tx.broker.removeAssignment(regionId),
    api.tx.broker.removePotentialRenewal(0, 0),
    api.tx.broker.forceTransfer(regionId, alice.address),
    api.tx.broker.swapLeases(2000, 2001),
  ]

  // 2. submit them from Alice in a `utility.forceBatch`
  const forceBatchTx = api.tx.utility.forceBatch(adminCalls)
  await sendTransaction(forceBatchTx.signAsync(alice))

  await coretimeClient.dev.newBlock()

  // 3. check that each call failed with `BadOrigin`
  await checkSystemEvents(coretimeClient, 'utility').toMatchSnapshot('events of admin calls with a signed origin')

  const events = await api.query.system.events()
  const itemFailedEvents = events.filter(({ event }) => event.section === 'utility' && event.method === 'ItemFailed')
  expect(itemFailedEvents.length, 'every admin call should fail').toBe(adminCalls.length)

  for (const { event } of itemFailedEvents) {
    assert(api.events.utility.ItemFailed.is(event))
    expect(event.data.error.isBadOrigin).toBe(true)
  }
}

/**
 * Test `reserve` and `unreserve`.
 *
 * 1. dispatch `reserve` with a whole-core workload for a task as `Root`, and check
 *    `ReservationMade { index, workload }`
 * 2. check that `Reservations` grew by one, with the workload last
 * 3. dispatch `unreserve` for that index as `Root`, and check `ReservationCancelled { index, workload }`
 * 4. check that `Reservations` is back to its original contents
 * 5. dry-run `unreserve` as `Root` with an index past the end, and check `UnknownReservation`
 * 6. fill `Reservations` to `MaxReservedCores`, dry-run `reserve` as `Root`, and check `TooManyReservations`
 */
async function reserveUnreserveTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  // Reservations are not checked against registered parachains, so any task ID works. This one is
  // distinct from the tasks the live chains reserve cores for, so the new entry cannot be mistaken
  // for an existing one.
  const task = 9999
  const workload = [{ mask: FULL_CORE_MASK, assignment: { Task: task } }]
  const workloadJson = [{ mask: FULL_CORE_MASK, assignment: { task } }]

  const reservationsBefore = await api.query.broker.reservations()
  const reservationCountBefore = reservationsBefore.length

  // 1. dispatch `reserve` with a whole-core workload for a task as `Root`, and check
  //    `ReservationMade { index, workload }`
  const reserveTx = api.tx.broker.reserve(workload)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, reserveTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // The new reservation's index equals the number of reservations already on chain, which changes
  // with live state.
  await checkSystemEvents(coretimeClient, 'broker')
    .redact({ redactKeys: /index/ })
    .toMatchSnapshot('events after reserve via XCM')

  let events = await api.query.system.events()
  const reservationMadeEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'ReservationMade',
  )
  expect(reservationMadeEvents.length, '`reserve` should emit one `ReservationMade`').toBe(1)
  const reservationMade = reservationMadeEvents[0].event
  assert(api.events.broker.ReservationMade.is(reservationMade))
  // A new reservation is appended, so its index is the previous number of reservations.
  expect(reservationMade.data.index.toNumber()).toBe(reservationCountBefore)
  expect(reservationMade.data.workload.toJSON()).toEqual(workloadJson)

  // 2. check that `Reservations` grew by one, with the workload last
  const reservationsAfterReserve = await api.query.broker.reservations()
  expect(reservationsAfterReserve.length).toBe(reservationCountBefore + 1)
  expect(reservationsAfterReserve[reservationCountBefore].toJSON()).toEqual(workloadJson)

  // 3. dispatch `unreserve` for that index as `Root`, and check `ReservationCancelled { index, workload }`
  const unreserveTx = api.tx.broker.unreserve(reservationCountBefore)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, unreserveTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker')
    .redact({ redactKeys: /index/ })
    .toMatchSnapshot('events after unreserve via XCM')

  events = await api.query.system.events()
  const reservationCancelledEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'ReservationCancelled',
  )
  expect(reservationCancelledEvents.length, '`unreserve` should emit one `ReservationCancelled`').toBe(1)
  const reservationCancelled = reservationCancelledEvents[0].event
  assert(api.events.broker.ReservationCancelled.is(reservationCancelled))
  expect(reservationCancelled.data.index.toNumber()).toBe(reservationCountBefore)
  expect(reservationCancelled.data.workload.toJSON()).toEqual(workloadJson)

  // 4. check that `Reservations` is back to its original contents
  const reservationsAfterUnreserve = await api.query.broker.reservations()
  expect(reservationsAfterUnreserve.toJSON()).toEqual(reservationsBefore.toJSON())

  // 5. dry-run `unreserve` as `Root` with an index past the end, and check `UnknownReservation`

  // After step 3, the highest valid index is `reservationCountBefore - 1`.
  const unknownUnreserveResult = await dryRunAsRoot(coretimeClient, api.tx.broker.unreserve(reservationCountBefore))
  assert(unknownUnreserveResult.isOk, 'dry run API call should succeed')

  const unknownUnreserveExecution = unknownUnreserveResult.asOk.executionResult
  assert(unknownUnreserveExecution.isErr, '`unreserve` with an index past the end should fail')
  const unknownUnreserveError = unknownUnreserveExecution.asErr.error
  assert(unknownUnreserveError.isModule)
  expect(api.errors.broker.UnknownReservation.is(unknownUnreserveError.asModule)).toBe(true)

  // 6. fill `Reservations` to `MaxReservedCores`, dry-run `reserve` as `Root`, and check `TooManyReservations`

  // Reaching the limit through `reserve` would take one XCM round trip per reservation, so the list is
  // written directly.
  const maxReservedCores = api.consts.broker.maxReservedCores.toNumber()
  await coretimeClient.dev.setStorage({
    Broker: {
      Reservations: Array.from({ length: maxReservedCores }, () => workload),
    },
  })

  const fullReservations = await api.query.broker.reservations()
  expect(fullReservations.length).toBe(maxReservedCores)

  const tooManyResult = await dryRunAsRoot(coretimeClient, reserveTx)
  assert(tooManyResult.isOk, 'dry run API call should succeed')

  const tooManyExecution = tooManyResult.asOk.executionResult
  assert(tooManyExecution.isErr, '`reserve` with a full reservation list should fail')
  const tooManyError = tooManyExecution.asErr.error
  assert(tooManyError.isModule)
  expect(api.errors.broker.TooManyReservations.is(tooManyError.asModule)).toBe(true)
}

/**
 * Test `force_reserve`.
 *
 * 1. dispatch `force_reserve` with a whole-core workload for a task and a core as `Root`, and check
 *    `ReservationMade { index, workload }`
 * 2. check that `Reservations` and `ForceReservations` each grew by one, with the workload last
 * 3. check that `Workplan` holds the workload for that core at the timeslice after the last committed one
 * 4. fill `ForceReservations` to `MaxReservedCores`, dry-run `force_reserve` as `Root`, and check
 *    `TooManyReservations`
 * 5. remove `SaleInfo` from storage, dry-run `force_reserve` as `Root`, and check `NoSales`
 */
async function forceReserveTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  // As with `reserve`, the task is not checked against registered parachains. A distinct ID keeps the new
  // entries apart from the existing ones.
  const task = 9999
  const workload = [{ mask: FULL_CORE_MASK, assignment: { Task: task } }]
  const workloadJson = [{ mask: FULL_CORE_MASK, assignment: { task } }]

  const statusBefore = (await api.query.broker.status()).unwrap()
  const saleInfo = (await api.query.broker.saleInfo()).unwrap()
  // `force_reserve` leaves it to the caller to add the core, so the index one past the current core count
  // is used: it carries no live assignment that the new `Workplan` entry would overwrite.
  const core = statusBefore.coreCount.toNumber()

  const reservationsBefore = await api.query.broker.reservations()
  const reservationCountBefore = reservationsBefore.length
  // The bundled PJS type augmentation predates `ForceReservations`, so its type is given here.
  const forceReservationsBefore = (await api.query.broker.forceReservations()) as Vec<Vec<PalletBrokerScheduleItem>>
  const forceReservationCountBefore = forceReservationsBefore.length

  // 1. dispatch `force_reserve` with a whole-core workload for a task and a core as `Root`, and check
  //    `ReservationMade { index, workload }`
  const forceReserveTx = api.tx.broker.forceReserve(workload, core)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, forceReserveTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // The new reservation's index equals the number of reservations already on chain, which changes
  // with live state.
  await checkSystemEvents(coretimeClient, 'broker')
    .redact({ redactKeys: /index/ })
    .toMatchSnapshot('events after force reserve via XCM')

  const events = await api.query.system.events()
  const reservationMadeEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'ReservationMade',
  )
  expect(reservationMadeEvents.length, '`force_reserve` should emit one `ReservationMade`').toBe(1)
  const reservationMade = reservationMadeEvents[0].event
  assert(api.events.broker.ReservationMade.is(reservationMade))
  expect(reservationMade.data.index.toNumber()).toBe(reservationCountBefore)
  expect(reservationMade.data.workload.toJSON()).toEqual(workloadJson)

  // 2. check that `Reservations` and `ForceReservations` each grew by one, with the workload last
  const reservationsAfter = await api.query.broker.reservations()
  expect(reservationsAfter.length).toBe(reservationCountBefore + 1)
  expect(reservationsAfter[reservationCountBefore].toJSON()).toEqual(workloadJson)

  const forceReservationsAfter = (await api.query.broker.forceReservations()) as Vec<Vec<PalletBrokerScheduleItem>>
  expect(forceReservationsAfter.length).toBe(forceReservationCountBefore + 1)
  expect(forceReservationsAfter[forceReservationCountBefore].toJSON()).toEqual(workloadJson)

  // 3. check that `Workplan` holds the workload for that core at the timeslice after the last committed one

  // The broker's tick runs in its `on_initialize`. The relay's message only enters the message queue with
  // the parachain inherent, after `on_initialize`, and the message queue runs it in its own `on_idle`. So
  // the call saw the `Status` left by that block's tick, which is also the `Status` after the block.
  const statusAfter = (await api.query.broker.status()).unwrap()
  const nextTimeslice = statusAfter.lastCommittedTimeslice.toNumber() + 1
  // `force_reserve` only writes to `Workplan` when the next timeslice to commit is before the start of the
  // sale's region. This holds except in the last timeslice before a sale rotates.
  assert(nextTimeslice < saleInfo.regionBegin.toNumber(), 'next timeslice should precede the sale region start')

  const workplan = await api.query.broker.workplan([nextTimeslice, core])
  assert(workplan.isSome, '`Workplan` should hold an entry for the core at the next timeslice')
  expect(workplan.unwrap().toJSON()).toEqual(workloadJson)

  // 4. fill `ForceReservations` to `MaxReservedCores`, dry-run `force_reserve` as `Root`, and check
  //    `TooManyReservations`

  // `Reservations` still has room, so the error comes from the push to `ForceReservations`, which shares
  // the `MaxReservedCores` bound. The call is transactional, so the reservation made before the push is
  // rolled back.
  const maxReservedCores = api.consts.broker.maxReservedCores.toNumber()
  await coretimeClient.dev.setStorage({
    Broker: {
      ForceReservations: Array.from({ length: maxReservedCores }, () => workload),
    },
  })

  const fullForceReservations = (await api.query.broker.forceReservations()) as Vec<Vec<PalletBrokerScheduleItem>>
  expect(fullForceReservations.length).toBe(maxReservedCores)
  expect((await api.query.broker.reservations()).length).toBeLessThan(maxReservedCores)

  const tooManyResult = await dryRunAsRoot(coretimeClient, forceReserveTx)
  assert(tooManyResult.isOk, 'dry run API call should succeed')

  const tooManyExecution = tooManyResult.asOk.executionResult
  assert(tooManyExecution.isErr, '`force_reserve` with a full force reservation list should fail')
  const tooManyError = tooManyExecution.asErr.error
  assert(tooManyError.isModule)
  expect(api.errors.broker.TooManyReservations.is(tooManyError.asModule)).toBe(true)

  // 5. remove `SaleInfo` from storage, dry-run `force_reserve` as `Root`, and check `NoSales`
  await coretimeClient.dev.setStorage({
    Broker: {
      SaleInfo: null,
    },
  })
  expect((await api.query.broker.saleInfo()).isNone).toBe(true)

  const noSalesResult = await dryRunAsRoot(coretimeClient, forceReserveTx)
  assert(noSalesResult.isOk, 'dry run API call should succeed')

  const noSalesExecution = noSalesResult.asOk.executionResult
  assert(noSalesExecution.isErr, '`force_reserve` before sales start should fail')
  const noSalesError = noSalesExecution.asErr.error
  assert(noSalesError.isModule)
  expect(api.errors.broker.NoSales.is(noSalesError.asModule)).toBe(true)
}

/**
 * Test `set_lease`, `swap_leases` and `remove_lease`.
 *
 * 1. dispatch `set_lease` for two tasks with different `until` timeslices as `Root`, and check
 *    `Leased { task, until }` for each
 * 2. check that `Leases` grew by two, with both leases last
 * 3. dispatch `swap_leases` for the two tasks as `Root`, and check that the tasks swapped their `until`
 *    timeslices in `Leases` (`swap_leases` emits no event)
 * 4. dispatch `remove_lease` for the first task as `Root`, and check `LeaseRemoved { task }`
 * 5. check that `Leases` lost the first task's lease, and kept the second's
 * 6. dry-run `set_lease` as `Root` with an `until` before the current timeslice, and check `AlreadyExpired`
 * 7. dry-run `remove_lease` as `Root` for the removed task, and check `LeaseNotFound`
 * 8. fill `Leases` to `MaxLeasedCores`, dry-run `set_lease` as `Root`, and check `TooManyLeases`
 */
async function leasesTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  // Leases are not checked against registered parachains, so any task IDs work. Distinct IDs keep the new
  // leases apart from the existing ones.
  const taskA = 9998
  const taskB = 9999

  // `set_lease` requires `until` to be after the current timeslice. The last committed timeslice is at or
  // ahead of the current one, so offsets from it are in the future. The two `until` values differ, so a
  // swap of the tasks can be seen in `Leases`.
  const status = (await api.query.broker.status()).unwrap()
  const untilA = status.lastCommittedTimeslice.toNumber() + 1000
  const untilB = status.lastCommittedTimeslice.toNumber() + 2000

  const leasesBefore = await api.query.broker.leases()
  const leaseCountBefore = leasesBefore.length
  const maxLeasedCores = api.consts.broker.maxLeasedCores.toNumber()
  assert(leaseCountBefore + 2 <= maxLeasedCores, '`Leases` should have room for two more leases')

  // 1. dispatch `set_lease` for two tasks with different `until` timeslices as `Root`, and check
  //    `Leased { task, until }` for each

  // Both calls go in one `batch_all`, so one XCM round trip sets both leases.
  const setLeasesTx = api.tx.utility.batchAll([
    api.tx.broker.setLease(taskA, untilA),
    api.tx.broker.setLease(taskB, untilB),
  ])
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, setLeasesTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // The `until` timeslices are derived from live state.
  await checkSystemEvents(coretimeClient, 'broker')
    .redact({ redactKeys: /until/ })
    .toMatchSnapshot('events after set lease via XCM')

  let events = await api.query.system.events()
  const leasedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Leased')
  expect(leasedEvents.length, '`set_lease` should emit one `Leased` per call').toBe(2)

  const leasedA = leasedEvents[0].event
  assert(api.events.broker.Leased.is(leasedA))
  expect(leasedA.data.task.toNumber()).toBe(taskA)
  expect(leasedA.data.until.toNumber()).toBe(untilA)

  const leasedB = leasedEvents[1].event
  assert(api.events.broker.Leased.is(leasedB))
  expect(leasedB.data.task.toNumber()).toBe(taskB)
  expect(leasedB.data.until.toNumber()).toBe(untilB)

  // 2. check that `Leases` grew by two, with both leases last
  const leasesAfterSet = await api.query.broker.leases()
  expect(leasesAfterSet.length).toBe(leaseCountBefore + 2)
  expect(leasesAfterSet[leaseCountBefore].toJSON()).toEqual({ until: untilA, task: taskA })
  expect(leasesAfterSet[leaseCountBefore + 1].toJSON()).toEqual({ until: untilB, task: taskB })

  // 3. dispatch `swap_leases` for the two tasks as `Root`, and check that the tasks swapped their `until`
  //    timeslices in `Leases` (`swap_leases` emits no event)
  const swapLeasesTx = api.tx.broker.swapLeases(taskA, taskB)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, swapLeasesTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // `swap_leases` changes the task of each entry in place, so the entries keep their positions and `until`.
  const leasesAfterSwap = await api.query.broker.leases()
  expect(leasesAfterSwap.length).toBe(leaseCountBefore + 2)
  expect(leasesAfterSwap[leaseCountBefore].toJSON()).toEqual({ until: untilA, task: taskB })
  expect(leasesAfterSwap[leaseCountBefore + 1].toJSON()).toEqual({ until: untilB, task: taskA })

  // 4. dispatch `remove_lease` for the first task as `Root`, and check `LeaseRemoved { task }`
  const removeLeaseTx = api.tx.broker.removeLease(taskA)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, removeLeaseTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after remove lease via XCM')

  events = await api.query.system.events()
  const leaseRemovedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'LeaseRemoved')
  expect(leaseRemovedEvents.length, '`remove_lease` should emit one `LeaseRemoved`').toBe(1)
  const leaseRemoved = leaseRemovedEvents[0].event
  assert(api.events.broker.LeaseRemoved.is(leaseRemoved))
  expect(leaseRemoved.data.task.toNumber()).toBe(taskA)

  // 5. check that `Leases` lost the first task's lease, and kept the second's

  // After the swap, task A held the lease ending at `untilB`, which is the one removed.
  const leasesAfterRemove = await api.query.broker.leases()
  expect(leasesAfterRemove.length).toBe(leaseCountBefore + 1)
  expect(leasesAfterRemove.some((lease) => lease.task.toNumber() === taskA)).toBe(false)
  expect(leasesAfterRemove[leaseCountBefore].toJSON()).toEqual({ until: untilA, task: taskB })

  // 6. dry-run `set_lease` as `Root` with an `until` before the current timeslice, and check `AlreadyExpired`

  // Timeslice 0 is long past.
  const expiredResult = await dryRunAsRoot(coretimeClient, api.tx.broker.setLease(taskA, 0))
  assert(expiredResult.isOk, 'dry run API call should succeed')

  const expiredExecution = expiredResult.asOk.executionResult
  assert(expiredExecution.isErr, '`set_lease` with a past `until` should fail')
  const expiredError = expiredExecution.asErr.error
  assert(expiredError.isModule)
  expect(api.errors.broker.AlreadyExpired.is(expiredError.asModule)).toBe(true)

  // 7. dry-run `remove_lease` as `Root` for the removed task, and check `LeaseNotFound`
  const notFoundResult = await dryRunAsRoot(coretimeClient, removeLeaseTx)
  assert(notFoundResult.isOk, 'dry run API call should succeed')

  const notFoundExecution = notFoundResult.asOk.executionResult
  assert(notFoundExecution.isErr, '`remove_lease` for a task with no lease should fail')
  const notFoundError = notFoundExecution.asErr.error
  assert(notFoundError.isModule)
  expect(api.errors.broker.LeaseNotFound.is(notFoundError.asModule)).toBe(true)

  // 8. fill `Leases` to `MaxLeasedCores`, dry-run `set_lease` as `Root`, and check `TooManyLeases`

  // Reaching the limit through `set_lease` would take many XCM round trips, so the list is written directly.
  await coretimeClient.dev.setStorage({
    Broker: {
      Leases: Array.from({ length: maxLeasedCores }, () => ({ until: untilB, task: taskB })),
    },
  })

  const fullLeases = await api.query.broker.leases()
  expect(fullLeases.length).toBe(maxLeasedCores)

  const tooManyResult = await dryRunAsRoot(coretimeClient, api.tx.broker.setLease(taskA, untilA))
  assert(tooManyResult.isOk, 'dry run API call should succeed')

  const tooManyExecution = tooManyResult.asOk.executionResult
  assert(tooManyExecution.isErr, '`set_lease` with a full lease list should fail')
  const tooManyError = tooManyExecution.asErr.error
  assert(tooManyError.isModule)
  expect(api.errors.broker.TooManyLeases.is(tooManyError.asModule)).toBe(true)
}

/**
 * Test `start_sales`.
 *
 * 1. clear `Leases`, `AutoRenewals` and `ForceReservations`, so the sale rotation that `start_sales` runs
 *    emits no lease, renewal or force-reservation events
 * 2. dispatch `start_sales` with an end price and extra cores as `Root`, and check
 *    `CoreCountRequested { coreCount }`, `SalesStarted { price, coreCount }` and `SaleInitialized`
 * 3. check that `SaleInfo` matches `SaleInitialized`, and that its region follows the bootstrap region
 *    `start_sales` builds from the next timeslice to commit
 * 4. check that `Status` was reset, with the core count from step 2
 * 5. remove `Configuration` from storage, dry-run `start_sales` as `Root`, and check `Uninitialized`
 */
async function startSalesTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  const endPrice = 1_000_000_000_000n
  const extraCores = 5

  const config = (await api.query.broker.configuration()).unwrap()
  const regionLength = config.regionLength.toNumber()

  // 1. clear `Leases`, `AutoRenewals` and `ForceReservations`, so the sale rotation that `start_sales` runs
  //    emits no lease, renewal or force-reservation events
  await coretimeClient.dev.setStorage({
    Broker: {
      Leases: [],
      AutoRenewals: [],
      ForceReservations: [],
    },
  })

  // With no leases, the core count is the number of reservations plus the extra cores.
  const reservationCount = (await api.query.broker.reservations()).length
  const coreCount = reservationCount + extraCores

  // 2. dispatch `start_sales` with an end price and extra cores as `Root`, and check
  //    `CoreCountRequested { coreCount }`, `SalesStarted { price, coreCount }` and `SaleInitialized`
  const startSalesTx = api.tx.broker.startSales(endPrice, extraCores)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, startSalesTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // The sale start and the region bounds are derived from the relay block number.
  await checkSystemEvents(coretimeClient, 'broker')
    .redact({ redactKeys: /saleStart|regionBegin|regionEnd/ })
    .toMatchSnapshot('events after start sales via XCM')

  const events = await api.query.system.events()
  const brokerEvents = events.filter(({ event }) => event.section === 'broker')

  const coreCountRequestedEvents = brokerEvents.filter(({ event }) => event.method === 'CoreCountRequested')
  expect(coreCountRequestedEvents.length, '`start_sales` should emit one `CoreCountRequested`').toBe(1)
  const coreCountRequested = coreCountRequestedEvents[0].event
  assert(api.events.broker.CoreCountRequested.is(coreCountRequested))
  expect(coreCountRequested.data.coreCount.toNumber()).toBe(coreCount)

  const salesStartedEvents = brokerEvents.filter(({ event }) => event.method === 'SalesStarted')
  expect(salesStartedEvents.length, '`start_sales` should emit one `SalesStarted`').toBe(1)
  const salesStarted = salesStartedEvents[0].event
  assert(api.events.broker.SalesStarted.is(salesStarted))
  expect(salesStarted.data.price.toBigInt()).toBe(endPrice)
  expect(salesStarted.data.coreCount.toNumber()).toBe(coreCount)

  const saleInitializedEvents = brokerEvents.filter(({ event }) => event.method === 'SaleInitialized')
  expect(saleInitializedEvents.length, '`start_sales` should emit one `SaleInitialized`').toBe(1)
  const saleInitialized = saleInitializedEvents[0].event
  assert(api.events.broker.SaleInitialized.is(saleInitialized))
  // The sale opens at the top of its lead-in, so its start price is at least its end price.
  expect(saleInitialized.data.startPrice.toBigInt()).toBeGreaterThanOrEqual(saleInitialized.data.endPrice.toBigInt())

  // 3. check that `SaleInfo` matches `SaleInitialized`, and that its region follows the bootstrap region
  //    `start_sales` builds from the next timeslice to commit
  const saleInfo = (await api.query.broker.saleInfo()).unwrap()
  expect(saleInfo.saleStart.toNumber()).toBe(saleInitialized.data.saleStart.toNumber())
  expect(saleInfo.leadinLength.toNumber()).toBe(saleInitialized.data.leadinLength.toNumber())
  expect(saleInfo.endPrice.toBigInt()).toBe(saleInitialized.data.endPrice.toBigInt())
  expect(saleInfo.regionBegin.toNumber()).toBe(saleInitialized.data.regionBegin.toNumber())
  expect(saleInfo.regionEnd.toNumber()).toBe(saleInitialized.data.regionEnd.toNumber())
  expect(saleInfo.idealCoresSold.toNumber()).toBe(saleInitialized.data.idealCoresSold.toNumber())
  expect(saleInfo.coresOffered.toNumber()).toBe(saleInitialized.data.coresOffered.toNumber())

  expect(saleInfo.leadinLength.toNumber()).toBe(config.leadinLength.toNumber())
  expect(saleInfo.regionEnd.toNumber()).toBe(saleInfo.regionBegin.toNumber() + regionLength)
  expect(saleInfo.coresSold.toNumber()).toBe(0)
  // Reserved cores come first, so the cores on sale start after them.
  expect(saleInfo.firstCore.toNumber()).toBe(reservationCount)
  // Every core that is not reserved is offered, up to the configured limit.
  const limitCoresOffered = config.limitCoresOffered.isSome ? config.limitCoresOffered.unwrap().toNumber() : Infinity
  expect(saleInfo.coresOffered.toNumber()).toBe(Math.min(limitCoresOffered, extraCores))

  // 4. check that `Status` was reset, with the core count from step 2

  // `start_sales` sets the last committed timeslice to one before the bootstrap region, which begins one
  // region before the first sale's region.
  const status = (await api.query.broker.status()).unwrap()
  expect(status.coreCount.toNumber()).toBe(coreCount)
  expect(status.privatePoolSize.toNumber()).toBe(0)
  expect(status.systemPoolSize.toNumber()).toBe(0)
  expect(status.lastCommittedTimeslice.toNumber()).toBe(saleInfo.regionBegin.toNumber() - regionLength - 1)

  // 5. remove `Configuration` from storage, dry-run `start_sales` as `Root`, and check `Uninitialized`
  await coretimeClient.dev.setStorage({
    Broker: {
      Configuration: null,
    },
  })
  expect((await api.query.broker.configuration()).isNone).toBe(true)

  const uninitializedResult = await dryRunAsRoot(coretimeClient, startSalesTx)
  assert(uninitializedResult.isOk, 'dry run API call should succeed')

  const uninitializedExecution = uninitializedResult.asOk.executionResult
  assert(uninitializedExecution.isErr, '`start_sales` without a configuration should fail')
  const uninitializedError = uninitializedExecution.asErr.error
  assert(uninitializedError.isModule)
  expect(api.errors.broker.Uninitialized.is(uninitializedError.asModule)).toBe(true)
}

/**
 * Test `notify_core_count`.
 *
 * 1. dispatch `notify_core_count` with a new count as `Root`, and check that `CoreCountInbox` holds the count,
 *    with no `CoreCountChanged` yet and `Status.coreCount` unchanged
 * 2. build another coretime block, and check `CoreCountChanged { coreCount }`
 * 3. check that `Status.coreCount` equals the count and `CoreCountInbox` is empty
 */
async function notifyCoreCountTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  // A fixed count keeps the snapshot stable. It is above the live core count of either network, so the
  // change can be seen in `Status`.
  const coreCount = 250
  const coreCountBefore = (await api.query.broker.status()).unwrap().coreCount.toNumber()
  assert(coreCountBefore !== coreCount, 'the new core count should differ from the live one')

  // 1. dispatch `notify_core_count` with a new count as `Root`, and check that `CoreCountInbox` holds the count,
  //    with no `CoreCountChanged` yet and `Status.coreCount` unchanged
  const notifyCoreCountTx = api.tx.broker.notifyCoreCount(coreCount)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, notifyCoreCountTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // The call only stores the count, and the broker's tick, in its `on_initialize`, applies it. In this block
  // the tick ran first: the relay's message only enters the message queue with the parachain inherent, after
  // `on_initialize`, and the message queue runs it in its own `on_idle`.
  const coreCountInbox = await api.query.broker.coreCountInbox()
  assert(coreCountInbox.isSome, '`CoreCountInbox` should hold the notified count')
  expect(coreCountInbox.unwrap().toNumber()).toBe(coreCount)

  let events = await api.query.system.events()
  const earlyCoreCountChangedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'CoreCountChanged',
  )
  expect(earlyCoreCountChangedEvents.length, '`notify_core_count` itself should emit no event').toBe(0)
  expect((await api.query.broker.status()).unwrap().coreCount.toNumber()).toBe(coreCountBefore)

  // 2. build another coretime block, and check `CoreCountChanged { coreCount }`
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after core count is processed')

  events = await api.query.system.events()
  const coreCountChangedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'CoreCountChanged',
  )
  expect(coreCountChangedEvents.length, 'the tick should emit one `CoreCountChanged`').toBe(1)
  const coreCountChanged = coreCountChangedEvents[0].event
  assert(api.events.broker.CoreCountChanged.is(coreCountChanged))
  expect(coreCountChanged.data.coreCount.toNumber()).toBe(coreCount)

  // 3. check that `Status.coreCount` equals the count and `CoreCountInbox` is empty
  const status = (await api.query.broker.status()).unwrap()
  expect(status.coreCount.toNumber()).toBe(coreCount)
  expect((await api.query.broker.coreCountInbox()).isNone).toBe(true)
}

/**
 * Test `notify_revenue`.
 *
 * 1. inject an `InstaPoolHistory` entry with equal system and private contributions at a timeslice, and fund
 *    the broker pallet account
 * 2. dispatch `notify_revenue` for that timeslice as `Root`, and check that `RevenueInbox` holds it (no event)
 * 3. build another coretime block, and check `ClaimsReady { when, systemPayout, privatePayout }`, with the
 *    revenue split by contribution
 * 4. check that the history entry records the private payout, and that the system payout left the broker
 *    pallet account
 * 5. notify revenue again for the same timeslice, and check `HistoryIgnored { when, revenue }`
 * 6. notify revenue for a timeslice with no history entry, and check `HistoryDropped { when, revenue }`
 */
async function notifyRevenueTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const timeslicePeriod = api.consts.broker.timeslicePeriod.toNumber()

  // Revenue is matched to history by timeslice only, so fixed past timeslices keep the snapshots stable. The
  // relay reports revenue `until` a relay block, and the broker credits it to the timeslice before the one
  // holding that block.
  const when = 1000
  const emptyWhen = 1001
  const untilFor = (timeslice: number) => (timeslice + 1) * timeslicePeriod
  const revenue = 10_000_000_000n

  // Each contribution is one whole core, 80 core mask bits, so the revenue splits in half.
  const contribution = 80
  const expectedSystemPayout = revenue / 2n
  const expectedPrivatePayout = revenue - expectedSystemPayout

  // The broker pallet account is `modl` and the 8-byte pallet id, padded with zeros to 32 bytes.
  const brokerSeed = u8aConcat(stringToU8a('modl'), api.consts.broker.palletId.toU8a())
  const brokerAccount = encodeAddress(
    u8aConcat(brokerSeed, new Uint8Array(32 - brokerSeed.length)),
    coretimeClient.config.properties.addressEncoding,
  )

  // 1. inject an `InstaPoolHistory` entry with equal system and private contributions at a timeslice, and fund
  //    the broker pallet account

  // A history entry needs instantaneous pool contributions, which only many timeslices of pooled regions
  // would produce, so it is written directly.
  await coretimeClient.dev.setStorage({
    Broker: {
      InstaPoolHistory: [
        [[when], { privateContributions: contribution, systemContributions: contribution, maybePayout: null }],
      ],
    },
    System: {
      account: [[[brokerAccount], { providers: 1, data: { free: (revenue * 100n).toString() } }]],
    },
  })
  expect((await api.query.broker.instaPoolHistory(emptyWhen)).isNone).toBe(true)

  const brokerFreeBefore = (await api.query.system.account(brokerAccount)).data.free.toBigInt()

  // 2. dispatch `notify_revenue` for that timeslice as `Root`, and check that `RevenueInbox` holds it (no event)
  const revenueRecord = { until: untilFor(when), amount: revenue }
  const notifyRevenueTx = api.tx.broker.notifyRevenue(revenueRecord)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, notifyRevenueTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  // The call only stores the record, and the broker's tick, in its `on_initialize`, processes it. In this
  // block the tick ran first: the relay's message only enters the message queue with the parachain inherent,
  // after `on_initialize`, and the message queue runs it in its own `on_idle`.
  const revenueInbox = await api.query.broker.revenueInbox()
  assert(revenueInbox.isSome, '`RevenueInbox` should hold the notified revenue')
  expect(revenueInbox.unwrap().until.toNumber()).toBe(revenueRecord.until)
  expect(revenueInbox.unwrap().amount.toBigInt()).toBe(revenue)

  let events = await api.query.system.events()
  const earlyClaimsReadyEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'ClaimsReady',
  )
  expect(earlyClaimsReadyEvents.length, '`notify_revenue` itself should emit no event').toBe(0)

  // 3. build another coretime block, and check `ClaimsReady { when, systemPayout, privatePayout }`, with the
  //    revenue split by contribution
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after revenue is processed')

  events = await api.query.system.events()
  const claimsReadyEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'ClaimsReady')
  expect(claimsReadyEvents.length, 'the tick should emit one `ClaimsReady`').toBe(1)
  const claimsReady = claimsReadyEvents[0].event
  assert(api.events.broker.ClaimsReady.is(claimsReady))
  expect(claimsReady.data.when.toNumber()).toBe(when)
  expect(claimsReady.data.systemPayout.toBigInt()).toBe(expectedSystemPayout)
  expect(claimsReady.data.privatePayout.toBigInt()).toBe(expectedPrivatePayout)

  // 4. check that the history entry records the private payout, and that the system payout left the broker
  //    pallet account
  const history = await api.query.broker.instaPoolHistory(when)
  assert(history.isSome, '`InstaPoolHistory` should keep the entry until private contributors claim it')
  expect(history.unwrap().maybePayout.unwrap().toBigInt()).toBe(expectedPrivatePayout)
  expect((await api.query.broker.revenueInbox()).isNone).toBe(true)

  const brokerFreeAfter = (await api.query.system.account(brokerAccount)).data.free.toBigInt()
  expect(brokerFreeBefore - brokerFreeAfter).toBe(expectedSystemPayout)

  // 5. notify revenue again for the same timeslice, and check `HistoryIgnored { when, revenue }`
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, notifyRevenueTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after repeated revenue is processed')

  events = await api.query.system.events()
  const historyIgnoredEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'HistoryIgnored',
  )
  expect(historyIgnoredEvents.length, 'revenue for a timeslice with a payout should be ignored').toBe(1)
  const historyIgnored = historyIgnoredEvents[0].event
  assert(api.events.broker.HistoryIgnored.is(historyIgnored))
  expect(historyIgnored.data.when.toNumber()).toBe(when)
  expect(historyIgnored.data.revenue.toBigInt()).toBe(revenue)

  // The recorded payout is left as it was.
  const historyAfterIgnored = await api.query.broker.instaPoolHistory(when)
  expect(historyAfterIgnored.unwrap().maybePayout.unwrap().toBigInt()).toBe(expectedPrivatePayout)

  // 6. notify revenue for a timeslice with no history entry, and check `HistoryDropped { when, revenue }`
  const notifyEmptyRevenueTx = api.tx.broker.notifyRevenue({ until: untilFor(emptyWhen), amount: revenue })
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, notifyEmptyRevenueTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after revenue with no history is processed')

  events = await api.query.system.events()
  const historyDroppedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'HistoryDropped',
  )
  expect(historyDroppedEvents.length, 'revenue for a timeslice with no contributions should be dropped').toBe(1)
  const historyDropped = historyDroppedEvents[0].event
  assert(api.events.broker.HistoryDropped.is(historyDropped))
  expect(historyDropped.data.when.toNumber()).toBe(emptyWhen)
  // With no contributions, there is no system payout, so all of the revenue is dropped.
  expect(historyDropped.data.revenue.toBigInt()).toBe(revenue)
  expect((await api.query.broker.instaPoolHistory(emptyWhen)).isNone).toBe(true)
}

/**
 * Test `remove_assignment`.
 *
 * 1. write a `Workplan` entry assigning a whole core to a task at a future timeslice
 * 2. dispatch `remove_assignment` for the region at that timeslice and core as `Root`, and check
 *    `AssignmentRemoved { regionId }`
 * 3. check that the `Workplan` entry is gone
 * 4. dry-run `remove_assignment` as `Root` for the same region, and check `AssignmentNotFound`
 */
async function removeAssignmentTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  // `remove_assignment` only looks up `Workplan` by the region's `begin` and `core`, so the entry is written
  // directly; assigning a region through a sale is covered by the market tests. The timeslice is far past the
  // live one and the core index is above the live core count, so the broker's tick never processes the entry,
  // and both are fixed so the snapshot is stable.
  const begin = 1_000_000
  const core = 999
  const task = 9999
  const regionId = { begin, core, mask: FULL_CORE_MASK }
  const schedule = [{ mask: FULL_CORE_MASK, assignment: { Task: task } }]
  const scheduleJson = [{ mask: FULL_CORE_MASK, assignment: { task } }]

  // 1. write a `Workplan` entry assigning a whole core to a task at a future timeslice
  expect((await api.query.broker.workplan([begin, core])).isNone).toBe(true)
  await coretimeClient.dev.setStorage({
    Broker: {
      Workplan: [[[[begin, core]], schedule]],
    },
  })

  const workplanBefore = await api.query.broker.workplan([begin, core])
  assert(workplanBefore.isSome, '`Workplan` should hold the written entry')
  expect(workplanBefore.unwrap().toJSON()).toEqual(scheduleJson)

  // 2. dispatch `remove_assignment` for the region at that timeslice and core as `Root`, and check
  //    `AssignmentRemoved { regionId }`
  const removeAssignmentTx = api.tx.broker.removeAssignment(regionId)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, removeAssignmentTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after remove assignment via XCM')

  const events = await api.query.system.events()
  const assignmentRemovedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'AssignmentRemoved',
  )
  expect(assignmentRemovedEvents.length, '`remove_assignment` should emit one `AssignmentRemoved`').toBe(1)
  const assignmentRemoved = assignmentRemovedEvents[0].event
  assert(api.events.broker.AssignmentRemoved.is(assignmentRemoved))
  expect(assignmentRemoved.data.regionId.toJSON()).toEqual(regionId)

  // 3. check that the `Workplan` entry is gone
  expect((await api.query.broker.workplan([begin, core])).isNone).toBe(true)

  // 4. dry-run `remove_assignment` as `Root` for the same region, and check `AssignmentNotFound`
  const notFoundResult = await dryRunAsRoot(coretimeClient, removeAssignmentTx)
  assert(notFoundResult.isOk, 'dry run API call should succeed')

  const notFoundExecution = notFoundResult.asOk.executionResult
  assert(notFoundExecution.isErr, '`remove_assignment` with no `Workplan` entry should fail')
  const notFoundError = notFoundExecution.asErr.error
  assert(notFoundError.isModule)
  expect(api.errors.broker.AssignmentNotFound.is(notFoundError.asModule)).toBe(true)
}

/**
 * Test `remove_potential_renewal`.
 *
 * 1. write a `PotentialRenewals` entry for a core at a future timeslice
 * 2. dispatch `remove_potential_renewal` for that core and timeslice as `Root`, and check
 *    `PotentialRenewalRemoved { core, timeslice }`
 * 3. check that the entry is gone
 * 4. dry-run `remove_potential_renewal` as `Root` for the same core and timeslice, and check `UnknownRenewal`
 */
async function removePotentialRenewalTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api

  // `remove_potential_renewal` only looks up `PotentialRenewals` by core and timeslice, so the entry is written
  // directly. Fixed values keep the snapshot stable, and do not depend on which renewals are live. The core
  // index is above the live core count and the timeslice is far past the live one, so no live renewal or sale
  // rotation touches the entry.
  const core = 999
  const when = 1_000_000
  const task = 9999
  const record = {
    price: 10_000_000_000n,
    completion: { Complete: [{ mask: FULL_CORE_MASK, assignment: { Task: task } }] },
  }

  // 1. write a `PotentialRenewals` entry for a core at a future timeslice
  expect((await api.query.broker.potentialRenewals({ core, when })).isNone).toBe(true)
  await coretimeClient.dev.setStorage({
    Broker: {
      PotentialRenewals: [[[{ core, when }], record]],
    },
  })

  const renewalBefore = await api.query.broker.potentialRenewals({ core, when })
  assert(renewalBefore.isSome, '`PotentialRenewals` should hold the written entry')
  expect(renewalBefore.unwrap().price.toBigInt()).toBe(record.price)
  expect(renewalBefore.unwrap().completion.isComplete).toBe(true)

  // 2. dispatch `remove_potential_renewal` for that core and timeslice as `Root`, and check
  //    `PotentialRenewalRemoved { core, timeslice }`
  const removeRenewalTx = api.tx.broker.removePotentialRenewal(core, when)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, removeRenewalTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after remove potential renewal via XCM')

  const events = await api.query.system.events()
  const renewalRemovedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'PotentialRenewalRemoved',
  )
  expect(renewalRemovedEvents.length, '`remove_potential_renewal` should emit one `PotentialRenewalRemoved`').toBe(1)
  const renewalRemoved = renewalRemovedEvents[0].event
  assert(api.events.broker.PotentialRenewalRemoved.is(renewalRemoved))
  // The bundled PJS type augmentation predates `PotentialRenewalRemoved`, so its fields are typed here.
  const renewalRemovedData = renewalRemoved.data as unknown as { core: u16; timeslice: u32 }
  expect(renewalRemovedData.core.toNumber()).toBe(core)
  expect(renewalRemovedData.timeslice.toNumber()).toBe(when)

  // 3. check that the entry is gone
  expect((await api.query.broker.potentialRenewals({ core, when })).isNone).toBe(true)

  // 4. dry-run `remove_potential_renewal` as `Root` for the same core and timeslice, and check `UnknownRenewal`
  const unknownResult = await dryRunAsRoot(coretimeClient, removeRenewalTx)
  assert(unknownResult.isOk, 'dry run API call should succeed')

  const unknownExecution = unknownResult.asOk.executionResult
  assert(unknownExecution.isErr, '`remove_potential_renewal` with no entry should fail')
  const unknownError = unknownExecution.asErr.error
  assert(unknownError.isModule)
  expect(api.errors.broker.UnknownRenewal.is(unknownError.asModule)).toBe(true)
}

/**
 * Test `force_transfer`.
 *
 * 1. write a region owned by Alice, and a region with no owner, into `Regions`
 * 2. dispatch `force_transfer` of Alice's region to Bob as `Root`, and check
 *    `Transferred { regionId, duration, oldOwner, owner }`
 * 3. check that Bob owns the region, and that its end and price paid are unchanged
 * 4. dispatch `force_transfer` of the ownerless region to Bob as `Root`, and check `Transferred` with no old
 *    owner
 * 5. dry-run `force_transfer` as `Root` for an unknown region, and check `UnknownRegion`
 */
async function forceTransferTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const alice = testAccounts.alice
  const bob = testAccounts.bob

  // `force_transfer` only reads and writes the `Regions` entry, so the regions are written directly; buying a
  // region is covered by the market tests. Fixed values keep the snapshots stable. The core index is above the
  // live core count and the timeslices are far past the live one, so nothing else on chain touches the regions.
  const duration = 5040
  const paid = 10_000_000_000n
  const ownedRegionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const ownedRegion = { end: ownedRegionId.begin + duration, owner: alice.address, paid }
  // A region with no owner is what remains after the region is burned, as by an XCM reserve transfer.
  // `force_transfer` is the way to recover it.
  const ownerlessRegionId = { begin: 1_000_000, core: 998, mask: FULL_CORE_MASK }
  const ownerlessRegion = { end: ownerlessRegionId.begin + duration, owner: null, paid }
  const unknownRegionId = { begin: 1_000_000, core: 997, mask: FULL_CORE_MASK }

  // 1. write a region owned by Alice, and a region with no owner, into `Regions`
  await coretimeClient.dev.setStorage({
    Broker: {
      Regions: [
        [[ownedRegionId], ownedRegion],
        [[ownerlessRegionId], ownerlessRegion],
      ],
    },
  })

  const ownedBefore = await api.query.broker.regions(ownedRegionId)
  assert(ownedBefore.isSome, '`Regions` should hold the region owned by Alice')
  expect(ownedBefore.unwrap().owner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
  const ownerlessBefore = await api.query.broker.regions(ownerlessRegionId)
  assert(ownerlessBefore.isSome, '`Regions` should hold the region with no owner')
  expect(ownerlessBefore.unwrap().owner.isNone).toBe(true)
  expect((await api.query.broker.regions(unknownRegionId)).isNone).toBe(true)

  // 2. dispatch `force_transfer` of Alice's region to Bob as `Root`, and check
  //    `Transferred { regionId, duration, oldOwner, owner }`
  const forceTransferTx = api.tx.broker.forceTransfer(ownedRegionId, bob.address)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, forceTransferTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after force transfer via XCM')

  let events = await api.query.system.events()
  let transferredEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Transferred')
  expect(transferredEvents.length, '`force_transfer` should emit one `Transferred`').toBe(1)
  const transferred = transferredEvents[0].event
  assert(api.events.broker.Transferred.is(transferred))
  expect(transferred.data.regionId.toJSON()).toEqual(ownedRegionId)
  expect(transferred.data.duration.toNumber()).toBe(duration)
  expect(transferred.data.oldOwner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect(transferred.data.owner.unwrap().toString()).toBe(encodeAddress(bob.address, addressEncoding))

  // 3. check that Bob owns the region, and that its end and price paid are unchanged
  const ownedAfter = (await api.query.broker.regions(ownedRegionId)).unwrap()
  expect(ownedAfter.owner.unwrap().toString()).toBe(encodeAddress(bob.address, addressEncoding))
  expect(ownedAfter.end.toNumber()).toBe(ownedRegion.end)
  expect(ownedAfter.paid.unwrap().toBigInt()).toBe(paid)

  // 4. dispatch `force_transfer` of the ownerless region to Bob as `Root`, and check `Transferred` with no old
  //    owner
  const recoverTx = api.tx.broker.forceTransfer(ownerlessRegionId, bob.address)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, recoverTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after force transfer of ownerless region')

  events = await api.query.system.events()
  transferredEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Transferred')
  expect(transferredEvents.length, '`force_transfer` should emit one `Transferred`').toBe(1)
  const recovered = transferredEvents[0].event
  assert(api.events.broker.Transferred.is(recovered))
  expect(recovered.data.regionId.toJSON()).toEqual(ownerlessRegionId)
  expect(recovered.data.duration.toNumber()).toBe(duration)
  expect(recovered.data.oldOwner.isNone).toBe(true)
  expect(recovered.data.owner.unwrap().toString()).toBe(encodeAddress(bob.address, addressEncoding))

  const ownerlessAfter = (await api.query.broker.regions(ownerlessRegionId)).unwrap()
  expect(ownerlessAfter.owner.unwrap().toString()).toBe(encodeAddress(bob.address, addressEncoding))

  // 5. dry-run `force_transfer` as `Root` for an unknown region, and check `UnknownRegion`
  const unknownResult = await dryRunAsRoot(coretimeClient, api.tx.broker.forceTransfer(unknownRegionId, bob.address))
  assert(unknownResult.isOk, 'dry run API call should succeed')

  const unknownExecution = unknownResult.asOk.executionResult
  assert(unknownExecution.isErr, '`force_transfer` of an unknown region should fail')
  const unknownError = unknownExecution.asErr.error
  assert(unknownError.isModule)
  expect(api.errors.broker.UnknownRegion.is(unknownError.asModule)).toBe(true)
}

/// -------
/// Tests: market
/// -------

/**
 * Test a full sale lifecycle, from the start of sales to a purchase.
 *
 * 1. clear `Leases`, `AutoRenewals` and `ForceReservations`, dispatch `start_sales` as `Root`, and check
 *    `SalesStarted` and `SaleInitialized`
 * 2. purchase as Alice before the sale starts, and check `TooEarly`
 * 3. move the sale's start back by more than its lead-in, so the sale is open and the price equals the end price
 * 4. purchase as Alice with a price limit below the price, and check `Overpriced`
 * 5. purchase as Alice, and check `Purchased { who, regionId, price, duration }`
 * 6. check that Alice's balance fell by `price`, she owns the region, and `SaleInfo.coresSold` rose by one
 * 7. set `coresSold` to `coresOffered`, purchase again, and check `SoldOut`
 */
async function saleLifecycleTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const alice = testAccounts.alice

  // 1. clear `Leases`, `AutoRenewals` and `ForceReservations`, dispatch `start_sales` as `Root`, and check
  //    `SalesStarted` and `SaleInitialized`

  // With these cleared, the sale rotation in `start_sales` neither renews nor reassigns any core, so every
  // core past the reservations is offered and none is sold yet. `start_sales` itself is checked in its own
  // test.
  await coretimeClient.dev.setStorage({
    Broker: {
      Leases: [],
      AutoRenewals: [],
      ForceReservations: [],
    },
  })

  const startSalesTx = api.tx.broker.startSales(1_000_000_000_000n, 5)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, startSalesTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  let events = await api.query.system.events()
  const salesStartedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'SalesStarted')
  expect(salesStartedEvents.length, '`start_sales` should emit one `SalesStarted`').toBe(1)
  const saleInitializedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'SaleInitialized',
  )
  expect(saleInitializedEvents.length, '`start_sales` should emit one `SaleInitialized`').toBe(1)

  const saleInfo = (await api.query.broker.saleInfo()).unwrap()
  expect(saleInfo.coresSold.toNumber()).toBe(0)
  expect(saleInfo.coresOffered.toNumber()).toBeGreaterThan(0)
  const endPrice = saleInfo.endPrice.toBigInt()

  // Alice pays the end price, so she is given enough for that and some to spare.
  await coretimeClient.dev.setStorage({
    System: {
      account: [[[alice.address], { providers: 1, data: { free: (endPrice * 10n + 10n ** 13n).toString() } }]],
    },
  })

  // 2. purchase as Alice before the sale starts, and check `TooEarly`

  // `start_sales` opens the sale an interlude after the current relay block, so it has not opened yet.
  const tooEarlyEvents = await sendTransaction(api.tx.broker.purchase(endPrice).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(tooEarlyEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when purchase before the sale opens fails')

  // 3. move the sale's start back by more than its lead-in, so the sale is open and the price equals the end price

  // The broker reads the relay block number from the parachain's validation data. Waiting out the interlude
  // and lead-in would take weeks of relay blocks, so `SaleInfo.saleStart` is moved back instead. Past the
  // lead-in, the price is the end price.
  const relayBlockNumber = ((await api.query.parachainSystem.lastRelayChainBlockNumber()) as u32).toNumber()
  const saleStart = relayBlockNumber - saleInfo.leadinLength.toNumber() - 1
  const saleRecord = {
    saleStart,
    leadinLength: saleInfo.leadinLength.toNumber(),
    endPrice: endPrice.toString(),
    selloutPrice: saleInfo.selloutPrice.isSome ? saleInfo.selloutPrice.unwrap().toBigInt().toString() : null,
    regionBegin: saleInfo.regionBegin.toNumber(),
    regionEnd: saleInfo.regionEnd.toNumber(),
    idealCoresSold: saleInfo.idealCoresSold.toNumber(),
    coresOffered: saleInfo.coresOffered.toNumber(),
    firstCore: saleInfo.firstCore.toNumber(),
    coresSold: 0,
  }
  await coretimeClient.dev.setStorage({
    Broker: {
      SaleInfo: saleRecord,
    },
  })
  expect((await api.query.broker.saleInfo()).unwrap().saleStart.toNumber()).toBe(saleStart)

  // 4. purchase as Alice with a price limit below the price, and check `Overpriced`
  const overpricedEvents = await sendTransaction(api.tx.broker.purchase(endPrice - 1n).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(overpricedEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when purchase below the price fails')

  // 5. purchase as Alice, and check `Purchased { who, regionId, price, duration }`
  const aliceFreeBefore = (await api.query.system.account(alice.address)).data.free.toBigInt()

  const purchaseEvents = await sendTransaction(api.tx.broker.purchase(endPrice).signAsync(alice))
  await coretimeClient.dev.newBlock()

  // The region begins at a timeslice derived from the relay block number.
  await checkEvents(purchaseEvents, 'broker')
    .redact({ redactKeys: /begin/ })
    .toMatchSnapshot('events when Alice purchases a region')

  events = await api.query.system.events()
  const purchasedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Purchased')
  expect(purchasedEvents.length, '`purchase` should emit one `Purchased`').toBe(1)
  const purchased = purchasedEvents[0].event
  assert(api.events.broker.Purchased.is(purchased))
  // The first core on sale goes to the first buyer, for the whole region on sale.
  const regionId = { begin: saleRecord.regionBegin, core: saleRecord.firstCore, mask: FULL_CORE_MASK }
  const duration = saleRecord.regionEnd - saleRecord.regionBegin
  expect(purchased.data.who.toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect(purchased.data.regionId.toJSON()).toEqual(regionId)
  expect(purchased.data.price.toBigInt()).toBe(endPrice)
  expect(purchased.data.duration.toNumber()).toBe(duration)

  // 6. check that Alice's balance fell by `price`, she owns the region, and `SaleInfo.coresSold` rose by one

  // A successful `purchase` does not pay fees, so only the price leaves Alice's balance.
  const aliceFreeAfter = (await api.query.system.account(alice.address)).data.free.toBigInt()
  expect(aliceFreeBefore - aliceFreeAfter).toBe(endPrice)

  const region = await api.query.broker.regions(regionId)
  assert(region.isSome, '`Regions` should hold the purchased region')
  expect(region.unwrap().owner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect(region.unwrap().end.toNumber()).toBe(saleRecord.regionEnd)
  expect(region.unwrap().paid.unwrap().toBigInt()).toBe(endPrice)

  const saleInfoAfterPurchase = (await api.query.broker.saleInfo()).unwrap()
  expect(saleInfoAfterPurchase.coresSold.toNumber()).toBe(1)

  // 7. set `coresSold` to `coresOffered`, purchase again, and check `SoldOut`

  // Selling every offered core through `purchase` would take one block per core, so the count is written
  // directly.
  await coretimeClient.dev.setStorage({
    Broker: {
      SaleInfo: { ...saleRecord, coresSold: saleRecord.coresOffered },
    },
  })

  const soldOutEvents = await sendTransaction(api.tx.broker.purchase(endPrice).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(soldOutEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when purchase from a sold out sale fails')

  events = await api.query.system.events()
  const [soldOutFailure] = events.filter(
    ({ event }) => event.section === 'system' && event.method === 'ExtrinsicFailed',
  )
  assert(api.events.system.ExtrinsicFailed.is(soldOutFailure.event))
  const soldOutError = soldOutFailure.event.data.dispatchError
  assert(soldOutError.isModule)
  expect(api.errors.broker.SoldOut.is(soldOutError.asModule)).toBe(true)
}

/**
 * Test `renew`.
 *
 * 1. clear `Leases`, `AutoRenewals` and `ForceReservations`, and dispatch `start_sales` as `Root`, so a fresh
 *    sale has cores on offer
 * 2. write a `PotentialRenewals` entry with a complete workload for a core at the sale's region start, and one
 *    with an incomplete workload for another core
 * 3. renew the first core as Alice, and check `Renewed { who, oldCore, core, price, begin, duration, workload }`
 *    and `Renewable { core, price, begin, workload }`
 * 4. check that Alice's balance fell by `price`, `SaleInfo.coresSold` rose by one, the workload is in `Workplan`
 *    on the new core, and the potential renewal moved to the new core at the sale's region end
 * 5. renew a core with no potential renewal as Alice, and check `NotAllowed`
 * 6. renew the core with the incomplete workload as Alice, and check `IncompleteAssignment`
 */
async function renewTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const alice = testAccounts.alice

  // 1. clear `Leases`, `AutoRenewals` and `ForceReservations`, and dispatch `start_sales` as `Root`, so a fresh
  //    sale has cores on offer

  // A live sale may be sold out, and its renewals may already be used. A fresh sale with no leases,
  // auto-renewals or force reservations offers every core past the reservations, with none sold.
  await coretimeClient.dev.setStorage({
    Broker: {
      Leases: [],
      AutoRenewals: [],
      ForceReservations: [],
    },
  })

  const startSalesTx = api.tx.broker.startSales(1_000_000_000_000n, 5)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, startSalesTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  const events = await api.query.system.events()
  const saleInitializedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'SaleInitialized',
  )
  expect(saleInitializedEvents.length, '`start_sales` should emit one `SaleInitialized`').toBe(1)
  const saleInitialized = saleInitializedEvents[0].event
  assert(api.events.broker.SaleInitialized.is(saleInitialized))
  // `renew` works before the sale opens. Until then, the sale price is the price at the top of the lead-in.
  const startPrice = saleInitialized.data.startPrice.toBigInt()

  const saleInfo = (await api.query.broker.saleInfo()).unwrap()
  expect(saleInfo.coresSold.toNumber()).toBe(0)
  expect(saleInfo.coresOffered.toNumber()).toBeGreaterThan(0)
  const regionBegin = saleInfo.regionBegin.toNumber()
  const regionEnd = saleInfo.regionEnd.toNumber()
  const firstCore = saleInfo.firstCore.toNumber()
  const endPrice = saleInfo.endPrice.toBigInt()

  // 2. write a `PotentialRenewals` entry with a complete workload for a core at the sale's region start, and one
  //    with an incomplete workload for another core

  // A renewable workload is one that ran on a core for a whole region, which only a past sale produces, so the
  // entries are written directly. The core indices are above the live core count; `renew` moves the workload
  // to the first free core on sale.
  const oldCore = 999
  const incompleteCore = 998
  const missingCore = 997
  const renewalPrice = 10_000_000_000n
  const task = 9999
  const workload = [{ mask: FULL_CORE_MASK, assignment: { Task: task } }]
  const workloadJson = [{ mask: FULL_CORE_MASK, assignment: { task } }]
  // Half of the core mask: the first 40 bits.
  const halfCoreMask = '0xffffffffff0000000000'

  await coretimeClient.dev.setStorage({
    Broker: {
      PotentialRenewals: [
        [[{ core: oldCore, when: regionBegin }], { price: renewalPrice, completion: { Complete: workload } }],
        [[{ core: incompleteCore, when: regionBegin }], { price: renewalPrice, completion: { Partial: halfCoreMask } }],
      ],
    },
    System: {
      account: [[[alice.address], { providers: 1, data: { free: (renewalPrice * 100n).toString() } }]],
    },
  })
  expect((await api.query.broker.potentialRenewals({ core: oldCore, when: regionBegin })).isSome).toBe(true)
  expect((await api.query.broker.potentialRenewals({ core: missingCore, when: regionBegin })).isNone).toBe(true)

  // 3. renew the first core as Alice, and check `Renewed { who, oldCore, core, price, begin, duration, workload }`
  //    and `Renewable { core, price, begin, workload }`
  const aliceFreeBefore = (await api.query.system.account(alice.address)).data.free.toBigInt()

  const renewEvents = await sendTransaction(api.tx.broker.renew(oldCore).signAsync(alice))
  await coretimeClient.dev.newBlock()

  // The region bounds are derived from the relay block number.
  await checkEvents(renewEvents, 'broker')
    .redact({ redactKeys: /begin/ })
    .toMatchSnapshot('events when Alice renews a core')

  const renewBlockEvents = await api.query.system.events()
  const renewedEvents = renewBlockEvents.filter(({ event }) => event.section === 'broker' && event.method === 'Renewed')
  expect(renewedEvents.length, '`renew` should emit one `Renewed`').toBe(1)
  const renewed = renewedEvents[0].event
  assert(api.events.broker.Renewed.is(renewed))
  expect(renewed.data.who.toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect(renewed.data.oldCore.toNumber()).toBe(oldCore)
  // The renewal takes the first core on sale, as a purchase would.
  expect(renewed.data.core.toNumber()).toBe(firstCore)
  expect(renewed.data.price.toBigInt()).toBe(renewalPrice)
  expect(renewed.data.begin.toNumber()).toBe(regionBegin)
  expect(renewed.data.duration.toNumber()).toBe(regionEnd - regionBegin)
  expect(renewed.data.workload.toJSON()).toEqual(workloadJson)

  // The next renewal costs the current price plus the renewal bump, but no less than the sale's end price, and
  // no more than the sale price now.
  const config = (await api.query.broker.configuration()).unwrap()
  const bump = (renewalPrice * BigInt(config.renewalBump.toNumber())) / 1_000_000_000n
  const priceCap = renewalPrice + bump > endPrice ? renewalPrice + bump : endPrice
  const nextPrice = startPrice < priceCap ? startPrice : priceCap

  const renewableEvents = renewBlockEvents.filter(
    ({ event }) => event.section === 'broker' && event.method === 'Renewable',
  )
  expect(renewableEvents.length, '`renew` should emit one `Renewable`').toBe(1)
  const renewable = renewableEvents[0].event
  assert(api.events.broker.Renewable.is(renewable))
  expect(renewable.data.core.toNumber()).toBe(firstCore)
  expect(renewable.data.price.toBigInt()).toBe(nextPrice)
  expect(renewable.data.begin.toNumber()).toBe(regionEnd)
  expect(renewable.data.workload.toJSON()).toEqual(workloadJson)

  // 4. check that Alice's balance fell by `price`, `SaleInfo.coresSold` rose by one, the workload is in `Workplan`
  //    on the new core, and the potential renewal moved to the new core at the sale's region end

  // A successful `renew` does not pay fees, so only the price leaves Alice's balance.
  const aliceFreeAfter = (await api.query.system.account(alice.address)).data.free.toBigInt()
  expect(aliceFreeBefore - aliceFreeAfter).toBe(renewalPrice)

  expect((await api.query.broker.saleInfo()).unwrap().coresSold.toNumber()).toBe(1)

  const workplan = await api.query.broker.workplan([regionBegin, firstCore])
  assert(workplan.isSome, '`Workplan` should hold the renewed workload on the new core')
  expect(workplan.unwrap().toJSON()).toEqual(workloadJson)

  expect((await api.query.broker.potentialRenewals({ core: oldCore, when: regionBegin })).isNone).toBe(true)
  const nextRenewal = await api.query.broker.potentialRenewals({ core: firstCore, when: regionEnd })
  assert(nextRenewal.isSome, '`PotentialRenewals` should hold the next renewal on the new core')
  expect(nextRenewal.unwrap().price.toBigInt()).toBe(nextPrice)
  expect(nextRenewal.unwrap().completion.isComplete).toBe(true)

  // 5. renew a core with no potential renewal as Alice, and check `NotAllowed`
  const notAllowedEvents = await sendTransaction(api.tx.broker.renew(missingCore).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(notAllowedEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when renewing a core with no potential renewal fails')

  // 6. renew the core with the incomplete workload as Alice, and check `IncompleteAssignment`
  const incompleteEvents = await sendTransaction(api.tx.broker.renew(incompleteCore).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(incompleteEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when renewing a core with an incomplete workload fails')
}

/**
 * Test `transfer`.
 *
 * 1. write a region owned by Alice into `Regions`, and fund Alice and Charlie
 * 2. transfer the region to Bob as Alice, and check `Transferred { regionId, duration, oldOwner, owner }`
 * 3. check that Bob owns the region, and that its end and price paid are unchanged
 * 4. transfer the region as Charlie, who does not own it, and check `NotOwner`
 * 5. transfer an unknown region as Alice, and check `UnknownRegion`
 */
async function transferTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const alice = testAccounts.alice
  const bob = testAccounts.bob
  const charlie = testAccounts.charlie

  // `transfer` only reads and writes the `Regions` entry, so the region is written directly; buying a region is
  // covered by the sale lifecycle test. Fixed values keep the snapshots stable. The core index is above the live
  // core count and the timeslices are far past the live one, so nothing else on chain touches the region.
  const duration = 5040
  const paid = 10_000_000_000n
  const regionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const region = { end: regionId.begin + duration, owner: alice.address, paid }
  const unknownRegionId = { begin: 1_000_000, core: 997, mask: FULL_CORE_MASK }

  // 1. write a region owned by Alice into `Regions`, and fund Alice and Charlie

  // `transfer` pays fees, so both senders need funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      Regions: [[[regionId], region]],
    },
    System: {
      account: [
        [[alice.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
        [[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
      ],
    },
  })

  const regionBefore = await api.query.broker.regions(regionId)
  assert(regionBefore.isSome, '`Regions` should hold the region owned by Alice')
  expect(regionBefore.unwrap().owner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect((await api.query.broker.regions(unknownRegionId)).isNone).toBe(true)

  // 2. transfer the region to Bob as Alice, and check `Transferred { regionId, duration, oldOwner, owner }`
  const transferEvents = await sendTransaction(api.tx.broker.transfer(regionId, bob.address).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(transferEvents, 'broker').toMatchSnapshot('events when Alice transfers a region to Bob')

  const events = await api.query.system.events()
  const transferredEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Transferred')
  expect(transferredEvents.length, '`transfer` should emit one `Transferred`').toBe(1)
  const transferred = transferredEvents[0].event
  assert(api.events.broker.Transferred.is(transferred))
  expect(transferred.data.regionId.toJSON()).toEqual(regionId)
  expect(transferred.data.duration.toNumber()).toBe(duration)
  expect(transferred.data.oldOwner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect(transferred.data.owner.unwrap().toString()).toBe(encodeAddress(bob.address, addressEncoding))

  // 3. check that Bob owns the region, and that its end and price paid are unchanged
  const regionAfter = (await api.query.broker.regions(regionId)).unwrap()
  expect(regionAfter.owner.unwrap().toString()).toBe(encodeAddress(bob.address, addressEncoding))
  expect(regionAfter.end.toNumber()).toBe(region.end)
  expect(regionAfter.paid.unwrap().toBigInt()).toBe(paid)

  // 4. transfer the region as Charlie, who does not own it, and check `NotOwner`
  const notOwnerEvents = await sendTransaction(api.tx.broker.transfer(regionId, charlie.address).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(notOwnerEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when Charlie transfers a region Charlie does not own')

  // Bob still owns the region.
  const regionAfterNotOwner = (await api.query.broker.regions(regionId)).unwrap()
  expect(regionAfterNotOwner.owner.unwrap().toString()).toBe(encodeAddress(bob.address, addressEncoding))

  // 5. transfer an unknown region as Alice, and check `UnknownRegion`
  const unknownEvents = await sendTransaction(api.tx.broker.transfer(unknownRegionId, bob.address).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(unknownEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when transferring an unknown region fails')
}

/**
 * Test `partition`.
 *
 * 1. write a region owned by Alice into `Regions`, and fund Alice and Charlie
 * 2. partition it as Alice at half its length, and check `Partitioned { oldRegionId, newRegionIds }`
 * 3. check that the first part keeps the region's ID and ends at the pivot, that the second part begins at the
 *    pivot and ends where the region did, that Alice owns both, and that neither records a price paid
 * 4. partition the first part as Alice at offset 0, and check `PivotTooEarly`
 * 5. partition the first part as Alice at an offset that reaches its end, and check `PivotTooLate`
 * 6. partition the first part as Charlie, who does not own it, and check `NotOwner`
 */
async function partitionTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const alice = testAccounts.alice
  const charlie = testAccounts.charlie

  // `partition` only reads and writes `Regions` (and the pool, for a pooled region), so the region is written
  // directly; buying a region is covered by the sale lifecycle test.
  const duration = 5040
  const paid = 10_000_000_000n
  const regionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const region = { end: regionId.begin + duration, owner: alice.address, paid }
  // `partition` takes the pivot as an offset from the region's start.
  const pivotOffset = duration / 2
  const pivot = regionId.begin + pivotOffset
  const secondRegionId = { ...regionId, begin: pivot }

  // 1. write a region owned by Alice into `Regions`, and fund Alice and Charlie

  // `partition` pays fees, so both senders need funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      Regions: [[[regionId], region]],
    },
    System: {
      account: [
        [[alice.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
        [[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
      ],
    },
  })

  const regionBefore = await api.query.broker.regions(regionId)
  assert(regionBefore.isSome, '`Regions` should hold the region owned by Alice')
  expect(regionBefore.unwrap().end.toNumber()).toBe(region.end)
  expect((await api.query.broker.regions(secondRegionId)).isNone).toBe(true)

  // 2. partition it as Alice at half its length, and check `Partitioned { oldRegionId, newRegionIds }`
  const partitionEvents = await sendTransaction(api.tx.broker.partition(regionId, pivotOffset).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(partitionEvents, 'broker').toMatchSnapshot('events when Alice partitions a region')

  const events = await api.query.system.events()
  const partitionedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Partitioned')
  expect(partitionedEvents.length, '`partition` should emit one `Partitioned`').toBe(1)
  const partitioned = partitionedEvents[0].event
  assert(api.events.broker.Partitioned.is(partitioned))
  expect(partitioned.data.oldRegionId.toJSON()).toEqual(regionId)
  expect(partitioned.data.newRegionIds.toJSON()).toEqual([regionId, secondRegionId])

  // 3. check that the first part keeps the region's ID and ends at the pivot, that the second part begins at the
  //    pivot and ends where the region did, that Alice owns both, and that neither records a price paid

  // A partitioned region can no longer be renewed, so its price paid is cleared.
  const firstPart = (await api.query.broker.regions(regionId)).unwrap()
  expect(firstPart.end.toNumber()).toBe(pivot)
  expect(firstPart.owner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect(firstPart.paid.isNone).toBe(true)

  const secondPart = await api.query.broker.regions(secondRegionId)
  assert(secondPart.isSome, '`Regions` should hold the second part, beginning at the pivot')
  expect(secondPart.unwrap().end.toNumber()).toBe(region.end)
  expect(secondPart.unwrap().owner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
  expect(secondPart.unwrap().paid.isNone).toBe(true)

  // 4. partition the first part as Alice at offset 0, and check `PivotTooEarly`
  const tooEarlyEvents = await sendTransaction(api.tx.broker.partition(regionId, 0).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(tooEarlyEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when partitioning at the region start fails')

  // 5. partition the first part as Alice at an offset that reaches its end, and check `PivotTooLate`

  // The first part now ends at the pivot, so the original pivot offset reaches its end.
  const tooLateEvents = await sendTransaction(api.tx.broker.partition(regionId, pivotOffset).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(tooLateEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when partitioning at the region end fails')

  // 6. partition the first part as Charlie, who does not own it, and check `NotOwner`
  const notOwnerEvents = await sendTransaction(api.tx.broker.partition(regionId, pivotOffset / 2).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(notOwnerEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when Charlie partitions a region Charlie does not own')
}

/**
 * Test `interlace`, on chains that do not filter it.
 *
 * 1. write a whole-core region owned by Alice into `Regions`, and fund Alice and Charlie
 * 2. interlace it as Alice with the first half of its mask, and check `Interlaced { oldRegionId, newRegionIds }`
 * 3. check that the old region is gone, and that the two new regions have complementary masks, Alice as owner,
 *    and the old region's end and price paid
 * 4. interlace the first new region as Alice with a pivot outside its mask, and check `ExteriorPivot`
 * 5. interlace the first new region as Alice with an empty pivot, and check `VoidPivot`
 * 6. interlace the first new region as Alice with its own mask, and check `CompletePivot`
 * 7. interlace the first new region as Charlie, who does not own it, and check `NotOwner`
 */
async function interlaceTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const alice = testAccounts.alice
  const charlie = testAccounts.charlie

  // `interlace` only reads and writes `Regions` (and the pool, for a pooled region), so the region is written
  // directly; buying a region is covered by the sale lifecycle test.
  const duration = 5040
  const paid = 10_000_000_000n
  const regionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const region = { end: regionId.begin + duration, owner: alice.address, paid }
  // The core mask has 80 bits. These split it into its first and last 40 bits.
  const firstHalfMask = '0xffffffffff0000000000'
  const secondHalfMask = '0x0000000000ffffffffff'
  const emptyMask = '0x00000000000000000000'
  const firstRegionId = { ...regionId, mask: firstHalfMask }
  const secondRegionId = { ...regionId, mask: secondHalfMask }

  // 1. write a whole-core region owned by Alice into `Regions`, and fund Alice and Charlie

  // `interlace` pays fees, so both senders need funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      Regions: [[[regionId], region]],
    },
    System: {
      account: [
        [[alice.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
        [[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
      ],
    },
  })

  const regionBefore = await api.query.broker.regions(regionId)
  assert(regionBefore.isSome, '`Regions` should hold the region owned by Alice')
  expect(regionBefore.unwrap().owner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))

  // 2. interlace it as Alice with the first half of its mask, and check `Interlaced { oldRegionId, newRegionIds }`
  const interlaceEvents = await sendTransaction(api.tx.broker.interlace(regionId, firstHalfMask).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(interlaceEvents, 'broker').toMatchSnapshot('events when Alice interlaces a region')

  const events = await api.query.system.events()
  const interlacedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Interlaced')
  expect(interlacedEvents.length, '`interlace` should emit one `Interlaced`').toBe(1)
  const interlaced = interlacedEvents[0].event
  assert(api.events.broker.Interlaced.is(interlaced))
  expect(interlaced.data.oldRegionId.toJSON()).toEqual(regionId)
  // The first new region takes the pivot as its mask, and the second takes the rest of the old mask.
  expect(interlaced.data.newRegionIds.toJSON()).toEqual([firstRegionId, secondRegionId])

  // 3. check that the old region is gone, and that the two new regions have complementary masks, Alice as owner,
  //    and the old region's end and price paid

  // Both new regions cover the old region's whole time span, so each keeps its end and price paid.
  expect((await api.query.broker.regions(regionId)).isNone).toBe(true)
  for (const newRegionId of [firstRegionId, secondRegionId]) {
    const newRegion = await api.query.broker.regions(newRegionId)
    assert(newRegion.isSome, '`Regions` should hold each new region')
    expect(newRegion.unwrap().end.toNumber()).toBe(region.end)
    expect(newRegion.unwrap().owner.unwrap().toString()).toBe(encodeAddress(alice.address, addressEncoding))
    expect(newRegion.unwrap().paid.unwrap().toBigInt()).toBe(paid)
  }

  // 4. interlace the first new region as Alice with a pivot outside its mask, and check `ExteriorPivot`
  const exteriorEvents = await sendTransaction(api.tx.broker.interlace(firstRegionId, secondHalfMask).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(exteriorEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when interlacing with a pivot outside the mask fails')

  // 5. interlace the first new region as Alice with an empty pivot, and check `VoidPivot`
  const voidEvents = await sendTransaction(api.tx.broker.interlace(firstRegionId, emptyMask).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(voidEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when interlacing with an empty pivot fails')

  // 6. interlace the first new region as Alice with its own mask, and check `CompletePivot`
  const completeEvents = await sendTransaction(api.tx.broker.interlace(firstRegionId, firstHalfMask).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(completeEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when interlacing with the whole mask fails')

  // 7. interlace the first new region as Charlie, who does not own it, and check `NotOwner`

  // The pivot is valid, so only the owner check fails.
  const notOwnerEvents = await sendTransaction(
    api.tx.broker.interlace(firstRegionId, '0xff000000000000000000').signAsync(charlie),
  )
  await coretimeClient.dev.newBlock()

  await checkEvents(notOwnerEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when Charlie interlaces a region Charlie does not own')
}

/// -------
/// Tests: assignment and pool
/// -------

/**
 * Test `assign`, provisionally and then finally.
 *
 * 1. write a whole-core region owned by Alice into `Regions`, one region length long and with a price paid, and
 *    fund Alice and Charlie
 * 2. assign it provisionally to a task as Alice, and check `Assigned { regionId, duration, task }`, the
 *    `Workplan` entry, and that the region is still in `Regions`
 * 3. assign it as Charlie, who does not own it, and check `NotOwner`
 * 4. assign it finally to the task as Alice, and check `Assigned` and `Renewable { core, price, begin, workload }`
 * 5. check that the region is gone from `Regions`, the `Workplan` entry is unchanged, and a `PotentialRenewals`
 *    entry exists at the region's end with the price paid and the complete workload
 * 6. assign the region again as Alice, and check `UnknownRegion`
 */
async function assignTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const alice = testAccounts.alice
  const charlie = testAccounts.charlie

  // `assign` reads `Regions` and writes `Workplan` and `PotentialRenewals`, so the region is written directly;
  // buying a region is covered by the sale lifecycle test.
  const config = (await api.query.broker.configuration()).unwrap()
  const regionLength = config.regionLength.toNumber()
  const paid = 10_000_000_000n
  const task = 9999
  const regionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const region = { end: regionId.begin + regionLength, owner: alice.address, paid }
  const workloadJson = [{ mask: FULL_CORE_MASK, assignment: { task } }]

  // 1. write a whole-core region owned by Alice into `Regions`, one region length long and with a price paid, and
  //    fund Alice and Charlie

  // A provisional `assign` pays fees, so both senders need funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      Regions: [[[regionId], region]],
    },
    System: {
      account: [
        [[alice.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
        [[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
      ],
    },
  })

  expect((await api.query.broker.regions(regionId)).isSome).toBe(true)
  expect((await api.query.broker.workplan([regionId.begin, regionId.core])).isNone).toBe(true)
  expect((await api.query.broker.potentialRenewals({ core: regionId.core, when: region.end })).isNone).toBe(true)

  // 2. assign it provisionally to a task as Alice, and check `Assigned { regionId, duration, task }`, the
  //    `Workplan` entry, and that the region is still in `Regions`
  const provisionalEvents = await sendTransaction(api.tx.broker.assign(regionId, task, 'Provisional').signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(provisionalEvents, 'broker').toMatchSnapshot('events when Alice assigns a region provisionally')

  let events = await api.query.system.events()
  let assignedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Assigned')
  expect(assignedEvents.length, '`assign` should emit one `Assigned`').toBe(1)
  const provisionallyAssigned = assignedEvents[0].event
  assert(api.events.broker.Assigned.is(provisionallyAssigned))
  expect(provisionallyAssigned.data.regionId.toJSON()).toEqual(regionId)
  expect(provisionallyAssigned.data.duration.toNumber()).toBe(regionLength)
  expect(provisionallyAssigned.data.task.toNumber()).toBe(task)

  // A provisional assignment creates no renewal.
  const renewableAfterProvisional = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'Renewable',
  )
  expect(renewableAfterProvisional.length).toBe(0)

  const workplanAfterProvisional = await api.query.broker.workplan([regionId.begin, regionId.core])
  assert(workplanAfterProvisional.isSome, '`Workplan` should hold the provisional assignment')
  expect(workplanAfterProvisional.unwrap().toJSON()).toEqual(workloadJson)
  // A provisionally assigned region stays with its owner, so it can be reassigned.
  expect((await api.query.broker.regions(regionId)).isSome).toBe(true)

  // 3. assign it as Charlie, who does not own it, and check `NotOwner`
  const notOwnerEvents = await sendTransaction(api.tx.broker.assign(regionId, task, 'Final').signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(notOwnerEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when Charlie assigns a region Charlie does not own')

  events = await api.query.system.events()
  const [notOwnerFailure] = events.filter(
    ({ event }) => event.section === 'system' && event.method === 'ExtrinsicFailed',
  )
  assert(api.events.system.ExtrinsicFailed.is(notOwnerFailure.event))
  const notOwnerError = notOwnerFailure.event.data.dispatchError
  assert(notOwnerError.isModule)
  expect(api.errors.broker.NotOwner.is(notOwnerError.asModule)).toBe(true)

  // 4. assign it finally to the task as Alice, and check `Assigned` and `Renewable { core, price, begin, workload }`
  const finalEvents = await sendTransaction(api.tx.broker.assign(regionId, task, 'Final').signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(finalEvents, 'broker').toMatchSnapshot('events when Alice assigns a region finally')

  events = await api.query.system.events()
  assignedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Assigned')
  expect(assignedEvents.length, '`assign` should emit one `Assigned`').toBe(1)
  const finallyAssigned = assignedEvents[0].event
  assert(api.events.broker.Assigned.is(finallyAssigned))
  expect(finallyAssigned.data.regionId.toJSON()).toEqual(regionId)
  expect(finallyAssigned.data.duration.toNumber()).toBe(regionLength)
  expect(finallyAssigned.data.task.toNumber()).toBe(task)

  const renewableEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Renewable')
  expect(renewableEvents.length, 'a final assignment of a whole core should emit one `Renewable`').toBe(1)
  const renewable = renewableEvents[0].event
  assert(api.events.broker.Renewable.is(renewable))
  expect(renewable.data.core.toNumber()).toBe(regionId.core)
  expect(renewable.data.price.toBigInt()).toBe(paid)
  expect(renewable.data.begin.toNumber()).toBe(region.end)
  expect(renewable.data.workload.toJSON()).toEqual(workloadJson)

  // 5. check that the region is gone from `Regions`, the `Workplan` entry is unchanged, and a `PotentialRenewals`
  //    entry exists at the region's end with the price paid and the complete workload
  expect((await api.query.broker.regions(regionId)).isNone).toBe(true)

  // The final assignment replaces the provisional one for the same mask, so the entry is the same.
  const workplanAfterFinal = await api.query.broker.workplan([regionId.begin, regionId.core])
  assert(workplanAfterFinal.isSome, '`Workplan` should hold the final assignment')
  expect(workplanAfterFinal.unwrap().toJSON()).toEqual(workloadJson)

  const renewal = await api.query.broker.potentialRenewals({ core: regionId.core, when: region.end })
  assert(renewal.isSome, '`PotentialRenewals` should hold a renewal at the region end')
  expect(renewal.unwrap().price.toBigInt()).toBe(paid)
  assert(renewal.unwrap().completion.isComplete, 'the renewal should hold the complete workload')
  expect(renewal.unwrap().completion.asComplete.toJSON()).toEqual(workloadJson)

  // 6. assign the region again as Alice, and check `UnknownRegion`
  const unknownEvents = await sendTransaction(api.tx.broker.assign(regionId, task, 'Final').signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(unknownEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when assigning a finally assigned region fails')
}

/**
 * Test `pool`.
 *
 * 1. write a whole-core region owned by Alice into `Regions`, and fund Alice and Charlie
 * 2. pool it as Charlie, who does not own it, and check `NotOwner`
 * 3. pool it finally as Alice with Bob as payee, and check `Pooled { regionId, duration }`
 * 4. check that the region is gone from `Regions`, `Workplan` assigns the core to the pool, the
 *    `InstaPoolContribution` entry has the region's length and Bob as payee, and `InstaPoolIo` adds the core's
 *    parts to the private pool at the region's start and removes them at its end
 * 5. pool the region again as Alice, and check `UnknownRegion`
 */
async function poolTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const alice = testAccounts.alice
  const bob = testAccounts.bob
  const charlie = testAccounts.charlie

  // `pool` reads `Regions` and writes `Workplan` and the pool records, so the region is written directly; buying
  // a region is covered by the sale lifecycle test. Fixed values keep the snapshots stable.
  const duration = 5040
  const paid = 10_000_000_000n
  const regionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const region = { end: regionId.begin + duration, owner: alice.address, paid }
  // A whole core is 80 core mask bits, and each pooled bit counts once in the pool's size.
  const coreParts = 80

  // 1. write a whole-core region owned by Alice into `Regions`, and fund Alice and Charlie

  // A failed `pool` pays fees, so both senders need funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      Regions: [[[regionId], region]],
    },
    System: {
      account: [
        [[alice.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
        [[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
      ],
    },
  })

  expect((await api.query.broker.regions(regionId)).isSome).toBe(true)
  expect((await api.query.broker.instaPoolContribution(regionId)).isNone).toBe(true)
  const poolIoAtBeginBefore = await api.query.broker.instaPoolIo(regionId.begin)
  const poolIoAtEndBefore = await api.query.broker.instaPoolIo(region.end)

  // 2. pool it as Charlie, who does not own it, and check `NotOwner`
  const notOwnerEvents = await sendTransaction(
    api.tx.broker.pool(regionId, charlie.address, 'Final').signAsync(charlie),
  )
  await coretimeClient.dev.newBlock()

  await checkEvents(notOwnerEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when Charlie pools a region Charlie does not own')

  // 3. pool it finally as Alice with Bob as payee, and check `Pooled { regionId, duration }`
  const poolEvents = await sendTransaction(api.tx.broker.pool(regionId, bob.address, 'Final').signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(poolEvents, 'broker').toMatchSnapshot('events when Alice pools a region')

  const events = await api.query.system.events()
  const pooledEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'Pooled')
  expect(pooledEvents.length, '`pool` should emit one `Pooled`').toBe(1)
  const pooled = pooledEvents[0].event
  assert(api.events.broker.Pooled.is(pooled))
  expect(pooled.data.regionId.toJSON()).toEqual(regionId)
  expect(pooled.data.duration.toNumber()).toBe(duration)

  // 4. check that the region is gone from `Regions`, `Workplan` assigns the core to the pool, the
  //    `InstaPoolContribution` entry has the region's length and Bob as payee, and `InstaPoolIo` adds the core's
  //    parts to the private pool at the region's start and removes them at its end
  expect((await api.query.broker.regions(regionId)).isNone).toBe(true)

  const workplan = await api.query.broker.workplan([regionId.begin, regionId.core])
  assert(workplan.isSome, '`Workplan` should assign the core to the pool')
  expect(workplan.unwrap().toJSON()).toEqual([{ mask: FULL_CORE_MASK, assignment: { pool: null } }])

  // Bob, not Alice, collects the revenue the pooled region earns.
  const contribution = await api.query.broker.instaPoolContribution(regionId)
  assert(contribution.isSome, '`InstaPoolContribution` should record the pooled region')
  expect(contribution.unwrap().length.toNumber()).toBe(duration)
  expect(contribution.unwrap().payee.toString()).toBe(encodeAddress(bob.address, addressEncoding))

  // Only the private pool changes; the system pool is supplied by the chain itself.
  const poolIoAtBegin = await api.query.broker.instaPoolIo(regionId.begin)
  expect(poolIoAtBegin.private.toNumber()).toBe(poolIoAtBeginBefore.private.toNumber() + coreParts)
  expect(poolIoAtBegin.system.toNumber()).toBe(poolIoAtBeginBefore.system.toNumber())
  const poolIoAtEnd = await api.query.broker.instaPoolIo(region.end)
  expect(poolIoAtEnd.private.toNumber()).toBe(poolIoAtEndBefore.private.toNumber() - coreParts)
  expect(poolIoAtEnd.system.toNumber()).toBe(poolIoAtEndBefore.system.toNumber())

  // 5. pool the region again as Alice, and check `UnknownRegion`

  // A final pool removes the region, so it can no longer be pooled or assigned.
  const unknownEvents = await sendTransaction(api.tx.broker.pool(regionId, bob.address, 'Final').signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(unknownEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when pooling a finally pooled region fails')
}

/**
 * Test revenue claiming from the instantaneous pool.
 *
 * 1. write a pool contribution for a whole-core region two timeslices long with Bob as payee, an `InstaPoolHistory`
 *    entry with a payout for each of its timeslices, and fund the broker pallet account and Charlie
 * 2. claim one timeslice for the region as Charlie, and check `RevenueClaimBegun { region, maxTimeslices }`,
 *    `RevenueClaimItem { when, amount }` and `RevenueClaimPaid { who, amount, next }`
 * 3. check that the contribution moved to the region's next timeslice, and that the first history entry keeps the
 *    other contributors' share
 * 4. claim the rest for the next region as Charlie, and check that `RevenueClaimPaid` has no `next`
 * 5. check that the contribution and the second history entry are gone, and that Bob's balance rose by both
 *    payouts
 * 6. claim with zero timeslices as Charlie, and check `NoClaimTimeslices`
 * 7. claim for the original region again as Charlie, and check `UnknownContribution`
 */
async function claimRevenueTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const bob = testAccounts.bob
  const charlie = testAccounts.charlie

  // A contribution and its payouts only arise from a pooled region over many timeslices, followed by revenue
  // reports from the relay, so they are written directly; reported revenue becoming a payout is covered by the
  // `notify_revenue` test. Fixed past timeslices keep the snapshots stable.
  const firstWhen = 1000
  const regionId = { begin: firstWhen, core: 999, mask: FULL_CORE_MASK }
  const nextRegionId = { ...regionId, begin: firstWhen + 1 }
  const payout = 10_000_000_000n
  // In the first timeslice, the region's 80 core mask bits are half of the private contributions, so it earns
  // half the payout and the rest stays for the other contributors. In the second, it is the only contributor.
  const firstShare = payout / 2n
  const secondShare = payout

  // The broker pallet account is `modl` and the 8-byte pallet id, padded with zeros to 32 bytes.
  const brokerSeed = u8aConcat(stringToU8a('modl'), api.consts.broker.palletId.toU8a())
  const brokerAccount = encodeAddress(u8aConcat(brokerSeed, new Uint8Array(32 - brokerSeed.length)), addressEncoding)

  // 1. write a pool contribution for a whole-core region two timeslices long with Bob as payee, an
  //    `InstaPoolHistory` entry with a payout for each of its timeslices, and fund the broker pallet account and
  //    Charlie

  // Payouts are paid from the broker pallet account. `claim_revenue` can be called by anyone, and pays the payee,
  // so Charlie claims on Bob's behalf; a failed claim pays fees, so Charlie needs funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      InstaPoolContribution: [[[regionId], { length: 2, payee: bob.address }]],
      InstaPoolHistory: [
        [[firstWhen], { privateContributions: 160, systemContributions: 0, maybePayout: payout.toString() }],
        [[firstWhen + 1], { privateContributions: 80, systemContributions: 0, maybePayout: payout.toString() }],
      ],
    },
    System: {
      account: [
        [[brokerAccount], { providers: 1, data: { free: (payout * 100n).toString() } }],
        [[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
      ],
    },
  })

  expect((await api.query.broker.instaPoolContribution(regionId)).isSome).toBe(true)
  const bobFreeBefore = (await api.query.system.account(bob.address)).data.free.toBigInt()

  // 2. claim one timeslice for the region as Charlie, and check `RevenueClaimBegun { region, maxTimeslices }`,
  //    `RevenueClaimItem { when, amount }` and `RevenueClaimPaid { who, amount, next }`
  const firstClaimEvents = await sendTransaction(api.tx.broker.claimRevenue(regionId, 1).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(firstClaimEvents, 'broker').toMatchSnapshot('events when Charlie claims one timeslice of revenue')

  let events = await api.query.system.events()
  const claimBegunEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'RevenueClaimBegun',
  )
  expect(claimBegunEvents.length, '`claim_revenue` should emit one `RevenueClaimBegun`').toBe(1)
  const claimBegun = claimBegunEvents[0].event
  assert(api.events.broker.RevenueClaimBegun.is(claimBegun))
  expect(claimBegun.data.region.toJSON()).toEqual(regionId)
  expect(claimBegun.data.maxTimeslices.toNumber()).toBe(1)

  const claimItemEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'RevenueClaimItem',
  )
  expect(claimItemEvents.length, 'one timeslice with a payout should emit one `RevenueClaimItem`').toBe(1)
  const claimItem = claimItemEvents[0].event
  assert(api.events.broker.RevenueClaimItem.is(claimItem))
  expect(claimItem.data.when.toNumber()).toBe(firstWhen)
  expect(claimItem.data.amount.toBigInt()).toBe(firstShare)

  let claimPaidEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'RevenueClaimPaid')
  expect(claimPaidEvents.length, '`claim_revenue` should emit one `RevenueClaimPaid`').toBe(1)
  const firstClaimPaid = claimPaidEvents[0].event
  assert(api.events.broker.RevenueClaimPaid.is(firstClaimPaid))
  expect(firstClaimPaid.data.who.toString()).toBe(encodeAddress(bob.address, addressEncoding))
  expect(firstClaimPaid.data.amount.toBigInt()).toBe(firstShare)
  // One timeslice of the region is left, so the claim names the region to continue from.
  expect(firstClaimPaid.data.next.unwrap().toJSON()).toEqual(nextRegionId)

  // 3. check that the contribution moved to the region's next timeslice, and that the first history entry keeps the
  //    other contributors' share
  expect((await api.query.broker.instaPoolContribution(regionId)).isNone).toBe(true)
  const nextContribution = await api.query.broker.instaPoolContribution(nextRegionId)
  assert(nextContribution.isSome, '`InstaPoolContribution` should hold the rest of the contribution')
  expect(nextContribution.unwrap().length.toNumber()).toBe(1)
  expect(nextContribution.unwrap().payee.toString()).toBe(encodeAddress(bob.address, addressEncoding))

  const firstHistory = await api.query.broker.instaPoolHistory(firstWhen)
  assert(firstHistory.isSome, '`InstaPoolHistory` should keep the share of the other contributors')
  expect(firstHistory.unwrap().privateContributions.toNumber()).toBe(80)
  expect(firstHistory.unwrap().maybePayout.unwrap().toBigInt()).toBe(payout - firstShare)

  // 4. claim the rest for the next region as Charlie, and check that `RevenueClaimPaid` has no `next`
  const secondClaimEvents = await sendTransaction(api.tx.broker.claimRevenue(nextRegionId, 5).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(secondClaimEvents, 'broker').toMatchSnapshot('events when Charlie claims the rest of the revenue')

  events = await api.query.system.events()
  claimPaidEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'RevenueClaimPaid')
  expect(claimPaidEvents.length, '`claim_revenue` should emit one `RevenueClaimPaid`').toBe(1)
  const secondClaimPaid = claimPaidEvents[0].event
  assert(api.events.broker.RevenueClaimPaid.is(secondClaimPaid))
  expect(secondClaimPaid.data.who.toString()).toBe(encodeAddress(bob.address, addressEncoding))
  expect(secondClaimPaid.data.amount.toBigInt()).toBe(secondShare)
  expect(secondClaimPaid.data.next.isNone).toBe(true)

  // 5. check that the contribution and the second history entry are gone, and that Bob's balance rose by both
  //    payouts
  expect((await api.query.broker.instaPoolContribution(nextRegionId)).isNone).toBe(true)
  // The region was the only contributor in the second timeslice, so nothing is left to claim there.
  expect((await api.query.broker.instaPoolHistory(firstWhen + 1)).isNone).toBe(true)

  const bobFreeAfter = (await api.query.system.account(bob.address)).data.free.toBigInt()
  expect(bobFreeAfter - bobFreeBefore).toBe(firstShare + secondShare)

  // 6. claim with zero timeslices as Charlie, and check `NoClaimTimeslices`
  const noTimeslicesEvents = await sendTransaction(api.tx.broker.claimRevenue(nextRegionId, 0).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(noTimeslicesEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when claiming zero timeslices of revenue fails')

  // 7. claim for the original region again as Charlie, and check `UnknownContribution`
  const unknownEvents = await sendTransaction(api.tx.broker.claimRevenue(regionId, 1).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(unknownEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when claiming revenue with no contribution fails')
}

/// -------
/// Tests: auto-renewal
/// -------

/**
 * Test disabling and re-enabling auto-renewal.
 *
 * 1. write an `AutoRenewals` entry `{ core, task, nextRenewal }` after the live ones, and a `PotentialRenewals`
 *    entry for that core at a future timeslice to serve as the workload end hint
 * 2. disable auto-renewal as the task's sovereign account, and check `AutoRenewalDisabled { core, task }`.
 * 3. check that the entry is gone and the live entries are untouched
 * 4. enable auto-renewal as the sovereign account, with the workload end hint, and check
 *    `AutoRenewalEnabled { core, task }`
 * 5. check that the entry is back, with the hint as its next renewal
 */
async function autoRenewalDisableEnableTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding

  // Auto-renewal is only enabled by a parachain's sovereign account, which no test key controls, so the entries
  // are written directly and the calls are dispatched as the account by `Root`.
  const core = 999
  const task = 9999
  const workloadEndHint = 1_000_000
  const renewalRecord = {
    price: 10_000_000_000n,
    completion: { Complete: [{ mask: FULL_CORE_MASK, assignment: { Task: task } }] },
  }

  // A sibling parachain's sovereign account is `sibl`, the parachain ID as a little-endian `u32`, and zeros up
  // to 32 bytes.
  const sovereignSeed = u8aConcat(stringToU8a('sibl'), api.createType('u32', task).toU8a())
  const sovereignAccount = encodeAddress(
    u8aConcat(sovereignSeed, new Uint8Array(32 - sovereignSeed.length)),
    addressEncoding,
  )

  // 1. write an `AutoRenewals` entry `{ core, task, nextRenewal }` after the live ones, and a `PotentialRenewals`
  //    entry for that core at a future timeslice to serve as the workload end hint
  const liveAutoRenewals = (await api.query.broker.autoRenewals()).toJSON() as {
    core: number
    task: number
    nextRenewal: number
  }[]
  const maxAutoRenewals = api.consts.broker.maxAutoRenewals.toNumber()
  assert(liveAutoRenewals.length < maxAutoRenewals, '`AutoRenewals` should have room for one more entry')
  const autoRenewal = { core, task, nextRenewal: workloadEndHint }

  // With a renewal at the sale's region start, enabling would renew the core at once and charge the sovereign
  // account; only the hint's renewal is written, so enabling just records the auto-renewal.
  const saleInfo = (await api.query.broker.saleInfo()).unwrap()
  expect((await api.query.broker.potentialRenewals({ core, when: saleInfo.regionBegin })).isNone).toBe(true)

  await coretimeClient.dev.setStorage({
    Broker: {
      AutoRenewals: [...liveAutoRenewals, autoRenewal],
      PotentialRenewals: [[[{ core, when: workloadEndHint }], renewalRecord]],
    },
  })

  const autoRenewalsBefore = (await api.query.broker.autoRenewals()).toJSON()
  expect(autoRenewalsBefore).toEqual([...liveAutoRenewals, autoRenewal])

  // 2. disable auto-renewal as the task's sovereign account, and check `AutoRenewalDisabled { core, task }`
  const disableTx = api.tx.utility.dispatchAs(
    { system: { Signed: sovereignAccount } },
    api.tx.broker.disableAutoRenew(core, task),
  )
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, disableTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker', 'utility').toMatchSnapshot(
    'events after disabling auto-renewal as the sovereign account',
  )

  let events = await api.query.system.events()
  let dispatchedAsEvents = events.filter(({ event }) => event.section === 'utility' && event.method === 'DispatchedAs')
  expect(dispatchedAsEvents.length, '`dispatch_as` should emit one `DispatchedAs`').toBe(1)
  const disableDispatched = dispatchedAsEvents[0].event
  assert(api.events.utility.DispatchedAs.is(disableDispatched))
  expect(disableDispatched.data.result.isOk, '`disable_auto_renew` should succeed').toBe(true)

  const disabledEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'AutoRenewalDisabled',
  )
  expect(disabledEvents.length, '`disable_auto_renew` should emit one `AutoRenewalDisabled`').toBe(1)
  const disabled = disabledEvents[0].event
  assert(api.events.broker.AutoRenewalDisabled.is(disabled))
  expect(disabled.data.core.toNumber()).toBe(core)
  expect(disabled.data.task.toNumber()).toBe(task)

  // 3. check that the entry is gone and the live entries are untouched
  expect((await api.query.broker.autoRenewals()).toJSON()).toEqual(liveAutoRenewals)

  // 4. enable auto-renewal as the sovereign account, with the workload end hint, and check
  //    `AutoRenewalEnabled { core, task }`
  const enableTx = api.tx.utility.dispatchAs(
    { system: { Signed: sovereignAccount } },
    api.tx.broker.enableAutoRenew(core, task, workloadEndHint),
  )
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, enableTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker', 'utility').toMatchSnapshot(
    'events after enabling auto-renewal as the sovereign account',
  )

  events = await api.query.system.events()
  dispatchedAsEvents = events.filter(({ event }) => event.section === 'utility' && event.method === 'DispatchedAs')
  expect(dispatchedAsEvents.length, '`dispatch_as` should emit one `DispatchedAs`').toBe(1)
  const enableDispatched = dispatchedAsEvents[0].event
  assert(api.events.utility.DispatchedAs.is(enableDispatched))
  expect(enableDispatched.data.result.isOk, '`enable_auto_renew` should succeed').toBe(true)

  const enabledEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'AutoRenewalEnabled',
  )
  expect(enabledEvents.length, '`enable_auto_renew` should emit one `AutoRenewalEnabled`').toBe(1)
  const enabled = enabledEvents[0].event
  assert(api.events.broker.AutoRenewalEnabled.is(enabled))
  expect(enabled.data.core.toNumber()).toBe(core)
  expect(enabled.data.task.toNumber()).toBe(task)

  // 5. check that the entry is back, with the hint as its next renewal

  // Entries are kept sorted by core, so the new one is last again.
  expect((await api.query.broker.autoRenewals()).toJSON()).toEqual([...liveAutoRenewals, autoRenewal])
}

/**
 * Test that only a task's sovereign account can change its auto-renewal.
 *
 * 1. write an `AutoRenewals` entry for a task after the live ones, and a `PotentialRenewals` entry for its core at
 *    a future timeslice, so both calls would succeed for the sovereign account, and fund Alice
 * 2. disable auto-renewal for the task as Alice, and check `NoPermission`
 * 3. enable auto-renewal for the task as Alice, with the `PotentialRenewals` timeslice as the workload end hint,
 *    and check `NoPermission`
 * 4. check that `AutoRenewals` is unchanged
 */
async function autoRenewalWrongCallerTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const alice = testAccounts.alice

  // Fixed values keep the snapshots stable. The core index is above the live core count, so the entry sorts after
  // the live ones and no live renewal touches it. The hint is a timeslice far past the live one.
  const core = 999
  const task = 9999
  const workloadEndHint = 1_000_000
  const renewalRecord = {
    price: 10_000_000_000n,
    completion: { Complete: [{ mask: FULL_CORE_MASK, assignment: { Task: task } }] },
  }

  // 1. write an `AutoRenewals` entry for a task after the live ones, and a `PotentialRenewals` entry for its core at
  //    a future timeslice, so both calls would succeed for the sovereign account, and fund Alice

  // With these entries, the only check either call can fail is the caller's. A failed call pays fees, so Alice
  // needs funds.
  const liveAutoRenewals = (await api.query.broker.autoRenewals()).toJSON() as {
    core: number
    task: number
    nextRenewal: number
  }[]
  const maxAutoRenewals = api.consts.broker.maxAutoRenewals.toNumber()
  assert(liveAutoRenewals.length < maxAutoRenewals, '`AutoRenewals` should have room for one more entry')
  const autoRenewals = [...liveAutoRenewals, { core, task, nextRenewal: workloadEndHint }]

  await coretimeClient.dev.setStorage({
    Broker: {
      AutoRenewals: autoRenewals,
      PotentialRenewals: [[[{ core, when: workloadEndHint }], renewalRecord]],
    },
    System: {
      account: [[[alice.address], { providers: 1, data: { free: (10n ** 13n).toString() } }]],
    },
  })
  expect((await api.query.broker.autoRenewals()).toJSON()).toEqual(autoRenewals)

  // 2. disable auto-renewal for the task as Alice, and check `NoPermission`
  const disableEvents = await sendTransaction(api.tx.broker.disableAutoRenew(core, task).signAsync(alice))
  await coretimeClient.dev.newBlock()

  await checkEvents(disableEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when Alice disables auto-renewal for a task')

  // 3. enable auto-renewal for the task as Alice, with the `PotentialRenewals` timeslice as the workload end hint,
  //    and check `NoPermission`
  const enableEvents = await sendTransaction(
    api.tx.broker.enableAutoRenew(core, task, workloadEndHint).signAsync(alice),
  )
  await coretimeClient.dev.newBlock()

  await checkEvents(enableEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when Alice enables auto-renewal for a task')

  // 4. check that `AutoRenewals` is unchanged
  expect((await api.query.broker.autoRenewals()).toJSON()).toEqual(autoRenewals)
}

/**
 * Test auto-renewal state errors, as a task's sovereign account.
 *
 * 1. write an `AutoRenewals` entry for another task on one core after the live ones, and `PotentialRenewals` entries
 *    at a future timeslice for a second core with the task's workload and a third core with another task's workload
 * 2. dry-run `disable_auto_renew` for a core with no entry, and check `AutoRenewalNotEnabled`
 * 3. dry-run `disable_auto_renew` for the core whose entry belongs to the other task, and check `NoPermission`
 * 4. dry-run `enable_auto_renew` for a core with no renewal at the sale's region start and no hint, and check
 *    `TaskNotInWorkload`
 * 5. dry-run `enable_auto_renew` with a hint pointing at no renewal, and check `NotAllowed`
 * 6. dry-run `enable_auto_renew` for the third core with its renewal as the hint, and check `TaskNotInWorkload`
 * 7. dry-run `enable_auto_renew` for the second core with its renewal as the hint, and check that it succeeds
 * 8. fill `AutoRenewals` to `MaxAutoRenewals`, dry-run the same call, and check `TooManyAutoRenewals`
 * 9. remove `SaleInfo` from storage, dry-run the same call, and check `NoSales`
 */
async function autoRenewalStateErrorsTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding

  // The calls are dry-run with the sovereign account as a Signed origin, which no test key could sign for. The
  // core indices are above the live core count, so the entries sort after the live ones and no live renewal
  // touches them. The hint is a timeslice far past the live one.
  const task = 9999
  const otherTask = 9998
  const otherTaskCore = 999
  const renewableCore = 998
  const emptyCore = 997
  const otherWorkloadCore = 996
  const workloadEndHint = 1_000_000
  const renewalRecord = {
    price: 10_000_000_000n,
    completion: { Complete: [{ mask: FULL_CORE_MASK, assignment: { Task: task } }] },
  }
  const otherTaskRenewalRecord = {
    price: 10_000_000_000n,
    completion: { Complete: [{ mask: FULL_CORE_MASK, assignment: { Task: otherTask } }] },
  }

  // A sibling parachain's sovereign account is `sibl`, the parachain ID as a little-endian `u32`, and zeros up
  // to 32 bytes.
  const sovereignSeed = u8aConcat(stringToU8a('sibl'), api.createType('u32', task).toU8a())
  const sovereignAccount = encodeAddress(
    u8aConcat(sovereignSeed, new Uint8Array(32 - sovereignSeed.length)),
    addressEncoding,
  )

  // 1. write an `AutoRenewals` entry for another task on one core after the live ones, and `PotentialRenewals`
  //    entries at a future timeslice for a second core with the task's workload and a third core with another
  //    task's workload
  const liveAutoRenewals = (await api.query.broker.autoRenewals()).toJSON() as {
    core: number
    task: number
    nextRenewal: number
  }[]
  const maxAutoRenewals = api.consts.broker.maxAutoRenewals.toNumber()
  assert(liveAutoRenewals.length < maxAutoRenewals, '`AutoRenewals` should have room for one more entry')

  // With a renewal at the sale's region start, enabling would renew the core instead of checking the hint.
  const saleInfo = (await api.query.broker.saleInfo()).unwrap()
  for (const core of [renewableCore, emptyCore, otherWorkloadCore]) {
    expect((await api.query.broker.potentialRenewals({ core, when: saleInfo.regionBegin })).isNone).toBe(true)
  }

  await coretimeClient.dev.setStorage({
    Broker: {
      AutoRenewals: [...liveAutoRenewals, { core: otherTaskCore, task: otherTask, nextRenewal: workloadEndHint }],
      PotentialRenewals: [
        [[{ core: renewableCore, when: workloadEndHint }], renewalRecord],
        [[{ core: otherWorkloadCore, when: workloadEndHint }], otherTaskRenewalRecord],
      ],
    },
  })

  // 2. dry-run `disable_auto_renew` for a core with no entry, and check `AutoRenewalNotEnabled`
  const notEnabledResult = await dryRunAsSigned(
    coretimeClient,
    sovereignAccount,
    api.tx.broker.disableAutoRenew(emptyCore, task),
  )
  assert(notEnabledResult.isOk, 'dry run API call should succeed')
  const notEnabledExecution = notEnabledResult.asOk.executionResult
  assert(notEnabledExecution.isErr, '`disable_auto_renew` for a core with no entry should fail')
  const notEnabledError = notEnabledExecution.asErr.error
  assert(notEnabledError.isModule)
  expect(api.errors.broker.AutoRenewalNotEnabled.is(notEnabledError.asModule)).toBe(true)

  // 3. dry-run `disable_auto_renew` for the core whose entry belongs to the other task, and check `NoPermission`

  // The caller is the sovereign account of the task it names, but the core's entry is for a different task.
  const otherTaskResult = await dryRunAsSigned(
    coretimeClient,
    sovereignAccount,
    api.tx.broker.disableAutoRenew(otherTaskCore, task),
  )
  assert(otherTaskResult.isOk, 'dry run API call should succeed')
  const otherTaskExecution = otherTaskResult.asOk.executionResult
  assert(otherTaskExecution.isErr, '`disable_auto_renew` for another task on the core should fail')
  const otherTaskError = otherTaskExecution.asErr.error
  assert(otherTaskError.isModule)
  expect(api.errors.broker.NoPermission.is(otherTaskError.asModule)).toBe(true)

  // 4. dry-run `enable_auto_renew` for a core with no renewal at the sale's region start and no hint, and check
  //    `TaskNotInWorkload`

  // Without a renewal at the region start, only a hint can show that the core holds the task's workload.
  const noHintResult = await dryRunAsSigned(
    coretimeClient,
    sovereignAccount,
    api.tx.broker.enableAutoRenew(emptyCore, task, null),
  )
  assert(noHintResult.isOk, 'dry run API call should succeed')
  const noHintExecution = noHintResult.asOk.executionResult
  assert(noHintExecution.isErr, '`enable_auto_renew` with no renewal and no hint should fail')
  const noHintError = noHintExecution.asErr.error
  assert(noHintError.isModule)
  expect(api.errors.broker.TaskNotInWorkload.is(noHintError.asModule)).toBe(true)

  // 5. dry-run `enable_auto_renew` with a hint pointing at no renewal, and check `NotAllowed`
  const badHintResult = await dryRunAsSigned(
    coretimeClient,
    sovereignAccount,
    api.tx.broker.enableAutoRenew(emptyCore, task, workloadEndHint),
  )
  assert(badHintResult.isOk, 'dry run API call should succeed')
  const badHintExecution = badHintResult.asOk.executionResult
  assert(badHintExecution.isErr, '`enable_auto_renew` with a hint pointing at no renewal should fail')
  const badHintError = badHintExecution.asErr.error
  assert(badHintError.isModule)
  expect(api.errors.broker.NotAllowed.is(badHintError.asModule)).toBe(true)

  // 6. dry-run `enable_auto_renew` for the third core with its renewal as the hint, and check `TaskNotInWorkload`

  // A task may only set up auto-renewal for a renewal of its own workload, which it will be charged for.
  const otherWorkloadResult = await dryRunAsSigned(
    coretimeClient,
    sovereignAccount,
    api.tx.broker.enableAutoRenew(otherWorkloadCore, task, workloadEndHint),
  )
  assert(otherWorkloadResult.isOk, 'dry run API call should succeed')
  const otherWorkloadExecution = otherWorkloadResult.asOk.executionResult
  assert(otherWorkloadExecution.isErr, "`enable_auto_renew` for another task's workload should fail")
  const otherWorkloadError = otherWorkloadExecution.asErr.error
  assert(otherWorkloadError.isModule)
  expect(api.errors.broker.TaskNotInWorkload.is(otherWorkloadError.asModule)).toBe(true)

  // 7. dry-run `enable_auto_renew` for the second core with its renewal as the hint, and check that it succeeds

  // This shows the call is valid, so the errors in the next two steps come from the state they change.
  const enableTx = api.tx.broker.enableAutoRenew(renewableCore, task, workloadEndHint)
  const validResult = await dryRunAsSigned(coretimeClient, sovereignAccount, enableTx)
  assert(validResult.isOk, 'dry run API call should succeed')
  expect(validResult.asOk.executionResult.isOk, '`enable_auto_renew` with a valid hint should succeed').toBe(true)

  // 8. fill `AutoRenewals` to `MaxAutoRenewals`, dry-run the same call, and check `TooManyAutoRenewals`

  // Entries are kept sorted by core, so the filler entries use the cores from 0 up.
  await coretimeClient.dev.setStorage({
    Broker: {
      AutoRenewals: Array.from({ length: maxAutoRenewals }, (_, core) => ({
        core,
        task: otherTask,
        nextRenewal: workloadEndHint,
      })),
    },
  })
  expect((await api.query.broker.autoRenewals()).length).toBe(maxAutoRenewals)

  const tooManyResult = await dryRunAsSigned(coretimeClient, sovereignAccount, enableTx)
  assert(tooManyResult.isOk, 'dry run API call should succeed')
  const tooManyExecution = tooManyResult.asOk.executionResult
  assert(tooManyExecution.isErr, '`enable_auto_renew` with a full list should fail')
  const tooManyError = tooManyExecution.asErr.error
  assert(tooManyError.isModule)
  expect(api.errors.broker.TooManyAutoRenewals.is(tooManyError.asModule)).toBe(true)

  // 9. remove `SaleInfo` from storage, dry-run the same call, and check `NoSales`
  await coretimeClient.dev.setStorage({
    Broker: {
      SaleInfo: null,
    },
  })
  expect((await api.query.broker.saleInfo()).isNone).toBe(true)

  const noSalesResult = await dryRunAsSigned(coretimeClient, sovereignAccount, enableTx)
  assert(noSalesResult.isOk, 'dry run API call should succeed')
  const noSalesExecution = noSalesResult.asOk.executionResult
  assert(noSalesExecution.isErr, '`enable_auto_renew` with no sale should fail')
  const noSalesError = noSalesExecution.asErr.error
  assert(noSalesError.isModule)
  expect(api.errors.broker.NoSales.is(noSalesError.asModule)).toBe(true)
}

/// -------
/// Tests: cleanup
/// -------

/**
 * Test `drop_region`.
 *
 * 1. write a region that ended long before the last committed timeslice, and one that has not ended, into
 *    `Regions`, and fund Charlie
 * 2. drop the ended region as Charlie, and check `RegionDropped { regionId, duration }`
 * 3. check that the ended region is gone
 * 4. drop the region that has not ended as Charlie, and check `StillValid`
 * 5. drop an unknown region as Charlie, and check `UnknownRegion`
 */
async function dropRegionTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const alice = testAccounts.alice
  const charlie = testAccounts.charlie

  // Fixed values keep the snapshots stable. The core index is above the live core count. One region ends at a
  // timeslice long past and the other begins far past the live one, so the dropped region is expired and the
  // other is not, whatever the live timeslice.
  const duration = 5040
  const expiredRegionId = { begin: 1000, core: 999, mask: FULL_CORE_MASK }
  const expiredRegion = { end: expiredRegionId.begin + duration, owner: alice.address, paid: null }
  const validRegionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const validRegion = { end: validRegionId.begin + duration, owner: alice.address, paid: null }
  const unknownRegionId = { begin: 1000, core: 997, mask: FULL_CORE_MASK }

  // 1. write a region that ended long before the last committed timeslice, and one that has not ended, into
  //    `Regions`, and fund Charlie

  // Anyone may drop an expired region. A failed drop pays fees, so Charlie needs funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      Regions: [
        [[expiredRegionId], expiredRegion],
        [[validRegionId], validRegion],
      ],
    },
    System: {
      account: [[[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }]],
    },
  })

  const status = (await api.query.broker.status()).unwrap()
  expect(status.lastCommittedTimeslice.toNumber()).toBeGreaterThanOrEqual(expiredRegion.end)
  expect(status.lastCommittedTimeslice.toNumber()).toBeLessThan(validRegion.end)
  expect((await api.query.broker.regions(unknownRegionId)).isNone).toBe(true)

  // 2. drop the ended region as Charlie, and check `RegionDropped { regionId, duration }`
  const dropEvents = await sendTransaction(api.tx.broker.dropRegion(expiredRegionId).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(dropEvents, 'broker').toMatchSnapshot('events when Charlie drops an expired region')

  const events = await api.query.system.events()
  const droppedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'RegionDropped')
  expect(droppedEvents.length, '`drop_region` should emit one `RegionDropped`').toBe(1)
  const dropped = droppedEvents[0].event
  assert(api.events.broker.RegionDropped.is(dropped))
  expect(dropped.data.regionId.toJSON()).toEqual(expiredRegionId)
  expect(dropped.data.duration.toNumber()).toBe(duration)

  // 3. check that the ended region is gone
  expect((await api.query.broker.regions(expiredRegionId)).isNone).toBe(true)
  expect((await api.query.broker.regions(validRegionId)).isSome).toBe(true)

  // 4. drop the region that has not ended as Charlie, and check `StillValid`
  const stillValidEvents = await sendTransaction(api.tx.broker.dropRegion(validRegionId).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(stillValidEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping a region that has not ended fails')

  // 5. drop an unknown region as Charlie, and check `UnknownRegion`
  const unknownEvents = await sendTransaction(api.tx.broker.dropRegion(unknownRegionId).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(unknownEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping an unknown region fails')
}

/**
 * Test `drop_contribution`.
 *
 * 1. write a pool contribution whose end plus the contribution timeout is before the current timeslice, and one
 *    whose region has not ended, into `InstaPoolContribution`, and fund Charlie
 * 2. drop the expired contribution as Charlie, and check `ContributionDropped { regionId }`
 * 3. check that the expired contribution is gone
 * 4. drop the contribution whose region has not ended as Charlie, and check `StillValid`
 * 5. drop an unknown contribution as Charlie, and check `UnknownContribution`
 */
async function dropContributionTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const bob = testAccounts.bob
  const charlie = testAccounts.charlie

  // Fixed values keep the snapshots stable. The core index is above the live core count. One contribution's region
  // ends at a timeslice long past and the other's begins far past the live one.
  const length = 5040
  const expiredRegionId = { begin: 1000, core: 999, mask: FULL_CORE_MASK }
  const validRegionId = { begin: 1_000_000, core: 999, mask: FULL_CORE_MASK }
  const unknownRegionId = { begin: 1000, core: 997, mask: FULL_CORE_MASK }

  // 1. write a pool contribution whose end plus the contribution timeout is before the current timeslice, and one
  //    whose region has not ended, into `InstaPoolContribution`, and fund Charlie

  // Anyone may drop an expired contribution. A failed drop pays fees, so Charlie needs funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      InstaPoolContribution: [
        [[expiredRegionId], { length, payee: bob.address }],
        [[validRegionId], { length, payee: bob.address }],
      ],
    },
    System: {
      account: [[[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }]],
    },
  })

  // A contribution expires once the contribution timeout has passed after its region's end.
  const config = (await api.query.broker.configuration()).unwrap()
  const status = (await api.query.broker.status()).unwrap()
  const contributionTimeout = config.contributionTimeout.toNumber()
  expect(status.lastTimeslice.toNumber()).toBeGreaterThanOrEqual(expiredRegionId.begin + length + contributionTimeout)
  expect(status.lastTimeslice.toNumber()).toBeLessThan(validRegionId.begin + length + contributionTimeout)
  expect((await api.query.broker.instaPoolContribution(unknownRegionId)).isNone).toBe(true)

  // 2. drop the expired contribution as Charlie, and check `ContributionDropped { regionId }`
  const dropEvents = await sendTransaction(api.tx.broker.dropContribution(expiredRegionId).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(dropEvents, 'broker').toMatchSnapshot('events when Charlie drops an expired contribution')

  const events = await api.query.system.events()
  const droppedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'ContributionDropped',
  )
  expect(droppedEvents.length, '`drop_contribution` should emit one `ContributionDropped`').toBe(1)
  const dropped = droppedEvents[0].event
  assert(api.events.broker.ContributionDropped.is(dropped))
  expect(dropped.data.regionId.toJSON()).toEqual(expiredRegionId)

  // 3. check that the expired contribution is gone
  expect((await api.query.broker.instaPoolContribution(expiredRegionId)).isNone).toBe(true)
  expect((await api.query.broker.instaPoolContribution(validRegionId)).isSome).toBe(true)

  // 4. drop the contribution whose region has not ended as Charlie, and check `StillValid`
  const stillValidEvents = await sendTransaction(api.tx.broker.dropContribution(validRegionId).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(stillValidEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping a contribution that has not expired fails')

  // 5. drop an unknown contribution as Charlie, and check `UnknownContribution`
  const unknownEvents = await sendTransaction(api.tx.broker.dropContribution(unknownRegionId).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(unknownEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping an unknown contribution fails')
}

/**
 * Test `drop_history`.
 *
 * 1. write an `InstaPoolHistory` entry with an unclaimed payout at a timeslice older than the contribution
 *    timeout, and one at a future timeslice, and fund the broker pallet account and Charlie
 * 2. drop the old entry as Charlie, and check `HistoryDropped { when, revenue }`
 * 3. check that the old entry is gone, and that the unclaimed payout left the broker pallet account
 * 4. drop the future entry as Charlie, and check `StillValid`
 * 5. drop an old timeslice with no history as Charlie, and check `NoHistory`
 */
async function dropHistoryTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const addressEncoding = coretimeClient.config.properties.addressEncoding
  const charlie = testAccounts.charlie

  // Fixed values keep the snapshots stable. One entry is at a timeslice long past and the other far past the live
  // one.
  const expiredWhen = 1000
  const validWhen = 1_000_000
  const emptyWhen = 1001
  const payout = 10_000_000_000n
  const history = { privateContributions: 80, systemContributions: 0, maybePayout: payout.toString() }

  // The broker pallet account is `modl` and the 8-byte pallet id, padded with zeros to 32 bytes.
  const brokerSeed = u8aConcat(stringToU8a('modl'), api.consts.broker.palletId.toU8a())
  const brokerAccount = encodeAddress(u8aConcat(brokerSeed, new Uint8Array(32 - brokerSeed.length)), addressEncoding)

  // 1. write an `InstaPoolHistory` entry with an unclaimed payout at a timeslice older than the contribution
  //    timeout, and one at a future timeslice, and fund the broker pallet account and Charlie

  // An unclaimed payout is held in the broker pallet account until it is claimed or dropped. Anyone may drop
  // expired history. A failed drop pays fees, so Charlie needs funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      InstaPoolHistory: [
        [[expiredWhen], history],
        [[validWhen], history],
      ],
    },
    System: {
      account: [
        [[brokerAccount], { providers: 1, data: { free: (payout * 100n).toString() } }],
        [[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }],
      ],
    },
  })

  // History expires once the contribution timeout has passed after its timeslice.
  const config = (await api.query.broker.configuration()).unwrap()
  const status = (await api.query.broker.status()).unwrap()
  const contributionTimeout = config.contributionTimeout.toNumber()
  expect(status.lastTimeslice.toNumber()).toBeGreaterThan(emptyWhen + contributionTimeout)
  expect(status.lastTimeslice.toNumber()).toBeLessThanOrEqual(validWhen + contributionTimeout)
  expect((await api.query.broker.instaPoolHistory(emptyWhen)).isNone).toBe(true)

  const brokerFreeBefore = (await api.query.system.account(brokerAccount)).data.free.toBigInt()

  // 2. drop the old entry as Charlie, and check `HistoryDropped { when, revenue }`
  const dropEvents = await sendTransaction(api.tx.broker.dropHistory(expiredWhen).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(dropEvents, 'broker').toMatchSnapshot('events when Charlie drops expired pool history')

  const events = await api.query.system.events()
  const droppedEvents = events.filter(({ event }) => event.section === 'broker' && event.method === 'HistoryDropped')
  expect(droppedEvents.length, '`drop_history` should emit one `HistoryDropped`').toBe(1)
  const dropped = droppedEvents[0].event
  assert(api.events.broker.HistoryDropped.is(dropped))
  expect(dropped.data.when.toNumber()).toBe(expiredWhen)
  // The unclaimed payout goes to the system.
  expect(dropped.data.revenue.toBigInt()).toBe(payout)

  // 3. check that the old entry is gone, and that the unclaimed payout left the broker pallet account
  expect((await api.query.broker.instaPoolHistory(expiredWhen)).isNone).toBe(true)
  expect((await api.query.broker.instaPoolHistory(validWhen)).isSome).toBe(true)

  const brokerFreeAfter = (await api.query.system.account(brokerAccount)).data.free.toBigInt()
  expect(brokerFreeBefore - brokerFreeAfter).toBe(payout)

  // 4. drop the future entry as Charlie, and check `StillValid`
  const stillValidEvents = await sendTransaction(api.tx.broker.dropHistory(validWhen).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(stillValidEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping pool history that has not expired fails')

  // 5. drop an old timeslice with no history as Charlie, and check `NoHistory`
  const noHistoryEvents = await sendTransaction(api.tx.broker.dropHistory(emptyWhen).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(noHistoryEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping a timeslice with no pool history fails')
}

/**
 * Test `drop_renewal`.
 *
 * 1. write a `PotentialRenewals` entry at a timeslice long before the last committed one, and one at a future
 *    timeslice, and fund Charlie
 * 2. drop the old entry as Charlie, and check `PotentialRenewalDropped { core, when }`
 * 3. check that the old entry is gone
 * 4. drop the future entry as Charlie, and check `StillValid`
 * 5. drop an old renewal that does not exist as Charlie, and check `UnknownRenewal`
 */
async function dropRenewalTest(coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const charlie = testAccounts.charlie

  // Fixed values keep the snapshots stable. The core index is above the live core count. One entry is at a
  // timeslice long past and the other far past the live one.
  const core = 999
  const expiredWhen = 1000
  const validWhen = 1_000_000
  const unknownWhen = 1001
  const renewalRecord = {
    price: 10_000_000_000n,
    completion: { Complete: [{ mask: FULL_CORE_MASK, assignment: { Task: 9999 } }] },
  }

  // 1. write a `PotentialRenewals` entry at a timeslice long before the last committed one, and one at a future
  //    timeslice, and fund Charlie

  // Anyone may drop an expired renewal. A failed drop pays fees, so Charlie needs funds.
  await coretimeClient.dev.setStorage({
    Broker: {
      PotentialRenewals: [
        [[{ core, when: expiredWhen }], renewalRecord],
        [[{ core, when: validWhen }], renewalRecord],
      ],
    },
    System: {
      account: [[[charlie.address], { providers: 1, data: { free: (10n ** 13n).toString() } }]],
    },
  })

  // A renewal expires once its timeslice has been committed.
  const status = (await api.query.broker.status()).unwrap()
  expect(status.lastCommittedTimeslice.toNumber()).toBeGreaterThanOrEqual(unknownWhen)
  expect(status.lastCommittedTimeslice.toNumber()).toBeLessThan(validWhen)
  expect((await api.query.broker.potentialRenewals({ core, when: unknownWhen })).isNone).toBe(true)

  // 2. drop the old entry as Charlie, and check `PotentialRenewalDropped { core, when }`
  const dropEvents = await sendTransaction(api.tx.broker.dropRenewal(core, expiredWhen).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(dropEvents, 'broker').toMatchSnapshot('events when Charlie drops an expired renewal')

  const events = await api.query.system.events()
  const droppedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'PotentialRenewalDropped',
  )
  expect(droppedEvents.length, '`drop_renewal` should emit one `PotentialRenewalDropped`').toBe(1)
  const dropped = droppedEvents[0].event
  assert(api.events.broker.PotentialRenewalDropped.is(dropped))
  expect(dropped.data.core.toNumber()).toBe(core)
  expect(dropped.data.when.toNumber()).toBe(expiredWhen)

  // 3. check that the old entry is gone
  expect((await api.query.broker.potentialRenewals({ core, when: expiredWhen })).isNone).toBe(true)
  expect((await api.query.broker.potentialRenewals({ core, when: validWhen })).isSome).toBe(true)

  // 4. drop the future entry as Charlie, and check `StillValid`
  const stillValidEvents = await sendTransaction(api.tx.broker.dropRenewal(core, validWhen).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(stillValidEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping a renewal that has not expired fails')

  // 5. drop an old renewal that does not exist as Charlie, and check `UnknownRenewal`

  // The timeslice check comes first, so the renewal must be old for the lookup to fail.
  const unknownEvents = await sendTransaction(api.tx.broker.dropRenewal(core, unknownWhen).signAsync(charlie))
  await coretimeClient.dev.newBlock()

  await checkEvents(unknownEvents, { section: 'system', method: 'ExtrinsicFailed' })
    .redact({ number: 1 })
    .toMatchSnapshot('events when dropping an unknown renewal fails')
}

/// -------
/// Tests: cross-chain
/// -------

/**
 * Test that a core count request from the broker reaches the relay chain.
 *
 * 1. dispatch `request_core_count` as `Root`, and check `CoreCountRequested { coreCount }`
 * 2. build a relay block, and check that the relay processed the coretime chain's UMP message
 * 3. check that the relay's pending configuration for the session after next holds the requested core count
 */
async function coreCountRequestReachesRelayTest(relayClient: Client<any, any>, coretimeClient: Client<any, any>) {
  const api = coretimeClient.api
  const relayApi = relayClient.api
  const coretimeParaId = coretimeClient.config.paraId
  const coreCount = 200
  const activeConfig =
    (await relayApi.query.configuration.activeConfig()) as PolkadotRuntimeParachainsConfigurationHostConfiguration
  assert(
    activeConfig.schedulerParams.numCores.toNumber() !== coreCount,
    'the requested core count should differ from the relay active one',
  )

  // 1. dispatch `request_core_count` as `Root`, and check `CoreCountRequested { coreCount }`

  // The broker sends the request to the relay as `coretime.request_core_count`, in an XCM from the coretime
  // chain.
  const requestTx = api.tx.broker.requestCoreCount(coreCount)
  await sendXcmFromRelayToCoretime(relayClient, coretimeClient, requestTx.method.toHex())

  await relayClient.dev.newBlock()
  await coretimeClient.dev.newBlock()

  await checkSystemEvents(coretimeClient, 'broker').toMatchSnapshot('events after core count request via XCM')

  const events = await api.query.system.events()
  const requestedEvents = events.filter(
    ({ event }) => event.section === 'broker' && event.method === 'CoreCountRequested',
  )
  expect(requestedEvents.length, '`request_core_count` should emit one `CoreCountRequested`').toBe(1)
  const requested = requestedEvents[0].event
  assert(api.events.broker.CoreCountRequested.is(requested))
  expect(requested.data.coreCount.toNumber()).toBe(coreCount)

  // 2. build a relay block, and check that the relay processed the coretime chain's UMP message
  await relayClient.dev.newBlock()

  // The message ID and weight depend on the encoded message.
  await checkSystemEvents(relayClient, 'messageQueue')
    .redact({ hex: true, number: 1 })
    .toMatchSnapshot('relay events after the core count request arrives')

  const relayEvents = await relayApi.query.system.events()
  const processedEvents = relayEvents.filter(
    ({ event }) =>
      event.section === 'messageQueue' &&
      event.method === 'Processed' &&
      JSON.stringify(event.data[1].toJSON()) === JSON.stringify({ ump: { para: coretimeParaId } }),
  )
  expect(processedEvents.length, 'the relay should process one message from the coretime chain').toBe(1)
  const processed = processedEvents[0].event
  assert(relayApi.events.messageQueue.Processed.is(processed))
  expect(processed.data.success.isTrue).toBe(true)

  // 3. check that the relay's pending configuration for the session after next holds the requested core count

  // Configuration changes take effect two sessions after they are scheduled.
  const currentSessionIndex = (await relayApi.query.session.currentIndex()).toNumber()
  const pendingConfigs = (await relayApi.query.configuration.pendingConfigs()) as Vec<
    ITuple<[u32, PolkadotRuntimeParachainsConfigurationHostConfiguration]>
  >
  const scheduled = pendingConfigs.find(([session]) => session.toNumber() === currentSessionIndex + 2)
  assert(scheduled, 'the relay should have a pending configuration for the session after next')
  expect(scheduled[1].schedulerParams.numCores.toNumber()).toBe(coreCount)
}

/// -------
/// Tests: call filter
/// -------

/**
 * Test that the coretime runtime's call filter blocks the expected broker calls.
 *
 * 1. build `purchase_credit`, and `interlace` if the chain filters it
 * 2. submit them from Alice in a `utility.forceBatch`, and check that each failed with `CallFiltered`
 * 3. on chains that do not filter `interlace`, submit it alone, and check that it fails with an error other than
 *    `CallFiltered`
 */
async function filteredCallsTest(coretimeClient: Client<any, any>, brokerCfg: BrokerTestConfig) {
  const api = coretimeClient.api
  const alice = testAccounts.alice

  // 1. build `purchase_credit`, and `interlace` if the chain filters it

  // No region exists with this ID, so an unfiltered `interlace` fails with `UnknownRegion`.
  const regionId = { begin: 0, core: 0, mask: FULL_CORE_MASK }
  const interlaceTx = api.tx.broker.interlace(regionId, '0xffffffffff0000000000')
  const purchaseCreditTx = api.tx.broker.purchaseCredit(api.consts.broker.minimumCreditPurchase, alice.address)

  const filteredCalls = brokerCfg.interlace === 'filtered' ? [purchaseCreditTx, interlaceTx] : [purchaseCreditTx]

  // 2. submit them from Alice in a `utility.forceBatch`, and check that each failed with `CallFiltered`
  await testCallsViaForceBatch(coretimeClient, 'Broker', filteredCalls, alice, 'Filtered')
  await checkSystemEvents(coretimeClient, 'utility').toMatchSnapshot('events of filtered broker calls')

  // 3. on chains that do not filter `interlace`, submit it alone, and check that it fails with an error other
  //    than `CallFiltered`
  if (brokerCfg.interlace === 'enabled') {
    await testCallsViaForceBatch(coretimeClient, 'Broker', [interlaceTx], alice, 'NotFiltered')
    await checkSystemEvents(coretimeClient, 'utility').toMatchSnapshot('events of unfiltered interlace')
  }
}

/// -------
/// Test tree
/// -------

/**
 * Broker E2E test tree.
 *
 * Tests flagged `skip` are not yet implemented.
 *
 * @param relayChain Relay chain from which `Root` calls are sent to the coretime chain via XCM.
 * @param coretimeChain Coretime parachain hosting the broker pallet.
 * @param testConfig Suite name.
 * @param brokerCfg Per-chain broker settings.
 */
export function baseBrokerE2ETests<
  TCustomRelay extends Record<string, unknown> | undefined,
  TInitStoragesRelay extends Record<string, Record<string, any>> | undefined,
  TCustomPara extends Record<string, unknown> | undefined,
  TInitStoragesPara extends Record<string, Record<string, any>> | undefined,
>(
  relayChain: Chain<TCustomRelay, TInitStoragesRelay>,
  coretimeChain: Chain<TCustomPara, TInitStoragesPara>,
  testConfig: TestConfig,
  brokerCfg: BrokerTestConfig,
): RootTestTree {
  let relayClient!: Client<TCustomRelay, TInitStoragesRelay>
  let coretimeClient!: Client<TCustomPara, TInitStoragesPara>
  let restoreSnapshot: () => Promise<void>

  return {
    kind: 'describe',
    label: testConfig.testSuiteName,
    beforeAll: async () => {
      ;[relayClient, coretimeClient] = await createNetworks(relayChain, coretimeChain)
      restoreSnapshot = captureSnapshot(coretimeClient, relayClient)
    },
    beforeEach: async () => {
      await restoreSnapshot()
      for (const c of [relayClient, coretimeClient]) {
        const blockNumber = (await c.api.rpc.chain.getHeader()).number.toNumber()
        await c.dev.setHead(blockNumber)
      }
    },
    afterAll: async () => {
      for (const c of [coretimeClient, relayClient]) {
        await c.api.disconnect().catch(() => {})
        await c.teardown().catch(() => {})
      }
    },
    children: [
      {
        kind: 'describe',
        label: 'admin calls',
        children: [
          {
            kind: 'test',
            label: 'configure via XCM from the relay works, and rejects an invalid configuration',
            testFn: async () => await configureTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'admin calls reject a signed origin',
            testFn: async () => await adminCallsRejectSignedOriginTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'reserve and unreserve a workload',
            testFn: async () => await reserveUnreserveTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'force-reserve a workload',
            testFn: async () => await forceReserveTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'set, swap and remove leases',
            testFn: async () => await leasesTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'start sales',
            testFn: async () => await startSalesTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'notify core count',
            testFn: async () => await notifyCoreCountTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'notify revenue',
            testFn: async () => await notifyRevenueTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'remove an assignment',
            testFn: async () => await removeAssignmentTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'remove a potential renewal',
            testFn: async () => await removePotentialRenewalTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'force-transfer a region',
            testFn: async () => await forceTransferTest(relayClient, coretimeClient),
          },
        ],
      },
      {
        kind: 'describe',
        label: 'market',
        children: [
          {
            kind: 'test',
            label: 'full sale lifecycle, from start of sales to purchase',
            testFn: async () => await saleLifecycleTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'renew a core',
            testFn: async () => await renewTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'transfer a region',
            testFn: async () => await transferTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'partition a region',
            testFn: async () => await partitionTest(coretimeClient),
          },
          ...(brokerCfg.interlace === 'enabled'
            ? [
                {
                  kind: 'test' as const,
                  label: 'interlace a region',
                  testFn: async () => await interlaceTest(coretimeClient),
                },
              ]
            : []),
        ],
      },
      {
        kind: 'describe',
        label: 'assignment and pool',
        children: [
          {
            kind: 'test',
            label: 'assign a region provisionally, then finally',
            testFn: async () => await assignTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'pool a region',
            testFn: async () => await poolTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'claim revenue from the instantaneous pool',
            testFn: async () => await claimRevenueTest(coretimeClient),
          },
        ],
      },
      {
        kind: 'describe',
        label: 'auto-renewal',
        children: [
          {
            kind: 'test',
            label: 'disable and re-enable auto-renewal as the task sovereign account',
            testFn: async () => await autoRenewalDisableEnableTest(relayClient, coretimeClient),
          },
          {
            kind: 'test',
            label: 'auto-renewal changes by a non-sovereign account fail',
            testFn: async () => await autoRenewalWrongCallerTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'auto-renewal state errors',
            testFn: async () => await autoRenewalStateErrorsTest(coretimeClient),
          },
        ],
      },
      {
        kind: 'describe',
        label: 'cleanup',
        children: [
          {
            kind: 'test',
            label: 'drop an expired region',
            testFn: async () => await dropRegionTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'drop an expired pool contribution',
            testFn: async () => await dropContributionTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'drop expired pool history',
            testFn: async () => await dropHistoryTest(coretimeClient),
          },
          {
            kind: 'test',
            label: 'drop an expired potential renewal',
            testFn: async () => await dropRenewalTest(coretimeClient),
          },
        ],
      },
      {
        kind: 'describe',
        label: 'cross-chain',
        children: [
          {
            kind: 'test',
            label: 'core count request reaches the relay chain',
            testFn: async () => await coreCountRequestReachesRelayTest(relayClient, coretimeClient),
          },
        ],
      },
      {
        kind: 'describe',
        label: 'call filter',
        children: [
          {
            kind: 'test',
            label: 'filtered broker calls fail with CallFiltered',
            testFn: async () => await filteredCallsTest(coretimeClient, brokerCfg),
          },
        ],
      },
    ],
  }
}
