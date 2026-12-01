import type { Database } from 'bun:sqlite'
import { ContinuumError } from './errors'
import {
  openContinuumDatabase,
  resolveContinuumDataPaths,
  type DataPathOptions,
} from './database/database'
import { createBunSqliteDriver } from './database/bun-sqlite-driver'
import type { SqliteDriver } from './database/sqlite-driver'
import {
  getMemory,
  searchMemory,
  summarizeWorkspace,
  type GetMemoryInput,
  type GetMemoryResult,
  type MemorySearchResult,
  type SearchMemoryInput,
  type WorkspaceSummaryInput,
  type WorkspaceSummaryResult,
} from './memory/retrieval'
import {
  prepareImportedMemoryRecord,
  prepareMemoryRecord,
  writeMemoryRecord,
  type ImportMemoryRecordInput,
  type MemoryRecord,
  type RecordMemoryInput,
} from './memory/records'
import { resolveWorkspace, type WorkspaceInfo } from './workspaces/workspaces'
import {
  listWorkspaces,
  type WorkspaceListResult,
} from './workspaces/workspace-list'

export type Continuum = {
  resolveWorkspace(workspacePath: string): WorkspaceInfo
  listWorkspaces(): WorkspaceListResult
  record(input: RecordMemoryInput): MemoryRecord
  search(input: SearchMemoryInput): MemorySearchResult
  get(input: GetMemoryInput): GetMemoryResult
  summary(input: WorkspaceSummaryInput): WorkspaceSummaryResult
  close(): void
}

export type ContinuumImporter = {
  importRecord(input: ImportMemoryRecordInput): MemoryRecord
  close(): void
}

export function createContinuum(options: DataPathOptions = {}): Continuum {
  const database = ownDatabase(options)
  return {
    resolveWorkspace(workspacePath) {
      const workspace = resolveWorkspace(database.get(), workspacePath)
      return { identity: workspace.identity, aliases: workspace.aliases }
    },
    listWorkspaces() {
      return listWorkspaces(database.get())
    },
    record(input) {
      const prepared = prepareMemoryRecord(input)
      return writeMemoryRecord(database.get(), prepared)
    },
    search(input) {
      return searchMemory(database.get(), input)
    },
    get(input) {
      return getMemory(database.get(), input)
    },
    summary(input) {
      return summarizeWorkspace(database.get(), input)
    },
    close: database.close,
  }
}

export function createContinuumImporter(
  options: DataPathOptions = {},
): ContinuumImporter {
  const database = ownDatabase(options)
  return {
    importRecord(input) {
      const prepared = prepareImportedMemoryRecord(input)
      return writeMemoryRecord(database.get(), prepared)
    },
    close: database.close,
  }
}

function ownDatabase(options: DataPathOptions): {
  get(): SqliteDriver
  close(): void
} {
  const paths = resolveContinuumDataPaths(options)
  let database: Database | undefined
  let driver: SqliteDriver | undefined
  let closed = false

  return {
    get() {
      if (closed) {
        throw new ContinuumError({
          code: 'DATABASE_ERROR',
          operation: 'access continuum database',
          message: 'This Continuum instance is closed.',
        })
      }
      database ??= openContinuumDatabase(paths)
      driver ??= createBunSqliteDriver(database)
      return driver
    },
    close() {
      if (closed) return
      closed = true
      const openDatabase = database
      database = undefined
      driver = undefined
      openDatabase?.close()
    },
  }
}
