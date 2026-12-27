import { tenantWhere } from '@deepcrm/db'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import { checkPolicy, loadPolicyEvaluator, type PolicyRequest } from './policy.js'
import { findVisibleRecords, requireVisibleRecord } from './record-visibility.js'

export function visibleRecordRequest(
  ctx: ActorContext,
  record: { id: string; objectTypeId: string },
): PolicyRequest {
  return {
    resourceType: 'record',
    action: 'view',
    scopes: [
      { scope: 'team', id: ctx.tenant.teamId },
      { scope: 'object_type', id: record.objectTypeId },
      { scope: 'record', id: record.id },
    ],
  }
}

export async function requireRecordView(
  deps: AppDeps,
  ctx: ActorContext,
  recordId: string,
): Promise<void> {
  const record = await requireVisibleRecord(deps.db, ctx, recordId)
  const decision = await checkPolicy(deps.db, ctx, visibleRecordRequest(ctx, record))
  if (!decision.allowed || decision.requiresApproval) {
    throw new ServiceError(
      decision.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
      'Record access is not permitted',
    )
  }
}

export async function batchAllowedRecordIds(
  deps: AppDeps,
  ctx: ActorContext,
  recordIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (recordIds.length === 0) return new Set()
  const [visibleRecords, evaluator] = await Promise.all([
    findVisibleRecords(deps.db, ctx, recordIds),
    loadPolicyEvaluator(deps.db, ctx, [{
      resourceType: 'record',
      action: 'view',
      scopes: [{ scope: 'team', id: ctx.tenant.teamId }],
    }]),
  ])
  const allowed = new Set<string>()
  for (const record of visibleRecords) {
    const decision = evaluator.evaluate(visibleRecordRequest(ctx, record))
    if (decision.allowed && !decision.requiresApproval) {
      allowed.add(record.id.toLowerCase())
    } else if (decision.requiresApproval) {
      throw new ServiceError(ErrorCode.APPROVAL_REQUIRED, 'Record access is not permitted')
    }
  }
  return allowed
}

export async function filterVisibleFileLinkRows<T extends { recordId: string | null; eventId: string | null }>(
  deps: AppDeps,
  ctx: ActorContext,
  rows: readonly T[],
): Promise<T[]> {
  if (rows.length === 0) return []
  const eventIds = [...new Set(rows.flatMap((row) => (row.eventId === null ? [] : [row.eventId.toLowerCase()])))]
  const linkedEvents = eventIds.length === 0
    ? []
    : await deps.db.event.findMany({
      where: { ...tenantWhere(ctx.tenant), id: { in: eventIds } },
      select: { id: true, subjectRecordId: true },
    })
  const eventsById = new Map(linkedEvents.map((event) => [event.id.toLowerCase(), event]))
  const recordIds = [
    ...rows.flatMap((row) => (row.recordId === null ? [] : [row.recordId.toLowerCase()])),
    ...linkedEvents.flatMap((event) => (event.subjectRecordId === null ? [] : [event.subjectRecordId.toLowerCase()])),
  ]
  const allowedRecords = await batchAllowedRecordIds(deps, ctx, recordIds)
  return rows.filter((row) => {
    if (row.recordId !== null && !allowedRecords.has(row.recordId.toLowerCase())) return false
    if (row.eventId !== null) {
      const event = eventsById.get(row.eventId.toLowerCase())
      if (event === undefined) return false
      if (event.subjectRecordId !== null && !allowedRecords.has(event.subjectRecordId.toLowerCase())) return false
    }
    return true
  })
}
