import { westend } from '@e2e-test/networks/chains'
import { registerTestTree, systemE2ETests, type TestConfig } from '@e2e-test/shared'

const testConfig: TestConfig = {
  testSuiteName: 'Westend System',
}

registerTestTree(systemE2ETests(westend, testConfig))

// These suites pair the relay with a parachain, which chopsticks 1.5.x could not do on
// Westend's paged DMP storage. Chopsticks 1.6.3 can (AcalaNetwork/chopsticks#1105, verified
// on a paired fork); restoring these suites is follow-up validation work.
// registerTestTree(systemE2ETestsViaRemoteScheduler(assetHubWestend, westend, testConfig))
