import { assetHubPolkadot } from '@e2e-test/networks/chains'
import { type MultiAssetBountiesTestConfig, multiAssetBountiesE2ETests, registerTestTree } from '@e2e-test/shared'

/** 1 DOT. `DOLLARS` in `system-parachains/constants/src/polkadot.rs`. */
const DOT = 10_000_000_000n

const testConfig: MultiAssetBountiesTestConfig = {
  testSuiteName: 'Polkadot Asset Hub Multi-Asset Bounties',
  primaryAsset: { symbol: 'DOT', pallet: 'balances' },
  // USDT, priced by a live `AssetRate` entry and held by the treasury.
  secondaryAsset: { symbol: 'USDT', pallet: 'assets', id: assetHubPolkadot.custom.usdtIndex },
  // DED: a live local asset the treasury holds, with no `AssetRate` entry for its local location.
  unratedAsset: { symbol: 'DED', pallet: 'assets', id: 30 },
  // `Spender` in `asset-hub-polkadot/src/governance/origins.rs`.
  smallTipperLimit: 250n * DOT,
  // `CuratorDepositMultiplier`, `CuratorDepositMin` and `CuratorDepositMax` in
  // `asset-hub-polkadot/src/treasury.rs`.
  curatorDeposit: { multiplier: 500_000n, min: 10n * DOT, max: 200n * DOT },
  // polkadot-sdk #13258 fixed the refund of a closed parent to net of its paid-out children;
  // the fix went live with runtimes 2.7.0 (stable2611).
  parentRefundNetOfChildren: true,
}

registerTestTree(multiAssetBountiesE2ETests(assetHubPolkadot, testConfig))
