import { coretimePolkadot, polkadot } from '@e2e-test/networks/chains'
import { baseBrokerE2ETests, registerTestTree } from '@e2e-test/shared'

registerTestTree(
  baseBrokerE2ETests(
    polkadot,
    coretimePolkadot,
    { testSuiteName: 'Polkadot Coretime Broker' },
    { interlace: 'filtered' },
  ),
)
