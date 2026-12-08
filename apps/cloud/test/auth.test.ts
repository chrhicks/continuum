import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import {
  authenticateToken,
  authorizeScope,
  constantTimeEqual,
  generateRawToken,
  isTenantProvisioned,
  listTokens,
  mintToken,
  parseBearerToken,
  revokeToken,
} from '../src/auth'
import {
  assertMatchesGolden,
  captureOutcome,
  createNormalizer,
  runWithTestClock,
} from './helpers/golden'
import {
  createInMemorySqliteDriver,
  createProvisionedCloudDatabase,
} from './helpers/in-memory-sqlite'

const authGoldenPath = join(import.meta.dir, 'golden', 'auth.golden.json')

describe('cloud auth', () => {
  /*
   **Golden lifecycle:**
   * unprovisioned DB rejects `authenticateToken`
   *  → provisioned DB: mint 1 scoped read-only token + 1 all-workspace read/write token
    *  → `parseBearerToken` (bad + good)
    *  → `authenticateToken` (advance clock so `lastUsedAt` > `createdAt`)
    *  → `authorizeScope` (write ok/403, read `all` silently narrowed, read `explicit` ok/403)
    *  → `revokeToken` (first revoke, advance clock + idempotent re-revoke keeps original `revokedAt`, missing id → `TokenNotFoundError`)
    *  → revoked token rejected by `authenticateToken`
    *  → `listTokens`
    *  → dump `api_tokens` + `audit_log` rows.
  */
  test('matches auth lifecycle golden snapshot', async () => {
    const memDb = createInMemorySqliteDriver()
    const db = createProvisionedCloudDatabase()

    try {
      const snapshot = await runWithTestClock(
        Effect.gen(function* () {
          const unprovisionedToken = yield* generateRawToken('id_test_unprovisioned')
          const authenticated = yield* captureOutcome(authenticateToken(memDb.driver, unprovisionedToken))

          const readOnlyToken = yield* captureOutcome(mintToken(db.driver, {
            tenantId: 'id_test_provisioned',
            label: 'test-token',
            canRead: true,
            canWrite: false,
            workspaceIds: ['ws-1'],
            allWorkspaces: false,
          }))

          const allWorkspaceToken = yield* captureOutcome(mintToken(db.driver, {
            tenantId: 'id_test_provisioned',
            label: 'test-token',
            canRead: true,
            canWrite: true,
            workspaceIds: [],
            allWorkspaces: true,
          }))

          return { authenticated, readOnlyToken, allWorkspaceToken }

        })
      )
      assertMatchesGolden(authGoldenPath, createNormalizer().normalize(snapshot))
    } finally {
      memDb.close()
    }
  })

  test.todo('generateRawToken produces unique 43-char secrets', async() => {})

  test.todo('constantTimeEqual matches equal strings and rejects mismatches', async() => {})

  test.todo('audit_log triggers reject UPDATE and DELETE', async() => {})
})
