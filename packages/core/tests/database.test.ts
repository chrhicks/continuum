import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import {
  ContinuumError,
  createContinuum,
  createContinuumImporter,
  resolveContinuumDataPaths,
} from '@continuum/core'
import {
  enableWalJournalMode,
  openContinuumDatabase,
} from '../src/database/database'
import { latestSchemaVersion } from '../src/database/migrations'

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    if (process.platform !== 'win32') chmodSync(root, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

describe('central Continuum database', () => {
  test('resolves XDG and explicit data directories without eagerly creating them', () => {
    const root = temporaryRoot()
    const xdg = join(root, 'xdg')
    const configured = join(root, 'configured')

    expect(
      resolveContinuumDataPaths({
        environment: { XDG_DATA_HOME: xdg },
        homeDirectory: join(root, 'home'),
      }),
    ).toEqual({
      dataDirectory: join(xdg, 'continuum'),
      databasePath: join(xdg, 'continuum', 'continuum.db'),
    })
    expect(
      resolveContinuumDataPaths({
        environment: { CONTINUUM_DATA_DIR: configured },
      }),
    ).toEqual({
      dataDirectory: configured,
      databasePath: join(configured, 'continuum.db'),
    })
    expect(
      resolveContinuumDataPaths({
        environment: {},
        homeDirectory: join(root, 'home'),
      }),
    ).toEqual({
      dataDirectory: join(root, 'home', '.local', 'share', 'continuum'),
      databasePath: join(
        root,
        'home',
        '.local',
        'share',
        'continuum',
        'continuum.db',
      ),
    })

    const continuum = createContinuum({ dataDirectory: configured })
    expect(existsSync(configured)).toBe(false)
    continuum.close()
    expect(existsSync(configured)).toBe(false)
  })

  test('bounds WAL lock retries and immediately preserves other failures', () => {
    let invalidTimeoutAttempts = 0
    for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        enableWalJournalMode(
          {
            exec() {
              invalidTimeoutAttempts += 1
            },
          },
          timeout,
        ),
      ).toThrow('WAL journal mode timeout must be a positive finite number.')
    }
    expect(invalidTimeoutAttempts).toBe(0)

    const lockFailure = Object.assign(new Error('database remains locked'), {
      code: 'SQLITE_BUSY',
    })
    const configuredTimeouts: number[] = []
    const lockedDatabase = {
      exec(query: string) {
        const timeout = /^PRAGMA busy_timeout = (\d+)$/.exec(query)?.[1]
        if (timeout) configuredTimeouts.push(Number(timeout))
        if (query === 'PRAGMA journal_mode = WAL') throw lockFailure
      },
    }

    const startedAt = performance.now()
    let caught: unknown
    try {
      enableWalJournalMode(lockedDatabase, 30)
    } catch (cause) {
      caught = cause
    }
    const elapsedMs = performance.now() - startedAt

    expect(caught).toBe(lockFailure)
    expect(elapsedMs).toBeGreaterThanOrEqual(20)
    expect(elapsedMs).toBeLessThan(250)
    expect(configuredTimeouts.length).toBeGreaterThan(0)
    expect(
      configuredTimeouts.every((timeout) => timeout >= 1 && timeout <= 30),
    ).toBe(true)

    const nonLockFailure = new Error('invalid journal mode operation')
    let journalAttempts = 0
    caught = undefined
    try {
      enableWalJournalMode(
        {
          exec(query: string) {
            if (query === 'PRAGMA journal_mode = WAL') {
              journalAttempts += 1
              throw nonLockFailure
            }
          },
        },
        30,
      )
    } catch (cause) {
      caught = cause
    }
    expect(caught).toBe(nonLockFailure)
    expect(journalAttempts).toBe(1)

    const successfulQueries: string[] = []
    enableWalJournalMode(
      {
        exec(query: string) {
          successfulQueries.push(query)
        },
      },
      30,
    )
    expect(successfulQueries.at(-1)).toBe('PRAGMA busy_timeout = 5000')
  })

  test('keeps ordinary and importer facades terminal after close', () => {
    const root = temporaryRoot()
    const workspace = makeDirectory(root, 'terminal-workspace')
    const dataDirectory = join(root, 'terminal-data')
    const continuum = createContinuum({ dataDirectory })

    continuum.summary({ workspace })
    expect(hasSidecars(dataDirectory)).toBe(true)
    continuum.close()
    continuum.close()

    for (const operation of [
      () => continuum.resolveWorkspace(workspace),
      () => continuum.record({ workspace, content: 'Must not reopen.' }),
      () => continuum.search({ workspace }),
      () => continuum.get({ workspace, ids: ['missing-record'] }),
      () => continuum.summary({ workspace }),
    ]) {
      expectClosedFacade(operation)
    }
    expect(hasSidecars(dataDirectory)).toBe(false)

    const importDataDirectory = join(root, 'terminal-import-data')
    const importer = createContinuumImporter({
      dataDirectory: importDataDirectory,
    })
    importer.importRecord({
      workspace,
      id: 'terminal-import',
      createdAt: '2026-01-01T00:00:00.000Z',
      content: 'Canonical imported evidence.',
    })
    expect(hasSidecars(importDataDirectory)).toBe(true)
    importer.close()
    importer.close()
    expectClosedFacade(() =>
      importer.importRecord({
        workspace,
        id: 'late-import',
        createdAt: '2026-01-02T00:00:00.000Z',
        content: 'Must not reopen after importer close.',
      }),
    )
    expect(hasSidecars(importDataDirectory)).toBe(false)
  })

  test('opens, configures, migrates, and reopens one private SQLite database', () => {
    const root = temporaryRoot()
    const workspace = makeDirectory(root, 'workspace')
    const dataDirectory = join(root, 'data')

    const first = createContinuum({ dataDirectory })
    first.resolveWorkspace(workspace)
    first.close()

    const dataPaths = resolveContinuumDataPaths({ dataDirectory })
    const databasePath = dataPaths.databasePath
    const database = openContinuumDatabase(dataPaths)
    expect(schemaVersion(database)).toBe(latestSchemaVersion)
    expect(pragmaNumber(database, 'foreign_keys')).toBe(1)
    expect(pragmaNumber(database, 'busy_timeout', 'timeout')).toBe(5_000)
    expect(pragmaText(database, 'journal_mode')).toBe('wal')
    expect(pragmaNumber(database, 'synchronous')).toBe(1)
    expect(tableNames(database)).toEqual(
      expect.arrayContaining([
        'memory_fts',
        'memory_record_tags',
        'memory_records',
        'memory_supersessions',
        'schema_migrations',
        'workspace_aliases',
        'workspaces',
      ]),
    )

    const storedWorkspace = database
      .query('SELECT id FROM workspaces LIMIT 1')
      .get() as { id: string }
    database
      .query(
        `INSERT INTO memory_records
         (id, workspace_id, kind, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'record-1',
        storedWorkspace.id,
        'decision',
        'SQLite is canonical',
        '2026-01-01T00:00:00.000Z',
      )
    expect(() =>
      database
        .query('UPDATE memory_records SET content = ? WHERE id = ?')
        .run('rewritten', 'record-1'),
    ).toThrow('memory records are immutable')
    expect(() =>
      database
        .query(
          'INSERT INTO memory_record_tags (record_rowid, tag) VALUES (?, ?)',
        )
        .run(1, 'Not-Normalized'),
    ).toThrow()
    database
      .query('INSERT INTO memory_record_tags (record_rowid, tag) VALUES (?, ?)')
      .run(1, 'sqlite')
    database
      .query(
        `INSERT INTO memory_fts(rowid, content, kind, tags)
         VALUES (?, ?, ?, ?)`,
      )
      .run(1, 'SQLite is canonical', 'decision', 'storage sqlite')
    expect(
      database
        .query("SELECT rowid FROM memory_fts WHERE memory_fts MATCH 'sqlite'")
        .all(),
    ).toEqual([{ rowid: 1 }])
    database.close()

    const second = createContinuum({ dataDirectory })
    second.resolveWorkspace(workspace)
    second.close()

    const reopened = new Database(databasePath)
    expect(countRows(reopened, 'workspaces')).toBe(1)
    expect(countRows(reopened, 'workspace_aliases')).toBe(1)
    reopened.close()

    if (process.platform !== 'win32') {
      expect(statSync(dataDirectory).mode & 0o777).toBe(0o700)
      expect(statSync(databasePath).mode & 0o777).toBe(0o600)
    }
  })

  test('reports newer schemas and rolls back failed migration sequences', () => {
    const root = temporaryRoot()
    const newerDataDirectory = join(root, 'newer-data')
    const newerPaths = resolveContinuumDataPaths({
      dataDirectory: newerDataDirectory,
    })
    const current = openContinuumDatabase(newerPaths)
    current.close()

    const newer = new Database(newerPaths.databasePath)
    newer
      .query(
        `INSERT INTO schema_migrations (version, name, applied_at)
         VALUES (?, ?, ?)`,
      )
      .run(
        latestSchemaVersion + 1,
        'future schema',
        '2026-01-01T00:00:00.000Z',
      )
    newer.close()

    expectContinuumFailure(() => openContinuumDatabase(newerPaths), {
      code: 'DATABASE_ERROR',
      operation: 'migrate database',
      message: `Database schema version ${latestSchemaVersion + 1} is newer than supported version ${latestSchemaVersion}.`,
    })
    const newerAfterFailure = new Database(newerPaths.databasePath)
    expect(schemaVersion(newerAfterFailure)).toBe(latestSchemaVersion + 1)
    newerAfterFailure.close()

    const failingDataDirectory = makeDirectory(root, 'failing-data')
    const failingPaths = resolveContinuumDataPaths({
      dataDirectory: failingDataDirectory,
    })
    const conflicting = new Database(failingPaths.databasePath)
    conflicting.exec('CREATE TABLE workspaces (unexpected TEXT)')
    conflicting.close()

    expectContinuumFailure(() => openContinuumDatabase(failingPaths), {
      code: 'DATABASE_ERROR',
      operation: 'migrate database',
      message: 'Failed to apply migration 1: canonical memory tables.',
    })
    const afterFailure = new Database(failingPaths.databasePath)
    expect(schemaVersion(afterFailure)).toBe(0)
    expect(tableNames(afterFailure)).toEqual(['workspaces'])
    afterFailure.close()
  })

  test('serializes concurrent first-open and schema-upgrade migrations', async () => {
    const root = temporaryRoot()
    const workspace = makeDirectory(root, 'concurrent-workspace')
    const freshDataDirectory = join(root, 'fresh-data')

    await openConcurrently(root, freshDataDirectory, workspace, 'fresh')

    const fresh = new Database(join(freshDataDirectory, 'continuum.db'))
    expect(schemaVersion(fresh)).toBe(latestSchemaVersion)
    expect(countRows(fresh, 'workspaces')).toBe(1)
    expect(tableNames(fresh)).toContain('memory_fts')
    fresh.close()

    const upgradeDataDirectory = join(root, 'upgrade-data')
    const upgradePaths = resolveContinuumDataPaths({
      dataDirectory: upgradeDataDirectory,
    })
    const setup = createContinuum({ dataDirectory: upgradeDataDirectory })
    setup.resolveWorkspace(workspace)
    setup.close()

    const versionOne = new Database(upgradePaths.databasePath)
    const storedWorkspace = versionOne
      .query('SELECT id FROM workspaces LIMIT 1')
      .get() as { id: string }
    versionOne
      .query(
        `INSERT INTO memory_records
         (id, workspace_id, kind, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'concurrent-backfill',
        storedWorkspace.id,
        'decision',
        'Concurrent migration backfills searchable evidence.',
        '2026-01-01T00:00:00.000Z',
      )
    versionOne.exec('DROP TABLE memory_fts')
    versionOne.exec('DROP INDEX memory_records_created_idx')
    versionOne.exec('DELETE FROM schema_migrations WHERE version > 1')
    versionOne.close()

    await openConcurrently(root, upgradeDataDirectory, workspace, 'upgrade')

    const upgraded = new Database(upgradePaths.databasePath)
    expect(schemaVersion(upgraded)).toBe(latestSchemaVersion)
    expect(
      upgraded
        .query(
          `SELECT rowid FROM memory_fts
           WHERE memory_fts MATCH 'searchable'`,
        )
        .all(),
    ).toEqual([{ rowid: 1 }])
    expect(
      upgraded
        .query('SELECT content, kind FROM memory_fts WHERE rowid = 1')
        .get(),
    ).toEqual({
      content: 'Concurrent migration backfills searchable evidence.',
      kind: 'decision',
    })
    upgraded.close()
  })

  test('upgrades a version-three database with the cross-workspace browse index', () => {
    const root = temporaryRoot()
    const workspace = makeDirectory(root, 'workspace')
    const dataDirectory = join(root, 'data')
    const dataPaths = resolveContinuumDataPaths({ dataDirectory })

    const setup = createContinuum({ dataDirectory })
    setup.record({ workspace, content: 'Survives the index migration.' })
    setup.close()

    const versionThree = new Database(dataPaths.databasePath)
    versionThree.exec('DROP INDEX memory_records_created_idx')
    versionThree.exec('DELETE FROM schema_migrations WHERE version > 3')
    versionThree.close()

    const upgraded = openContinuumDatabase(dataPaths)
    expect(schemaVersion(upgraded)).toBe(4)
    expect(
      upgraded
        .query(
          `EXPLAIN QUERY PLAN
           SELECT rowid FROM memory_records
           ORDER BY created_at DESC, id DESC LIMIT 5`,
        )
        .all()
        .map((row) => (row as { detail: string }).detail)
        .join('\n'),
    ).toContain('memory_records_created_idx')
    expect(countRows(upgraded, 'memory_records')).toBe(1)
    upgraded.close()
  })

  test('backfills canonical version-one records into the full-text index', () => {
    const root = temporaryRoot()
    const workspace = makeDirectory(root, 'legacy-schema-workspace')
    const dataDirectory = join(root, 'data')
    const dataPaths = resolveContinuumDataPaths({ dataDirectory })

    const continuum = createContinuum({ dataDirectory })
    continuum.resolveWorkspace(workspace)
    continuum.close()

    const versionOne = new Database(dataPaths.databasePath)
    const storedWorkspace = versionOne
      .query('SELECT id FROM workspaces LIMIT 1')
      .get() as { id: string }
    versionOne
      .query(
        `INSERT INTO memory_records
         (id, workspace_id, kind, content, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        'pre-fts-record',
        storedWorkspace.id,
        'decision',
        'Backfill preserves a concrete migration anchor.',
        '2026-01-01T00:00:00.000Z',
      )
    const record = versionOne
      .query('SELECT rowid FROM memory_records WHERE id = ?')
      .get('pre-fts-record') as { rowid: number }
    versionOne
      .query('INSERT INTO memory_record_tags (record_rowid, tag) VALUES (?, ?)')
      .run(record.rowid, 'migration-anchor')
    versionOne.exec('DROP TABLE memory_fts')
    versionOne.exec('DROP INDEX memory_records_created_idx')
    versionOne.exec('DELETE FROM schema_migrations WHERE version > 1')
    versionOne.close()

    const migrated = openContinuumDatabase(dataPaths)
    expect(schemaVersion(migrated)).toBe(latestSchemaVersion)
    expect(
      migrated
        .query(
          `SELECT rowid FROM memory_fts
           WHERE memory_fts MATCH 'migration'`,
        )
        .all(),
    ).toEqual([{ rowid: record.rowid }])
    expect(
      migrated
        .query('SELECT content, kind, tags FROM memory_fts WHERE rowid = ?')
        .get(record.rowid),
    ).toEqual({
      content: 'Backfill preserves a concrete migration anchor.',
      kind: 'decision',
      tags: 'migration-anchor',
    })
    migrated.close()

    const reopened = createContinuum({ dataDirectory })
    expect(
      reopened.search({ workspace, query: 'migration-anchor' }).records,
    ).toEqual([
      {
        id: 'pre-fts-record',
        workspaceId: expect.any(String),
        kind: 'decision',
        content: 'Backfill preserves a concrete migration anchor.',
        tags: ['migration-anchor'],
        createdAt: '2026-01-01T00:00:00.000Z',
        supersedes: [],
        supersededBy: [],
      },
    ])
    reopened.close()
  })

  test('bridges legacy PRAGMA user_version databases onto schema_migrations', () => {
    const root = temporaryRoot()
    const workspace = makeDirectory(root, 'legacy-bridge-workspace')

    const v4Directory = join(root, 'legacy-v4')
    const v4Paths = resolveContinuumDataPaths({ dataDirectory: v4Directory })
    const setupV4 = createContinuum({ dataDirectory: v4Directory })
    setupV4.record({ workspace, content: 'Existing local record.' })
    setupV4.close()

    const legacyV4 = new Database(v4Paths.databasePath)
    legacyV4.exec('DROP TABLE schema_migrations')
    legacyV4.exec(`PRAGMA user_version = ${latestSchemaVersion}`)
    legacyV4.close()

    const bridgedV4 = openContinuumDatabase(v4Paths)
    expect(schemaVersion(bridgedV4)).toBe(latestSchemaVersion)
    expect(pragmaNumber(bridgedV4, 'user_version')).toBe(0)
    expect(countRows(bridgedV4, 'memory_records')).toBe(1)
    bridgedV4.close()

    const reopenedV4 = openContinuumDatabase(v4Paths)
    expect(schemaVersion(reopenedV4)).toBe(latestSchemaVersion)
    expect(pragmaNumber(reopenedV4, 'user_version')).toBe(0)
    reopenedV4.close()

    const v3Directory = join(root, 'legacy-v3')
    const v3Paths = resolveContinuumDataPaths({ dataDirectory: v3Directory })
    const setupV3 = createContinuum({ dataDirectory: v3Directory })
    setupV3.record({ workspace, content: 'Needs v4 index upgrade.' })
    setupV3.close()

    const legacyV3 = new Database(v3Paths.databasePath)
    legacyV3.exec('DROP INDEX memory_records_created_idx')
    legacyV3.exec('DROP TABLE schema_migrations')
    legacyV3.exec('PRAGMA user_version = 3')
    legacyV3.close()

    const bridgedV3 = openContinuumDatabase(v3Paths)
    expect(schemaVersion(bridgedV3)).toBe(latestSchemaVersion)
    expect(pragmaNumber(bridgedV3, 'user_version')).toBe(0)
    expect(
      bridgedV3
        .query(
          `EXPLAIN QUERY PLAN
           SELECT rowid FROM memory_records
           ORDER BY created_at DESC, id DESC LIMIT 5`,
        )
        .all()
        .map((row) => (row as { detail: string }).detail)
        .join('\n'),
    ).toContain('memory_records_created_idx')
    bridgedV3.close()

    const newerDirectory = join(root, 'legacy-newer')
    const newerPaths = resolveContinuumDataPaths({
      dataDirectory: newerDirectory,
    })
    const setupNewer = createContinuum({ dataDirectory: newerDirectory })
    setupNewer.resolveWorkspace(workspace)
    setupNewer.close()

    const legacyNewer = new Database(newerPaths.databasePath)
    legacyNewer.exec('DROP TABLE schema_migrations')
    legacyNewer.exec(`PRAGMA user_version = ${latestSchemaVersion + 1}`)
    legacyNewer.close()

    expectContinuumFailure(() => openContinuumDatabase(newerPaths), {
      code: 'DATABASE_ERROR',
      operation: 'migrate database',
      message: `Database schema version ${latestSchemaVersion + 1} is newer than supported version ${latestSchemaVersion}.`,
    })
    const untouchedNewer = new Database(newerPaths.databasePath)
    expect(pragmaNumber(untouchedNewer, 'user_version')).toBe(
      latestSchemaVersion + 1,
    )
    expect(tableNames(untouchedNewer)).not.toContain('schema_migrations')
    untouchedNewer.close()
  })
})

async function openConcurrently(
  root: string,
  dataDirectory: string,
  workspace: string,
  name: string,
): Promise<void> {
  const barrier = join(root, `${name}-migration-barrier`)
  const readyPaths = Array.from({ length: 8 }, (_, index) =>
    join(root, `${name}-migration-ready-${index}`),
  )
  const coreModule = pathToFileURL(
    join(import.meta.dir, '..', 'src', 'index.ts'),
  ).href
  const script = `
    import { existsSync, writeFileSync } from 'node:fs'
    import { createContinuum } from ${JSON.stringify(coreModule)}

    writeFileSync(process.env.CONTINUUM_TEST_READY, '')
    while (!existsSync(process.env.CONTINUUM_TEST_BARRIER)) {
      await Bun.sleep(1)
    }
    const continuum = createContinuum({
      dataDirectory: process.env.CONTINUUM_TEST_DATA,
    })
    try {
      continuum.summary({ workspace: process.env.CONTINUUM_TEST_WORKSPACE })
    } finally {
      continuum.close()
    }
  `
  const children = readyPaths.map((readyPath) =>
    Bun.spawn([process.execPath, '-e', script], {
      cwd: join(import.meta.dir, '..', '..', '..'),
      env: testProcessEnvironment({
        CONTINUUM_TEST_BARRIER: barrier,
        CONTINUUM_TEST_DATA: dataDirectory,
        CONTINUUM_TEST_READY: readyPath,
        CONTINUUM_TEST_WORKSPACE: workspace,
      }),
      stdout: 'pipe',
      stderr: 'pipe',
    }),
  )

  let readinessFailure: unknown
  try {
    await waitForFiles(readyPaths, 5_000)
  } catch (cause) {
    readinessFailure = cause
  }
  writeFileSync(barrier, '')
  const results = await Promise.all(
    children.map(async (child) => {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { exitCode, stdout, stderr }
    }),
  )

  if (readinessFailure) throw readinessFailure
  expect(results).toEqual(
    Array.from({ length: children.length }, () => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
    })),
  )
}

async function waitForFiles(paths: string[], timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!paths.every((path) => existsSync(path))) {
    if (performance.now() >= deadline) {
      throw new Error('Concurrent migration workers did not become ready.')
    }
    await Bun.sleep(5)
  }
}

function testProcessEnvironment(
  overrides: Record<string, string>,
): Record<string, string> {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    ...overrides,
  }
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'continuum-database-'))
  temporaryRoots.push(root)
  return root
}

function makeDirectory(root: string, name: string): string {
  const path = join(root, name)
  mkdirSync(path)
  return path
}

function pragmaNumber(
  database: Database,
  name: string,
  column: string = name,
): number {
  return Number(
    (database.query(`PRAGMA ${name}`).get() as Record<string, number>)[column],
  )
}

function pragmaText(database: Database, name: string): string {
  return String(
    (database.query(`PRAGMA ${name}`).get() as Record<string, string>)[name],
  )
}

function schemaVersion(database: Database): number {
  if (!tableNames(database).includes('schema_migrations')) return 0
  const row = database
    .query('SELECT MAX(version) AS version FROM schema_migrations')
    .get() as { version: number | null } | null
  return row?.version ?? 0
}

function tableNames(database: Database): string[] {
  return (
    database
      .query(
        `SELECT name FROM sqlite_master
         WHERE type IN ('table', 'view') ORDER BY name`,
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name)
}

function expectContinuumFailure(
  operation: () => unknown,
  expected: Record<string, unknown>,
): void {
  let caught: unknown
  try {
    operation()
  } catch (cause) {
    caught = cause
  }
  expect(caught).toBeInstanceOf(ContinuumError)
  expect(caught).toMatchObject(expected)
}

function expectClosedFacade(operation: () => unknown): void {
  let caught: unknown
  try {
    operation()
  } catch (cause) {
    caught = cause
  }
  expect(caught).toBeInstanceOf(ContinuumError)
  expect(caught).toMatchObject({
    code: 'DATABASE_ERROR',
    operation: 'access continuum database',
    message: 'This Continuum instance is closed.',
  })
}

function hasSidecars(dataDirectory: string): boolean {
  return (
    existsSync(join(dataDirectory, 'continuum.db-wal')) ||
    existsSync(join(dataDirectory, 'continuum.db-shm'))
  )
}

function countRows(database: Database, table: string): number {
  return Number(
    (
      database.query(`SELECT COUNT(*) count FROM ${table}`).get() as {
        count: number
      }
    ).count,
  )
}
