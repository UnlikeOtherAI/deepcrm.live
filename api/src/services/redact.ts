import type { LoadedObjectType, LoadedSchema, QueryRecord } from '@deepcrm/schema-engine'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { PolicyEvaluator, PolicyRequest, PolicyScopeRef } from './policy.js'

type LoadedAttribute = LoadedObjectType['attributes'][number]

export type RedactionMatrix = {
  teamId: string
  deniedByRecordId: ReadonlyMap<string, ReadonlySet<string>>
  requestedAttributes?: readonly string[]
  selectedByObjectTypeId?: ReadonlyMap<string, readonly LoadedAttribute[]>
  objectSlugByObjectTypeId?: ReadonlyMap<string, string>
}

export type RecordOut = {
  id: string
  object_type: string
  display_name: string
  version: number
  data: QueryRecord['data']
  visibility: QueryRecord['visibility']
  origin: string | null
  owner: { type: 'human' | 'agent'; id: string } | null
  created_at: string
  deleted_at?: string | null
  updated_at: string
  last_activity_at: string | null
  redacted_attributes: string[]
}

const sortedAttributesCache = new WeakMap<LoadedObjectType, readonly LoadedAttribute[]>()

function objectType(schema: LoadedSchema, record: QueryRecord): LoadedObjectType {
  const found = schema.objectTypesById.get(record.objectTypeId)
  if (found === undefined) {
    throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Record object type is not in the schema')
  }
  return found
}

function allSortedAttributes(selected: LoadedObjectType): readonly LoadedAttribute[] {
  const cached = sortedAttributesCache.get(selected)
  if (cached !== undefined) return cached
  const sorted = [...selected.attributes].sort(bySlug)
  sortedAttributesCache.set(selected, sorted)
  return sorted
}

function selectedAttributes(
  selected: LoadedObjectType,
  requestedAttributes: readonly string[] | undefined,
): readonly LoadedAttribute[] {
  const sorted = allSortedAttributes(selected)
  if (requestedAttributes === undefined) return sorted
  const requested = new Set(requestedAttributes)
  return sorted.filter((attribute) => requested.has(attribute.slug))
}

function bySlug(left: LoadedAttribute, right: LoadedAttribute): number {
  return left.slug.localeCompare(right.slug)
}

function attributeViewRequest(
  ctx: ActorContext,
  record: QueryRecord,
  attribute: LoadedAttribute,
): PolicyRequest {
  const scopes: PolicyScopeRef[] = [
    { scope: 'team', id: ctx.tenant.teamId },
    { scope: 'object_type', id: record.objectTypeId },
    { scope: 'record', id: record.id },
  ]
  return {
    resourceType: 'attribute',
    action: 'view',
    scopes,
    sensitivity: attribute.sensitivity,
  }
}

export function buildRedactionMatrix(
  evaluator: PolicyEvaluator,
  ctx: ActorContext,
  schema: LoadedSchema,
  records: readonly QueryRecord[],
  requestedAttributes?: readonly string[],
): RedactionMatrix {
  const deniedByRecordId = new Map<string, ReadonlySet<string>>()
  if (records.length === 0) return { teamId: ctx.tenant.teamId, deniedByRecordId }

  const hasRecordRule = evaluator.hasRecordScopedRule('attribute', 'view')
  const selectedByObjectType = new Map<string, readonly LoadedAttribute[]>()
  const objectSlugByObjectTypeId = new Map<string, string>()
  const sharedDeniedByObjectType = hasRecordRule ? undefined : new Map<string, ReadonlySet<string>>()

  for (const record of records) {
    let selected = selectedByObjectType.get(record.objectTypeId)
    if (selected === undefined) {
      const resolvedObjectType = objectType(schema, record)
      selected = selectedAttributes(resolvedObjectType, requestedAttributes)
      selectedByObjectType.set(record.objectTypeId, selected)
      objectSlugByObjectTypeId.set(record.objectTypeId, resolvedObjectType.slug)
    }
    if (sharedDeniedByObjectType !== undefined) {
      let denied = sharedDeniedByObjectType.get(record.objectTypeId)
      if (denied === undefined) {
        const computed = new Set<string>()
        const scopes: PolicyScopeRef[] = [
          { scope: 'team', id: ctx.tenant.teamId },
          { scope: 'object_type', id: record.objectTypeId },
        ]
        const decisionBySensitivity = new Map<LoadedAttribute['sensitivity'], boolean>()
        for (const attribute of selected) {
          let allowed = decisionBySensitivity.get(attribute.sensitivity)
          if (allowed === undefined) {
            const decision = evaluator.evaluate({
              resourceType: 'attribute',
              action: 'view',
              scopes,
              sensitivity: attribute.sensitivity,
            })
            allowed = decision.allowed && !decision.requiresApproval
            decisionBySensitivity.set(attribute.sensitivity, allowed)
          }
          if (!allowed) computed.add(attribute.slug)
        }
        denied = computed
        sharedDeniedByObjectType.set(record.objectTypeId, denied)
      }
      deniedByRecordId.set(record.id, denied)
      continue
    }
    const denied = new Set<string>()
    for (const attribute of selected) {
      const decision = evaluator.evaluate(attributeViewRequest(ctx, record, attribute))
      if (!decision.allowed || decision.requiresApproval) denied.add(attribute.slug)
    }
    deniedByRecordId.set(record.id, denied)
  }
  return {
    teamId: ctx.tenant.teamId,
    deniedByRecordId,
    requestedAttributes,
    selectedByObjectTypeId: selectedByObjectType,
    objectSlugByObjectTypeId,
  }
}

function owner(record: QueryRecord): RecordOut['owner'] {
  if (record.ownerType === null || record.ownerType === 'system' || record.ownerId === null) return null
  return { type: record.ownerType, id: record.ownerId }
}

export function redactForActor(
  ctx: ActorContext,
  schema: LoadedSchema,
  record: QueryRecord,
  matrix: RedactionMatrix,
  requestedAttributes?: readonly string[],
): RecordOut {
  if (matrix.teamId !== ctx.tenant.teamId) {
    throw new ServiceError(ErrorCode.TENANT_MISMATCH, 'Redaction matrix does not match tenant')
  }
  const useCachedSelection = matrix.requestedAttributes === requestedAttributes
  let resolvedObjectType: LoadedObjectType | undefined
  const selected = (useCachedSelection ? matrix.selectedByObjectTypeId?.get(record.objectTypeId) : undefined)
    ?? selectedAttributes((resolvedObjectType = objectType(schema, record)), requestedAttributes)
  const objectSlug = matrix.objectSlugByObjectTypeId?.get(record.objectTypeId)
    ?? (resolvedObjectType ?? objectType(schema, record)).slug
  const denied = matrix.deniedByRecordId.get(record.id)
  if (denied === undefined) {
    throw new ServiceError(ErrorCode.INTERNAL, 'Redaction matrix does not contain record')
  }
  const data: QueryRecord['data'] = {}
  const redacted: string[] = []
  for (const attribute of selected) {
    if (!Object.hasOwn(record.data, attribute.slug)) continue
    if (denied.has(attribute.slug)) redacted.push(attribute.slug)
    else {
      const value = record.data[attribute.slug]
      if (value !== undefined) data[attribute.slug] = value
    }
  }
  return {
    id: record.id,
    object_type: objectSlug,
    display_name: record.displayName,
    version: record.version,
    data,
    visibility: record.visibility,
    origin: record.origin,
    owner: owner(record),
    created_at: record.createdAt.toISOString(),
    updated_at: record.updatedAt.toISOString(),
    ...(record.deletedAt === undefined ? {} : { deleted_at: record.deletedAt?.toISOString() ?? null }),
    last_activity_at: record.lastActivityAt?.toISOString() ?? null,
    redacted_attributes: redacted,
  }
}
