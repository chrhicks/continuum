import type Database from 'bun:sqlite'
import type { SqliteDriver, SqliteRow, SqliteValue } from './sqlite-driver'

export function createBunSqliteDriver(database: Database): SqliteDriver {

  function query<T = SqliteRow>(sql: string, params?: readonly SqliteValue[]): T[] {
    return database.query(sql).all(...(params ?? [])) as T[]
  }

  function exec(sql: string): void {
    database.run(sql)
  }

  function transaction<T>(fn: () => T, mode?: 'read' | 'write'): T {
      const run = database.transaction(() => { return fn() })

      if (mode === 'write')
        return run.immediate()
      else
        return run()
  }

  return {
    query,
    exec,
    transaction
  }
}
