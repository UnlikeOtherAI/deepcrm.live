import { tenantWhere, type Db, type Prisma } from '@deepcrm/db'
import { requireOnBehalfOf, ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

export type VisibleRecord = { id: string; objectTypeId: string }
export type ResolvedVisibleRecord = { record: VisibleRecord; redirectedFrom?: string }

/** The record rows the calling person may see (data, not policy): team rows, their own, and granted ones. */
export function visibleWhere(ctx: ActorContext): Prisma.RecordWhereInput {
  const { uoaUserId } = requireOnBehalfOf(ctx)
  return {
    ...tenantWhere(ctx.tenant),
    OR: [
      { visibility: 'team' },
      { createdOnBehalfOf: uoaUserId },
      { visibility: 'users', visibilityGrants: { some: { uoaUserId } } },
    ],
  }
}

type RecordDb = Pick<Db, 'record'>

export async function findVisibleRecord(
  db: RecordDb,
  ctx: ActorContext,
  recordId: string,
): Promise<VisibleRecord | null> {
  return db.record.findFirst({
    where: { ...visibleWhere(ctx), id: recordId },
    select: { id: true, objectTypeId: true },
  })
}

export async function findVisibleRecords(
  db: RecordDb,
  ctx: ActorContext,
  recordIds: readonly string[],
): Promise<readonly VisibleRecord[]> {
  if (recordIds.length === 0) return []
  const normalized = [...new Set(recordIds.map((id) => id.toLowerCase()))]
  return db.record.findMany({
    where: {
      ...visibleWhere(ctx),
      id: { in: normalized },
    },
    select: { id: true, objectTypeId: true },
  })
}

export async function findVisibleLiveRecords(
  db: RecordDb,
  ctx: ActorContext,
  recordIds: readonly string[],
): Promise<readonly VisibleRecord[]> {
  if (recordIds.length === 0) return []
  const normalized = [...new Set(recordIds.map((id) => id.toLowerCase()))]
  return db.record.findMany({
    where: {
      ...visibleWhere(ctx),
      id: { in: normalized },
      deletedAt: null,
      mergedIntoId: null,
    },
    select: { id: true, objectTypeId: true },
    orderBy: { id: 'asc' },
  })
}

export async function requireVisibleRecord(
  db: RecordDb,
  ctx: ActorContext,
  recordId: string,
): Promise<VisibleRecord> {
  const record = await findVisibleRecord(db, ctx, recordId)
  if (record === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  return record
}

export async function resolveVisibleRecord(
  db: Db,
  ctx: ActorContext,
  recordId: string,
): Promise<ResolvedVisibleRecord> {
  const original = await db.record.findFirst({
    where: { ...visibleWhere(ctx), id: recordId },
    select: { id: true, objectTypeId: true, mergedIntoId: true },
  })
  if (original === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  if (original.mergedIntoId === null) {
    return { record: { id: original.id, objectTypeId: original.objectTypeId } }
  }
  const survivor = await db.record.findFirst({
    where: { ...visibleWhere(ctx), id: original.mergedIntoId },
    select: { id: true, objectTypeId: true, deletedAt: true, erasedAt: true, mergedIntoId: true },
  })
  if (survivor === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  if (
    survivor.deletedAt !== null
    || survivor.erasedAt !== null
    || survivor.mergedIntoId !== null
  ) {
    throw new ServiceError(ErrorCode.MERGED, 'Merged record survivor is unavailable', {
      redirect_to: survivor.id,
    })
  }
  return {
    record: { id: survivor.id, objectTypeId: survivor.objectTypeId },
    redirectedFrom: recordId,
  }
}

export async function redactInvisibleDuplicate(
  db: Db,
  ctx: ActorContext,
  error: unknown,
): Promise<never> {
  if (!(error instanceof ServiceError) || error.code !== ErrorCode.DUPLICATE_FOUND) throw error
  const recordId = error.details['record_id']
  if (
    typeof recordId === 'string'
    && await findVisibleRecord(db, ctx, recordId) !== null
  ) throw error
  const recordIds = error.details['record_ids']
  if (Array.isArray(recordIds) && recordIds.every((id): id is string => typeof id === 'string')) {
    const unique = new Set(recordIds.map((id) => id.toLowerCase()))
    const visible = await findVisibleLiveRecords(db, ctx, [...unique])
    if (visible.length === unique.size) throw error
  }
  const details = { ...error.details }
  delete details['record_id']
  delete details['record_ids']
  delete details['candidates']
  throw new ServiceError(error.code, error.message, details)
}
