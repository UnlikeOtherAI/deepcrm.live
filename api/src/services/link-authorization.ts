import type { Db, Prisma } from '@deepcrm/db'
import type { LoadedSchema, RecordTx, ResolvedLinkOperation } from '@deepcrm/schema-engine'
import { AttributeSpec, ErrorCode, onBehalfOfUserId, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import type { LinkDescriptor } from './link-idempotency.js'
import { loadPolicyEvaluator, type PolicyEvaluator, type PolicyRequest, type PolicyScopeRef } from './policy.js'
import { findVisibleRecords, type VisibleRecord } from './record-visibility.js'

export type LinkAuthTx = Pick<RecordTx, 'record'> & Pick<Db, 'policyRule'>

export class DeferredLinkPolicyError extends Error {
  constructor(
    readonly causeError: ServiceError,
    readonly descriptor: LinkDescriptor,
  ) {
    super(causeError.message)
  }
}

export function linkAuditMetadata(ctx: ActorContext): Prisma.InputJsonObject {
  return { app: ctx.app, actChain: ctx.actChain, provenance: ctx.provenance }
}

export async function writeLinkDeniedAudit(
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
    metadata: linkAuditMetadata(ctx),
    requestId: ctx.requestId,
    ipAddress: null,
    userAgent: null,
  }))
}

export async function authorizeLinkRequest(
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
  await writeLinkDeniedAudit(deps, ctx, descriptor)
  throw new ServiceError(
    rejected.decision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
    'Link operation is not permitted',
    { resource: rejected.request.resourceType, action: rejected.request.action },
  )
}

export async function requireVisibleLinkBatch(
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

export function relationBySlug(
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

export async function authorizeResolvedLink(
  tx: LinkAuthTx,
  ctx: ActorContext,
  schema: LoadedSchema,
  descriptor: LinkDescriptor,
  resolved: ResolvedLinkOperation,
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const records = await requireVisibleLinkBatch(tx, ctx, resolved.endpointRecordIds)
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

export async function authorizeReplayLinkEndpoints(
  tx: LinkAuthTx,
  ctx: ActorContext,
  schema: LoadedSchema,
  descriptor: LinkDescriptor,
  relationSlug: string,
  endpointIds: readonly string[],
  data: Record<string, unknown> | undefined,
): Promise<void> {
  const relation = relationBySlug(schema, relationSlug)
  await authorizeResolvedLink(tx, ctx, schema, descriptor, {
    relationTypeId: relation.id,
    endpointRecordIds: [...endpointIds],
    conflictLinkIds: [],
  }, data)
}
