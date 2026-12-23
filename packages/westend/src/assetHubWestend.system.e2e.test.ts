import { assetHubWestend } from '@e2e-test/networks/chains'
import { registerTestTree, systemE2ETestsForParaWithScheduler, type TestConfig } from '@e2e-test/shared'

const testConfig: TestConfig = {
  testSuiteName: 'Westend AssetHub System',
}

// AH-Westend referenda cannot run today: `placeDecisionDeposit` declares proofSize
// 12,778,893 against a `normal.maxExtrinsic` cap of 7,340,032, so the pool rejects the
// deposit with ExhaustsResources and no referendum reaches deciding.
// Reported upstream: https://github.com/paritytech/polkadot-sdk/issues/13900
// registerTestTree(governanceChainSelfUpgradeViaRootReferendumSuite(assetHubWestend, testConfig))

// These suites pair the relay with a parachain, which chopsticks 1.5.x could not do on
// Westend's paged DMP storage. Chopsticks 1.6.3 can (AcalaNetwork/chopsticks#1105, verified
// on a paired fork); restoring these suites is follow-up validation work.
// registerTestTree(systemE2ETestsViaRemoteScheduler(westend, assetHubWestend, testConfig))

registerTestTree(systemE2ETestsForParaWithScheduler(assetHubWestend, testConfig))
