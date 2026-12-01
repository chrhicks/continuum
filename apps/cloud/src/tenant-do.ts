import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Effect from 'effect/Effect'
import { createDurableObjectSqliteDriver } from './do-sqlite-driver'
import { applyMigrations, queryOne } from '@continuum/core/cloud'
import { applyCloudMigrations } from './cloud-migrations'

export default class ContinuumTenantDO extends Cloudflare.DurableObject<ContinuumTenantDO>()(
  'ContinuumTenantDO',
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState

    return Effect.gen(function* () {
      const driver = createDurableObjectSqliteDriver(state.raw.storage)

      yield* Effect.sync(() => applyMigrations(driver))
      yield* Effect.sync(() => applyCloudMigrations(driver))

      return {
        health: () =>
          Effect.gen(function* () {
            const core = yield* Effect.sync(() =>
              queryOne<{ version: number | null }>(
                driver,
                'SELECT MAX(version) AS version FROM schema_migrations'
              )
            )

            const cloud = yield* Effect.sync(() =>
              queryOne<{ version: number | null }>(
                driver,
                'SELECT MAX(version) AS version FROM cloud_migrations'
              )
            )

            return {
              ok: true,
              coreSchemaVersion: core?.version ?? 0,
              cloudSchemaVersion: cloud?.version ?? 0
            }
          }),
      }
    })
  }),
) {}
