import { createHash } from 'node:crypto'
import {
  createRemoteJWKSet,
  jwtVerify,
  type FlattenedJWSInput,
  type JWTHeaderParameters,
  type JWTVerifyGetKey,
} from 'jose'
import { z } from 'zod'

const MAX_TOKEN_TTL_SECONDS = 300
const MAX_ACT_CHAIN_DEPTH = 16
const DELEGATION_CACHE_MAX_ENTRIES = 1_024
const DELEGATION_CACHE_WALL_TTL_MS = 30_000
const remoteJwksByUrl = new Map<string, JWTVerifyGetKey>()

type ResolvedJwksKey = Awaited<ReturnType<JWTVerifyGetKey>>

type CachedDelegation = {
  claims: UoaDelegation
  issuer: string
  audience: string
  nbf: number | undefined
  wallVerifiedAtMs: number
  protectedHeader: JWTHeaderParameters
  jwsInput: FlattenedJWSInput
  resolvedKey: ResolvedJwksKey
}

const verifiedDelegationsByJwks = new WeakMap<JWTVerifyGetKey, Map<string, CachedDelegation>>()

export type ActorClaim = {
  sub: string
  product: string
  act?: ActorClaim
}

const ActorClaimSchema: z.ZodType<ActorClaim> = z.lazy(() => z.object({
  sub: z.string().min(1),
  product: z.string().min(1),
  act: ActorClaimSchema.optional(),
}).strict())

const OrgClaimSchema = z.object({
  org_id: z.string().min(1),
  org_role: z.string().min(1).optional(),
  team_roles: z.record(z.string(), z.string().min(1)),
}).passthrough()

// UOA's exchange-issued tokens carry `active: { orgId, teamId, tenantSlug }`
// (UnlikeOtherAuthenticator `signConfidentialAccessToken`). Only the two ids
// bind the tenant; any further workspace detail UOA adds is ignored, never a
// reason to refuse a verified token.
const ActiveClaimSchema = z.object({
  orgId: z.string().min(1),
  teamId: z.string().min(1),
}).passthrough()

const DelegationClaimsSchema = z.object({
  iss: z.string().min(1),
  aud: z.string().min(1),
  sub: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
  jti: z.string().min(1),
  org: OrgClaimSchema,
  active: ActiveClaimSchema,
  source_domain: z.string().min(1),
  azp: z.string().min(1),
  product: z.string().min(1),
  tv: z.number().int().nonnegative().optional(),
  act: ActorClaimSchema.optional(),
  scope: z.string().min(1),
}).passthrough()

export type UoaDelegation = z.infer<typeof DelegationClaimsSchema>

export type UoaDelegationOptions = {
  jwks?: JWTVerifyGetKey
  jwksUrl?: string | URL
  issuer: string
  audience: string
  now: Date
}

function resolveJwks(options: UoaDelegationOptions): JWTVerifyGetKey {
  if (options.jwks !== undefined) return options.jwks
  if (options.jwksUrl === undefined) throw new Error('A UOA JWKS resolver or URL is required')
  const url = options.jwksUrl instanceof URL ? options.jwksUrl.href : new URL(options.jwksUrl).href
  const existing = remoteJwksByUrl.get(url)
  if (existing !== undefined) return existing
  const created = createRemoteJWKSet(options.jwksUrl instanceof URL ? options.jwksUrl : new URL(url))
  remoteJwksByUrl.set(url, created)
  return created
}

function enforceLifetime(iat: number, exp: number): void {
  if (exp <= iat || exp - iat > MAX_TOKEN_TTL_SECONDS) throw new Error('Delegation lifetime exceeds 300 seconds')
}

function tokenCacheKey(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

async function readCachedDelegation(
  jwks: JWTVerifyGetKey,
  cacheKey: string,
  options: UoaDelegationOptions,
  nowSec: number,
  wallNowMs: number,
): Promise<UoaDelegation | undefined> {
  const bucket = verifiedDelegationsByJwks.get(jwks)
  if (bucket === undefined) return undefined
  const entry = bucket.get(cacheKey)
  if (entry === undefined) return undefined
  if (wallNowMs - entry.wallVerifiedAtMs >= DELEGATION_CACHE_WALL_TTL_MS) {
    bucket.delete(cacheKey)
    return undefined
  }
  if (entry.issuer !== options.issuer || entry.audience !== options.audience) return undefined
  if (nowSec >= entry.claims.exp || entry.claims.iat > nowSec) return undefined
  if (entry.nbf !== undefined && nowSec < entry.nbf) return undefined
  // Re-resolve the active signing key from the JWKS resolver without paying for
  // RSA signature verification: if the key was retired or rotated, evict the
  // cache entry immediately and fall through to full cryptographic verification.
  let currentKey: ResolvedJwksKey | undefined
  try {
    currentKey = await jwks(entry.protectedHeader, entry.jwsInput)
  } catch {
    currentKey = undefined
  }
  if (currentKey !== entry.resolvedKey) {
    bucket.delete(cacheKey)
    return undefined
  }
  bucket.delete(cacheKey)
  bucket.set(cacheKey, entry)
  return entry.claims
}

function writeCachedDelegation(
  jwks: JWTVerifyGetKey,
  cacheKey: string,
  entry: CachedDelegation,
): void {
  let bucket = verifiedDelegationsByJwks.get(jwks)
  if (bucket === undefined) {
    bucket = new Map()
    verifiedDelegationsByJwks.set(jwks, bucket)
  }
  bucket.delete(cacheKey)
  bucket.set(cacheKey, entry)
  if (bucket.size > DELEGATION_CACHE_MAX_ENTRIES) {
    const oldest = bucket.keys().next().value
    if (oldest !== undefined) bucket.delete(oldest)
  }
}

export async function verifyUoaDelegation(
  token: string,
  options: UoaDelegationOptions,
): Promise<UoaDelegation> {
  const jwks = resolveJwks(options)
  const nowSec = Math.floor(options.now.getTime() / 1000)
  const wallNowMs = Date.now()
  const cacheKey = tokenCacheKey(token)
  const cached = await readCachedDelegation(jwks, cacheKey, options, nowSec, wallNowMs)
  if (cached !== undefined) return cached

  const verified = await jwtVerify(token, jwks, {
    algorithms: ['RS256'],
    issuer: options.issuer,
    audience: options.audience,
    currentDate: options.now,
  })
  const claims = DelegationClaimsSchema.parse(verified.payload)
  enforceLifetime(claims.iat, claims.exp)
  if (claims.iat > nowSec) throw new Error('Delegation issued in the future')
  if (claims.active.orgId !== claims.org.org_id) throw new Error('Active organisation does not match delegation')
  if (!claims.scope.split(/\s+/u).includes('ai.invoke')) throw new Error('Delegation lacks ai.invoke scope')
  const nbf = typeof verified.payload.nbf === 'number' ? verified.payload.nbf : undefined
  const [protectedPart, payloadPart, signaturePart] = token.split('.')
  if (protectedPart !== undefined && payloadPart !== undefined && signaturePart !== undefined) {
    writeCachedDelegation(jwks, cacheKey, {
      claims,
      issuer: options.issuer,
      audience: options.audience,
      nbf,
      wallVerifiedAtMs: wallNowMs,
      protectedHeader: verified.protectedHeader,
      jwsInput: { protected: protectedPart, payload: payloadPart, signature: signaturePart },
      resolvedKey: verified.key,
    })
  }
  return claims
}

export function resolveRole(
  org: UoaDelegation['org'],
  active: UoaDelegation['active'],
): 'owner' | 'admin' | 'member' | null {
  if (org.org_role === 'owner') return 'owner'
  const role = org.team_roles[active.teamId] ?? org.org_role
  if (role === 'admin' || role === 'member') return role
  return null
}

export function flattenActChain(act: ActorClaim | undefined): Array<{ sub: string; product: string }> {
  const chain: Array<{ sub: string; product: string }> = []
  let current = act
  while (current !== undefined && chain.length < MAX_ACT_CHAIN_DEPTH) {
    chain.push({ sub: current.sub, product: current.product })
    current = current.act
  }
  if (current !== undefined) throw new Error('Delegation actor chain is too deep')
  return chain
}
