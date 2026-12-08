import { expect } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Effect, Result } from 'effect'
import { TestClock } from 'effect/testing'

const uuidPattern =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const bearerTokenPattern = /ctm_v1\.([a-z0-9][a-z0-9_-]{0,62})\.([A-Za-z0-9_-]{43})/g
const sha256HexPattern = /\b[0-9a-f]{64}\b/g

export interface GoldenNormalizer {
  readonly normalize: <T>(value: T) => unknown
}

export function createNormalizer(): GoldenNormalizer {
  const uuids = new Map<string, string>()
  const secrets = new Map<string, string>()
  const hashes = new Map<string, string>()

  const getOrAssign = (
    map: Map<string, string>,
    key: string,
    label: string,
  ): string => {
    const existing = map.get(key)
    if (existing) return existing
    const placeholder = `<${label}:${map.size + 1}>`
    map.set(key, placeholder)
    return placeholder
  }

  const normalizeString = (input: string): string =>
    input
      .replace(bearerTokenPattern, (_match, tenantId: string, secret: string) => {
        const placeholder = getOrAssign(secrets, secret, 'secret')
        return `ctm_v1.${tenantId}.${placeholder}`
      })
      .replace(uuidPattern, (uuid) => getOrAssign(uuids, uuid.toLowerCase(), 'uuid'))
      .replace(sha256HexPattern, (hash) => getOrAssign(hashes, hash, 'sha256'))

  const normalize = (value: unknown): unknown => {
    if (typeof value === 'string') return normalizeString(value)
    if (Array.isArray(value)) return value.map(normalize)
    if (value !== null && typeof value === 'object') {
      const result: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) {
        result[key] = normalize(entry)
      }
      return result
    }
    return value
  }

  return { normalize }
}

export type CapturedOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: unknown }

function serializeError(error: unknown): unknown {
  if (error !== null && typeof error === 'object') {
    return JSON.parse(JSON.stringify(error))
  }
  return error
}

export const captureOutcome = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<CapturedOutcome<A>, never, R> =>
  Effect.result(effect).pipe(
    Effect.map((result) =>
      Result.match(result, {
        onSuccess: (value): CapturedOutcome<A> => ({ ok: true, value }),
        onFailure: (error): CapturedOutcome<A> => ({
          ok: false,
          error: serializeError(error),
        }),
      }),
    ),
  )

export function runWithTestClock<A, E>(
  effect: Effect.Effect<A, E, TestClock.TestClock>,
  startTimeIso = '2026-01-01T00:00:00.000Z',
): Promise<A> {
  const program = Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(startTimeIso))
    return yield* effect
  })

  return Effect.runPromise(Effect.provide(program, TestClock.layer()))
}

export function assertMatchesGolden(goldenPath: string, actual: unknown): void {
  const serialized = `${JSON.stringify(actual, null, 2)}\n`

  if (process.env.UPDATE_GOLDEN === '1') {
    mkdirSync(dirname(goldenPath), { recursive: true })
    writeFileSync(goldenPath, serialized, 'utf8')
    return
  }

  if (!existsSync(goldenPath)) {
    throw new Error(
      `Golden file missing at ${goldenPath}. Re-run with UPDATE_GOLDEN=1 to create it.`,
    )
  }

  const expected = readFileSync(goldenPath, 'utf8')
  expect(serialized).toBe(expected)
}
