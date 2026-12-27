import { createHash } from 'node:crypto'

import { canonicalJson, type Db } from '@deepcrm/db'
import {
  ErrorCode,
  ServiceError,
  type ActorContext,
  type DelegatedPrincipal,
  type SubjectPrincipal,
} from '@deepcrm/schemas'
import type { LoadedSchema } from '@deepcrm/schema-engine'

// A context lives at most 300 s and verifies with 30 s of clock skew either side.
const REQUEST_REPLAY_TTL_MS = 360_000

export class TokenVersionRegressionError extends Error {
  constructor() {
    super('Token version regressed')
  }
}

type ActorRef = { type: 'human' | 'agent'; id: string }
type RecordInput = {
  objectType: string
  data: Record<string, unknown>
  owner?: ActorRef | null
  visibleTo?: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseActor(value: unknown): ActorRef | null {
  if (!isRecord(value)) return null
  const type = value['type']
  const id = value['id']
  if ((type === 'human' || type === 'agent') && typeof id === 'string' && id !== '') {
    return { type, id }
  }
  return null
}

function actorsFromValue(value: unknown, multi: boolean): ActorRef[] {
  if (value === null || value === undefined) return []
  if (multi) return Array.isArray(value) ? value.flatMap((item) => parseActor(item) ?? []) : []
  const actor = parseActor(value)
  return actor === null ? [] : [actor]
}

function stableHash(value: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

export function expectedToolInvocation(
  body: unknown,
): { tool: string; argsSha256: string; replayBounded: boolean } | undefined {
  if (!isRecord(body) || body['method'] !== 'tools/call') return undefined
  const params = body['params']
  if (!isRecord(params) || typeof params['name'] !== 'string') return undefined
  const rawArgs = params['arguments']
  const args = rawArgs === undefined ? {} : rawArgs
  if (!isRecord(args)) return undefined
  const tool = params['name']
  return {
    tool,
    argsSha256: stableHash(args),
    replayBounded: isReplayBoundedTool(tool),
  }
}

/** Destructive calls, whose context `requestId` is consumed once (auth-and-tenancy §1). */
function isReplayBoundedTool(tool: string): boolean {
  return tool === 'crm_merge_records'
    || tool === 'crm_unmerge'
    || tool === 'crm_record_delete'
    || tool === 'crm_record_erase'
    || tool === 'crm_export'
    || tool === 'crm_webhook_set'
    || tool === 'crm_webhook_delete'
}

export async function enforceTokenVersion(
  db: Db,
  principal: DelegatedPrincipal,
): Promise<void> {
  if (principal.tokenVersion === null) return
  const rows = await db.$queryRaw<Array<{ token_version: bigint }>>`
    INSERT INTO principal_token_versions (uoa_user_id, token_version)
    VALUES (${principal.uoaUserId}, ${principal.tokenVersion})
    ON CONFLICT (uoa_user_id) DO UPDATE
      SET token_version = EXCLUDED.token_version, updated_at = now()
      WHERE principal_token_versions.token_version <= EXCLUDED.token_version
    RETURNING token_version
  `
  if (rows.length !== 1) throw new TokenVersionRegressionError()
}

export async function recordPrincipalSeen(
  db: Db,
  ctx: ActorContext,
  principal: DelegatedPrincipal,
): Promise<void> {
  await enforceTokenVersion(db, principal)
  const bucket = Math.floor(ctx.now.getTime() / 30_000)
  const idempotencyKey = `deliver-resume:${ctx.tenant.teamId}:${principal.uoaUserId}:${bucket}`
  const payload = JSON.stringify(ctx.tenant)
  const visibleAt = new Date(0)
  await db.$executeRaw`
    WITH seen AS (
      INSERT INTO principal_last_seen (team_id, uoa_user_id, last_seen_at)
      VALUES (${ctx.tenant.teamId}::uuid, ${principal.uoaUserId}, ${ctx.now})
      ON CONFLICT (team_id, uoa_user_id) DO UPDATE
        SET last_seen_at = EXCLUDED.last_seen_at
      RETURNING team_id
    )
    INSERT INTO queue_jobs (
      id, organization_id, team_id, type, priority, payload,
      idempotency_key, max_attempts, visible_at, created_at, updated_at
    )
    SELECT
      gen_random_uuid(),
      ${ctx.tenant.organizationId}::uuid,
      ${ctx.tenant.teamId}::uuid,
      'change.deliver',
      100,
      ${payload}::jsonb,
      ${idempotencyKey},
      6,
      ${visibleAt},
      CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP
    WHERE EXISTS (
      SELECT 1 FROM webhooks w
      WHERE w.organization_id = ${ctx.tenant.organizationId}::uuid
        AND w.team_id = ${ctx.tenant.teamId}::uuid
        AND w.active = true
        AND w.subscribing_uoa_user_id = ${principal.uoaUserId}
    )
    ON CONFLICT (idempotency_key) DO NOTHING
  `
}

export async function consumeSeenRequestId(
  db: Db,
  ctx: ActorContext,
  tool: string,
  argsSha256: string,
): Promise<boolean> {
  const requestId = ctx.provenance?.requestId ?? ctx.requestId
  return consumeRequestId(db, ctx, requestId, tool, argsSha256, new Date(ctx.now.getTime() + REQUEST_REPLAY_TTL_MS))
}

// The writes a subject may make: a subject context rides on no delegation.
const SUBJECT_WRITES: ReadonlySet<string> = new Set(['crm_consent_set', 'crm_intake_submit'])

/**
 * Whether this call's request id is consumed once: every destructive call,
 * and a subject-attested write — a subject context rides on no delegation,
 * so its signed `requestId` is the only replay bound it has.
 */
export function isReplayBounded(
  principal: { kind: 'delegated' | 'subject' },
  invocation: { tool: string; replayBounded: boolean },
): boolean {
  return invocation.replayBounded || (principal.kind === 'subject' && SUBJECT_WRITES.has(invocation.tool))
}

/** A subject attestation is consumed under the request id its app signed. */
export async function consumeSubjectRequestId(
  db: Db,
  ctx: ActorContext,
  principal: SubjectPrincipal,
): Promise<boolean> {
  // Held until the context stops verifying (its `exp` plus clock tolerance),
  // so a captured subject context cannot be replayed in the tail.
  const expiresAt = new Date(Math.max(principal.replayUntil, ctx.now.getTime() + REQUEST_REPLAY_TTL_MS))
  return consumeRequestId(db, ctx, principal.requestId, principal.tool, principal.argsSha256, expiresAt)
}

async function consumeRequestId(
  db: Db,
  ctx: ActorContext,
  requestId: string,
  tool: string,
  argsSha256: string,
  expiresAt: Date,
): Promise<boolean> {
  const now = ctx.now
  const inserted = await db.$queryRaw<Array<{ request_id: string }>>`
    INSERT INTO seen_request_ids (
      organization_id, team_id, app, request_id, tool, args_sha256, seen_at, expires_at
    ) VALUES (
      ${ctx.tenant.organizationId}::uuid, ${ctx.tenant.teamId}::uuid, ${ctx.app},
      ${requestId}, ${tool}, ${argsSha256}, ${now}, ${expiresAt}
    )
    ON CONFLICT (team_id, request_id) DO UPDATE
      SET organization_id = EXCLUDED.organization_id,
          app = EXCLUDED.app,
          tool = EXCLUDED.tool,
          args_sha256 = EXCLUDED.args_sha256,
          seen_at = EXCLUDED.seen_at,
          expires_at = EXCLUDED.expires_at
      WHERE seen_request_ids.expires_at <= ${now}
    RETURNING request_id
  `
  return inserted.length === 1
}

function actorReferenceValues(schema: LoadedSchema, input: RecordInput): ActorRef[] {
  const objectType = schema.objectTypesBySlug.get(input.objectType)
  if (objectType === undefined) return []
  return objectType.attributes.flatMap((attribute) => {
    if (attribute.type !== 'actor_reference') return []
    return actorsFromValue(input.data[attribute.slug], attribute.isMulti)
  })
}

function agentReferenceAllowed(ctx: ActorContext, id: string): boolean {
  return id.startsWith(`agent:${ctx.app}:`) || (ctx.actor.type === 'agent' && id === ctx.actor.id)
}

export async function validateActorReferences(
  db: Pick<Db, 'principalLastSeen'>,
  ctx: ActorContext,
  schema: LoadedSchema,
  input: RecordInput,
): Promise<void> {
  const actors = [
    ...(input.owner === undefined || input.owner === null ? [] : [input.owner]),
    ...actorReferenceValues(schema, input),
  ]
  const humanIds = new Set([
    ...(input.visibleTo ?? []),
    ...actors.flatMap((actor) => (actor.type === 'human' ? [actor.id] : [])),
  ])
  const badAgent = actors.find((actor) => actor.type === 'agent' && !agentReferenceAllowed(ctx, actor.id))
  if (badAgent !== undefined) {
    throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Actor reference is invalid', {
      issues: [{ path: '', message: 'Agent actor references must use the current app namespace' }],
    })
  }
  if (ctx.onBehalfOf !== null) humanIds.delete(ctx.onBehalfOf.uoaUserId)
  if (humanIds.size === 0) return
  const seen = await db.principalLastSeen.findMany({
    where: { teamId: ctx.tenant.teamId, uoaUserId: { in: [...humanIds] } },
    select: { uoaUserId: true },
  })
  const seenIds = new Set(seen.map((row) => row.uoaUserId))
  const unseen = [...humanIds].find((id) => !seenIds.has(id))
  if (unseen === undefined) return
  throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Actor reference is invalid', {
    issues: [{ path: '', message: 'Human actor reference has not been seen in this team' }],
  })
}
