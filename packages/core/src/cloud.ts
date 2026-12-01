export { queryOne } from './database/sqlite-driver'
export type {
  SqliteDriver,
  SqliteRow,
  SqliteValue,
} from './database/sqlite-driver'
export {
  applyMigrations,
  createSchemaMigrationsTableSql,
  latestSchemaVersion,
} from './database/migrations'
export {
  ContinuumError,
  maximumSerializedErrorLength,
  serializeSafeError,
} from './errors'
export type { ContinuumErrorCode } from './errors'
export { getGuide } from './guide/guide'
export type { ContinuumGuide, GuideOperation } from './guide/guide'
export { listWorkspaces } from './workspaces/workspace-list'
export type {
  WorkspaceListing,
  WorkspaceListResult,
} from './workspaces/workspace-list'
export type {
  GetMemoryInput,
  GetMemoryResult,
  MemorySearchResult,
  SearchMemoryInput,
  WorkspaceSummaryInput,
  WorkspaceSummaryResult,
} from './memory/retrieval'
export type {
  ImportMemoryRecordInput,
  MemoryRecord,
  RecordMemoryInput,
} from './memory/records'
export type { RetrievalScopeInput } from './memory/retrieval-scope'
export type { WorkspaceAlias, WorkspaceInfo } from './workspaces/workspaces'
