import { sendTransaction } from '@acala-network/chopsticks-testing'

import { type Chain, captureSnapshot, createNetworks, testAccounts } from '@e2e-test/networks'

import type { Option } from '@polkadot/types'
import type { ParaInfo } from '@polkadot/types/interfaces'
import type { PolkadotRuntimeParachainsConfigurationHostConfiguration } from '@polkadot/types/lookup'
import { compactAddLength, hexToU8a, u8aToHex } from '@polkadot/util'
import { blake2AsHex, encodeAddress } from '@polkadot/util-crypto'

import { assert, expect } from 'vitest'

import type { TestConfig } from './helpers/index.js'
import { checkEvents, checkSystemEvents, scheduleInlineCallWithOrigin } from './index.js'
import type { Client, RootTestTree } from './types.js'

const devAccounts = testAccounts

/**
 * The Genesis Head is the first block header of a parachain.
 * It's a series of bytes that stores the hash of the starting state for that chain.
 */
const GENESIS_HEAD = new Uint8Array([0x00])

/**
 * This is the compiled WASM runtime that validators run to verify if a block is valid.
 * It is stored and executed by the relay chain.
 * It's the smallest structurally valid WASM binary for test purposes, it contains no actual content.
 * The breakdown is as follows;
 * WASM Magic Number (\0asm)             - 0x00, 0x61, 0x73, 0x6d
 * WASM Version (1 - little endian, u32) - 0x01, 0x00, 0x00, 0x00
 * Section ID (1)                        - 0x01
 * Section Byte length (1)               - 0x01
 * Content (0)                           - 0x00
 */
const MINIMAL_VALIDATION_CODE = u8aToHex(
  new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00]),
)

/**
 * Helper to fund accounts.
 */
async function fundAccounts(client: Client<any, any>): Promise<void> {
  await client.dev.setStorage({
    System: {
      account: [
        [[devAccounts.alice.address], { providers: 1, data: { free: 100000e10 } }],
        [[devAccounts.bob.address], { providers: 1, data: { free: 100000e10 } }],
        [[devAccounts.charlie.address], { providers: 1, data: { free: 100000e10 } }],
      ],
    },
  })
}

/**
 * Helper to send the force_register extrinsic via root with an inline call, advance the blockchain state
 *  and assert the register events.
 */
async function forceRegisterParaViaRoot(client: Client<any, any>, manager: string, paraId: number): Promise<void> {
  const tx = client.api.tx.registrar.forceRegister(manager, BigInt(0), paraId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE)
  await scheduleInlineCallWithOrigin(
    client,
    tx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()
  const events = await client.api.query.system.events()
  const [regEvent] = events.filter(({ event }) => event.section === 'registrar' && event.method === 'Registered')
  assert(client.api.events.registrar.Registered.is(regEvent.event))
  expect(regEvent.event.data[0].toString()).toBe(paraId.toString())
}

/**
 * Helper to send the addLock extrinsic via root with an inline call, advance the blockchain state.
 */
async function addLockViaRoot(client: Client<any, any>, paraId: number): Promise<void> {
  const tx = client.api.tx.registrar.addLock(paraId)
  await scheduleInlineCallWithOrigin(
    client,
    tx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()
}

/**
 * Test the process of reserving a para ID;
 *
 *     1. asserting that non-root user cannot register a para ID without reserving
 *
 *     2. asserting that the para ID was successfully reserved by alice and para info is correct
 *
 *     3. asserting that para deposit is reserved
 *
 *     4. asserting that cannot reserve para with an already registered ID
 *
 *     5. asserting that cannot reserve para when lifecycles entry with ID exists
 */
export async function paraReservingE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  await fundAccounts(client)

  const paraDeposit = client.api.consts.registrar.paraDeposit
  const nextFreeParaId = (await client.api.query.registrar.nextFreeParaId()).toString()
  const unreservedRegisterEvents = await sendTransaction(
    client.api.tx.registrar
      .register(nextFreeParaId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE)
      .signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(unreservedRegisterEvents, 'system').toMatchSnapshot('register para without reserving')

  const reserveEvent = await sendTransaction(client.api.tx.registrar.reserve().signAsync(devAccounts.alice))
  await client.dev.newBlock()

  // Assert reserve events
  const unwantedFields = /Id/
  await checkEvents(reserveEvent, 'registrar')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('registrar reserve events')

  const systemEvents = await client.api.query.system.events()
  const [resEvent] = systemEvents.filter((record) => {
    const { event } = record
    return event.section === 'registrar' && event.method === 'Reserved'
  })
  assert(client.api.events.registrar.Reserved.is(resEvent.event))

  // 2. Assert para events
  const reserveEventData = resEvent.event.data
  const paraId = reserveEventData[0].toString()
  expect(paraId).toEqual(nextFreeParaId)
  expect(reserveEventData[1].toString()).toBe(
    encodeAddress(devAccounts.alice.address, client.config.properties.addressEncoding),
  )

  // Assert that para info is correct
  const parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  const paras = parasOption.unwrap()

  expect(paras.manager.toString()).toBe(
    encodeAddress(devAccounts.alice.address, client.config.properties.addressEncoding),
  )
  expect(paras.deposit.toString()).toBe(paraDeposit.toString())
  expect(paras.locked.isEmpty).toBe(true)

  // 3. Assert that the reserved balance is correct
  const aliceBalance = await client.api.query.system.account(devAccounts.alice.address)
  expect(aliceBalance.data.reserved.toString()).toBe(paraDeposit.toString())

  // 4. Assert error response when trying to reserve an existing para ID
  // Force-set NextFreeParaId to previously reserved paraId to trigger first AlreadyRegistered error
  await client.dev.setStorage({
    Registrar: {
      NextFreeParaId: paraId,
    },
  })

  const existingParaReserveEvents = await sendTransaction(
    client.api.tx.registrar.reserve().signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(existingParaReserveEvents, 'system').toMatchSnapshot(
    'cannot reserve para with existing ParaLifecycles ID',
  )

  // 5. Assert error response when trying to reserve an existing lifecycle ID from Paras pallet
  // Force-set ParasLifecycles to trigger second AlreadyRegistered error
  await client.dev.setStorage({
    Registrar: {
      NextFreeParaId: null,
    },
    Paras: {
      ParaLifecycles: [[[paraId], 'Parachain']],
    },
  })

  const lifecycleReserveEvents = await sendTransaction(client.api.tx.registrar.reserve().signAsync(devAccounts.alice))
  await client.dev.newBlock()
  await checkEvents(lifecycleReserveEvents, 'system').toMatchSnapshot('cannot reserve para with existing para ID')

  // Undo storage set
  await client.dev.setStorage({
    Paras: {
      ParaLifecycles: [[[paraId], null]],
    },
  })
}

/**
 * Test the process of registering para;
 *
 *     1. asserting that user with insufficient balance cannot register para
 *
 *     2. asserting that cannot register para without reserving
 *
 *     3. asserting that non-manager cannot register para
 *
 *     4. asserting that cannot register locked para
 *
 *     5. asserting that cannot register para when lifecycles entry with ID exists
 *
 *     6. asserting that cannot register para with validation code < MIN_CODE_SIZE
 *
 *     7. asserting that cannot register para with validation code > MAX_CODE_SIZE
 *
 *     8. asserting that cannot register para with genesis head > MAX_HEAD_DATA_SIZE
 *
 *     9. asserting that register by alice was successful
 *
 *     10. asserting that new reserved balance includes additional deposit from registration
 *
 *     11. asserting that alice cannot register already registered para
 */
export async function paraRegisteringE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  // 1. Assert that user with insufficient balance cannot register para
  {
    const tmpParaDeposit = BigInt(client.api.consts.registrar.paraDeposit.toString())
    // Fund charlie with paraDeposit + 100 DOT: enough to reserve and pay fees, but far below
    // the additional registration deposit (dataDepositPerByte * maxCodeSize)
    await client.dev.setStorage({
      System: {
        account: [
          [
            [devAccounts.charlie.address],
            { providers: 1, data: { free: (tmpParaDeposit + BigInt(100e10)).toString() } },
          ],
        ],
      },
    })

    await sendTransaction(client.api.tx.registrar.reserve().signAsync(devAccounts.charlie))
    await client.dev.newBlock()

    const tmpSysEvents = await client.api.query.system.events()
    const [tmpResEvent] = tmpSysEvents.filter(
      ({ event }) => event.section === 'registrar' && event.method === 'Reserved',
    )
    const tmpParaId = tmpResEvent.event.data[0].toString()

    const insufficientBalanceEvents = await sendTransaction(
      client.api.tx.registrar.register(tmpParaId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE).signAsync(devAccounts.charlie),
    )
    await client.dev.newBlock()
    await checkEvents(insufficientBalanceEvents, 'system').toMatchSnapshot(
      'cannot register para with insufficient balance',
    )

    // Remove the reservation so the subsequent tests are unaffected
    await client.dev.setStorage({
      Registrar: {
        Paras: [[[tmpParaId], null]],
      },
    })
  }

  await fundAccounts(client)

  const paraDeposit = client.api.consts.registrar.paraDeposit
  const paraDepositBigInt = BigInt(paraDeposit.toString())
  const dataDepositPerByte = BigInt(client.api.consts.registrar.dataDepositPerByte.toString())
  const config =
    (await client.api.query.configuration.activeConfig()) as PolkadotRuntimeParachainsConfigurationHostConfiguration
  const maxCodeSize = BigInt(config.maxCodeSize.toString())
  const totalDeposit = paraDepositBigInt + dataDepositPerByte * maxCodeSize
  const additionalNeeded = totalDeposit - paraDepositBigInt

  const nextFreeParaId = (await client.api.query.registrar.nextFreeParaId()).toString()

  // 2. Assert that cannot register para without reserving
  const unreservedRegisterEvents = await sendTransaction(
    client.api.tx.registrar
      .register(nextFreeParaId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE)
      .signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(unreservedRegisterEvents, 'system').toMatchSnapshot('register para without reserving')
  const unwantedFields = /Id/

  // Reserve para in preparation for register tests
  await sendTransaction(client.api.tx.registrar.reserve().signAsync(devAccounts.alice))
  await client.dev.newBlock()
  const systemEvents = await client.api.query.system.events()
  const [resEvent] = systemEvents.filter((record) => {
    const { event } = record
    return event.section === 'registrar' && event.method === 'Reserved'
  })
  const reserveEventData = resEvent.event.data
  const paraId = reserveEventData[0].toString()

  // 3. Assert that non-manager cannot register para
  const nonOwnerRegisterEvents = await sendTransaction(
    client.api.tx.registrar.register(paraId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()
  await checkEvents(nonOwnerRegisterEvents, 'system').toMatchSnapshot('non-manager cannot register para')

  // 4. Assert that cannot register Locked Para
  {
    // Lock the para by setting its info with locked = true
    const paraInfo = await client.api.query.registrar.paras(paraId)
    await client.dev.setStorage({
      Registrar: {
        Paras: [[[paraId], { ...(paraInfo.toJSON() as object), locked: true }]],
      },
    })

    const lockedRegisterEvents = await sendTransaction(
      client.api.tx.registrar.register(paraId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE).signAsync(devAccounts.alice),
    )
    await client.dev.newBlock()
    await checkEvents(lockedRegisterEvents, 'system').toMatchSnapshot('cannot register locked para')

    // Restore unlocked state
    await client.dev.setStorage({
      Registrar: {
        Paras: [[[paraId], { ...(paraInfo.toJSON() as object), locked: false }]],
      },
    })
  }

  // Give paraId an existing lifecycle to simulate an already-registered para
  await client.dev.setStorage({
    Paras: {
      ParaLifecycles: [[[paraId], 'Parachain']],
    },
  })

  // 5. Assert that cannot register para when lifecycle entry exists
  const lifecycleRegisterEvents = await sendTransaction(
    client.api.tx.registrar.register(paraId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(lifecycleRegisterEvents, 'system').toMatchSnapshot('cannot register para with existing lifecycle')

  // Clear the lifecycle so the actual registration below can proceed
  await client.dev.setStorage({
    Paras: {
      ParaLifecycles: [[[paraId], null]],
    },
  })

  // 6. Assert that cannot register para with validation code < MIN_CODE_SIZE
  // Incomplete validation code with less than MIN_CODE_SIZE (9 bytes)
  const INCOMPLETE_VALIDATION_CODE = u8aToHex(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]))

  const incompleteValidationCodeEvents = await sendTransaction(
    client.api.tx.registrar.register(paraId, GENESIS_HEAD, INCOMPLETE_VALIDATION_CODE).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(incompleteValidationCodeEvents, 'system').toMatchSnapshot(
    'cannot register para with validation code < MIN_CODE_SIZE',
  )

  // 7. Assert that cannot register para with validation code > MAX_CODE_SIZE
  // MAX_CODE_SIZE (5MB) exceeds MaxExtrinsicLength (~3.75MB), so the transaction pool rejects
  // the extrinsic before dispatch with exhaustsResources rather than returning block events.
  const MAX_CODE_SIZE = 5 * 1024 * 1024
  const oversizedValidationCode = u8aToHex(new Uint8Array(MAX_CODE_SIZE + 1))

  await expect(
    sendTransaction(
      client.api.tx.registrar.register(paraId, GENESIS_HEAD, oversizedValidationCode).signAsync(devAccounts.alice),
    ),
  ).rejects.toThrow('exhaustsResources')

  // 8. Assert that cannot register para with genesis head > MAX_HEAD_DATA_SIZE
  const MAX_HEAD_DATA_SIZE = 1 * 1024 * 1024
  const oversizedGenesisHead = u8aToHex(new Uint8Array(MAX_HEAD_DATA_SIZE + 1))

  await sendTransaction(
    client.api.tx.registrar
      .register(paraId, oversizedGenesisHead, MINIMAL_VALIDATION_CODE)
      .signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkSystemEvents(client, { section: 'system', method: 'ExtrinsicFailed' }).toMatchSnapshot(
    'cannot register para with genesis head > MAX_HEAD_DATA_SIZE',
  )

  // 9. Assert register events
  const registerEvents = await sendTransaction(
    client.api.tx.registrar.register(paraId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  await checkEvents(registerEvents, 'registrar')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('registrar register events')

  // Verify Registered event data
  const systemEventsAfterRegister = await client.api.query.system.events()
  const [regEvent] = systemEventsAfterRegister.filter((record) => {
    const { event } = record
    return event.section === 'registrar' && event.method === 'Registered'
  })
  assert(client.api.events.registrar.Registered.is(regEvent.event))
  expect(regEvent.event.data[0].toString()).toBe(paraId)
  expect(regEvent.event.data[1].toString()).toBe(
    encodeAddress(devAccounts.alice.address, client.config.properties.addressEncoding),
  )

  // 10. Assert that the new reserved balance includes additional deposit from registration
  const aliceBalance = await client.api.query.system.account(devAccounts.alice.address)
  expect(aliceBalance.data.reserved.toString()).toBe((paraDepositBigInt + additionalNeeded).toString())

  // 11. alice trying to register an already registered para should fail
  const registerEventsDuplicate = await sendTransaction(
    client.api.tx.registrar.register(paraId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  await checkEvents(registerEventsDuplicate, 'system')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('alice duplicate para register failed event')
  const nonParathreadDeregisterEvents = await sendTransaction(
    client.api.tx.registrar.deregister(paraId).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(nonParathreadDeregisterEvents, 'system').toMatchSnapshot('deregister non-parathread')
}

/**
 * Test the process of deregistering a para;
 *
 *     1. asserting that cannot deregister non-parathread
 *
 *     2. asserting that cannot deregister para ID when PvfActiveVoteList contains future hash code
 *
 *     3. asserting that non-owner cannot deregister para
 *
 *     4. asserting para deregister and events
 *
 *     5. asserting that reserved balance is removed after deregister
 *
 *     6. asserting that paras entry is gone
 *
 *     7. asserting that deregistering an already-deregistered (non-existent) para fails with NotRegistered
 */
export async function paraDeregisteringE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  await fundAccounts(client)

  const nextFreeParaId = (await client.api.query.registrar.nextFreeParaId()).toString()
  const unreservedRegisterEvents = await sendTransaction(
    client.api.tx.registrar
      .register(nextFreeParaId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE)
      .signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(unreservedRegisterEvents, 'system').toMatchSnapshot('register para without reserving')

  // Reserve para in preparation for deregsiter tests
  const reserveEvent = await sendTransaction(client.api.tx.registrar.reserve().signAsync(devAccounts.alice))
  await client.dev.newBlock()

  // Assert reserve events
  const unwantedFields = /Id/
  await checkEvents(reserveEvent, 'registrar')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('registrar reserve events')

  const systemEvents = await client.api.query.system.events()
  const [resEvent] = systemEvents.filter((record) => {
    const { event } = record
    return event.section === 'registrar' && event.method === 'Reserved'
  })
  assert(client.api.events.registrar.Reserved.is(resEvent.event))

  const reserveEventData = resEvent.event.data
  const paraId = reserveEventData[0].toString()

  // Register para in preparation for deregister tests
  await sendTransaction(
    client.api.tx.registrar.register(paraId, GENESIS_HEAD, MINIMAL_VALIDATION_CODE).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  // 1. Assert that cannot deregister non-parathread
  const nonParathreadDeregisterEvents = await sendTransaction(
    client.api.tx.registrar.deregister(paraId).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(nonParathreadDeregisterEvents, 'system').toMatchSnapshot('deregister non-parathread')

  // 2. Assert CannotDeregister error when PvfActiveVoteList contains future hash code
  {
    // A fake 32-byte validation code hash (use any consistent value)
    const fakeCodeHash = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'

    await client.dev.setStorage({
      paras: {
        paraLifecycles: [[[paraId], 'Parathread']],
        futureCodeHash: [[[paraId], fakeCodeHash]],
        pvfActiveVoteList: [fakeCodeHash],
      },
    })

    const pvfVoteDeregisterEvents = await sendTransaction(
      client.api.tx.registrar.deregister(paraId).signAsync(devAccounts.alice),
    )
    await client.dev.newBlock()
    await checkEvents(pvfVoteDeregisterEvents, 'system').toMatchSnapshot('cannot deregister para with active PVF vote')
  }

  // update para lifecycle state
  await client.dev.setStorage({
    Paras: {
      ParaLifecycles: [[[paraId], 'Parathread']],
      futureCodeHash: [[[paraId], null]],
      pvfActiveVoteList: [],
    },
  })

  // 3. Assert that bob (not owner) cannot deregister the para
  const deregisterEventsBob = await sendTransaction(
    client.api.tx.registrar.deregister(paraId).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()

  await checkEvents(deregisterEventsBob, 'system')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('bob para deregister failed event')

  // 4. Alice deregisters the para
  const deregisterEventsAlice = await sendTransaction(
    client.api.tx.registrar.deregister(paraId).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  // Verify deregistered event data
  await checkEvents(deregisterEventsAlice, 'registrar')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('alice deregister event')

  const systemEventsAfterDeregister = await client.api.query.system.events()

  const [deregEvent] = systemEventsAfterDeregister.filter((record) => {
    const { event } = record
    return event.section === 'registrar' && event.method === 'Deregistered'
  })
  assert(client.api.events.registrar.Deregistered.is(deregEvent.event))
  expect(deregEvent.event.data[0].toString()).toBe(paraId)

  // 4b. Since polkadot-sdk #14108, deregistering an on-demand para takes two calls: the first
  // schedules the offboarding and parks the deposit in `PendingRefunds`, and a second call after
  // the offboarding returns it. Runtimes without `PendingRefunds` return it in the first call.
  if ((client.api.query.registrar as any).pendingRefunds) {
    const pending = await (client.api.query.registrar as any).pendingRefunds(paraId)
    assert(pending.isSome, 'the deposit should be parked in PendingRefunds after the first call')
    const reservedWhilePending = (await client.api.query.system.account(devAccounts.alice.address)).data.reserved
    expect(reservedWhilePending.toString()).toBe(pending.unwrap().deposit.toString())

    // The offboarding completes at a session change; clearing the lifecycle has the same effect.
    await client.dev.setStorage({ Paras: { ParaLifecycles: [[[paraId], null]] } })

    const refundEvents = await sendTransaction(client.api.tx.registrar.deregister(paraId).signAsync(devAccounts.alice))
    await client.dev.newBlock()
    await checkEvents(refundEvents, 'registrar')
      .redact({ removeKeys: /Id/ })
      .toMatchSnapshot('alice deregister refund event')
    expect(((await (client.api.query.registrar as any).pendingRefunds(paraId)) as any).isNone).toBe(true)
  }

  // 5. Assert that all reserved balance is returned after deregistration
  const aliceBalance = await client.api.query.system.account(devAccounts.alice.address)
  expect(aliceBalance.data.reserved.toString()).toBe('0')

  // 6. Assert paras entry is gone
  const parasOptionAfter = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOptionAfter.isSome).toBe(false)

  // 7. Assert that deregistering an already-deregistered (non-existent) para fails with NotRegistered
  const deregisterNotRegisteredEvents = await sendTransaction(
    client.api.tx.registrar.deregister(paraId).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(deregisterNotRegisteredEvents, 'system')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('deregister non-existent para fails with NotRegistered')
}

/**
 * Test the process of
 * 1. reserving a para ID via Root origin
 *
 *     1.1 asserting that the para ID was successfully registered by Root call
 *
 *     1.2 asserting that bob was set as manager for reserved para
 *
 * 2. adding and removing lock
 *
 *     2.1 applying lock via root
 *
 *     2.2 asserting that locked is true
 *
 *     2.3 asserting that manager (Bob) cannot lock an already-locked para
 *
 *     2.4 asserting that manager (Bob) cannot remove lock
 *
 *     2.5 removing lock via root
 *
 *     2.6 asserting that locked is false
 *
 *     2.7 asserting that attempting to remove lock on a non-existent paraId is a no-op
 *
 * 3. deregistering para via Root origin
 *
 *     3.1 asserting events that deregister of para was successful
 *
 *     3.2 asserting para entry is no longer present
 */
export async function parasRootRegistrationE2eTest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  await fundAccounts(client)

  // Pay 0 DOT for registration
  const paraDepositBigInt = BigInt(0)

  // Query the next free para ID so we don't collide with an already-registered para (e.g. Acala=2000)
  const nextFreeParaId = await client.api.query.registrar.nextFreeParaId()
  const paraId = parseInt(nextFreeParaId.toString(), 10)

  // 1.1 force_register via Root — sets Bob as manager, asserts Registered event
  await forceRegisterParaViaRoot(client, devAccounts.bob.address, paraId)

  // 1.2 Assert ParaInfo has Bob as manager and correct deposit
  let parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  let paras = parasOption.unwrap()
  expect(paras.manager.toString()).toBe(
    encodeAddress(devAccounts.bob.address, client.config.properties.addressEncoding),
  )
  expect(paras.deposit.toString()).toBe(paraDepositBigInt.toString())
  expect(paras.locked.isEmpty).toBe(true)

  // Assert the deposit was reserved from Bob's account
  const bobBalanceAfter = await client.api.query.system.account(devAccounts.bob.address)
  expect(bobBalanceAfter.data.reserved.toString()).toBe(paraDepositBigInt.toString())

  // 2. Apply lock via Root
  await addLockViaRoot(client, paraId)

  // 2.2 Assert locked is true
  parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  paras = parasOption.unwrap()
  expect(paras.locked.toHuman()).toBe(true)

  // 2.3 Assert that manager (Bob) cannot lock an already-locked para
  const bobAddLockEvents = await sendTransaction(client.api.tx.registrar.addLock(paraId).signAsync(devAccounts.bob))
  await client.dev.newBlock()
  await checkEvents(bobAddLockEvents, 'system').toMatchSnapshot('manager cannot lock an already-locked para')

  // 2.4 Assert that manager (Bob) cannot remove lock — only Root is permitted
  const bobRemoveLockEvents = await sendTransaction(
    client.api.tx.registrar.removeLock(paraId).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()
  await checkEvents(bobRemoveLockEvents, 'system').toMatchSnapshot('manager cannot remove lock')

  // 2.5 Remove lock via Root
  const removeLockTx = client.api.tx.registrar.removeLock(paraId)
  await scheduleInlineCallWithOrigin(
    client,
    removeLockTx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  // 2.6 Assert locked is false
  parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  paras = parasOption.unwrap()
  expect(paras.locked.toHuman()).toBe(false)

  // 2.7 Assert that removeLock on a non-existent paraId is a no-op
  {
    const nonExistentParaId = paraId + 1
    const removeLockNonExistentTx = client.api.tx.registrar.removeLock(nonExistentParaId)
    await scheduleInlineCallWithOrigin(
      client,
      removeLockNonExistentTx.method.toHex(),
      { system: 'Root' },
      client.config.properties.schedulerBlockProvider,
    )
    await client.dev.newBlock()
    const nonExistentParaInfo = (await client.api.query.registrar.paras(nonExistentParaId)) as Option<ParaInfo>
    expect(nonExistentParaInfo.isNone).toBe(true)
  }

  // 3. Deregister the para via Root origin
  // set para lifecycle state directly
  await client.dev.setStorage({
    Paras: {
      paraLifecycles: [[[paraId], 'Parathread']],
    },
  })

  const deregisterTx = client.api.tx.registrar.deregister(paraId)
  await scheduleInlineCallWithOrigin(
    client,
    deregisterTx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  // 3.1 Assert Deregistered event
  await checkSystemEvents(client, { section: 'registrar', method: 'Deregistered' })
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('root deregister event')

  const systemEventsAfterDeregister = await client.api.query.system.events()
  const [deregEvent] = systemEventsAfterDeregister.filter((record) => {
    const { event } = record
    return event.section === 'registrar' && event.method === 'Deregistered'
  })
  assert(client.api.events.registrar.Deregistered.is(deregEvent.event))
  expect(deregEvent.event.data[0].toString()).toBe(paraId.toString())

  // 3.2 Assert paras entry is gone
  const parasOptionAfter = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOptionAfter.isSome).toBe(false)
}

/**
 * Test the process of
 * 1. swapping with same ID
 *
 *     1.1 asserting that non-owner cannot register swap
 *
 *     1.2 asserting that no swap event was emitted
 *
 *     1.3 asserting that no pending swap stored
 *
 * 2. swapping two Parathreads
 *
 *     2.1 asserting that no swap event was emitted
 *
 *     2.2 asserting that pending swap was stored
 *
 *     2.2 asserting that cannot swap two parathreads
 *
 * 3. swapping a Parathread and a Parachain
 *
 *     3.1 asserting that Alice successfully initiates swap
 *
 *     3.2 asserting that Bob successfully confirms swap
 *
 *     3.3 asserting successful swap events
 *
 * 4. swapping a Parachain and a Parathread
 *
 *     4.1 asserting that Alice successfully initiates swap
 *
 *     4.2 asserting that Bob successfully confirms swap
 *
 *     4.3 asserting successful swap events
 *
 * 5. swapping a Parachain and a Parachain
 *
 *     5.1 asserting that Alice successfully initiates swap
 *
 *     5.2 asserting that Bob successfully confirms swap
 *
 *     5.3 asserting successful swap events
 *
 * 6. Root initiates and confirms a swap between two Parachains
 *
 *     6.1 asserting that Root successfully initiates swap
 *
 *     6.2 asserting that Root successfully confirms swap
 *
 *     6.3 asserting successful swap events
 *
 * 7. the paras themselves (via para origin) initiate and confirm a swap
 *
 *     7.1 asserting that para A successfully initiates swap
 *
 *     7.2 asserting that para B successfully confirms swap
 *
 *     7.3 asserting successful swap events
 *
 * 8. asserting that swapping a non-existent para ID fails with NotRegistered
 *
 */
export async function parasRegistrarSwapE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  await fundAccounts(client)

  // Register para A (Alice manager) and para B (Bob manager) via Root
  const nextFreeParaId = await client.api.query.registrar.nextFreeParaId()
  const paraIdA = parseInt(nextFreeParaId.toString(), 10)
  const paraIdB = paraIdA + 1

  await forceRegisterParaViaRoot(client, devAccounts.alice.address, paraIdA)
  await forceRegisterParaViaRoot(client, devAccounts.bob.address, paraIdB)

  // 1. Swapping with same ID - no-op

  // 1.1 Assert that non-owner cannot register swap
  const nonOwnerSwapEvents = await sendTransaction(
    client.api.tx.registrar.swap(paraIdA, paraIdB).signAsync(devAccounts.charlie),
  )
  await client.dev.newBlock()
  await checkEvents(nonOwnerSwapEvents, 'system').toMatchSnapshot('non-owner cannot register swap')

  await sendTransaction(client.api.tx.registrar.swap(paraIdA, paraIdA).signAsync(devAccounts.alice))
  await client.dev.newBlock()
  const eventsAfterSameSwap = await client.api.query.system.events()

  // 1.2 No Swapped event emitted
  const swappedEventSame = eventsAfterSameSwap.find(
    ({ event }) => event.section === 'registrar' && event.method === 'Swapped',
  )
  expect(swappedEventSame).toBeUndefined()

  // 1.3 No pending swap stored
  const pendingSwapSame = await client.api.query.registrar.pendingSwap(paraIdA)
  expect(pendingSwapSame.isEmpty).toBe(true)

  // 2. Swapping Parathreads
  await client.dev.setStorage({
    Paras: {
      paraLifecycles: [
        [[paraIdA], 'Parathread'],
        [[paraIdB], 'Parathread'],
      ],
    },
  })

  await sendTransaction(client.api.tx.registrar.swap(paraIdA, paraIdB).signAsync(devAccounts.alice))
  await client.dev.newBlock()

  // 2.1 No Swapped event yet
  const eventsAfterFirstSwap = await client.api.query.system.events()
  const swappedEventFirst = eventsAfterFirstSwap.find(
    ({ event }) => event.section === 'registrar' && event.method === 'Swapped',
  )
  expect(swappedEventFirst).toBeUndefined()

  // 2.2 Pending swap was stored
  const pendingSwapAfterFirst = await client.api.query.registrar.pendingSwap(paraIdA)
  expect(pendingSwapAfterFirst.toString()).toBe(paraIdB.toString())

  // 2.3 Assert that cannot swap two parathreads
  const cannotSwapEvents = await sendTransaction(
    client.api.tx.registrar.swap(paraIdB, paraIdA).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()
  await checkEvents(cannotSwapEvents, 'system').toMatchSnapshot('cannot swap two parathreads')

  // 3. Swapping a Parathread and a Parachain
  // Clear pending swap from case 2, set A=Parachain, B=Parathread
  await client.dev.setStorage({
    Registrar: {
      pendingSwap: [
        [[paraIdA], null],
        [[paraIdB], null],
      ],
    },
    Paras: {
      paraLifecycles: [
        [[paraIdA], 'Parachain'],
        [[paraIdB], 'Parathread'],
      ],
    },
  })

  // 3.1 Alice initiates: A ↔ B
  await sendTransaction(client.api.tx.registrar.swap(paraIdA, paraIdB).signAsync(devAccounts.alice))
  await client.dev.newBlock()
  const pendingSwapChainThread = await client.api.query.registrar.pendingSwap(paraIdA)
  expect(pendingSwapChainThread.toString()).toBe(paraIdB.toString())

  // 3.2 Bob confirms: B ↔ A
  const chainThreadSwapConfirmEvents = await sendTransaction(
    client.api.tx.registrar.swap(paraIdB, paraIdA).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()

  await checkEvents(chainThreadSwapConfirmEvents, 'registrar')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('parachain parathread swap event')

  const eventsAfterChainThreadSwap = await client.api.query.system.events()
  const [chainThreadSwapEvent] = eventsAfterChainThreadSwap.filter(
    ({ event }) => event.section === 'registrar' && event.method === 'Swapped',
  )
  assert(client.api.events.registrar.Swapped.is(chainThreadSwapEvent.event))

  // 3.3 Asserting swap events
  expect(chainThreadSwapEvent.event.data[0].toString()).toBe(paraIdB.toString())
  expect(chainThreadSwapEvent.event.data[1].toString()).toBe(paraIdA.toString())

  // 4. Parachain and Parathread: A=Parathread (Alice), B=Parachain (Bob)
  await client.dev.setStorage({
    Registrar: {
      pendingSwap: [
        [[paraIdA], null],
        [[paraIdB], null],
      ],
    },
    Paras: {
      paraLifecycles: [
        [[paraIdA], 'Parathread'],
        [[paraIdB], 'Parachain'],
      ],
    },
  })

  // 4.1 Alice initiates: A ↔ B
  await sendTransaction(client.api.tx.registrar.swap(paraIdA, paraIdB).signAsync(devAccounts.alice))
  await client.dev.newBlock()
  const pendingSwapThreadChain = await client.api.query.registrar.pendingSwap(paraIdA)
  expect(pendingSwapThreadChain.toString()).toBe(paraIdB.toString())

  // 4.2 Bob confirms: B ↔ A
  const threadChainSwapConfirmEvents = await sendTransaction(
    client.api.tx.registrar.swap(paraIdB, paraIdA).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()

  await checkEvents(threadChainSwapConfirmEvents, 'registrar')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('parathread parachain swap event')

  const eventsAfterThreadChainSwap = await client.api.query.system.events()
  const [threadChainSwapEvent] = eventsAfterThreadChainSwap.filter(
    ({ event }) => event.section === 'registrar' && event.method === 'Swapped',
  )
  assert(client.api.events.registrar.Swapped.is(threadChainSwapEvent.event))

  // 4.3 Asserting swap events
  expect(threadChainSwapEvent.event.data[0].toString()).toBe(paraIdB.toString())
  expect(threadChainSwapEvent.event.data[1].toString()).toBe(paraIdA.toString())

  // 5: Parachain and Parachain confirmed swap
  await client.dev.setStorage({
    Registrar: {
      pendingSwap: [
        [[paraIdA], null],
        [[paraIdB], null],
      ],
    },
    Paras: {
      paraLifecycles: [
        [[paraIdA], 'Parachain'],
        [[paraIdB], 'Parachain'],
      ],
    },
  })

  // 5.1 Alice initiates: A ↔ B
  await sendTransaction(client.api.tx.registrar.swap(paraIdA, paraIdB).signAsync(devAccounts.alice))
  await client.dev.newBlock()
  const pendingSwapChainChain = await client.api.query.registrar.pendingSwap(paraIdA)
  expect(pendingSwapChainChain.toString()).toBe(paraIdB.toString())

  // 5.2 Bob confirms: B ↔ A
  const chainChainSwapConfirmEvents = await sendTransaction(
    client.api.tx.registrar.swap(paraIdB, paraIdA).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()

  // 5.3 Assert swap events
  await checkEvents(chainChainSwapConfirmEvents, 'registrar')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('parachain parachain swap event')

  const eventsAfterChainChainSwap = await client.api.query.system.events()
  const [chainChainSwapEvent] = eventsAfterChainChainSwap.filter(
    ({ event }) => event.section === 'registrar' && event.method === 'Swapped',
  )
  assert(client.api.events.registrar.Swapped.is(chainChainSwapEvent.event))
  expect(chainChainSwapEvent.event.data[0].toString()).toBe(paraIdB.toString())
  expect(chainChainSwapEvent.event.data[1].toString()).toBe(paraIdA.toString())

  // 6. Root initiates and confirms a swap between two Parachains
  // Use fresh paras so the pending-swap/lifecycle state from prior cases does not interfere.
  const paraIdC = paraIdB + 1
  const paraIdD = paraIdC + 1
  await forceRegisterParaViaRoot(client, devAccounts.alice.address, paraIdC)
  await forceRegisterParaViaRoot(client, devAccounts.bob.address, paraIdD)
  await client.dev.setStorage({
    Paras: {
      paraLifecycles: [
        [[paraIdC], 'Parachain'],
        [[paraIdD], 'Parachain'],
      ],
    },
  })

  // 6.1 Root initiates: C ↔ D
  const swapRootInitiateTx = client.api.tx.registrar.swap(paraIdC, paraIdD)
  await scheduleInlineCallWithOrigin(
    client,
    swapRootInitiateTx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()
  const pendingSwapRoot = await client.api.query.registrar.pendingSwap(paraIdC)
  expect(pendingSwapRoot.toString()).toBe(paraIdD.toString())

  // 6.2 Root confirms: D ↔ C
  const swapRootConfirmTx = client.api.tx.registrar.swap(paraIdD, paraIdC)
  await scheduleInlineCallWithOrigin(
    client,
    swapRootConfirmTx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  await checkSystemEvents(client, { section: 'registrar', method: 'Swapped' })
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('root swap event')

  // 6.3 Asserting swap events
  const eventsAfterRootSwap = await client.api.query.system.events()
  const [rootSwapEvent] = eventsAfterRootSwap.filter(
    ({ event }) => event.section === 'registrar' && event.method === 'Swapped',
  )
  assert(client.api.events.registrar.Swapped.is(rootSwapEvent.event))
  expect(rootSwapEvent.event.data[0].toString()).toBe(paraIdD.toString())
  expect(rootSwapEvent.event.data[1].toString()).toBe(paraIdC.toString())

  // 7. The paras themselves (via para origin) initiate and confirm a swap
  // Use fresh paras so the pending-swap/lifecycle state from prior cases does not interfere.
  const paraIdE = paraIdD + 1
  const paraIdF = paraIdE + 1
  await forceRegisterParaViaRoot(client, devAccounts.alice.address, paraIdE)
  await forceRegisterParaViaRoot(client, devAccounts.bob.address, paraIdF)
  await client.dev.setStorage({
    Paras: {
      paraLifecycles: [
        [[paraIdE], 'Parachain'],
        [[paraIdF], 'Parachain'],
      ],
    },
  })

  // 7.1 Para E initiates: E ↔ F
  const swapParaInitiateTx = client.api.tx.registrar.swap(paraIdE, paraIdF)
  await scheduleInlineCallWithOrigin(
    client,
    swapParaInitiateTx.method.toHex(),
    { ParachainsOrigin: { Parachain: paraIdE } },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()
  const pendingSwapPara = await client.api.query.registrar.pendingSwap(paraIdE)
  expect(pendingSwapPara.toString()).toBe(paraIdF.toString())

  // 7.2 Para F confirms: F ↔ E
  const swapParaConfirmTx = client.api.tx.registrar.swap(paraIdF, paraIdE)
  await scheduleInlineCallWithOrigin(
    client,
    swapParaConfirmTx.method.toHex(),
    { ParachainsOrigin: { Parachain: paraIdF } },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  await checkSystemEvents(client, { section: 'registrar', method: 'Swapped' })
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('para origin swap event')

  // 7.3 Asserting swap events
  const eventsAfterParaSwap = await client.api.query.system.events()
  const [paraSwapEvent] = eventsAfterParaSwap.filter(
    ({ event }) => event.section === 'registrar' && event.method === 'Swapped',
  )
  assert(client.api.events.registrar.Swapped.is(paraSwapEvent.event))
  expect(paraSwapEvent.event.data[0].toString()).toBe(paraIdF.toString())
  expect(paraSwapEvent.event.data[1].toString()).toBe(paraIdE.toString())

  // 8. Assert that swapping a non-existent para ID fails with NotRegistered
  const nonExistentParaId = paraIdF + 1
  const swapNotRegisteredEvents = await sendTransaction(
    client.api.tx.registrar.swap(nonExistentParaId, paraIdF).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(swapNotRegisteredEvents, 'system')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('swap non-existent para fails with NotRegistered')
}

/**
 * Test the add_lock / remove_lock cycle from the perspective of the para manager.
 *
 * 1. registering a para with Bob as manager via Root
 *
 *     1.1 asserting Bob is set as manager
 *
 *     1.2 asserting the para starts unlocked
 *
 * 2. manager (Bob) adds lock while para is unlocked
 *
 *     2.1 asserting add_lock succeeds and system events match snapshot
 *
 *     2.2 asserting the para is now locked
 *
 * 3. manager (Bob) attempts add_lock on an already-locked para
 *
 *     3.1 asserting the call fails with ParaLocked
 *
 *     3.2 asserting the para remains locked
 *
 * 4. Root removes lock
 *
 *     4.1 asserting the para is unlocked again
 *
 * 5. manager (Bob) adds lock again after unlock (round-trip)
 *
 *     5.1 asserting add_lock succeeds after unlock
 *
 *     5.2 asserting the para is locked again
 *
 * 6. asserting that add_lock on a non-existent para fails with NotRegistered
 */
export async function parasLockUnlockCycleE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  await fundAccounts(client)

  const nextFreeParaId = await client.api.query.registrar.nextFreeParaId()
  const paraId = parseInt(nextFreeParaId.toString(), 10)

  // 1. Register a para with Bob as manager via Root
  await forceRegisterParaViaRoot(client, devAccounts.bob.address, paraId)

  // 1.1 Assert Bob is set as manager
  let parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  expect(parasOption.unwrap().manager.toString()).toBe(
    encodeAddress(devAccounts.bob.address, client.config.properties.addressEncoding),
  )

  // 1.2 Assert the para starts unlocked
  expect(parasOption.unwrap().locked.isEmpty).toBe(true)

  // 2.1 Manager (Bob) can call add_lock when the para is unlocked
  const bobAddLockEvents = await sendTransaction(client.api.tx.registrar.addLock(paraId).signAsync(devAccounts.bob))
  await client.dev.newBlock()
  await checkEvents(bobAddLockEvents, 'system').toMatchSnapshot('manager add lock while unlocked')

  // 2.2 Assert the para is now locked
  parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  expect(parasOption.unwrap().locked.toHuman()).toBe(true)

  // 3.1 Manager (Bob) cannot call add_lock on an already-locked para — fails with ParaLocked
  const bobAddLockLockedEvents = await sendTransaction(
    client.api.tx.registrar.addLock(paraId).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()
  await checkEvents(bobAddLockLockedEvents, 'system').toMatchSnapshot('manager add lock while already locked')

  // 3.2 Assert the para is still locked
  parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  expect(parasOption.unwrap().locked.toHuman()).toBe(true)

  // 4. Root removes the lock
  const removeLockTx = client.api.tx.registrar.removeLock(paraId)
  await scheduleInlineCallWithOrigin(
    client,
    removeLockTx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  // 4.1 Assert the para is unlocked again
  parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  expect(parasOption.unwrap().locked.toHuman()).toBe(false)

  // 5.1 Manager (Bob) can call add_lock again after unlock (round-trip)
  const bobAddLockRoundTripEvents = await sendTransaction(
    client.api.tx.registrar.addLock(paraId).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()
  await checkEvents(bobAddLockRoundTripEvents, 'system').toMatchSnapshot('manager add lock round-trip after unlock')

  // 5.2 Assert the para is locked again
  parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  expect(parasOption.unwrap().locked.toHuman()).toBe(true)

  // 6. Assert that add_lock on a non-existent para fails with NotRegistered
  const nonExistentParaId = paraId + 1
  const addLockNotRegisteredEvents = await sendTransaction(
    client.api.tx.registrar.addLock(nonExistentParaId).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()
  await checkEvents(addLockNotRegisteredEvents, 'system')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('add_lock on non-existent para fails with NotRegistered')
}

/**
 * Test the process of
 *
 * 1. asserting that non-owner (Bob) cannot schedule code upgrade
 *
 * 2. asserting that manager (Alice) can schedule code upgrade
 *
 * 3. asserting that Root call can lock para
 *
 * 4. asserting that Manager cannot schedule code upgrade for locked para
 *
 * 5. asserting that Root can schedule a code upgrade even when locked
 *
 * 6. asserting that the para itself can schedule a code upgrade even when locked
 *
 * 7. asserting that scheduling a code upgrade for a non-existent para fails with NotRegistered
 *
 */
export async function parasScheduleCodeUpgradeE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  await fundAccounts(client)

  const newValidationCode = u8aToHex(
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x01, 0x00, 0x00]),
  )
  const rootValidationCode = u8aToHex(
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x02, 0x01, 0x00, 0x00]),
  )
  const paraValidationCode = u8aToHex(
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x03, 0x01, 0x00, 0x00]),
  )

  const nextFreeParaId = await client.api.query.registrar.nextFreeParaId()
  const paraId = parseInt(nextFreeParaId.toString(), 10)

  await forceRegisterParaViaRoot(client, devAccounts.alice.address, paraId)

  // 1. Non-owner (Bob) cannot schedule a code upgrade
  const scheduleUpgradeBobEvents = await sendTransaction(
    client.api.tx.registrar.scheduleCodeUpgrade(paraId, newValidationCode).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()

  const unwantedFields = /Id/
  await checkEvents(scheduleUpgradeBobEvents, 'system')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('bob schedule code upgrade failed')

  // 2. Manager (Alice) can schedule a code upgrade
  const scheduleUpgradeAliceEvents = await sendTransaction(
    client.api.tx.registrar.scheduleCodeUpgrade(paraId, newValidationCode).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  await checkEvents(scheduleUpgradeAliceEvents, 'paras', 'system')
    .redact({ removeKeys: unwantedFields, redactKeys: /data/ })
    .toMatchSnapshot('alice schedule code upgrade success')

  const eventsAfterAliceUpgrade = await client.api.query.system.events()
  const [codeUpgradeScheduledAlice] = eventsAfterAliceUpgrade.filter(
    ({ event }) => event.section === 'paras' && event.method === 'CodeUpgradeScheduled',
  )
  assert(client.api.events.paras.CodeUpgradeScheduled.is(codeUpgradeScheduledAlice.event))
  expect(codeUpgradeScheduledAlice.event.data[0].toString()).toBe(paraId.toString())

  const futureCodeHashAlice = (await client.api.query.paras.futureCodeHash(paraId)) as Option<any>
  expect(futureCodeHashAlice.isSome).toBe(true)
  expect(futureCodeHashAlice.unwrap().toHex()).toBe(blake2AsHex(hexToU8a(newValidationCode)))

  const upgradeRestrictionAlice = (await client.api.query.paras.upgradeRestrictionSignal(paraId)) as Option<any>
  expect(upgradeRestrictionAlice.isSome).toBe(true)
  expect(upgradeRestrictionAlice.unwrap().isPresent).toBe(true)

  // 3. Lock the para via Root
  await addLockViaRoot(client, paraId)

  const parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  expect(parasOption.unwrap().locked.toHuman()).toBe(true)

  // 4. Manager (Alice) cannot schedule a code upgrade when para is locked
  const scheduleUpgradeAliceLockedEvents = await sendTransaction(
    client.api.tx.registrar.scheduleCodeUpgrade(paraId, newValidationCode).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  await checkEvents(scheduleUpgradeAliceLockedEvents, 'system')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('alice locked schedule code upgrade failed')

  // 5. Root can schedule a code upgrade even when locked
  // Use a fresh para so the UpgradeRestrictionSignal from case 2 does not interfere.
  // Note: forceRegister does not update nextFreeParaId (only reserve() does), so paraId + 1 is safe.
  const paraIdB = paraId + 1
  await forceRegisterParaViaRoot(client, devAccounts.alice.address, paraIdB)
  await addLockViaRoot(client, paraIdB)

  const scheduleUpgradeRootTx = client.api.tx.registrar.scheduleCodeUpgrade(paraIdB, rootValidationCode)
  await scheduleInlineCallWithOrigin(
    client,
    scheduleUpgradeRootTx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  await checkSystemEvents(client, 'paras')
    .redact({ removeKeys: unwantedFields, redactKeys: /data/ })
    .toMatchSnapshot('root schedule code upgrade success')

  const eventsAfterRootUpgrade = await client.api.query.system.events()
  const dispatchedEvent = eventsAfterRootUpgrade.find(
    ({ event }) => event.section === 'scheduler' && event.method === 'Dispatched',
  )
  assert(dispatchedEvent !== undefined, 'Expected scheduler.Dispatched event')
  assert(client.api.events.scheduler.Dispatched.is(dispatchedEvent.event))
  expect(dispatchedEvent.event.data.result.isOk).toBe(true)

  const [codeUpgradeScheduledRoot] = eventsAfterRootUpgrade.filter(
    ({ event }) => event.section === 'paras' && event.method === 'CodeUpgradeScheduled',
  )
  assert(client.api.events.paras.CodeUpgradeScheduled.is(codeUpgradeScheduledRoot.event))
  expect(codeUpgradeScheduledRoot.event.data[0].toString()).toBe(paraIdB.toString())

  const futureCodeHashRoot = (await client.api.query.paras.futureCodeHash(paraIdB)) as Option<any>
  expect(futureCodeHashRoot.isSome).toBe(true)
  expect(futureCodeHashRoot.unwrap().toHex()).toBe(blake2AsHex(hexToU8a(rootValidationCode)))

  const upgradeRestrictionRoot = (await client.api.query.paras.upgradeRestrictionSignal(paraIdB)) as Option<any>
  expect(upgradeRestrictionRoot.isSome).toBe(true)
  expect(upgradeRestrictionRoot.unwrap().isPresent).toBe(true)

  // 6. Para origin can schedule a code upgrade even when para is locked
  // Use a fresh para so the UpgradeRestrictionSignal from case 5 does not interfere.
  const paraIdC = paraIdB + 1
  await forceRegisterParaViaRoot(client, devAccounts.alice.address, paraIdC)
  await addLockViaRoot(client, paraIdC)

  const scheduleUpgradeParaTx = client.api.tx.registrar.scheduleCodeUpgrade(paraIdC, paraValidationCode)
  await scheduleInlineCallWithOrigin(
    client,
    scheduleUpgradeParaTx.method.toHex(),
    { ParachainsOrigin: { Parachain: paraIdC } },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  await checkSystemEvents(client, 'paras')
    .redact({ removeKeys: unwantedFields, redactKeys: /data/ })
    .toMatchSnapshot('para origin schedule code upgrade success')

  const eventsAfterParaUpgrade = await client.api.query.system.events()
  const dispatchedParaEvent = eventsAfterParaUpgrade.find(
    ({ event }) => event.section === 'scheduler' && event.method === 'Dispatched',
  )
  assert(dispatchedParaEvent !== undefined, 'Expected scheduler.Dispatched event')
  assert(client.api.events.scheduler.Dispatched.is(dispatchedParaEvent.event))
  expect(dispatchedParaEvent.event.data.result.isOk).toBe(true)

  const [codeUpgradeScheduledPara] = eventsAfterParaUpgrade.filter(
    ({ event }) => event.section === 'paras' && event.method === 'CodeUpgradeScheduled',
  )
  assert(client.api.events.paras.CodeUpgradeScheduled.is(codeUpgradeScheduledPara.event))
  expect(codeUpgradeScheduledPara.event.data[0].toString()).toBe(paraIdC.toString())

  const futureCodeHashPara = (await client.api.query.paras.futureCodeHash(paraIdC)) as Option<any>
  expect(futureCodeHashPara.isSome).toBe(true)
  expect(futureCodeHashPara.unwrap().toHex()).toBe(blake2AsHex(hexToU8a(paraValidationCode)))

  const upgradeRestrictionPara = (await client.api.query.paras.upgradeRestrictionSignal(paraIdC)) as Option<any>
  expect(upgradeRestrictionPara.isSome).toBe(true)
  expect(upgradeRestrictionPara.unwrap().isPresent).toBe(true)

  // 7. Assert that scheduling a code upgrade for a non-existent para fails with NotRegistered
  const nonExistentParaId = paraIdC + 1
  const scheduleUpgradeNotRegisteredEvents = await sendTransaction(
    client.api.tx.registrar.scheduleCodeUpgrade(nonExistentParaId, newValidationCode).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(scheduleUpgradeNotRegisteredEvents, 'system')
    .redact({ removeKeys: unwantedFields })
    .toMatchSnapshot('schedule code upgrade for non-existent para fails with NotRegistered')
}

/**
 * Test the process of
 *
 * 1. asserting that non-owner (Bob) cannot set the current head
 *
 * 2. asserting that manager (Alice) can set the current head
 *
 * 3. asserting that Root call can lock para
 *
 * 4. asserting that Manager cannot set the current head for locked para
 *
 *     4.1 asserting that head should be unchanged
 *
 * 5. asserting that Root can set the current head even when locked
 *
 * 6. asserting that the para itself can set its own current head
 *
 * 7. asserting that setting the current head for a non-existent para fails with NotRegistered
 *
 */
export async function parasSetCurrentHeadE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(client: Client<TCustom, TInitStorages>) {
  await fundAccounts(client)

  const newHeadRaw = new Uint8Array([0x01, 0x02, 0x03])
  const newHead = u8aToHex(newHeadRaw)
  const newHeadHex = u8aToHex(compactAddLength(newHeadRaw))

  const nextFreeParaId = await client.api.query.registrar.nextFreeParaId()
  const paraId = parseInt(nextFreeParaId.toString(), 10)

  await forceRegisterParaViaRoot(client, devAccounts.alice.address, paraId)
  // A registered para stays onboarding until a session change. Since polkadot-sdk #14108,
  // `set_current_head` refuses paras that are not active, so finish the onboarding here.
  await client.dev.setStorage({ Paras: { ParaLifecycles: [[[paraId], 'Parathread']] } })

  // 1. Non-owner (Bob) cannot set the current head
  const setHeadBobEvents = await sendTransaction(
    client.api.tx.registrar.setCurrentHead(paraId, newHead).signAsync(devAccounts.bob),
  )
  await client.dev.newBlock()

  await checkEvents(setHeadBobEvents, 'system')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('bob set current head failed')

  // 2. Manager (Alice, unlocked) can set the current head
  const setHeadAliceEvents = await sendTransaction(
    client.api.tx.registrar.setCurrentHead(paraId, newHead).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  const headAfterAlice = await client.api.query.paras.heads(paraId)
  expect(headAfterAlice.toHex()).toBe(newHeadHex)

  await checkEvents(setHeadAliceEvents, 'paras')
    .redact({ removeKeys: /Id/, redactKeys: /data/ })
    .toMatchSnapshot('alice set current head event')

  const eventsAfterAlice = await client.api.query.system.events()
  const [currentHeadUpdatedAlice] = eventsAfterAlice.filter(
    ({ event }) => event.section === 'paras' && event.method === 'CurrentHeadUpdated',
  )
  assert(client.api.events.paras.CurrentHeadUpdated.is(currentHeadUpdatedAlice.event))
  expect(currentHeadUpdatedAlice.event.data[0].toString()).toBe(paraId.toString())

  // 3. Lock the para via Root
  await addLockViaRoot(client, paraId)

  const parasOption = (await client.api.query.registrar.paras(paraId)) as Option<ParaInfo>
  expect(parasOption.isSome).toBe(true)
  expect(parasOption.unwrap().locked.toHuman()).toBe(true)

  // 4. Manager (Alice, locked) cannot set the current head
  const updatedHeadRaw = new Uint8Array([0x04, 0x05, 0x06])
  const updatedHead = u8aToHex(updatedHeadRaw)
  const setHeadAliceLockedEvents = await sendTransaction(
    client.api.tx.registrar.setCurrentHead(paraId, updatedHead).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()

  await checkEvents(setHeadAliceLockedEvents, 'system')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('alice locked set current head failed')

  // 4.1 Head should be unchanged
  const headAfterAliceLocked = await client.api.query.paras.heads(paraId)
  expect(headAfterAliceLocked.toHex()).toBe(newHeadHex)

  // 5. Root can set the current head even when locked
  const setHeadRootTx = client.api.tx.registrar.setCurrentHead(paraId, updatedHead)
  await scheduleInlineCallWithOrigin(
    client,
    setHeadRootTx.method.toHex(),
    { system: 'Root' },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  const headAfterRoot = await client.api.query.paras.heads(paraId)
  expect(headAfterRoot.toHex()).toBe(u8aToHex(compactAddLength(updatedHeadRaw)))

  await checkSystemEvents(client, { section: 'paras', method: 'CurrentHeadUpdated' })
    .redact({ removeKeys: /Id/, redactKeys: /data/ })
    .toMatchSnapshot('root set current head event')

  const eventsAfterRoot = await client.api.query.system.events()
  const [currentHeadUpdatedRoot] = eventsAfterRoot.filter(
    ({ event }) => event.section === 'paras' && event.method === 'CurrentHeadUpdated',
  )
  assert(client.api.events.paras.CurrentHeadUpdated.is(currentHeadUpdatedRoot.event))
  expect(currentHeadUpdatedRoot.event.data[0].toString()).toBe(paraId.toString())

  // 6. The para itself can set its own current head via a para origin
  const paraHeadRaw = new Uint8Array([0x07, 0x08, 0x09])
  const paraHead = u8aToHex(paraHeadRaw)
  const setHeadParaTx = client.api.tx.registrar.setCurrentHead(paraId, paraHead)
  await scheduleInlineCallWithOrigin(
    client,
    setHeadParaTx.method.toHex(),
    { ParachainsOrigin: { Parachain: paraId } },
    client.config.properties.schedulerBlockProvider,
  )
  await client.dev.newBlock()

  const headAfterPara = await client.api.query.paras.heads(paraId)
  expect(headAfterPara.toHex()).toBe(u8aToHex(compactAddLength(paraHeadRaw)))

  await checkSystemEvents(client, { section: 'paras', method: 'CurrentHeadUpdated' })
    .redact({ removeKeys: /Id/, redactKeys: /data/ })
    .toMatchSnapshot('para set current head event')

  const eventsAfterPara = await client.api.query.system.events()
  const [currentHeadUpdatedPara] = eventsAfterPara.filter(
    ({ event }) => event.section === 'paras' && event.method === 'CurrentHeadUpdated',
  )
  assert(client.api.events.paras.CurrentHeadUpdated.is(currentHeadUpdatedPara.event))
  expect(currentHeadUpdatedPara.event.data[0].toString()).toBe(paraId.toString())

  // 7. Assert that setting the current head for a non-existent para fails with NotRegistered
  const nonExistentParaId = paraId + 1
  const setHeadNotRegisteredEvents = await sendTransaction(
    client.api.tx.registrar.setCurrentHead(nonExistentParaId, newHead).signAsync(devAccounts.alice),
  )
  await client.dev.newBlock()
  await checkEvents(setHeadNotRegisteredEvents, 'system')
    .redact({ removeKeys: /Id/ })
    .toMatchSnapshot('set current head for non-existent para fails with NotRegistered')
}

export function registrarE2ETest<
  TCustom extends Record<string, unknown> | undefined,
  TInitStorages extends Record<string, Record<string, any>> | undefined,
>(chain: Chain<TCustom, TInitStorages>, testConfig: TestConfig): RootTestTree {
  let client!: Client<TCustom, TInitStorages>
  let restoreSnapshot: () => Promise<void>
  return {
    kind: 'describe',
    label: testConfig.testSuiteName,
    beforeAll: async () => {
      ;[client] = await createNetworks(chain)
      restoreSnapshot = captureSnapshot(client)
    },
    beforeEach: async () => {
      await restoreSnapshot()
      const blockNumber = (await client.api.rpc.chain.getHeader()).number.toNumber()
      await client.dev.setHead(blockNumber)
    },
    afterAll: async () => {
      await client.api.disconnect().catch(() => {})
      await client.teardown().catch(() => {})
    },
    children: [
      {
        kind: 'test',
        label: 'pallet registrar - reserve functions',
        testFn: async () => await paraReservingE2ETest(client),
      },
      {
        kind: 'test',
        label: 'pallet registrar - register functions',
        testFn: async () => await paraRegisteringE2ETest(client),
      },
      {
        kind: 'test',
        label: 'pallet registrar - deregister functions',
        testFn: async () => await paraDeregisteringE2ETest(client),
      },
      {
        kind: 'test',
        label: 'pallet registrar - root registration functions',
        testFn: async () => await parasRootRegistrationE2eTest(client),
      },
      {
        kind: 'test',
        label: 'pallet registrar - add_lock / remove_lock cycle',
        testFn: async () => await parasLockUnlockCycleE2ETest(client),
      },
      {
        kind: 'test',
        label: 'pallet registrar - swap functions',
        testFn: async () => await parasRegistrarSwapE2ETest(client),
      },
      {
        kind: 'test',
        label: 'pallet registrar - schedule code upgrade',
        testFn: async () => await parasScheduleCodeUpgradeE2ETest(client),
      },
      {
        kind: 'test',
        label: 'pallet registrar - set current head',
        testFn: async () => await parasSetCurrentHeadE2ETest(client),
      },
    ],
  }
}
