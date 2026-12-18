import { coretimeKusama, kusama } from '@e2e-test/networks/chains'
import { baseBrokerE2ETests, registerTestTree } from '@e2e-test/shared'

registerTestTree(
  baseBrokerE2ETests(kusama, coretimeKusama, { testSuiteName: 'Kusama Coretime Broker' }, { interlace: 'enabled' }),
)
