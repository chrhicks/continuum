import type { SqliteDriver, SqliteRow, SqliteValue } from '@continuum/core/cloud'

export function createDurableObjectSqliteDriver(storage: DurableObjectStorage): SqliteDriver {
  function query<T = SqliteRow>(sql: string, params?: readonly SqliteValue[]): T[] {
    return storage.sql.exec(sql, ...(params ?? [])).toArray() as T[]
  }

  function exec(sql: string): void {
    storage.sql.exec(sql)
  }

  function transaction<T>(fn: () => T, mode?: 'read' | 'write'): T {
    return storage.transactionSync(() => fn() )
  }

  return {
    query,
    exec,
    transaction
  }
}
