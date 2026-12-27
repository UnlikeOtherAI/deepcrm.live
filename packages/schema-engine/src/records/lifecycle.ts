import { tenantWhere } from '@deepcrm/db'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import { refreshMatchingRecords, removeMatchingKeys } from '../matching/index.js'
import type { LoadedSchema } from '../schema/load.js'
import type { RecordTx } from '../schema/tx.js'
import { writeChangesWithTeamState, type ChangeIntent } from './changes.js'
import { canonicalJsonValue, type JsonValue } from './json.js'
import { lockTopologyAndRecords } from './locks.js'
import { syncUniqueKeys } from './unique-keys.js'
import type { LinkWriteResult, LinkWriter, RecordWriteResult } from './write.js'

type Data = Record<string, JsonValue>
type StoredRecordRow = Omit<RecordWriteResult['record'], 'data'> & { data: unknown }

function recordData(value: unknown): Data {
  const parsed = canonicalJsonValue(value)
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new ServiceError(ErrorCode.INTERNAL, 'Stored record data is invalid')
  }
  return parsed
}

function presentRow(record: StoredRecordRow): RecordWriteResult['record'] {
  return {
    id: record.id,
    objectTypeId: record.objectTypeId,
    version: record.version,
    data: recordData(record.data),
    displayName: record.displayName,
    ownerType: record.ownerType,
    ownerId: record.ownerId,
    visibility: record.visibility,
    createdOnBehalfOf: record.createdOnBehalfOf,
    origin: record.origin,
    lastActivityAt: record.lastActivityAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  }
}

function checkVersion(record: { version: number }, expectedVersion: number | undefined): void {
  if (expectedVersion !== undefined && expectedVersion !== record.version) {
    throw new ServiceError(ErrorCode.VERSION_CONFLICT, 'Record version does not match', {
      current: record.version,
    })
  }
}

async function finishLifecycle(
  tx: RecordTx,
  ctx: ActorContext,
  record: StoredRecordRow,
  changes: ChangeIntent[],
  linkResult: LinkWriteResult,
  reason: string | undefined,
): Promise<RecordWriteResult> {
  const allChanges = [...changes, ...linkResult.changes]
    .map((change) => ({ ...change, reason: reason ?? change.reason }))
  const { sequences, teamState } = await writeChangesWithTeamState(tx, ctx, allChanges)
  return {
    record: presentRow(record),
    created: false,
    changed: true,
    changes: allChanges,
    sequences,
    ...(teamState === undefined ? {} : { teamState }),
    touchedRecordIds: [...new Set([record.id, ...linkResult.touchedRecordIds])].sort(),
    duplicates: [],
  }
}

async function deleteSnapshot(
  tx: RecordTx, ctx: ActorContext, record: { id: string; data: unknown },
): Promise<JsonValue> {
  const [uniqueKeys, matchKeys] = await Promise.all([
    tx.recordUniqueKey.findMany({
      where: { ...tenantWhere(ctx.tenant), recordId: record.id },
      select: { attributeId: true, normalizedHash: true, normalizedValue: true },
      orderBy: [{ attributeId: 'asc' }, { normalizedHash: 'asc' }],
    }),
    tx.recordMatchKey.findMany({
      where: { ...tenantWhere(ctx.tenant), recordId: record.id },
      select: { matchingRuleId: true, normalizedHash: true },
      orderBy: [{ matchingRuleId: 'asc' }, { normalizedHash: 'asc' }],
    }),
  ])
  return canonicalJsonValue({ data: recordData(record.data), unique_keys: uniqueKeys, match_keys: matchKeys })
}

export async function deleteRecord(
  tx: RecordTx,
  ctx: ActorContext,
  schema: LoadedSchema,
  recordId: string,
  expectedVersion: number | undefined,
  linkWriter: LinkWriter,
  reason?: string,
  authorizeLocked?: (record: { id: string; objectTypeId: string }) => Promise<void>,
): Promise<RecordWriteResult> {
  await lockTopologyAndRecords(tx, ctx.tenant.teamId, [recordId])
  const record = await tx.record.findFirst({ where: { ...tenantWhere(ctx.tenant), id: recordId } })
  if (record === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  if (record.mergedIntoId !== null) {
    throw new ServiceError(ErrorCode.MERGED, 'Record has been merged', { redirect_to: record.mergedIntoId })
  }
  if (record.deletedAt !== null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  if (authorizeLocked !== undefined) {
    await authorizeLocked({ id: record.id, objectTypeId: record.objectTypeId })
  }
  checkVersion(record, expectedVersion)
  const objectType = schema.objectTypesById.get(record.objectTypeId)
  if (objectType === undefined) {
    throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Schema metadata is inconsistent')
  }
  const links = await linkWriter.delete(tx, ctx, schema, record.id)
  const baseSnapshot = await deleteSnapshot(tx, ctx, record)
  const linkSnapshot = links.snapshot === undefined ? {} : recordData(links.snapshot)
  const snapshot = canonicalJsonValue({
    ...recordData(baseSnapshot),
    links: linkSnapshot['links'] ?? [],
    cascaded: linkSnapshot['cascaded'] ?? [],
  })
  await syncUniqueKeys(tx, schema, objectType, record.id, {})
  await removeMatchingKeys(tx, ctx.tenant, [record.id])
  const updated = await tx.record.update({
    where: { id: record.id },
    data: { deletedAt: ctx.now, version: { increment: 1 } },
  })
  await refreshMatchingRecords(
    tx,
    ctx.tenant,
    schema,
    links.touchedRecordIds.filter((id) => id !== record.id),
    { alreadyLockedTopology: true },
  )
  const changes: ChangeIntent[] = [{
    recordId, kind: 'delete', attributeSlug: null, relationTypeId: null, linkId: null,
    groupId: null, oldValue: null, newValue: null,
    snapshot, resultingVersion: updated.version, reason: null,
  }]
  return finishLifecycle(tx, ctx, updated, changes, links, reason)
}

export async function restoreRecord(
  tx: RecordTx,
  ctx: ActorContext,
  schema: LoadedSchema,
  recordId: string,
  expectedVersion: number | undefined,
  linkWriter: LinkWriter,
  reason?: string,
  authorizeLocked?: (record: { id: string; objectTypeId: string }) => Promise<void>,
): Promise<RecordWriteResult> {
  await lockTopologyAndRecords(tx, ctx.tenant.teamId, [recordId])
  const record = await tx.record.findFirst({ where: { ...tenantWhere(ctx.tenant), id: recordId } })
  if (record === null || record.deletedAt === null) {
    throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  }
  if (record.mergedIntoId !== null) {
    throw new ServiceError(ErrorCode.MERGED, 'Record has been merged', { redirect_to: record.mergedIntoId })
  }
  if (record.erasedAt !== null) throw new ServiceError(ErrorCode.ERASED, 'Record has been erased')
  if (authorizeLocked !== undefined) {
    await authorizeLocked({ id: record.id, objectTypeId: record.objectTypeId })
  }
  checkVersion(record, expectedVersion)
  const objectType = schema.objectTypesById.get(record.objectTypeId)
  if (objectType === undefined) {
    throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Schema metadata is inconsistent')
  }
  try {
    await syncUniqueKeys(tx, schema, objectType, record.id, recordData(record.data))
  } catch (error) {
    if (error instanceof ServiceError && error.code === ErrorCode.DUPLICATE_FOUND) {
      throw new ServiceError(ErrorCode.RESTORE_CONFLICT, 'Record cannot be restored', {
        attribute: error.details['attribute'], held_by: error.details['record_id'],
      })
    }
    throw error
  }
  const updated = await tx.record.update({
    where: { id: record.id },
    data: { deletedAt: null, version: { increment: 1 } },
  })
  const deletion = await tx.recordChange.findFirst({
    where: { ...tenantWhere(ctx.tenant), recordId: record.id, kind: 'delete' },
    orderBy: { seq: 'desc' }, select: { snapshot: true },
  })
  if (deletion === null) throw new ServiceError(ErrorCode.INTERNAL, 'Deleted record has no snapshot')
  const snapshot = canonicalJsonValue(deletion.snapshot)
  const changes: ChangeIntent[] = [{
    recordId, kind: 'restore', attributeSlug: null, relationTypeId: null, linkId: null,
    groupId: null, oldValue: null, newValue: null,
    snapshot: null, resultingVersion: updated.version, reason: null,
  }]
  const links = await linkWriter.restore(tx, ctx, schema, record.id, snapshot)
  try {
    await refreshMatchingRecords(
      tx, ctx.tenant, schema, [record.id, ...links.touchedRecordIds], { alreadyLockedTopology: true },
    )
  } catch (error) {
    if (error instanceof ServiceError && error.code === ErrorCode.DUPLICATE_FOUND) {
      throw new ServiceError(ErrorCode.RESTORE_CONFLICT, 'Record cannot be restored', {
        attribute: error.details['attribute'], held_by: error.details['record_id'],
      })
    }
    throw error
  }
  return finishLifecycle(tx, ctx, updated, changes, links, reason)
}
