import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose'

const CLOCK_TOLERANCE_SECONDS = 30
const MAX_TOKEN_TTL_SECONDS = 300
const SHA256_HEX_REGEX = /^[a-fA-F0-9]{64}$/
const remoteJwksByUrl = new Map<string, JWTVerifyGetKey>()

type ContextClaims = {
  iss: string
  aud: string
  sub?: string
  iat: number
  exp: number
  actor?: 'agent' | 'human' | 'subject'
  agentId?: string
  runId?: string
  toolCallId?: string
  requestId: string
  delegation_jti?: string
  tool?: string
  args_sha256?: string
  org?: unknown
  team?: unknown
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid context claim: ${field}`)
  return value
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  return nonEmptyString(value, field)
}

function integerClaim(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`Invalid context claim: ${field}`)
  return value
}

function sha256Hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_REGEX.test(value)) throw new Error(`Invalid context claim: ${field}`)
  return value.toLowerCase()
}

function parseContextClaims(payload: JWTPayload): ContextClaims {
  const raw = payload as Record<string, unknown>
  const actor = raw['actor']
  if (actor !== undefined && actor !== 'agent' && actor !== 'human' && actor !== 'subject') {
    throw new Error('Invalid context claim: actor')
  }
  const argsSha = raw['args_sha256']
  return {
    iss: nonEmptyString(raw['iss'], 'iss'),
    aud: nonEmptyString(raw['aud'], 'aud'),
    sub: optionalNonEmptyString(raw['sub'], 'sub'),
    iat: integerClaim(raw['iat'], 'iat'),
    exp: integerClaim(raw['exp'], 'exp'),
    actor,
    agentId: optionalNonEmptyString(raw['agentId'], 'agentId'),
    runId: optionalNonEmptyString(raw['runId'], 'runId'),
    toolCallId: optionalNonEmptyString(raw['toolCallId'], 'toolCallId'),
    requestId: nonEmptyString(raw['requestId'], 'requestId'),
    delegation_jti: optionalNonEmptyString(raw['delegation_jti'], 'delegation_jti'),
    tool: optionalNonEmptyString(raw['tool'], 'tool'),
    args_sha256: argsSha === undefined ? undefined : sha256Hex(argsSha, 'args_sha256'),
    org: raw['org'],
    team: raw['team'],
  }
}

/** What a delegated context commits to: the delegation it rides on and the call it names. */
export type ContextBinding = {
  delegationJti: string | null
  tool: string | null
  argsSha256: string | null
}

/**
 * What the calling app's signed context says about who is acting.
 *
 * An agent call names the agent and its run (`agentId`, `runId`,
 * `toolCallId`). A person acting in the app's own UI is attested positively
 * with `actor: "human"` and names no agent or run: the app never invents
 * agent provenance for a click, and a context that merely omits the agent is
 * refused rather than read as a human (auth-and-tenancy §1, R20). Both ride
 * on a UOA delegation for the same `sub`.
 */
export type DelegatedContext = {
  kind: 'delegated'
  sub: string
  agentId: string | null
  provenance: {
    runId: string
    toolCallId: string
    requestId: string
  } | null
  binding: ContextBinding
}

/**
 * The data subject's own act (`actor: "subject"`): no `sub`, no delegation,
 * the UOA organisation and team ids, and the one tool call with its argument
 * hash. Accepted only for tools the app's registry entry allowlists.
 */
export type SubjectContext = {
  kind: 'subject'
  org: string
  team: string
  tool: string
  argsSha256: string
  requestId: string
  /** Unix milliseconds after which this context no longer verifies (`exp` plus clock tolerance). */
  verifiesUntil: number
}

export type NessieContext = DelegatedContext | SubjectContext

export type NessieContextOptions = {
  jwks?: JWTVerifyGetKey
  jwksUrl?: string | URL
  audience: string
  issuer: string
  now: Date
}

function resolveJwks(options: NessieContextOptions): JWTVerifyGetKey {
  if (options.jwks !== undefined) return options.jwks
  if (options.jwksUrl === undefined) throw new Error('A context JWKS resolver or URL is required')
  const url = options.jwksUrl instanceof URL ? options.jwksUrl.href : new URL(options.jwksUrl).href
  const existing = remoteJwksByUrl.get(url)
  if (existing !== undefined) return existing
  const created = createRemoteJWKSet(options.jwksUrl instanceof URL ? options.jwksUrl : new URL(url))
  remoteJwksByUrl.set(url, created)
  return created
}

function subjectContext(claims: ContextClaims): SubjectContext {
  if (
    claims.sub !== undefined || claims.delegation_jti !== undefined
    || claims.agentId !== undefined || claims.runId !== undefined || claims.toolCallId !== undefined
  ) throw new Error('A subject context names no person, delegation, agent or run')
  return {
    kind: 'subject',
    org: nonEmptyString(claims.org, 'org'),
    team: nonEmptyString(claims.team, 'team'),
    tool: nonEmptyString(claims.tool, 'tool'),
    argsSha256: sha256Hex(claims.args_sha256, 'args_sha256'),
    requestId: claims.requestId,
    verifiesUntil: (claims.exp + CLOCK_TOLERANCE_SECONDS) * 1000,
  }
}

function delegatedContext(claims: ContextClaims): DelegatedContext {
  if (claims.sub === undefined) throw new Error('A delegated context names its UOA subject')
  const binding: ContextBinding = {
    delegationJti: claims.delegation_jti ?? null,
    tool: claims.tool ?? null,
    argsSha256: claims.args_sha256 ?? null,
  }
  if (claims.actor === 'human') {
    if (claims.agentId !== undefined || claims.runId !== undefined || claims.toolCallId !== undefined) {
      throw new Error('A human context names no agent or run')
    }
    return { kind: 'delegated', sub: claims.sub, agentId: null, provenance: null, binding }
  }
  if (claims.agentId === undefined || claims.runId === undefined || claims.toolCallId === undefined) {
    throw new Error('An agent context names its agent, run and tool call')
  }
  return {
    kind: 'delegated',
    sub: claims.sub,
    agentId: claims.agentId,
    provenance: {
      runId: claims.runId,
      toolCallId: claims.toolCallId,
      requestId: claims.requestId,
    },
    binding,
  }
}

export async function verifyNessieContext(
  token: string,
  options: NessieContextOptions,
): Promise<NessieContext> {
  const verified = await jwtVerify(token, resolveJwks(options), {
    algorithms: ['RS256'],
    issuer: options.issuer,
    audience: options.audience,
    currentDate: options.now,
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
  })
  const claims = parseContextClaims(verified.payload)
  if (claims.exp <= claims.iat || claims.exp - claims.iat > MAX_TOKEN_TTL_SECONDS) {
    throw new Error('Context lifetime exceeds 300 seconds')
  }
  const now = Math.floor(options.now.getTime() / 1000)
  if (claims.iat > now + CLOCK_TOLERANCE_SECONDS) throw new Error('Context issued in the future')
  return claims.actor === 'subject' ? subjectContext(claims) : delegatedContext(claims)
}

/** True when a delegated context commits to exactly this delegation and invocation (R21). */
export function bindsInvocation(
  binding: ContextBinding,
  expected: { delegationJti: string; tool: string; argsSha256: string },
): boolean {
  return binding.delegationJti === expected.delegationJti
    && binding.tool === expected.tool
    && binding.argsSha256 === expected.argsSha256
}
