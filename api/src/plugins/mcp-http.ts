import {
  authenticate,
  parseAppRegistry,
  type AuthenticationFailure,
  type AppRegistry,
} from '@deepcrm/mcp-inbound'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { ServiceError, type ActorContext, type Principal } from '@deepcrm/schemas'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AppDeps } from '../deps.js'
import type { Env } from '../env.js'
import {
  buildMcpServer, installTransportResultWrapper, renderToolsListSse,
} from '../mcp/server.js'
import type { ToolExposure } from '../mcp/tools/register.js'
import { buildActorContext, buildActorContextFromResolution } from '../services/context.js'
import { resolveCachedDelegatedAndRecordSeen } from '../services/tenancy.js'
import {
  consumeSeenRequestId,
  consumeSubjectRequestId,
  expectedToolInvocation,
  isReplayBounded,
  recordPrincipalSeen,
  TokenVersionRegressionError,
} from '../services/principals.js'
import { answerTenantRefusal } from './mcp-refusal.js'

const PROVISION_WINDOW_MS = 60_000
const PROVISION_LIMIT_PER_APP = 30
const MAX_TRACKED_APPS = 1_000
type AuthAuditReason = AuthenticationFailure
  | 'invalid_invocation'
  | 'token_version_regression'
  | 'request_replay'

type ProvisionWindow = {
  count: number
  resetsAt: number
}

class ProvisioningRateLimiter {
  private readonly windows = new Map<string, ProvisionWindow>()

  allow(app: string, now: number): boolean {
    const current = this.windows.get(app)
    if (current === undefined || current.resetsAt <= now) {
      this.windows.delete(app)
      this.windows.set(app, { count: 1, resetsAt: now + PROVISION_WINDOW_MS })
      this.trim()
      return true
    }
    if (current.count >= PROVISION_LIMIT_PER_APP) return false
    current.count += 1
    this.windows.delete(app)
    this.windows.set(app, current)
    return true
  }

  private trim(): void {
    while (this.windows.size > MAX_TRACKED_APPS) {
      const oldest = this.windows.keys().next().value
      if (oldest === undefined) return
      this.windows.delete(oldest)
    }
  }
}

function registry(env: Env): AppRegistry {
  return parseAppRegistry(env.DEEPCRM_APPS ?? '{}')
}

function uoaIssuer(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl
}

function unauthorized(reply: FastifyReply, env: Env): FastifyReply {
  const metadata = new URL('/.well-known/oauth-protected-resource', env.DEEPCRM_API_PUBLIC_URL)
  return reply
    .code(401)
    .header('WWW-Authenticate', `Bearer resource_metadata="${metadata.href}"`)
    .send({ error: 'unauthorized' })
}

function userAgent(request: FastifyRequest): string | null {
  const value = request.headers['user-agent']
  return typeof value === 'string' ? value.slice(0, 512) : null
}

async function auditAuthFailure(
  deps: AppDeps,
  request: FastifyRequest,
  reason: AuthAuditReason,
): Promise<void> {
  await deps.db.$transaction((tx) => deps.writeAudit(tx, {
    organizationId: null,
    teamId: null,
    actorType: 'system',
    actorId: 'mcp-auth',
    onBehalfOf: null,
    action: 'auth.failed',
    resourceType: 'mcp',
    resourceId: null,
    outcome: 'denied',
    reason,
    metadata: { stage: 'mcp_http' },
    requestId: request.id,
    ipAddress: request.ip,
    userAgent: userAgent(request),
  }))
}

function toolsListFastId(request: FastifyRequest): string | number | null {
  const body = request.body
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const record = body as Record<string, unknown>
  if (record['jsonrpc'] !== '2.0' || record['method'] !== 'tools/list') return null
  const id = record['id']
  if (typeof id !== 'string' && typeof id !== 'number') return null
  const accept = request.headers.accept ?? ''
  const contentType = request.headers['content-type'] ?? ''
  if (
    !contentType.includes('application/json')
    || !accept.includes('application/json')
    || !accept.includes('text/event-stream')
  ) {
    return null
  }
  return id
}

function toolExposure(principal: Principal): ToolExposure {
  return principal.kind === 'subject' ? { kind: 'only', tool: principal.tool } : { kind: 'all' }
}

async function consumeReplay(deps: AppDeps, ctx: ActorContext, principal: Principal, tool: string, args: string) {
  return principal.kind === 'subject'
    ? consumeSubjectRequestId(deps.db, ctx, principal)
    : consumeSeenRequestId(deps.db, ctx, tool, args)
}

async function isFirstContact(deps: AppDeps, externalTeamId: string): Promise<boolean> {
  const existing = await deps.db.team.findUnique({
    where: { externalTeamId },
    select: { id: true },
  })
  return existing === null
}

async function handleMcp(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AppDeps,
  env: Env,
  apps: AppRegistry,
  limiter: ProvisioningRateLimiter,
): Promise<void> {
  const requestId = request.id
  let invocation: ReturnType<typeof expectedToolInvocation> | undefined
  try {
    invocation = expectedToolInvocation(request.body)
  } catch {
    await auditAuthFailure(deps, request, 'invalid_invocation')
    unauthorized(reply, env)
    return
  }
  const principalResult = await authenticate(request.headers, {
    requireAuth: env.REQUIRE_AUTH,
    directClients: env.DEEPCRM_DIRECT_CLIENTS,
    requestId,
    apps,
    uoa: {
      issuer: uoaIssuer(env.UOA_BASE_URL),
      audience: env.DEEPCRM_API_PUBLIC_URL,
      jwksUrl: new URL('/oauth/jwks.json', env.UOA_BASE_URL),
      now: deps.clock(),
    },
    contextAudience: env.DEEPCRM_API_PUBLIC_URL,
    expectedTool: invocation === undefined
      ? undefined
      : { tool: invocation.tool, argsSha256: invocation.argsSha256 },
  })
  if (!principalResult.ok) {
    await auditAuthFailure(deps, request, principalResult.reason)
    unauthorized(reply, env)
    return
  }

  const principal = principalResult.principal
  // A subject attestation names exactly one call; a batch could carry calls
  // its binding never saw.
  if (principal.kind === 'subject' && Array.isArray(request.body)) {
    await auditAuthFailure(deps, request, 'subject_tool_mismatch')
    unauthorized(reply, env)
    return
  }
  // buildActorContext is the single tenancy-resolution seam: it provisions a
  // verified first-contact team for a person, and finds only an existing one
  // for a subject-attested call, before returning the request-scoped context.
  let ctx: Awaited<ReturnType<typeof buildActorContext>>
  try {
    const now = deps.clock()
    const cachedResolution = principal.kind === 'delegated'
      ? await resolveCachedDelegatedAndRecordSeen(deps, principal, now)
      : null
    if (cachedResolution !== null) {
      ctx = buildActorContextFromResolution(cachedResolution, principal, requestId, now)
    } else {
      if (
        principal.kind === 'delegated'
        && await isFirstContact(deps, principal.uoaTeamId)
        && !limiter.allow(principal.app, deps.clock().getTime())
      ) {
        await reply.code(429).header('Retry-After', '60').send({ error: 'provisioning_rate_limited' })
        return
      }
      ctx = await buildActorContext(deps, principal, requestId)
      if (principal.kind === 'delegated') await recordPrincipalSeen(deps.db, ctx, principal)
    }
    if (
      env.REQUIRE_AUTH
      && invocation !== undefined
      && isReplayBounded(principal, invocation)
      && !await consumeReplay(deps, ctx, principal, invocation.tool, invocation.argsSha256)
    ) {
      await auditAuthFailure(deps, request, 'request_replay')
      unauthorized(reply, env)
      return
    }
  } catch (error) {
    if (error instanceof TokenVersionRegressionError) {
      await auditAuthFailure(deps, request, 'token_version_regression')
      unauthorized(reply, env)
      return
    }
    if (error instanceof ServiceError) {
      await answerTenantRefusal(reply, request.body, error, requestId)
      return
    }
    throw error
  }
  const exposure = toolExposure(principal)
  const fastToolsListId = toolsListFastId(request)
  if (fastToolsListId !== null) {
    await reply
      .code(200)
      .header('content-type', 'text/event-stream')
      .header('cache-control', 'no-cache')
      .header('connection', 'keep-alive')
      .send(renderToolsListSse(exposure, deps.version, fastToolsListId))
    return
  }
  const server = buildMcpServer(ctx, deps, exposure)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  installTransportResultWrapper(transport, deps.version)
  try {
    await server.connect(transport)
    await transport.handleRequest(request.raw, reply.raw, request.body)
    reply.hijack()
  } finally {
    await server.close()
  }
}

export function registerMcpHttpPlugin(app: FastifyInstance, deps: AppDeps, env: Env): void {
  const apps = registry(env)
  const limiter = new ProvisioningRateLimiter()

  app.post('/mcp', async (request, reply) => {
    await handleMcp(request, reply, deps, env, apps, limiter)
  })
  app.get('/mcp', async (_request, reply) => {
    await reply.code(405).header('Allow', 'POST').send({ error: 'method_not_allowed' })
  })
  app.delete('/mcp', async (_request, reply) => {
    await reply.code(405).header('Allow', 'POST').send({ error: 'method_not_allowed' })
  })
}
