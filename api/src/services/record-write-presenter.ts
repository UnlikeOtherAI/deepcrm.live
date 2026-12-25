import { tenantWhere } from '@deepcrm/db'
import { ErrorCode, RecordOut as RecordOutSchema, ServiceError, type ActorContext } from '@deepcrm/schemas'
import type { Db } from '@deepcrm/db'
import type { LoadedSchema, QueryRecord, RecordTx, RecordWriteResult } from '@deepcrm/schema-engine'

import { asQueryRecord, presentRecord } from './record-read.js'
import { loadPolicyEvaluator, type PolicyEvaluator } from './policy.js'

export async function presentWriteRecord(
  tx: RecordTx & Pick<Db, 'policyRule'>,
  ctx: ActorContext,
  schema: LoadedSchema,
  recordId: string,
  written?: RecordWriteResult['record'],
  preloadedEvaluator?: PolicyEvaluator,
): Promise<ReturnType<typeof RecordOutSchema.parse>> {
  let record: QueryRecord
  if (written !== undefined) {
    record = {
      id: written.id,
      objectTypeId: written.objectTypeId,
      data: written.data,
      displayName: written.displayName,
      ownerType: written.ownerType,
      ownerId: written.ownerId,
      visibility: written.visibility,
      createdOnBehalfOf: written.createdOnBehalfOf,
      origin: written.origin,
      version: written.version,
      lastActivityAt: written.lastActivityAt,
      createdAt: written.createdAt,
      updatedAt: written.updatedAt,
    }
  } else {
    const row = await tx.record.findFirst({
      where: { ...tenantWhere(ctx.tenant), id: recordId },
      select: {
        id: true, objectTypeId: true, data: true, displayName: true, ownerType: true, ownerId: true,
        visibility: true, createdOnBehalfOf: true, origin: true, version: true, lastActivityAt: true,
        createdAt: true, updatedAt: true,
      },
    })
    if (row === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
    record = asQueryRecord(row)
  }
  const scopes = [
    { scope: 'team' as const, id: ctx.tenant.teamId },
    { scope: 'object_type' as const, id: record.objectTypeId },
    { scope: 'record' as const, id: record.id },
  ]
  const evaluator = preloadedEvaluator ?? await loadPolicyEvaluator(tx, ctx, [
    { resourceType: 'record', action: 'view', scopes },
    { resourceType: 'attribute', action: 'view', scopes: [{ scope: 'team', id: ctx.tenant.teamId }] },
  ])
  return RecordOutSchema.parse(presentRecord(ctx, schema, record, evaluator))
}
