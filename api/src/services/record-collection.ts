import { projectLinksIntoData, type LoadedSchema, type QueryRecord } from '@deepcrm/schema-engine'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import { loadRequestSchema } from './context.js'
import { loadPolicyEvaluator, type PolicyRequest, type PolicyScopeRef } from './policy.js'
import { recordBoundary } from './record-boundary.js'
import { asQueryRecord } from './record-read.js'
import { visibleWhere } from './record-visibility.js'
import { buildRedactionMatrix, redactForActor, type RecordOut } from './redact.js'

export type RecordsGetManyResult = {
  records: RecordOut[]
  missing: string[]
}

function recordScopes(ctx: ActorContext, record: QueryRecord): PolicyScopeRef[] {
  return [
    { scope: 'team', id: ctx.tenant.teamId },
    { scope: 'object_type', id: record.objectTypeId },
    { scope: 'record', id: record.id },
  ]
}

function recordRequest(ctx: ActorContext, record: QueryRecord): PolicyRequest {
  return { resourceType: 'record', action: 'view', scopes: recordScopes(ctx, record) }
}

export async function getManyRecords(
  deps: AppDeps,
  ctx: ActorContext,
  ids: readonly string[],
  preloaded?: { schema?: LoadedSchema },
): Promise<RecordsGetManyResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    if (ids.length === 0) return { records: [], missing: [] }
    const uniqueIds = [...new Set(ids.map((id) => id.toLowerCase()))]
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const [rows, schema, evaluator] = await Promise.all([
      deps.db.record.findMany({
        where: {
          ...visibleWhere(ctx),
          id: { in: uniqueIds },
          deletedAt: null,
          mergedIntoId: null,
          erasedAt: null,
        },
        select: {
          id: true,
          objectTypeId: true,
          data: true,
          displayName: true,
          ownerType: true,
          ownerId: true,
          visibility: true,
          createdOnBehalfOf: true,
          origin: true,
          version: true,
          lastActivityAt: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      preloaded?.schema !== undefined ? Promise.resolve(preloaded.schema) : loadRequestSchema(deps, ctx),
      loadPolicyEvaluator(deps.db, ctx, [
        { resourceType: 'record', action: 'view', scopes: teamScopes },
        { resourceType: 'attribute', action: 'view', scopes: teamScopes },
      ]),
    ])
    const candidates = rows.map(asQueryRecord).filter((record) => (
      schema.objectTypesById.get(record.objectTypeId)?.archivedAt === null
    ))
    const permittedRows = candidates.filter((record) => {
      const decision = evaluator.evaluate(recordRequest(ctx, record))
      return decision.allowed && !decision.requiresApproval
    })
    const idsNeedingLinks = permittedRows
      .filter((record) => (schema.backingRelationsByObjectTypeId.get(record.objectTypeId)?.length ?? 0) > 0)
      .map((record) => record.id)
    const links = idsNeedingLinks.length === 0 ? [] : await deps.db.recordLink.findMany({
      where: {
        organizationId: ctx.tenant.organizationId,
        teamId: ctx.tenant.teamId,
        fromRecordId: { in: idsNeedingLinks },
        activeUntil: null,
      },
      select: {
        fromRecordId: true,
        relationTypeId: true,
        toRecordId: true,
        position: true,
      },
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
    const permitted = permittedRows.map((record) => {
      const objectType = schema.objectTypesById.get(record.objectTypeId)
      if (objectType === undefined) {
        throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Record object type is not in the schema')
      }
      if (linksByRecord.size === 0) return record
      const projected = projectLinksIntoData(schema, objectType.slug, linksByRecord.get(record.id) ?? [])
      return Object.keys(projected).length === 0
        ? record
        : { ...record, data: { ...record.data, ...projected } }
    })
    const matrix = buildRedactionMatrix(evaluator, ctx, schema, permitted)
    const recordsById = new Map(permitted.map((record) => [
      record.id.toLowerCase(),
      redactForActor(ctx, schema, record, matrix),
    ]))
    const records: RecordOut[] = []
    const missing: string[] = []
    for (const id of ids) {
      const record = recordsById.get(id.toLowerCase())
      if (record === undefined) missing.push(id)
      else records.push(record)
    }
    return { records, missing }
  })
}
