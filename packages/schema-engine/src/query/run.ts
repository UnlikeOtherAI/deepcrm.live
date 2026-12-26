import type { Db, TenantRef } from '@deepcrm/db'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import { projectLinksIntoData } from '../links/projection.js'
import { canonicalJsonValue, type JsonValue } from '../records/json.js'
import type { LoadedObjectType, LoadedSchema } from '../schema/load.js'
import { compileQuery } from './compile.js'
import type { QueryCursorState, QueryInput } from './types.js'

export type QueryTx = Pick<Db, '$queryRaw' | 'recordLink'>
export type QueryRecord = {
  id: string
  objectTypeId: string
  data: { [key: string]: JsonValue }
  displayName: string
  ownerType: 'human' | 'agent' | 'system' | null
  ownerId: string | null
  visibility: 'team' | 'users' | 'private'
  createdOnBehalfOf: string | null
  origin: string | null
  version: number
  lastActivityAt: Date | null
  createdAt: Date
  deletedAt?: Date | null
  updatedAt: Date
}
export type QueryPage = { records: readonly QueryRecord[]; next: QueryCursorState | null; total?: number }
type QueryRow = QueryRecord & { cursorValues: unknown }

function nextCursor(values: unknown, id: string): QueryCursorState {
  const parsed = canonicalJsonValue(values)
  if (!Array.isArray(parsed)) throw new ServiceError(ErrorCode.INTERNAL, 'Invalid query cursor row')
  const result: Array<{ isNull: boolean; value: JsonValue }> = []
  for (const value of parsed) {
    if (typeof value !== 'object' || value === null || Array.isArray(value) || typeof value.isNull !== 'boolean' || !Object.hasOwn(value, 'value')) {
      throw new ServiceError(ErrorCode.INTERNAL, 'Invalid query cursor row')
    }
    const cursorValue = value.value
    if (cursorValue === undefined) throw new ServiceError(ErrorCode.INTERNAL, 'Invalid query cursor row')
    result.push({ isNull: value.isNull, value: cursorValue })
  }
  return { values: result, id }
}

export async function countQueryRecords(
  tx: Pick<Db, '$queryRaw'>,
  tenant: TenantRef,
  ctx: ActorContext,
  schema: LoadedSchema,
  objectType: LoadedObjectType,
  input: Omit<QueryInput, 'after' | 'limit' | 'includeTotal'>,
): Promise<number> {
  const compiled = compileQuery(tenant, ctx, schema, objectType, {
    ...input,
    limit: 1,
    includeTotal: true,
  })
  const totalRows = await tx.$queryRaw<Array<{ total: number }>>(compiled.countSql)
  return totalRows[0]?.total ?? 0
}

function needsLinkProjection(
  schema: LoadedSchema,
  objectType: LoadedObjectType,
  projectAttributes: readonly string[] | undefined,
): boolean {
  const backing = schema.backingRelationsByObjectTypeId.get(objectType.id)
  if (backing === undefined || backing.length === 0) return false
  if (projectAttributes === undefined) return true
  if (projectAttributes.length === 0) return false
  const attrs = schema.attributesByObjectTypeId.get(objectType.id)
  if (attrs === undefined) return false
  for (const slug of projectAttributes) {
    if (attrs.get(slug)?.type === 'record_reference') return true
  }
  return false
}

export async function queryRecords(
  tx: QueryTx,
  tenant: TenantRef,
  ctx: ActorContext,
  schema: LoadedSchema,
  objectType: LoadedObjectType,
  input: QueryInput,
): Promise<QueryPage> {
  const compiled = compileQuery(tenant, ctx, schema, objectType, input)
  const limit = input.limit ?? 50
  let rows: QueryRow[]
  let total: number | undefined
  if (input.includeTotal) {
    if (input.after === undefined && input.filter !== undefined) {
      rows = await tx.$queryRaw<QueryRow[]>(compiled.sql)
      if (rows.length <= limit) {
        total = rows.length
      } else {
        const totalRows = await tx.$queryRaw<Array<{ total: number }>>(compiled.countSql)
        total = totalRows[0]?.total ?? 0
      }
    } else {
      const [fetchedRows, totalRows] = await Promise.all([
        tx.$queryRaw<QueryRow[]>(compiled.sql),
        tx.$queryRaw<Array<{ total: number }>>(compiled.countSql),
      ])
      rows = fetchedRows
      total = totalRows[0]?.total ?? 0
    }
  } else {
    rows = await tx.$queryRaw<QueryRow[]>(compiled.sql)
  }
  const page = rows.slice(0, limit)
  const projectLinks = needsLinkProjection(schema, objectType, input.projectAttributes)
  const links = !projectLinks || page.length === 0 ? [] : await tx.recordLink.findMany({
    where: {
      organizationId: tenant.organizationId,
      teamId: tenant.teamId,
      fromRecordId: { in: page.map((record) => record.id) },
      activeUntil: null,
    },
    select: { fromRecordId: true, relationTypeId: true, toRecordId: true, position: true },
  })
  const linksByRecord = new Map<string, typeof links>()
  for (const link of links) {
    let bucket = linksByRecord.get(link.fromRecordId)
    if (bucket === undefined) {
      bucket = []
      linksByRecord.set(link.fromRecordId, bucket)
    }
    bucket.push(link)
  }
  const records = page.map(({ cursorValues: _cursorValues, ...record }) => {
    if (!projectLinks || linksByRecord.size === 0) return record
    const recordLinks = linksByRecord.get(record.id)
    if (recordLinks === undefined) return record
    const projected = projectLinksIntoData(schema, objectType.slug, recordLinks)
    return Object.keys(projected).length === 0
      ? record
      : { ...record, data: { ...record.data, ...projected } }
  })
  const nextRow = rows.at(limit)
  return {
    records,
    next: nextRow === undefined ? null : nextCursor(page.at(-1)?.cursorValues, page.at(-1)?.id ?? ''),
    ...(input.includeTotal ? { total: total ?? 0 } : {}),
  }
}
