import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Alchemy from 'alchemy'
import * as Effect from 'effect/Effect'
import ContinuumCloud from './src/worker'

export default Alchemy.Stack(
  'ContinuumCloud',
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const worker = yield* ContinuumCloud
    return { url: worker.url }
  }),
)
