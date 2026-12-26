import { createHash } from 'node:crypto'

import { tenantWhere } from '@deepcrm/db'
import { ErrorCode, ServiceError } from '@deepcrm/schemas'

import { getAttributeType } from '../attribute-types/index.js'
import type { LoadedAttribute, LoadedObjectType, LoadedSchema } from '../schema/load.js'
import type { RecordTx } from '../schema/tx.js'
import { canonicalJson, type JsonValue } from './json.js'

export function keyHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function normalizedAttributeValue(attribute: LoadedAttribute, value: JsonValue): string {
  const type = getAttributeType(attribute.type)
  return type.normalize(value, attribute.config) ?? canonicalJson(value)
}

function normalizedValues(
  value: JsonValue | undefined, multi: boolean, normalize: (value: unknown) => string | null,
): string[] {
  if (value === undefined) return []
  const values = multi && Array.isArray(value) ? value : [value]
  return values.map((item) => normalize(item) ?? canonicalJson(item))
}

export type UniqueKey = {
  attributeId: string
  attributeSlug: string
  normalizedHash: string
  normalizedValue: string
}

export function uniqueKeysForData(
  objectType: LoadedObjectType, data: Record<string, JsonValue>,
): UniqueKey[] {
  const keys: UniqueKey[] = []
  for (const attribute of objectType.attributes) {
    if (!attribute.isUnique) continue
    const type = getAttributeType(attribute.type)
    const values = normalizedValues(
      data[attribute.slug], attribute.isMulti, (item) => type.normalize(item, attribute.config),
    )
    for (const value of values) {
      keys.push({
        attributeId: attribute.id,
        attributeSlug: attribute.slug,
        normalizedHash: keyHash(value),
        normalizedValue: value,
      })
    }
  }
  return keys.sort((left, right) => `${left.attributeId}:${left.normalizedHash}`.localeCompare(`${right.attributeId}:${right.normalizedHash}`))
}

function duplicate(attribute: string, recordId?: string): ServiceError {
  return new ServiceError(ErrorCode.DUPLICATE_FOUND, 'A record with this value already exists', {
    attribute,
    ...(recordId === undefined ? {} : { record_id: recordId }),
  })
}

export async function findUniqueRecord(
  tx: RecordTx,
  tenant: { organizationId: string; teamId: string },
  attributeId: string,
  normalizedHash: string,
): Promise<string | null> {
  const row = await tx.recordUniqueKey.findFirst({
    where: { ...tenantWhere(tenant), attributeId, normalizedHash },
    select: { recordId: true },
  })
  return row?.recordId ?? null
}

export function uniqueKeysChanged(
  objectType: LoadedObjectType,
  before: Record<string, JsonValue>,
  after: Record<string, JsonValue>,
): boolean {
  for (let i = 0; i < objectType.attributes.length; i += 1) {
    const attribute = objectType.attributes[i]
    if (attribute === undefined || !attribute.isUnique) continue
    const prevValue = before[attribute.slug]
    const nextValue = after[attribute.slug]
    if (prevValue === nextValue) continue
    if (prevValue === undefined || nextValue === undefined) return true
    if (typeof prevValue !== 'object' && typeof nextValue !== 'object') {
      const type = getAttributeType(attribute.type)
      const prevNorm = type.normalize(prevValue, attribute.config) ?? canonicalJson(prevValue)
      const nextNorm = type.normalize(nextValue, attribute.config) ?? canonicalJson(nextValue)
      if (prevNorm !== nextNorm) return true
      continue
    }
    const type = getAttributeType(attribute.type)
    const normalize = (item: unknown) => type.normalize(item, attribute.config)
    const prevNorms = normalizedValues(prevValue, attribute.isMulti, normalize).sort()
    const nextNorms = normalizedValues(nextValue, attribute.isMulti, normalize).sort()
    if (prevNorms.length !== nextNorms.length) return true
    for (let j = 0; j < prevNorms.length; j += 1) {
      if (prevNorms[j] !== nextNorms[j]) return true
    }
  }
  return false
}

export async function syncUniqueKeys(
  tx: RecordTx,
  schema: LoadedSchema,
  objectType: LoadedObjectType,
  recordId: string,
  data: Record<string, JsonValue>,
  isNewRecord = false,
): Promise<void> {
  const keys = uniqueKeysForData(objectType, data)
  if (keys.length === 0) {
    if (isNewRecord || !objectType.attributes.some((attribute) => attribute.isUnique)) return
    await tx.recordUniqueKey.deleteMany({
      where: { organizationId: objectType.organizationId, teamId: schema.teamId, recordId },
    })
    return
  }
  if (!isNewRecord) {
    await tx.recordUniqueKey.deleteMany({
      where: { organizationId: objectType.organizationId, teamId: schema.teamId, recordId },
    })
  }
  // Keys are deterministically sorted by (attributeId, normalizedHash), so PostgreSQL's
  // unique index with ON CONFLICT DO NOTHING serializes concurrent writers cleanly
  // without an extra advisory lock round-trip.
  const inserted = await tx.recordUniqueKey.createMany({
    data: keys.map((key) => ({
      organizationId: objectType.organizationId,
      teamId: schema.teamId,
      attributeId: key.attributeId,
      recordId,
      normalizedHash: key.normalizedHash,
      normalizedValue: key.normalizedValue,
    })),
    skipDuplicates: true,
  })
  if (inserted.count === keys.length) return
  for (const key of keys) {
    const conflict = await findUniqueRecord(
      tx, { organizationId: objectType.organizationId, teamId: schema.teamId }, key.attributeId, key.normalizedHash,
    )
    if (conflict !== null && conflict !== recordId) throw duplicate(key.attributeSlug, conflict)
  }
  const firstDuplicate = keys.find((key, index) => (
    keys.findIndex((other) => (
      other.attributeId === key.attributeId && other.normalizedHash === key.normalizedHash
    )) !== index
  ))
  throw duplicate(firstDuplicate?.attributeSlug ?? keys[0]?.attributeSlug ?? 'unknown')
}
