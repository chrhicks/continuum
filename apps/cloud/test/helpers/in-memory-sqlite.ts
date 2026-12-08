import Database from 'bun:sqlite'
import {
  applyMigrations,
  type SqliteDriver,
  type SqliteRow,
  type SqliteValue,
} from '@continuum/core/cloud'
import { applyCloudMigrations } from '../../src/cloud-migrations'

export interface TestSqliteDatabase {
  readonly driver: SqliteDriver
  readonly close: () => void
}

export function createInMemorySqliteDriver(): TestSqliteDatabase {
  const database = new Database(':memory:')
  database.run('PRAGMA foreign_keys = ON')

  const driver: SqliteDriver = {
    query<T = SqliteRow>(sql: string, params?: readonly SqliteValue[]): T[] {
      return database.query(sql).all(...(params ?? [])) as T[]
    },
    exec(sql: string): void {
      database.run(sql)
    },
    transaction<T>(fn: () => T, mode?: 'read' | 'write'): T {
      const run = database.transaction(() => fn())
      return mode === 'write' ? run.immediate() : run()
    },
  }

  return {
    driver,
    close: () => database.close(),
  }
}

export function createProvisionedCloudDatabase(): TestSqliteDatabase {
  const testDb = createInMemorySqliteDriver()
  applyMigrations(testDb.driver)
  applyCloudMigrations(testDb.driver)
  return testDb
}
