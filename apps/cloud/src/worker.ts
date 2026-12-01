import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Effect from 'effect/Effect'
import { HttpServerRequest } from 'effect/http/HttpServerRequest'
import * as HttpServerResponse from 'effect/http/HttpServerResponse'
import ContinuumTenantDO from './tenant-do'

export default class ContinuumCloud extends Cloudflare.Worker<ContinuumCloud>()(
  'ContinuumCloud',
  { main: import.meta.url },
  Effect.gen(function* () {
    const tenants = yield* ContinuumTenantDO

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest
        const path = new URL(request.originalUrl).pathname

        if (request.method === 'GET' && path === '/health') {
          return HttpServerResponse.jsonUnsafe({ ok: true })
        }

        if (request.method === 'GET' && path === '/health/do') {
          const health = yield* tenants.getByName('healthcheck').health()
          return HttpServerResponse.jsonUnsafe(health)
        }

        return HttpServerResponse.jsonUnsafe(
          { ok: false, error: 'not_found' },
          { status: 404 },
        )
      }),
    }
  }),
) {}
