import { createHash, timingSafeEqual } from 'node:crypto'
import type { JWTVerifyGetKey } from 'jose'
import { z } from 'zod'

const Sha256HexSchema = z.string().regex(/^[a-fA-F0-9]{64}$/).transform((value) => value.toLowerCase())

const AppRegistrationInputSchema = z.object({
  keyHashes: z.array(Sha256HexSchema).min(1),
  contextJwksUrl: z.string().url(),
  contextIssuer: z.string().min(1),
  sourceDomain: z.string().min(1),
  product: z.string().min(1),
  // Tools the app may call on the data subject's own act, with no person
  // signed in (auth-and-tenancy §1). Empty: the app never acts for nobody.
  subjectTools: z.array(z.string().regex(/^crm_[a-z0-9_]+$/u)).default([]),
}).strict()

const AppRegistryInputSchema = z.record(z.string().min(1), AppRegistrationInputSchema)

export type AppRegistration = z.output<typeof AppRegistrationInputSchema> & {
  contextJwks?: JWTVerifyGetKey
}

export type AppRegistry = ReadonlyMap<string, AppRegistration>

export function parseAppRegistry(env: string): Map<string, AppRegistration> {
  const parsed: unknown = JSON.parse(env)
  const input = AppRegistryInputSchema.parse(parsed)
  const registry = new Map<string, AppRegistration>()
  const owners = new Map<string, string>()

  for (const [name, registration] of Object.entries(input)) {
    for (const hash of registration.keyHashes) {
      const owner = owners.get(hash)
      if (owner !== undefined) throw new Error(`App key hash is assigned to both ${owner} and ${name}`)
      owners.set(hash, name)
    }
    registry.set(name, registration)
  }
  return registry
}

export function parseAppKeys(env: string): Map<string, string> {
  const keys = new Map<string, string>()
  for (const [name, registration] of parseAppRegistry(env)) {
    for (const hash of registration.keyHashes) keys.set(hash, name)
  }
  return keys
}

const compiledRegistryKeys = new WeakMap<AppRegistry, ReadonlyArray<{ name: string; digest: Buffer }>>()
const compiledMapKeys = new WeakMap<ReadonlyMap<string, string>, ReadonlyArray<{ name: string; digest: Buffer }>>()

function compileRegistryKeys(registry: AppRegistry): ReadonlyArray<{ name: string; digest: Buffer }> {
  const cached = compiledRegistryKeys.get(registry)
  if (cached !== undefined) return cached
  const entries: Array<{ name: string; digest: Buffer }> = []
  for (const [name, registration] of registry) {
    for (const hash of registration.keyHashes) {
      entries.push({ name, digest: Buffer.from(Sha256HexSchema.parse(hash), 'hex') })
    }
  }
  compiledRegistryKeys.set(registry, entries)
  return entries
}

function compileMapKeys(keys: ReadonlyMap<string, string>): ReadonlyArray<{ name: string; digest: Buffer }> {
  const cached = compiledMapKeys.get(keys)
  if (cached !== undefined) return cached
  const entries: Array<{ name: string; digest: Buffer }> = []
  for (const [hash, name] of keys) {
    entries.push({ name, digest: Buffer.from(Sha256HexSchema.parse(hash), 'hex') })
  }
  compiledMapKeys.set(keys, entries)
  return entries
}

function matchKeyEntries(
  entries: ReadonlyArray<{ name: string; digest: Buffer }>,
  bearer: string,
): string | null {
  const candidate = createHash('sha256').update(bearer, 'utf8').digest()
  let matched: string | null = null
  for (const entry of entries) {
    if (entry.digest.length === candidate.length && timingSafeEqual(entry.digest, candidate)) {
      matched = entry.name
    }
  }
  return matched
}

export function appKeys(registry: AppRegistry): Map<string, string> {
  const keys = new Map<string, string>()
  for (const [name, registration] of registry) {
    for (const hash of registration.keyHashes) keys.set(Sha256HexSchema.parse(hash), name)
  }
  return keys
}

export function verifyAppKey(keys: ReadonlyMap<string, string>, bearer: string): string | null {
  return matchKeyEntries(compileMapKeys(keys), bearer)
}

export function verifyRegistryAppKey(registry: AppRegistry, bearer: string): string | null {
  return matchKeyEntries(compileRegistryKeys(registry), bearer)
}
