import type { Client } from '@e2e-test/networks'
import { defaultAccounts, defaultAccountsSr25519 } from '@e2e-test/networks'
import { acala, assetHubPolkadot, hydration } from '@e2e-test/networks/chains'
import { setupNetworks } from '@e2e-test/shared'
import { query, tx } from '@e2e-test/shared/api'
import { runXcmPalletHorizontal, runXtokenstHorizontal } from '@e2e-test/shared/xcm'

import { beforeAll, describe } from 'vitest'

describe('acala & hydration', () => {
  let acalaClient: Client
  let hydrationClient: Client
  let assetHubPolkadotClient: Client

  beforeAll(async () => {
    ;[acalaClient, hydrationClient, assetHubPolkadotClient] = await setupNetworks(acala, hydration, assetHubPolkadot)
  })

  // Skipped: Hydration runtime 455 fails `BuyExecution` for incoming DOT with `AssetNotFound` on a
  // fork and traps the transferred DOT. The live chain deposits DOT normally, so the fee logic
  // appears to need data that a quiet fork does not have.
  runXtokenstHorizontal(
    'acala transfer DOT to hydration',
    async () => {
      return {
        fromChain: acalaClient,
        toChain: hydrationClient,
        routeChain: assetHubPolkadotClient,
        toAccount: defaultAccountsSr25519.bob,
        fromBalance: query.tokens(acala.custom.dot),
        toBalance: query.tokens(hydration.custom.relayToken),
        tx: tx.xtokens.transfer(acala.custom.dot, 1e12, tx.xtokens.parachainV3(hydration.paraId!)),
      }
    },
    { skip: true },
  )

  // Hydration governance paused every `XTokens` call, so DOT leaves Hydration through `PolkadotXcm`.
  runXcmPalletHorizontal('hydration transfer DOT to acala', async () => {
    return {
      fromChain: hydrationClient,
      toChain: acalaClient,
      routeChain: assetHubPolkadotClient,
      fromAccount: defaultAccountsSr25519.alice,
      toAccount: defaultAccounts.bob,
      fromBalance: query.tokens(hydration.custom.relayToken),
      toBalance: query.tokens(acala.custom.dot),
      tx: tx.xcmPallet.transferAssetsUsingType(
        tx.xcmPallet.parachainV4(1, acala.paraId!),
        [{ id: { parents: 1, interior: 'Here' }, fun: { Fungible: 1e12 } }],
        { RemoteReserve: { V4: { parents: 1, interior: { X1: [{ Parachain: assetHubPolkadot.paraId }] } } } } as any,
        { parents: 1, interior: 'Here' },
        { RemoteReserve: { V4: { parents: 1, interior: { X1: [{ Parachain: assetHubPolkadot.paraId }] } } } } as any,
      ),
    }
  })
})
