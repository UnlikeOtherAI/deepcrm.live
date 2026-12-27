import {
  tenantWhere,
  type Db,
  type Prisma,
} from '@deepcrm/db'
import type { QueueEnqueueTx } from '@deepcrm/queue'
import {
  linkRecords as engineLinkRecords,
  unlinkRecords as engineUnlinkRecords,
  writeChangesWithTeamState,
  type LinkInput,
  type LinkOperationResult,
  type LoadedSchema,
  type RecordTx,
  type ResolvedLinkOperation,
} from '@deepcrm/schema-engine'
import { onBehalfOfUserId, AttributeSpec, ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import { loadRequestSchema } from './context.js'
import {
  linkArgumentHash,
  reserveLinkReplay,
  storeLinkReplay,
  type LinkDescriptor,
} from './link-idempotency.js'
import { presentLink, type PublicLink } from './link-presenter.js'
import { loadPolicyEvaluator, type PolicyEvaluator, type PolicyRequest, type PolicyScopeRef } from './policy.js'
import { recordBoundary } from './record-boundary.js'
import { findVisibleRecord, findVisibleRecords, type VisibleRecord } from './record-visibility.js'
import { enqueueRecordMutationEffects } from './record-mutation-effects.js'

type LinkServiceTx = RecordTx & QueueEnqueueTx & Pick<Db, 'webhook' | 'list' | 'attribute' | 'policyRule'>
class DeferredLinkPolicyError extends Error {
  constructor(
    readonly causeError: ServiceError,
    readonly descriptor: LinkDescriptor,
  ) {
    super(causeError.message)
  }
}
type CommonInput = { idempotencyKey?: string; reason?: string }
export type LinkRecordsServiceInput = LinkInput & CommonInput
type UnlinkById = {
  linkId: string; relationType?: never; fromRecordId?: never; toRecordId?: never
}
type UnlinkByTriple = {
  linkId?: never; relationType: string; fromRecordId: string; toRecordId: string
}
export type UnlinkRecordsServiceInput = (UnlinkById | UnlinkByTriple) & CommonInput

export type LinkServiceResult = {
  link: PublicLink
  ended_links: string[]
  changed: boolean
}

type ResolvedTarget = {
  relationType: string
  fromRecordId: string
  toRecordId: string
  linkId: string | null
}

async function serviceResult(
  tx: LinkServiceTx,
  ctx: ActorContext,
  result: LinkOperationResult,
): Promise<LinkServiceResult> {
  return {
    link: await presentLink(tx, ctx, result.link.id),
    ended_links: [...result.endedLinks],
    changed: result.changes.length > 0,
  }
}

function auditMetadata(ctx: ActorContext): Prisma.InputJsonObject {
  return { app: ctx.app, actChain: ctx.actChain, provenance: ctx.provenance }
}

async function writeDeniedAudit(
  deps: AppDeps,
  ctx: ActorContext,
  descriptor: LinkDescriptor,
): Promise<void> {
  await deps.db.$transaction((tx) => deps.writeAudit(tx, {
    organizationId: ctx.tenant.organizationId,
    teamId: ctx.tenant.teamId,
    actorType: ctx.actor.type,
    actorId: ctx.actor.id,
    onBehalfOf: onBehalfOfUserId(ctx),
    action: descriptor.tool,
    resourceType: 'link',
    resourceId: descriptor.resourceId,
    outcome: 'denied',
    reason: descriptor.reason ?? null,
    metadata: auditMetadata(ctx),
    requestId: ctx.requestId,
    ipAddress: null,
    userAgent: null,
  }))
}

async function authorize(
  deps: AppDeps,
  ctx: ActorContext,
  descriptor: LinkDescriptor,
  requests: readonly PolicyRequest[],
  bypassCache = false,
): Promise<void> {
  const evaluator = await loadPolicyEvaluator(deps.db, ctx, requests, bypassCache)
  const checked = requests.map((request) => ({
    request,
    decision: evaluator.evaluate(request),
  }))
  const hardDenied = checked.find(({ decision }) => !decision.allowed && !decision.requiresApproval)
  const rejected = hardDenied ?? checked.find(({ decision }) => (
    !decision.allowed || decision.requiresApproval
  ))
  if (rejected === undefined) return
  await writeDeniedAudit(deps, ctx, descriptor)
  throw new ServiceError(
    rejected.decision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
    'Link operation is not permitted',
    { resource: rejected.request.resourceType, action: rejected.request.action },
  )
}

async function requireVisibleBatch(
  db: Pick<Db, 'record'>,
  ctx: ActorContext,
  ids: readonly string[],
): Promise<VisibleRecord[]> {
  const normalized = ids.map((id) => id.toLowerCase())
  const unique = [...new Set(normalized)]
  const visible = await findVisibleRecords(db, ctx, unique)
  if (visible.length !== unique.length) {
    throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  }
  const byId = new Map(visible.map((record) => [record.id.toLowerCase(), record]))
  return normalized.map((id) => {
    const found = byId.get(id)
    if (found === undefined) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
    return found
  })
}

function scopes(ctx: ActorContext, records: readonly VisibleRecord[]): PolicyScopeRef[] {
  const values: PolicyScopeRef[] = [{ scope: 'team', id: ctx.tenant.teamId }]
  for (const record of records) {
    values.push({ scope: 'object_type', id: record.objectTypeId })
    values.push({ scope: 'record', id: record.id })
  }
  const unique = new Map(values.map((value) => [`${value.scope}:${value.id}`, value]))
  return [...unique.values()]
}

function sensitiveRequests(
  relation: LoadedSchema['relationTypes'][number],
  data: Record<string, unknown> | undefined,
  policyScopes: PolicyScopeRef[],
): PolicyRequest[] {
  if (data === undefined) return []
  const specs = AttributeSpec.array().parse(relation.edgeAttributes)
  const sensitivities = new Set(specs.filter((spec) => (
    Object.hasOwn(data, spec.slug)
    && (spec.sensitivity === 'confidential' || spec.sensitivity === 'restricted')
  )).map((spec) => spec.sensitivity))
  return [...sensitivities].sort().map((sensitivity) => ({
    resourceType: 'attribute', action: 'edit', scopes: policyScopes, sensitivity,
  }))
}

function relationBySlug(
  schema: LoadedSchema,
  slug: string,
): LoadedSchema['relationTypes'][number] {
  const relation = schema.relationTypesBySlug.get(slug)
  if (relation === undefined || relation.archivedAt !== null) {
    throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Relation type is not active')
  }
  return relation
}

export function linkPolicyRequests(
  ctx: ActorContext,
  relation: LoadedSchema['relationTypes'][number],
  records: readonly VisibleRecord[],
  data: Record<string, unknown> | undefined,
): PolicyRequest[] {
  const policyScopes = scopes(ctx, records)
  return [
    ...records.map((record) => ({
      resourceType: 'record' as const,
      action: 'link' as const,
      scopes: scopes(ctx, [record]),
    })),
    { resourceType: 'link', action: 'link', scopes: policyScopes },
    ...sensitiveRequests(relation, data, policyScopes),
  ]
}

export function assertLinkPolicies(
  evaluator: PolicyEvaluator,
  requests: readonly PolicyRequest[],
): void {
  const decisions = requests.map((request) => ({ request, decision: evaluator.evaluate(request) }))
  const denied = decisions.find(({ decision }) => !decision.allowed && !decision.requiresApproval)
    ?? decisions.find(({ decision }) => !decision.allowed || decision.requiresApproval)
  if (denied === undefined) return
  throw new ServiceError(
    denied.decision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
    'Link operation is not permitted', { resource: denied.request.resourceType, action: denied.request.action },
  )
}

async function authorizeResolved(
  tx: LinkServiceTx,
  ctx: ActorContext,
  schema: LoadedSchema,
  descriptor: LinkDescriptor,
  resolved: ResolvedLinkOperation,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const records = await requireVisibleBatch(tx, ctx, resolved.endpointRecordIds)
  const relation = schema.relationTypesById.get(resolved.relationTypeId)
  if (relation === undefined) {
    throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Relation type is not active')
  }
  const requests = linkPolicyRequests(ctx, relation, records, data)
  const evaluator = await loadPolicyEvaluator(tx, ctx, requests, true)
  try {
    assertLinkPolicies(evaluator, requests)
  } catch (error) {
    if (error instanceof ServiceError && (
      error.code === ErrorCode.POLICY_DENIED || error.code === ErrorCode.APPROVAL_REQUIRED
    )) {
      throw new DeferredLinkPolicyError(error, descriptor)
    }
    throw error
  }
}

async function runWrite(
  deps: AppDeps,
  ctx: ActorContext,
  schema: LoadedSchema,
  descriptor: LinkDescriptor,
  operation: (tx: LinkServiceTx) => Promise<LinkOperationResult>,
): Promise<LinkServiceResult> {
  const hash = linkArgumentHash(descriptor.args)
  try {
    return await deps.db.$transaction(async (tx) => {
      const serviceTx: LinkServiceTx = tx
      const reservation = await reserveLinkReplay(serviceTx, ctx, descriptor, hash)
      if (reservation.kind === 'replay') return reservation.result
      const engineResult = await operation(serviceTx)
      const result = await serviceResult(serviceTx, ctx, engineResult)
      const changes = engineResult.changes.map((change) => ({
        ...change,
        reason: descriptor.reason ?? change.reason,
      }))
      const { sequences, teamState } = await writeChangesWithTeamState(serviceTx, ctx, changes)
      const lastSeq = sequences.at(-1)
      if (lastSeq !== undefined) {
        await enqueueRecordMutationEffects(
          serviceTx, ctx, sequences, engineResult.touchedRecordIds, schema, teamState,
        )
      }
      await storeLinkReplay(serviceTx, ctx, reservation, result)
      if (lastSeq === undefined) return result
      await deps.writeAudit(serviceTx, {
        organizationId: ctx.tenant.organizationId,
        teamId: ctx.tenant.teamId,
        actorType: ctx.actor.type,
        actorId: ctx.actor.id,
        onBehalfOf: onBehalfOfUserId(ctx),
        action: descriptor.tool,
        resourceType: 'link',
        resourceId: result.link.id,
        outcome: 'success',
        reason: descriptor.reason ?? null,
        metadata: auditMetadata(ctx),
        requestId: ctx.requestId,
        ipAddress: null,
        userAgent: null,
      })
      return result
    })
  } catch (error) {
    if (error instanceof DeferredLinkPolicyError) {
      await writeDeniedAudit(deps, ctx, error.descriptor)
      throw error.causeError
    }
    throw error
  }
}

async function resolveUnlinkTarget(
  deps: AppDeps,
  ctx: ActorContext,
  input: UnlinkRecordsServiceInput,
): Promise<ResolvedTarget> {
  if (input.linkId === undefined) {
    return {
      relationType: input.relationType,
      fromRecordId: input.fromRecordId,
      toRecordId: input.toRecordId,
      linkId: null,
    }
  }
  const link = await deps.db.recordLink.findFirst({
    where: { ...tenantWhere(ctx.tenant), id: input.linkId },
    select: {
      id: true,
      fromRecordId: true,
      toRecordId: true,
      relationType: { select: { slug: true } },
    },
  })
  if (link === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Link not found')
  return {
    relationType: link.relationType.slug,
    fromRecordId: link.fromRecordId,
    toRecordId: link.toRecordId,
    linkId: link.id,
  }
}

async function redactInvisibleCardinality(
  deps: AppDeps,
  ctx: ActorContext,
  error: unknown,
): Promise<never> {
  if (!(error instanceof ServiceError) || error.code !== ErrorCode.CARDINALITY_VIOLATION) {
    throw error
  }
  const linkId = error.details['link_id']
  if (typeof linkId !== 'string') throw error
  const link = await deps.db.recordLink.findFirst({
    where: { ...tenantWhere(ctx.tenant), id: linkId },
    select: { fromRecordId: true, toRecordId: true },
  })
  if (link === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  const visible = await Promise.all([
    findVisibleRecord(deps.db, ctx, link.fromRecordId),
    findVisibleRecord(deps.db, ctx, link.toRecordId),
  ])
  if (visible.some((record) => record === null)) {
    throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  }
  throw error
}

export function linkRecords(
  deps: AppDeps,
  ctx: ActorContext,
  input: LinkRecordsServiceInput,
): Promise<LinkServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    try {
      const [schema, initialRecords] = await Promise.all([
        loadRequestSchema(deps, ctx),
        requireVisibleBatch(deps.db, ctx, [input.fromRecordId, input.toRecordId]),
      ])
      const { idempotencyKey, reason, ...engineInput } = input
      const descriptor: LinkDescriptor = {
        tool: 'crm_link',
        args: {
          relationType: input.relationType,
          fromRecordId: input.fromRecordId,
          toRecordId: input.toRecordId,
          ...(input.data === undefined ? {} : { data: input.data }),
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(reason === undefined ? {} : { reason }),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        },
        idempotencyKey,
        reason,
        resourceId: null,
      }
      const relation = relationBySlug(schema, input.relationType)
      await authorize(deps, ctx, descriptor, linkPolicyRequests(
        ctx, relation, initialRecords, input.data,
      ))
      return runWrite(deps, ctx, schema, descriptor, (tx) => engineLinkRecords(
        tx,
        ctx,
        schema,
        engineInput,
        (resolved) => authorizeResolved(
          tx, ctx, schema, descriptor, resolved, input.data,
        ),
      ))
    } catch (error) {
      return redactInvisibleCardinality(deps, ctx, error)
    }
  })
}

export function unlinkRecords(
  deps: AppDeps,
  ctx: ActorContext,
  input: UnlinkRecordsServiceInput,
): Promise<LinkServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    try {
      const target = await resolveUnlinkTarget(deps, ctx, input)
      const [schema, initialRecords] = await Promise.all([
        loadRequestSchema(deps, ctx),
        requireVisibleBatch(deps.db, ctx, [target.fromRecordId, target.toRecordId]),
      ])
      const descriptor: LinkDescriptor = {
        tool: 'crm_unlink',
        args: {
          ...(input.linkId === undefined
            ? {
                relationType: input.relationType,
                fromRecordId: input.fromRecordId,
                toRecordId: input.toRecordId,
              }
            : { linkId: input.linkId }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
        resourceId: target.linkId,
      }
      const relation = relationBySlug(schema, target.relationType)
      await authorize(
        deps,
        ctx,
        descriptor,
        linkPolicyRequests(ctx, relation, initialRecords, undefined),
      )
      return runWrite(deps, ctx, schema, descriptor, (tx) => engineUnlinkRecords(
        tx,
        ctx,
        schema,
        target.relationType,
        target.fromRecordId,
        target.toRecordId,
        (resolved) => authorizeResolved(
          tx, ctx, schema, descriptor, resolved, undefined,
        ),
      ))
    } catch (error) {
      return redactInvisibleCardinality(deps, ctx, error)
    }
  })
}
