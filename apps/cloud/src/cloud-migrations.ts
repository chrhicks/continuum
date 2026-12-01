import { ContinuumError, queryOne, type SqliteDriver } from '@continuum/core/cloud'

const migrations = [
  {
    version: 1,
    name: 'canonical cloud tables',
    sql: `
      CREATE TABLE api_tokens (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL CHECK(length(trim(label)) > 0),
        token_hash TEXT NOT NULL UNIQUE,
        can_read INTEGER NOT NULL CHECK(can_read IN(0, 1)),
        can_write INTEGER NOT NULL CHECK(can_write IN(0, 1)),
        all_workspaces INTEGER NOT NULL CHECK(all_workspaces IN(0, 1)),
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        last_used_at TEXT
      );

      CREATE TABLE api_token_workspaces (
        token_id TEXT NOT NULL REFERENCES api_tokens(id),
        workspace_id TEXT NOT NULL CHECK(length(trim(workspace_id)) > 0),
        PRIMARY KEY(token_id, workspace_id)
      );

      CREATE TABLE idempotency_keys (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        key TEXT NOT NULL CHECK(length(trim(key)) > 0),
        request_hash TEXT NOT NULL,
        record_id TEXT NOT NULL REFERENCES memory_records(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY(workspace_id, key)
      );

      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_id TEXT REFERENCES api_tokens(id),
        actor_kind TEXT NOT NULL CHECK(actor_kind IN('token', 'admin', 'anonymous')),
        operation TEXT NOT NULL,
        workspace_id TEXT,
        status INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX audit_log_created_idx
        ON audit_log(created_at DESC, id DESC);

      CREATE TRIGGER audit_log_no_update
        BEFORE UPDATE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'audit log is immutable');
        END;

      CREATE TRIGGER audit_log_no_delete
        BEFORE DELETE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'audit log is immutable');
        END;
    `
  }
]

export const latestCloudSchemaVersion = migrations.at(-1)?.version ?? 0

export const createCloudMigrationsTableSql = `
  CREATE TABLE IF NOT EXISTS cloud_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )
`

export function applyCloudMigrations(driver: SqliteDriver): void {
  let activeMigration: (typeof migrations)[number] | undefined

  try {
    driver.transaction(() => {
      driver.exec(createCloudMigrationsTableSql)

      const currentVersion = readSchemaVersion(driver)

      if (currentVersion > latestCloudSchemaVersion) {
        throw new ContinuumError({
          code: 'DATABASE_ERROR',
          operation: 'migrate cloud database',
          message: `Database cloud schema version ${currentVersion} is newer than supported version ${latestCloudSchemaVersion}.`,
        })
      }

      for (const migration of migrations) {
        if (migration.version <= currentVersion) continue
        activeMigration = migration
        driver.exec(migration.sql)
        driver.query(`
          INSERT INTO cloud_migrations
            (version, name, applied_at)
          VALUES (?, ?, ?)
        `, [
          migration.version,
          migration.name,
          new Date().toISOString()
        ])
      }
    }, 'write')
  } catch (cause) {
    if (cause instanceof ContinuumError) throw cause

    throw new ContinuumError({
      code: 'DATABASE_ERROR',
      operation: 'migrate cloud database',
      message: activeMigration
        ? `Failed to apply cloud migration ${activeMigration.version}: ${activeMigration.name}.`
        : 'Failed to begin database cloud migrations.',
      cause,
    })
  }
}

function readSchemaVersion(driver: SqliteDriver): number {
  const row = queryOne<{ version: number | null}>(
    driver,
    'SELECT MAX(version) AS version FROM cloud_migrations'
  )
  return row?.version ?? 0
}
