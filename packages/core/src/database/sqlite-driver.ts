export type SqliteValue = string | number | null | Uint8Array
export type SqliteRow = Record<string, SqliteValue>

export interface SqliteDriver {
  query<T = SqliteRow>(sql: string, params?: readonly SqliteValue[]): T[]
  exec(sql: string): void
  transaction<T>(fn: () => T, mode?: 'read' | 'write'): T
}

export function queryOne<T = SqliteRow>(
  driver: SqliteDriver,
  sql: string,
  params?: readonly SqliteValue[]
): T | null {
  return driver.query<T>(sql, params)[0] ?? null
}
