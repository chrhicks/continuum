import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'

const workerUnsafeModules = ['bun:sqlite', 'node:fs', 'node:child_process']
const transpiler = new Bun.Transpiler({ loader: 'ts' })

function runtimeImportGraph(entry: string) {
  const files = new Set<string>()
  const externals = new Set<string>()
  const pending = [entry]

  while (pending.length > 0) {
    const file = pending.pop()!
    if (files.has(file)) continue
    files.add(file)

    for (const { path } of transpiler.scanImports(readFileSync(file, 'utf8'))) {
      if (path.startsWith('.')) {
        pending.push(Bun.resolveSync(path, dirname(file)))
      } else {
        externals.add(path)
      }
    }
  }

  return { files: [...files], externals: [...externals] }
}

describe('@continuum/core/cloud', () => {
  test('resolves to a module graph that runs in workerd', () => {
    const entry = Bun.resolveSync('@continuum/core/cloud', import.meta.dir)
    const { externals } = runtimeImportGraph(entry)

    expect(
      externals.filter((name) => workerUnsafeModules.includes(name)),
    ).toEqual([])
  })

  test('exports the SQLite driver contract and migrations', async () => {
    const cloud = await import('@continuum/core/cloud')

    expect(typeof cloud.queryOne).toBe('function')
    expect(typeof cloud.applyMigrations).toBe('function')
    expect(cloud.latestSchemaVersion).toBeGreaterThan(0)
  })
})
