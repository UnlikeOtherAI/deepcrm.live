import { requireOnBehalfOf, onBehalfOfUserId, ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'
import {
  applyTemplate,
  archiveAttributeGroup,
  archiveAttribute,
  archiveObjectType,
  archiveRelationType,
  defineAttributeGroup,
  defineAttribute,
  defineDerivedAttribute,
  defineObjectType,
  defineObjectTypeWithAttributes,
  defineRelationType,
  loadSchema,
  listTemplates,
  cancelMatchingRules,
  reorderAttributeGroups,
  retryMatchingRules,
  setMatchingRules,
  updateAttribute,
  updateDerivedAttribute,
  updateObjectType,
  updateRelationType,
  type LoadedObjectType,
  type LoadedSchema,
  type MatchingBackfillIdentity,
  type SchemaTx,
} from '@deepcrm/schema-engine'
import { Prisma, tenantWhere } from '@deepcrm/db'
import type { AppDeps } from '../deps.js'
import type { ApprovalConsumption } from './approvals.js'
import { clearRequestSchemaVersion, loadRequestSchema } from './context.js'
import { listLists, listViews } from './lists.js'
import { checkPolicy, loadPolicyEvaluator } from './policy.js'

async function loadSchemaWithLiveDerivations(
  deps: AppDeps,
  ctx: ActorContext,
  options: { refreshVersion?: boolean } = {},
): Promise<LoadedSchema> {
  const schema = await loadRequestSchema(deps, ctx, options)
  const hasDerived = schema.objectTypes.some((ot) => ot.attributes.some(
    (attr) => attr.derivation !== undefined && attr.derivation !== null,
  ))
  if (!hasDerived) return schema
  return loadSchema(deps.db, ctx.tenant, { useCache: false })
}

export function getSchema(
  deps: AppDeps,
  ctx: ActorContext,
  objectType?: undefined,
  options?: { refreshVersion?: boolean },
): Promise<LoadedSchema>
export function getSchema(
  deps: AppDeps,
  ctx: ActorContext,
  objectType: string,
  options?: { refreshVersion?: boolean },
): Promise<LoadedObjectType>
export async function getSchema(
  deps: AppDeps,
  ctx: ActorContext,
  objectType?: string,
  options: { refreshVersion?: boolean } = {},
): Promise<LoadedSchema | LoadedObjectType> {
  const [schema] = await Promise.all([
    loadSchemaWithLiveDerivations(deps, ctx, options),
    requireSchemaView(deps, ctx),
  ])
  if (objectType === undefined) return schema
  const selected = schema.objectTypesBySlug.get(objectType)
  if (selected === undefined) {
    throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Unknown object type')
  }
  return selected
}

/** Single-query schema + lists + views overview for `crm_schema_get` and `crm://schema`. */
export async function getSchemaOverview(deps: AppDeps, ctx: ActorContext) {
  const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
  const [schema, evaluator] = await Promise.all([
    loadRequestSchema(deps, ctx),
    loadPolicyEvaluator(deps.db, ctx, [
      { resourceType: 'schema', action: 'view', scopes: teamScopes },
      { resourceType: 'list', action: 'view', scopes: teamScopes },
      { resourceType: 'view', action: 'view', scopes: teamScopes },
    ]),
  ])
  const viewDecision = evaluator.evaluate({ resourceType: 'schema', action: 'view', scopes: teamScopes })
  if (!viewDecision.allowed || viewDecision.requiresApproval) {
    throw new ServiceError(
      viewDecision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
      'Schema access is not permitted',
    )
  }
  const [lists, views] = await Promise.all([
    listLists(deps, ctx, { schema, evaluator }),
    listViews(deps, ctx, { schema, evaluator }),
  ])
  return { schema, lists, views }
}

export async function requireSchemaView(deps: AppDeps, ctx: ActorContext): Promise<void> {
  const decision = await checkPolicy(deps.db, ctx, {
    resourceType: 'schema',
    action: 'view',
    scopes: [{ scope: 'team', id: ctx.tenant.teamId }],
  })
  if (!decision.allowed || decision.requiresApproval) throw new ServiceError(
    decision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
    'Schema access is not permitted',
  )
}

export async function requireSchemaDefine(deps: AppDeps, ctx: ActorContext): Promise<void> {
  const decision = await checkPolicy(deps.db, ctx, {
    resourceType: 'schema',
    action: 'define',
    scopes: [{ scope: 'team', id: ctx.tenant.teamId }],
  })
  if (!decision.allowed || decision.requiresApproval) throw new ServiceError(
    decision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
    'Schema definition is not permitted',
  )
}

export async function defineSchemaObject(
  deps: AppDeps,
  ctx: ActorContext,
  input: { slug: string; singularName: string; pluralName: string; description: string; icon?: string },
) {
  return runSchemaDefine(deps, ctx, (tx, actor) => defineObjectType(tx, ctx.tenant, actor, input))
}

export async function defineSchemaObjectWithAttributes(
  deps: AppDeps,
  ctx: ActorContext,
  input: Parameters<typeof defineObjectTypeWithAttributes>[3],
  approval?: ApprovalConsumption,
) {
  return runSchemaDefine(deps, ctx, (tx, author) => (
    defineObjectTypeWithAttributes(tx, ctx.tenant, author, input)
  ), approval)
}

function actor(ctx: ActorContext) {
  return {
    type: ctx.actor.type,
    id: ctx.actor.id,
    onBehalfOf: onBehalfOfUserId(ctx),
    requestId: ctx.requestId,
    provenance: ctx.provenance,
  }
}

function matchingIdentity(ctx: ActorContext): MatchingBackfillIdentity {
  if (ctx.provenance === null) {
    throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Matching rule arguments are invalid', {
      issues: [{ path: 'provenance', message: 'runId, toolCallId and requestId are required' }],
    })
  }
  return {
    onBehalfOf: requireOnBehalfOf(ctx),
    auditMetadata: { app: ctx.app, actChain: ctx.actChain, provenance: ctx.provenance },
  }
}

export async function runSchemaDefine<T>(
  deps: AppDeps,
  ctx: ActorContext,
  operation: (tx: SchemaTx, auditActor: ReturnType<typeof actor>) => Promise<T>,
  approval?: ApprovalConsumption,
): Promise<T> {
  await requireSchemaDefine(deps, ctx)
  const result = await deps.db.$transaction(async (tx) => {
    const decision = await checkPolicy(tx, ctx, {
      resourceType: 'schema',
      action: 'define',
      scopes: [{ scope: 'team', id: ctx.tenant.teamId }],
    }, true)
    if (!decision.allowed || decision.requiresApproval) {
      throw new ServiceError(
        decision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
        'Schema definition is not permitted',
      )
    }
    await approval?.consume(tx)
    return operation(tx, actor(ctx))
  }, { timeout: 30_000 })
  clearRequestSchemaVersion(ctx)
  return result
}

export const defineSchemaAttribute = (
  deps: AppDeps,
  ctx: ActorContext,
  input: Parameters<typeof defineAttribute>[3],
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps, ctx, (tx, author) => defineAttribute(tx, ctx.tenant, author, input), approval,
)

export const defineSchemaAttributeGroup = (
  deps: AppDeps,
  ctx: ActorContext,
  input: Parameters<typeof defineAttributeGroup>[3],
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps, ctx, (tx, author) => defineAttributeGroup(tx, ctx.tenant, author, input), approval,
)

export const reorderSchemaAttributeGroups = (
  deps: AppDeps,
  ctx: ActorContext,
  objectSlug: string,
  groups: readonly string[],
) => runSchemaDefine(
  deps, ctx, (tx, author) => reorderAttributeGroups(tx, ctx.tenant, author, objectSlug, groups),
)

export const archiveSchemaAttributeGroup = (
  deps: AppDeps,
  ctx: ActorContext,
  objectSlug: string,
  slug: string,
  reason?: string,
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps, ctx, (tx, author) => archiveAttributeGroup(tx, ctx.tenant, author, objectSlug, slug, reason), approval,
)

export const defineSchemaDerivedAttribute = (
  deps: AppDeps,
  ctx: ActorContext,
  input: Parameters<typeof defineDerivedAttribute>[3],
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps, ctx, (tx, author) => defineDerivedAttribute(tx, ctx.tenant, author, input), approval,
)

export const defineSchemaRelation = (
  deps: AppDeps,
  ctx: ActorContext,
  input: Parameters<typeof defineRelationType>[3],
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps, ctx, (tx, author) => defineRelationType(tx, ctx.tenant, author, input), approval,
)

export const updateSchemaObject = (
  deps: AppDeps,
  ctx: ActorContext,
  slug: string,
  input: Parameters<typeof updateObjectType>[4],
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => updateObjectType(tx, ctx.tenant, author, slug, input),
)

export const archiveSchemaObject = (
  deps: AppDeps,
  ctx: ActorContext,
  slug: string,
  reason?: string,
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => archiveObjectType(tx, ctx.tenant, author, slug, reason),
  approval,
)

export const updateSchemaAttribute = (
  deps: AppDeps,
  ctx: ActorContext,
  objectSlug: string,
  slug: string,
  input: Parameters<typeof updateAttribute>[5],
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => updateAttribute(tx, ctx.tenant, author, objectSlug, slug, input),
)

export const updateSchemaDerivedAttribute = (
  deps: AppDeps,
  ctx: ActorContext,
  objectSlug: string,
  slug: string,
  input: Parameters<typeof updateDerivedAttribute>[5],
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => updateDerivedAttribute(tx, ctx.tenant, author, objectSlug, slug, input),
)

export async function derivedRefreshStatus(
  deps: AppDeps,
  ctx: ActorContext,
  input: { objectType?: string; attribute?: string },
) {
  await requireSchemaView(deps, ctx)
  if (input.attribute !== undefined && input.objectType === undefined) {
    throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Derived status arguments are invalid', {
      issues: [{ path: '/object_type', message: 'Required when attribute is supplied' }],
    })
  }
  const schema = await loadSchema(deps.db, ctx.tenant, { useCache: false })
  const objectTypes = input.objectType === undefined
    ? schema.objectTypes
    : [schema.objectTypesBySlug.get(input.objectType)].filter((value): value is LoadedObjectType => value !== undefined)
  if (input.objectType !== undefined && objectTypes.length === 0) {
    throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Unknown object type')
  }
  const attributes = objectTypes.flatMap((objectType) => objectType.attributes)
    .filter((attribute) => attribute.derivation !== undefined && attribute.derivation !== null)
    .filter((attribute) => input.attribute === undefined || attribute.slug === input.attribute)
  if (input.attribute !== undefined && attributes.length === 0) {
    throw new ServiceError(ErrorCode.UNKNOWN_ATTRIBUTE, 'Attribute is not active in this tenant')
  }
  return { schema, attributes }
}

export const archiveSchemaAttribute = (
  deps: AppDeps,
  ctx: ActorContext,
  objectSlug: string,
  slug: string,
  reason?: string,
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => archiveAttribute(tx, ctx.tenant, author, objectSlug, slug, reason),
  approval,
)

export const updateSchemaRelation = (
  deps: AppDeps,
  ctx: ActorContext,
  slug: string,
  input: Parameters<typeof updateRelationType>[4],
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => updateRelationType(tx, ctx.tenant, author, slug, input),
)

export const archiveSchemaRelation = (
  deps: AppDeps,
  ctx: ActorContext,
  slug: string,
  reason?: string,
  approval?: ApprovalConsumption,
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => archiveRelationType(tx, ctx.tenant, author, slug, reason),
  approval,
)

export async function previewSchemaObjectArchive(
  deps: AppDeps,
  ctx: ActorContext,
  slug: string,
): Promise<{ records: number }> {
  await requireSchemaDefine(deps, ctx)
  const objectType = await deps.db.objectType.findFirst({
    where: { ...tenantWhere(ctx.tenant), slug, archivedAt: null },
    select: { id: true },
  })
  if (objectType === null) throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Unknown object type')
  const records = await deps.db.record.count({
    where: { ...tenantWhere(ctx.tenant), objectTypeId: objectType.id },
  })
  return { records }
}

export async function previewSchemaAttributeArchive(
  deps: AppDeps,
  ctx: ActorContext,
  objectSlug: string,
  slug: string,
): Promise<{ recordsWithValues: number }> {
  await requireSchemaDefine(deps, ctx)
  const objectType = await deps.db.objectType.findFirst({
    where: { ...tenantWhere(ctx.tenant), slug: objectSlug, archivedAt: null },
    select: { id: true },
  })
  if (objectType === null) throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Unknown object type')
  const attribute = await deps.db.attribute.findFirst({
    where: { ...tenantWhere(ctx.tenant), objectTypeId: objectType.id, slug, archivedAt: null },
    select: { id: true },
  })
  if (attribute === null) throw new ServiceError(ErrorCode.UNKNOWN_ATTRIBUTE, 'Unknown attribute')
  const recordsWithValues = await deps.db.record.count({
    where: {
      ...tenantWhere(ctx.tenant),
      objectTypeId: objectType.id,
      data: { path: [slug], not: Prisma.JsonNull },
    },
  })
  return { recordsWithValues }
}

export async function previewSchemaRelationArchive(
  deps: AppDeps,
  ctx: ActorContext,
  slug: string,
): Promise<{ links: number }> {
  await requireSchemaDefine(deps, ctx)
  const relationType = await deps.db.relationType.findFirst({
    where: { ...tenantWhere(ctx.tenant), slug, archivedAt: null },
    select: { id: true },
  })
  if (relationType === null) throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Unknown relation type')
  const links = await deps.db.recordLink.count({
    where: { ...tenantWhere(ctx.tenant), relationTypeId: relationType.id, activeUntil: null },
  })
  return { links }
}

export const applySchemaTemplate = (deps: AppDeps, ctx: ActorContext, slug: string) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => applyTemplate(tx, ctx.tenant, author, slug),
)

export async function listSchemaTemplates(deps: AppDeps, ctx: ActorContext) {
  await requireSchemaView(deps, ctx)
  return listTemplates()
}

export const replaceSchemaMatchingRules = (
  deps: AppDeps,
  ctx: ActorContext,
  objectSlug: string,
  input: Parameters<typeof setMatchingRules>[4],
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => setMatchingRules(tx, ctx.tenant, author, objectSlug, input, matchingIdentity(ctx)),
)

export const retrySchemaMatchingRules = (
  deps: AppDeps,
  ctx: ActorContext,
  generationId: string,
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => retryMatchingRules(tx, ctx.tenant, author, generationId, matchingIdentity(ctx)),
)

export const cancelSchemaMatchingRules = (
  deps: AppDeps,
  ctx: ActorContext,
  generationId: string,
) => runSchemaDefine(
  deps,
  ctx,
  (tx, author) => cancelMatchingRules(tx, ctx.tenant, author, generationId),
)

export function inSchemaTransaction<T>(
  deps: AppDeps,
  operation: (tx: SchemaTx) => Promise<T>,
): Promise<T> {
  return deps.db.$transaction((tx) => operation(tx), { timeout: 30_000 })
}
