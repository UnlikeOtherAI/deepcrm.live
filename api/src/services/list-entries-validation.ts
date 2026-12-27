import { validateRecordData, type LoadedList, type LoadedObjectType, type LoadedSchema } from '@deepcrm/schema-engine'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import { jsonInput } from './list-attribute-config.js'
import { findVisibleRecords } from './record-visibility.js'

export function validationTarget(schema: LoadedSchema, list: LoadedList): [LoadedSchema, LoadedObjectType] {
  const target: LoadedObjectType = {
    id: list.id,
    organizationId: list.organizationId,
    teamId: list.teamId,
    slug: list.slug,
    singularName: list.name,
    pluralName: list.name,
    description: list.description,
    icon: null,
    kind: 'custom',
    templateSlug: null,
    primaryAttributeId: null,
    archivedAt: null,
    createdByType: list.createdByType,
    createdById: list.createdById,
    createdAt: list.createdAt,
    updatedAt: list.updatedAt,
    attributes: list.attributes,
    attributeGroups: [],
  }
  const attributes = new Map(schema.attributesByObjectTypeId)
  attributes.set(list.id, schema.attributesByListId.get(list.id) ?? new Map())
  const archived = new Map(schema.archivedAttributeSlugsByObjectTypeId)
  archived.set(list.id, new Set())
  return [
    { ...schema, attributesByObjectTypeId: attributes, archivedAttributeSlugsByObjectTypeId: archived },
    target,
  ]
}

export function validatedEntryDataWithTarget(
  validationSchema: LoadedSchema,
  target: LoadedObjectType,
  data: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (target.attributes.length === 0 && (data === undefined || Object.keys(data).length === 0)) return {}
  const result = validateRecordData(validationSchema, target, {}, data ?? {}, 'create')
  if (result.linkOps.length > 0) {
    throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'List entry links are not supported')
  }
  return jsonInput(result.data)
}

export async function requireVisibleRecordsOrdered(
  deps: AppDeps,
  ctx: ActorContext,
  ids: readonly string[],
): Promise<Array<{ id: string; objectTypeId: string }>> {
  const normalized = ids.map((id) => id.toLowerCase())
  const unique = [...new Set(normalized)]
  const found = await findVisibleRecords(deps.db, ctx, unique)
  if (found.length !== unique.length) {
    throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  }
  const byId = new Map(found.map((record) => [record.id.toLowerCase(), record]))
  return normalized.map((id) => {
    const record = byId.get(id)
    if (record === undefined) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
    return record
  })
}
