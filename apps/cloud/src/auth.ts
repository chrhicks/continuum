import { queryOne, type SqliteDriver } from '@continuum/core/cloud'
import { Array, Clock, Effect, Schema } from 'effect'

export interface AuditLogEntry {
  tokenId: string | null
  actorKind: 'token' | 'admin' | 'anonymous'
  operation: string
  workspaceId: string | null
  status: number
}

export interface MintTokenInput {
  tenantId: string
  label: string
  canRead: boolean
  canWrite: boolean
  allWorkspaces: boolean
  workspaceIds: string[]
}

export interface DbApiToken {
  id: string
  label: string
  can_read: number
  can_write: number
  all_workspaces: number
  created_at: string
  revoked_at: string | null
  last_used_at: string | null
}

export interface ApiToken {
  id: string
  label: string
  canRead: boolean
  canWrite: boolean
  allWorkspaces: boolean
  workspaceIds: string[]
  createdAt: string
  revokedAt: string | null
  lastUsedAt: string | null
}

export class UnauthenticatedError extends Schema.TaggedError<UnauthenticatedError>()('UnauthenticatedError', {
  reason: Schema.Literals(['missing_header', 'malformed_token', 'invalid_token'])
}) { }
export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()('ForbiddenError', {
  operation: Schema.String,
  reason: Schema.String
}) { }
export class InvalidAuthInputError extends Schema.TaggedError<InvalidAuthInputError>()('InvalidAuthInputError', {
  field: Schema.String,
  reason: Schema.String
}) { }
export class TokenNotFoundError extends Schema.TaggedError<TokenNotFoundError>()('TokenNotFoundError', {
  tokenId: Schema.String
}) { }

export function isValidTenantId(tenantId: string) {
  return /^[a-z0-9][a-z0-9_-]{0,62}$/.test(tenantId)
}

export function isValidSecret(secret: string) {
  return /^[A-Za-z0-9_-]{43}$/.test(secret)
}

export const parseBearerToken = Effect.fn('CloudAuth.parseBearerToken')(function* (header: string | undefined) {
  const trimmed = header?.trim()
  if (!trimmed)
    return yield* new UnauthenticatedError({ reason: 'missing_header' })

  const [scheme, rawToken, ...extra] = trimmed.split(/\s+/)

  if (!scheme ||!rawToken || extra.length > 0 || scheme.toLowerCase() !== 'bearer')
    return yield* new UnauthenticatedError({ reason: 'malformed_token' })

  const [prefix, tenantId, secret, ...other]  = rawToken.split('.')

  if (other.length > 0
    || prefix !== 'ctm_v1'
    || !tenantId
    || !isValidTenantId(tenantId)
    || !secret
    || !isValidSecret(secret)
  )
    return yield* new UnauthenticatedError({ reason: 'malformed_token' })

  return {
    tenantId,
    rawToken
  }
})

export const sha256Bytes = Effect.fn('CloudAuth.sha256Bytes')(function* (value: string) {
  const digest = yield* Effect.promise(() => crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))

  return new Uint8Array(digest)
})

export const constantTimeEqual = Effect.fn('CloudAuth.constantTimeEqual')(function* (a: string, b: string) {
  let diff = 0
  const f = yield* sha256Bytes(a)
  const s = yield* sha256Bytes(b)

  for (let i = 0; i < 32; i++) {
    diff |= (f[i] ?? 0) ^ (s[i] ?? 0)
  }

  return diff === 0
})

export const sha256Hex = Effect.fn('CloudAuth.sha256Hex')(function * (value: string) {
  let hex: string = ''
  const bytes = yield* sha256Bytes(value)
  for (let i = 0; i < 32; i++) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
})

export const generateRawToken = Effect.fn('CloudAuth.generateRawToken')(function* (tenantId: string) {
  if (!isValidTenantId(tenantId))
    return yield* new InvalidAuthInputError({ field: 'tenantId', reason: 'Invalid tenant id' })

  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const secret = (btoa(String.fromCharCode(...bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')

  return `ctm_v1.${tenantId}.${secret}`
})

export const isTenantProvisioned = Effect.fn('CloudAuth.isTenantProvisioned')(function* (driver: SqliteDriver) {
  const res = yield* Effect.sync(() =>
    queryOne<{ count: number | null }>(driver, `SELECT COUNT(*) as count FROM sqlite_master WHERE type = 'table' AND name = 'api_tokens'`)
  )

  return res?.count === 1
})

function insertAuditLog(driver: SqliteDriver, entry: AuditLogEntry, nowIso: string) {
  const sql = `
    INSERT INTO audit_log (token_id, actor_kind, operation, workspace_id, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    `
    driver.query(
      sql,
      [
        entry.tokenId,
        entry.actorKind,
        entry.operation,
        entry.workspaceId,
        entry.status,
        nowIso
      ]
    )
}

export const appendAuditLog = Effect.fn('CloudAuth.appendAuditLog')(function* (
  driver: SqliteDriver,
  entry: AuditLogEntry
) {
  const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString()
  return yield* Effect.sync(() => insertAuditLog(driver, entry, nowIso))
})

function fetchWorkspaceIds(driver: SqliteDriver, tokenId: string): string[] {
  const results = driver.query<{ workspace_id: string }>(`
    SELECT workspace_id
    FROM api_token_workspaces
    WHERE token_id = ?
    ORDER BY workspace_id ASC
    `,
    [
      tokenId
    ])
  return results.map(w => w.workspace_id)
}

function fetchApiToken(driver: SqliteDriver, tokenId: string): ApiToken | null {
  const dbRecord = queryOne<DbApiToken>(driver,
    `
      SELECT
        id, label, can_read, can_write, all_workspaces, created_at, revoked_at, last_used_at
      FROM api_tokens
      WHERE id = ?
    `,
    [
      tokenId
    ]
  )

  if (!dbRecord)
    return null

  const workspaceIds = fetchWorkspaceIds(driver, tokenId)

  return toApiToken(dbRecord, workspaceIds)
}

export const mintToken = Effect.fn('CloudAuth.mintToken')(function* (driver: SqliteDriver, input: MintTokenInput) {
  if (!isValidTenantId(input.tenantId))
    return yield* new InvalidAuthInputError({ field: 'tenantId', reason: 'invalid tenant id' })

  const trimmedLabel = input.label.trim()
  if (trimmedLabel.length === 0)
    return yield* new InvalidAuthInputError({ field: 'label', reason: 'label must be defined and non-empty' })

  if (!(input.canRead || input.canWrite))
    return yield* new InvalidAuthInputError({ field: 'read_write', reason: 'user must be able to read OR write (or both)' })

  const cleanedWorkspaceIds = input.workspaceIds.map(w => w.trim())

  if (cleanedWorkspaceIds.some(id => id.length === 0))
    return yield* new InvalidAuthInputError({ field: 'workspace_ids', reason: 'all workspace ids must be valid and non-empty' })

  const workspaceIds = Array.fromIterable(new Set(cleanedWorkspaceIds).values())

  if (input.allWorkspaces && workspaceIds.length > 0)
    return yield* new InvalidAuthInputError({ field: 'all_workspaces', reason: 'workspaceIds must be empty if all_workspaces is enabled' })

  if (!input.allWorkspaces && workspaceIds.length === 0)
    return yield* new InvalidAuthInputError({ field: 'all_workspaces', reason: 'workspaceIds must be non-empty if all_workspaces is disabled' })

  const tokenId = crypto.randomUUID()
  const rawToken = yield* generateRawToken(input.tenantId)
  const tokenHash = yield* sha256Hex(rawToken)
  const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString()

  return yield* Effect.sync(() =>
    driver.transaction(() => {
      driver.query(`
        INSERT INTO api_tokens(id, label, token_hash, can_read, can_write, all_workspaces, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)
        `,
        [
          tokenId,
          trimmedLabel,
          tokenHash,
          input.canRead ? 1 : 0,
          input.canWrite ? 1 : 0,
          input.allWorkspaces ? 1 : 0,
          nowIso
        ])


      for (const workspaceId of workspaceIds) {
        driver.query(`
          INSERT INTO api_token_workspaces(token_id, workspace_id)
          VALUES(?, ?)
          `,
          [
            tokenId,
            workspaceId
          ])
      }

      const entry: AuditLogEntry = {
        tokenId,
        actorKind: 'admin',
        operation: 'token.mint',
        workspaceId: null,
        status: 201
      }
      insertAuditLog(driver, entry, nowIso)

      const record: ApiToken = {
        id: tokenId,
        label: trimmedLabel,
        canRead: input.canRead,
        canWrite: input.canWrite,
        allWorkspaces: input.allWorkspaces,
        workspaceIds,
        createdAt: nowIso,
        revokedAt: null,
        lastUsedAt: null
      }

      return { token: rawToken, record }
    }, 'write')
  )
})

export const revokeToken = Effect.fn('CloudAuth.revokeToken')(function* (driver: SqliteDriver, tokenId: string) {
  const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString()

  const token = yield* Effect.sync(() =>
    driver.transaction(() => {
      const apiToken = fetchApiToken(driver, tokenId)

      if (!apiToken)
        return null

      if (apiToken.revokedAt !== null)
        return apiToken

      driver.query(`
        UPDATE api_tokens
        SET revoked_at = ?
        WHERE id = ?
          AND revoked_at IS NULL
        `,
        [
          nowIso,
          tokenId
        ])

      insertAuditLog(
        driver,
        {
          actorKind: 'admin',
          operation: 'token.revoke',
          tokenId,
          workspaceId: null,
          status: 200
        },
        nowIso
      )

      return {
        ...apiToken,
        revokedAt: nowIso
      }
    }, 'write'))

  if (!token)
    return yield* new TokenNotFoundError({ tokenId })

  return token
})

function toApiToken(dbToken: DbApiToken, workspaceIds: string[]): ApiToken {
  return {

    id: dbToken.id,
    label: dbToken.label,
    canRead: dbToken.can_read === 1,
    canWrite: dbToken.can_write === 1,
    allWorkspaces: dbToken.all_workspaces === 1,
    workspaceIds,
    createdAt: dbToken.created_at,
    revokedAt: dbToken.revoked_at,
    lastUsedAt: dbToken.last_used_at
  }
}

export const listTokens = Effect.fn('CloudAuth.listTokens')(function* (driver: SqliteDriver) {
  return yield* Effect.sync(() =>
    driver.transaction(() => {
      const dbTokens = driver.query<DbApiToken>(`
        SELECT
          id,
          label,
          can_read,
          can_write,
          all_workspaces,
          created_at,
          revoked_at,
          last_used_at
        FROM api_tokens
        ORDER BY created_at DESC, id DESC
        `)
      const workspaces = driver.query<{ token_id: string, workspace_id: string}>(`
        SELECT token_id, workspace_id
        FROM api_token_workspaces
        ORDER BY workspace_id ASC
        `)
      const groupedWorkspaces = Array.groupBy(workspaces, ws => ws.token_id)

      return dbTokens.map(t => {
        const workspaceIds = groupedWorkspaces[t.id]?.map(w => w.workspace_id) ?? []
        return toApiToken(t, workspaceIds)
      })
    }, 'read')
  )
})

export const authenticateToken = Effect.fn('CloudAuth.authenticateToken')(function* (driver: SqliteDriver, rawToken: string) {
  const isTenant = yield* isTenantProvisioned(driver)

  if (!isTenant)
    return yield* new UnauthenticatedError({ reason: 'invalid_token' })

  const hashedRawToken = yield* sha256Hex(rawToken)
  const nowIso = new Date(yield* Clock.currentTimeMillis).toISOString()

  const apiToken = yield* Effect.sync(() => driver.transaction(() => {
    const dbToken = queryOne<DbApiToken>(driver,
      `SELECT
        id,
        label,
        can_read,
        can_write,
        all_workspaces,
        created_at,
        revoked_at,
        last_used_at
      FROM api_tokens
      WHERE token_hash = ?`,
      [
        hashedRawToken
      ])

    if (!dbToken || dbToken.revoked_at !== null)
      return null

    driver.query(`
      UPDATE api_tokens
      SET last_used_at = ?
      WHERE id = ?
      `,
      [
        nowIso,
        dbToken.id
      ])

    const workspaceIds = fetchWorkspaceIds(driver, dbToken.id)

    return toApiToken(dbToken, workspaceIds)
  }, 'write'))

  if (apiToken === null) {
    return yield* new UnauthenticatedError({ reason: 'invalid_token' })
  }

  const final: ApiToken = {
    ...apiToken,
    lastUsedAt: nowIso
  }

  return final
})

interface ReadRequestScope {
  action: 'read'
  operation: string
  target: {
    kind: 'all'
  } | {
    kind: 'explicit',
    workspaceIds: readonly string[]
  }
}

interface WriteRequestScope {
  action: 'write'
  operation: string
  workspaceId: string
}

export type RequestScope = ReadRequestScope | WriteRequestScope

interface AllAuthorizedScope {
  kind: 'all'
}
interface WorkspaceAuthorizedScope {
  kind: 'workspaces'
  workspaceIds: readonly string[]
}
export type AuthorizedScope = AllAuthorizedScope | WorkspaceAuthorizedScope

export const authorizeScope = Effect.fn('CloudAuth.authorizeScope')(
  function* (token: ApiToken, request: RequestScope): Effect.fn.Return<AuthorizedScope, ForbiddenError | InvalidAuthInputError>
{
  if (request.action === 'write') {
    if (!token.canWrite)
      return yield* new ForbiddenError({ operation: request.operation, reason: 'invalid requested scope' })
    const workspaceId = request.workspaceId.trim()

    if (!workspaceId)
      return yield* new InvalidAuthInputError({ field: 'workspaceId', reason: 'workspace required' })

    if (!token.allWorkspaces && !token.workspaceIds.includes(workspaceId))
      return yield* new ForbiddenError({ operation: request.operation, reason: 'workspace not allowed' })

    return { kind: 'workspaces', workspaceIds: [workspaceId] }
  }

  if (request.action === 'read' && request.target.kind === 'all') {
    if (!token.canRead)
      return yield* new ForbiddenError({ operation: request.operation, reason: 'invalid requested scope' })

    if (token.allWorkspaces) {
      return { kind: 'all' }
    }

    return { kind: 'workspaces', workspaceIds: token.workspaceIds }
  }

  if (request.action === 'read' && request.target.kind === 'explicit') {
    if (!token.canRead)
      return yield* new ForbiddenError({ operation: request.operation, reason: 'invalid requested scope' })

    const trimmedIds = request.target.workspaceIds
      .map(w => w.trim())

    if (trimmedIds.length === 0 || trimmedIds.some(id => id.length === 0))
      return yield* new InvalidAuthInputError({ field: 'workspaceIds', reason: 'workspace ids required' })

    const workspaceIds = Array.fromIterable(new Set(trimmedIds).values())

    if (!token.allWorkspaces) {
      const tokenWorkspaceIds = new Set(token.workspaceIds)
      const someInvalidWorkspace = workspaceIds.some(ws => !tokenWorkspaceIds.has(ws))

      if (someInvalidWorkspace)
        return yield* new ForbiddenError({ operation: request.operation, reason: 'invalid requested scope' })
    }

    return { kind: 'workspaces', workspaceIds }
  }

  return yield* new ForbiddenError({ operation: request.operation, reason: 'invalid requested scope' })
})
