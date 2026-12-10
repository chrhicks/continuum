import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import {
  appendAuditLog,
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
  test('matches auth lifecycle golden snapshot', async () => {
    const memDb = createInMemorySqliteDriver()
    const db = createProvisionedCloudDatabase()

    try {
      const snapshot = await runWithTestClock(
        Effect.gen(function* () {
          const unprovisionedCheck = yield* isTenantProvisioned(memDb.driver)
          const provisionedCheck = yield* isTenantProvisioned(db.driver)

          const unprovisionedToken = yield* generateRawToken('id_test_unprovisioned')
          const authenticated = yield* captureOutcome(
            authenticateToken(memDb.driver, unprovisionedToken),
          )

          const readOnlyToken = yield* captureOutcome(
            mintToken(db.driver, {
              tenantId: 'id_test_provisioned',
              label: 'test-token',
              canRead: true,
              canWrite: false,
              workspaceIds: ['ws-1'],
              allWorkspaces: false,
            }),
          )

          yield* TestClock.adjust('1 minutes')

          const allWorkspaceToken = yield* captureOutcome(
            mintToken(db.driver, {
              tenantId: 'id_test_provisioned',
              label: 'test-token',
              canRead: true,
              canWrite: true,
              workspaceIds: [],
              allWorkspaces: true,
            }),
          )

          yield* TestClock.adjust('1 minutes')

          const scopedWriteToken = yield* captureOutcome(
            mintToken(db.driver, {
              tenantId: 'id_test_provisioned',
              label: 'scoped-write-token',
              canRead: false,
              canWrite: true,
              workspaceIds: ['ws-1'],
              allWorkspaces: false,
            }),
          )

          yield* TestClock.adjust('1 minutes')

          const malformedTokenReadWrite = yield* captureOutcome(
            mintToken(db.driver, {
              tenantId: 'id_test_provisioned',
              label: 'test-token',
              canRead: false,
              canWrite: false,
              workspaceIds: ['ws-1'],
              allWorkspaces: false,
            }),
          )

          yield* TestClock.adjust('1 minutes')

          const malformedTokenRead = yield* captureOutcome(
            mintToken(db.driver, {
              tenantId: 'id_test_provisioned',
              label: 'test-token',
              canRead: true,
              canWrite: false,
              workspaceIds: ['ws-1 a', '', ' '],
              allWorkspaces: false,
            }),
          )

          yield* TestClock.adjust('1 minutes')

          const malformedTokenAllWorkspace = yield* captureOutcome(
            mintToken(db.driver, {
              tenantId: 'id_test_provisioned',
              label: 'test-token',
              canRead: true,
              canWrite: true,
              workspaceIds: ['ws-1-no'],
              allWorkspaces: true,
            }),
          )

          yield* TestClock.adjust('1 minutes')

          const malformedTokenWorkspaceEmpty = yield* captureOutcome(
            mintToken(db.driver, {
              tenantId: 'id_test_provisioned',
              label: 'test-token',
              canRead: true,
              canWrite: true,
              workspaceIds: [],
              allWorkspaces: false,
            }),
          )

          yield* TestClock.adjust('1 minutes')

          const noHeaderToken = yield* captureOutcome(parseBearerToken(undefined))
          const malformedBearerToken = yield* captureOutcome(
            parseBearerToken('Bearer ctm_x4.id_test_provisioned.secret1234567890'),
          )

          if (!readOnlyToken.ok || !allWorkspaceToken.ok || !scopedWriteToken.ok) {
            throw new Error('Expected minted tokens to succeed')
          }

          const parsedReadOnlyToken = yield* captureOutcome(
            parseBearerToken(`Bearer ${readOnlyToken.value.token}`),
          )
          const authenticatedReadOnlyToken = yield* captureOutcome(
            authenticateToken(db.driver, readOnlyToken.value.token),
          )
          yield* TestClock.adjust('30 minutes')

          const authorizedReadAllNarrowed = yield* captureOutcome(
            authorizeScope(readOnlyToken.value.record, {
              operation: 'memory.search',
              action: 'read',
              target: { kind: 'all' },
            }),
          )
          const authorizedReadExplicitOk = yield* captureOutcome(
            authorizeScope(readOnlyToken.value.record, {
              operation: 'memory.search',
              action: 'read',
              target: { kind: 'explicit', workspaceIds: ['ws-1'] },
            }),
          )
          const authorizedReadExplicitForbidden = yield* captureOutcome(
            authorizeScope(readOnlyToken.value.record, {
              operation: 'memory.search',
              action: 'read',
              target: { kind: 'explicit', workspaceIds: ['ws-1', 'ws-2'] },
            }),
          )
          const authorizedReadExplicitEmpty = yield* captureOutcome(
            authorizeScope(readOnlyToken.value.record, {
              operation: 'memory.search',
              action: 'read',
              target: { kind: 'explicit', workspaceIds: [] },
            }),
          )
          const authorizedWriteReadOnlyForbidden = yield* captureOutcome(
            authorizeScope(readOnlyToken.value.record, {
              operation: 'memory.record',
              action: 'write',
              workspaceId: 'ws-1',
            }),
          )

          const parsedAllWorkspaceToken = yield* captureOutcome(
            parseBearerToken(`Bearer ${allWorkspaceToken.value.token}`),
          )
          const authenticatedAllWorkspaceToken = yield* captureOutcome(
            authenticateToken(db.driver, allWorkspaceToken.value.token),
          )
          yield* TestClock.adjust('30 minutes')

          const authorizedAllWorkspaceReadAll = yield* captureOutcome(
            authorizeScope(allWorkspaceToken.value.record, {
              operation: 'memory.search',
              action: 'read',
              target: { kind: 'all' },
            }),
          )
          const authorizedAllWorkspaceReadExplicit = yield* captureOutcome(
            authorizeScope(allWorkspaceToken.value.record, {
              operation: 'memory.search',
              action: 'read',
              target: { kind: 'explicit', workspaceIds: ['ws-1', 'ws-2'] },
            }),
          )
          const authorizedAllWorkspaceWriteOk = yield* captureOutcome(
            authorizeScope(allWorkspaceToken.value.record, {
              operation: 'memory.record',
              action: 'write',
              workspaceId: 'ws-2',
            }),
          )
          const authorizedWriteBlankWorkspace = yield* captureOutcome(
            authorizeScope(allWorkspaceToken.value.record, {
              operation: 'memory.record',
              action: 'write',
              workspaceId: '   ',
            }),
          )

          const authorizedScopedWriteOk = yield* captureOutcome(
            authorizeScope(scopedWriteToken.value.record, {
              operation: 'memory.record',
              action: 'write',
              workspaceId: 'ws-1',
            }),
          )
          const authorizedScopedWriteForbidden = yield* captureOutcome(
            authorizeScope(scopedWriteToken.value.record, {
              operation: 'memory.record',
              action: 'write',
              workspaceId: 'ws-2',
            }),
          )
          const authorizedScopedWriteReadForbidden = yield* captureOutcome(
            authorizeScope(scopedWriteToken.value.record, {
              operation: 'memory.search',
              action: 'read',
              target: { kind: 'all' },
            }),
          )

          const noTenantToken = yield* captureOutcome(
            authenticateToken(db.driver, 'ctm_v1.id_test_unprovisioned.secret1234567890'),
          )
          const noHashToken = yield* captureOutcome(
            authenticateToken(db.driver, 'ctm_v1.id_test_provisioned.secret1234567890'),
          )

          yield* TestClock.adjust('30 minutes')

          const firstRevoke = yield* captureOutcome(
            revokeToken(db.driver, readOnlyToken.value.record.id),
          )

          yield* TestClock.adjust('5 minutes')

          const idempotentRevoke = yield* captureOutcome(
            revokeToken(db.driver, readOnlyToken.value.record.id),
          )
          const missingRevoke = yield* captureOutcome(
            revokeToken(db.driver, '00000000-0000-0000-0000-000000000000'),
          )
          const revokedTokenAuth = yield* captureOutcome(
            authenticateToken(db.driver, readOnlyToken.value.token),
          )

          const listedTokens = yield* captureOutcome(listTokens(db.driver))

          const apiTokensTable = db.driver.query(
            `SELECT id, label, token_hash, can_read, can_write, all_workspaces, created_at, revoked_at, last_used_at
             FROM api_tokens
             ORDER BY created_at ASC, id ASC`,
          )
          const auditLogTable = db.driver.query(
            `SELECT id, token_id, actor_kind, operation, workspace_id, status, created_at
             FROM audit_log
             ORDER BY id ASC`,
          )

          return {
            unprovisionedCheck,
            provisionedCheck,
            authenticated,
            readOnlyToken,
            allWorkspaceToken,
            scopedWriteToken,
            malformedTokenReadWrite,
            malformedTokenRead,
            malformedTokenAllWorkspace,
            malformedTokenWorkspaceEmpty,
            noHeaderToken,
            malformedBearerToken,
            parsedReadOnlyToken,
            authenticatedReadOnlyToken,
            authorizedReadAllNarrowed,
            authorizedReadExplicitOk,
            authorizedReadExplicitForbidden,
            authorizedReadExplicitEmpty,
            authorizedWriteReadOnlyForbidden,
            parsedAllWorkspaceToken,
            authenticatedAllWorkspaceToken,
            authorizedAllWorkspaceReadAll,
            authorizedAllWorkspaceReadExplicit,
            authorizedAllWorkspaceWriteOk,
            authorizedWriteBlankWorkspace,
            authorizedScopedWriteOk,
            authorizedScopedWriteForbidden,
            authorizedScopedWriteReadForbidden,
            noTenantToken,
            noHashToken,
            firstRevoke,
            idempotentRevoke,
            missingRevoke,
            revokedTokenAuth,
            listedTokens,
            apiTokensTable,
            auditLogTable,
          }
        }),
      )
      assertMatchesGolden(authGoldenPath, createNormalizer().normalize(snapshot))
    } finally {
      memDb.close()
      db.close()
    }
  })

  test('generateRawToken produces unique 43-char secrets', async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const first = yield* generateRawToken('tenant-a')
        const second = yield* generateRawToken('tenant-a')
        const invalid = yield* captureOutcome(generateRawToken('INVALID TENANT'))
        return { first, second, invalid }
      }),
    )

    const tokenPattern = /^ctm_v1\.tenant-a\.[A-Za-z0-9_-]{43}$/
    expect(result.first).toMatch(tokenPattern)
    expect(result.second).toMatch(tokenPattern)
    expect(result.first).not.toBe(result.second)
    expect(result.invalid).toEqual({
      ok: false,
      error: {
        _tag: 'InvalidAuthInputError',
        field: 'tenantId',
        reason: 'Invalid tenant id',
      },
    })
  })

  test('constantTimeEqual matches equal strings and rejects mismatches', async () => {
    const results = await Effect.runPromise(
      Effect.all({
        same: constantTimeEqual('secret-value-1', 'secret-value-1'),
        empty: constantTimeEqual('', ''),
        sameLengthDiff: constantTimeEqual('secret-value-1', 'secret-value-2'),
        diffLength: constantTimeEqual('secret-value-1', 'secret-value-10'),
        emptyVsNonEmpty: constantTimeEqual('', 'a'),
      }),
    )

    expect(results).toEqual({
      same: true,
      empty: true,
      sameLengthDiff: false,
      diffLength: false,
      emptyVsNonEmpty: false,
    })
  })

  test('audit_log triggers reject UPDATE and DELETE', async () => {
    const db = createProvisionedCloudDatabase()

    try {
      await runWithTestClock(
        appendAuditLog(db.driver, {
          tokenId: null,
          actorKind: 'anonymous',
          operation: 'auth.check',
          workspaceId: null,
          status: 401,
        }),
      )

      expect(() => {
        db.driver.query('UPDATE audit_log SET status = 200 WHERE id = 1')
      }).toThrow('audit log is immutable')

      expect(() => {
        db.driver.query('DELETE FROM audit_log WHERE id = 1')
      }).toThrow('audit log is immutable')

      const rows = db.driver.query<{ id: number; status: number }>(
        'SELECT id, status FROM audit_log',
      )
      expect(rows).toEqual([{ id: 1, status: 401 }])
    } finally {
      db.close()
    }
  })
})
