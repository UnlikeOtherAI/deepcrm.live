import type { Db, PolicyAction, Prisma } from '@deepcrm/db'
import type { QueueEnqueueTx } from '@deepcrm/queue'
import type { LoadedSchema, RecordTx, RecordWriteResult } from '@deepcrm/schema-engine'
import { onBehalfOfUserId, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import type { ApprovalConsumption } from './approvals.js'
import { recordContactPointWrite } from './contact-point-sync.js'
import { loadPolicyEvaluator, type PolicyEvaluator, type PolicyRequest, type PolicyScopeRef } from './policy.js'
import {
  argumentHash,
  reserveIdempotency,
  storeIdempotencyReplay,
  type RecordServiceResult,
} from './record-idempotency.js'
import { isInlineLinkPolicyError } from './record-inline-links.js'
import { enqueueRecordMutationEffects } from './record-mutation-effects.js'
import { presentDuplicates, type PresentedDuplicates } from './record-results.js'
import {
  authorizeRecordWrite,
  DeferredRecordPolicyError,
  recordAuditMetadata,
  writeRecordDeniedAudit,
} from './record-write-authorization.js'
import { presentWriteRecord } from './record-write-presenter.js'

export type RecordServiceTx = RecordTx & QueueEnqueueTx
  & Pick<Db, 'webhook' | 'policyRule' | 'list' | 'attribute' | 'principalLastSeen' | 'recordContactPoint'>

export type CommonWriteInput = { idempotencyKey?: string; reason?: string }

export type WriteDescriptor = {
  tool: string
  action: PolicyAction
  scopes: PolicyScopeRef[]
  args: Record<string, unknown>
  idempotencyKey: string | undefined
  reason: string | undefined
  resourceId: string | null
}

type EngineServiceResult = {
  record: {
    id: string
    version: number
    data: Prisma.JsonObject
    displayName: string
    deletedAt: string | null
  }
  created: boolean
  changed: boolean
  duplicates?: PresentedDuplicates
}

function serviceResult(result: RecordWriteResult, duplicates: PresentedDuplicates): EngineServiceResult {
  return {
    record: {
      id: result.record.id,
      version: result.record.version,
      data: result.record.data,
      displayName: result.record.displayName,
      deletedAt: result.record.deletedAt?.toISOString() ?? null,
    },
    created: result.created,
    changed: result.changed,
    ...(duplicates.length === 0 ? {} : { duplicates }),
  }
}

export async function loadTxWriteEvaluator(
  tx: RecordServiceTx,
  ctx: ActorContext,
  actions: readonly PolicyAction[],
): Promise<PolicyEvaluator> {
  const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
  const requests: PolicyRequest[] = [
    ...actions.map((action) => ({ resourceType: 'record' as const, action, scopes: teamScopes })),
    { resourceType: 'attribute', action: 'edit', scopes: teamScopes },
    { resourceType: 'record', action: 'view', scopes: teamScopes },
    { resourceType: 'attribute', action: 'view', scopes: teamScopes },
  ]
  return loadPolicyEvaluator(tx, ctx, requests, true)
}

export async function runWrite(
  deps: AppDeps,
  ctx: ActorContext,
  descriptor: WriteDescriptor,
  authorization: readonly PolicyRequest[] | null,
  includeDuplicates: boolean,
  schema: LoadedSchema,
  operation: (tx: RecordServiceTx, setEvaluator: (evaluator: PolicyEvaluator) => void) => Promise<RecordWriteResult>,
  replayAuthorizer?: (tx: RecordServiceTx, result: RecordServiceResult) => Promise<void>,
  approval?: ApprovalConsumption,
  writeEvaluator?: PolicyEvaluator,
): Promise<RecordServiceResult> {
  if (authorization !== null) await authorizeRecordWrite(deps, ctx, descriptor, authorization, writeEvaluator)
  const hash = argumentHash(descriptor.args)
  try {
    return await deps.db.$transaction(async (tx) => {
      const serviceTx: RecordServiceTx = tx
      await approval?.consume(serviceTx)
      const reservation = await reserveIdempotency(serviceTx, ctx, descriptor, hash)
      if (reservation.kind === 'replay') {
        if (replayAuthorizer !== undefined) await replayAuthorizer(serviceTx, reservation.result)
        return reservation.result
      }
      let txEvaluator: PolicyEvaluator | undefined
      const engineResult = await operation(serviceTx, (loaded) => { txEvaluator = loaded })
      const effectiveEvaluator = txEvaluator ?? writeEvaluator
      await recordContactPointWrite(serviceTx, ctx, schema, engineResult)
      const duplicates = !includeDuplicates || effectiveEvaluator === undefined
        ? []
        : await presentDuplicates(serviceTx, ctx, effectiveEvaluator, schema, engineResult.duplicates)
      const initial = serviceResult(engineResult, duplicates)
      const result: RecordServiceResult = {
        record: await presentWriteRecord(
          serviceTx, ctx, schema, initial.record.id, engineResult.record, effectiveEvaluator,
        ),
        created: initial.created,
        changed: initial.changed,
        ...(initial.duplicates === undefined ? {} : { duplicates: initial.duplicates }),
      }
      if (engineResult.changed) {
        await enqueueRecordMutationEffects(
          serviceTx, ctx, engineResult.sequences, engineResult.touchedRecordIds, schema, engineResult.teamState,
        )
      }
      await storeIdempotencyReplay(serviceTx, ctx, reservation, result)
      if (!engineResult.changed) return result
      await deps.writeAudit(serviceTx, {
        organizationId: ctx.tenant.organizationId,
        teamId: ctx.tenant.teamId,
        actorType: ctx.actor.type,
        actorId: ctx.actor.id,
        onBehalfOf: onBehalfOfUserId(ctx),
        action: descriptor.tool,
        resourceType: 'record',
        resourceId: result.record.id,
        outcome: 'success',
        reason: descriptor.reason ?? null,
        metadata: recordAuditMetadata(ctx),
        requestId: ctx.requestId,
        ipAddress: null,
        userAgent: null,
      })
      return result
    })
  } catch (error) {
    if (error instanceof DeferredRecordPolicyError) {
      await writeRecordDeniedAudit(deps, ctx, error.descriptor ?? descriptor)
      throw error.causeError
    }
    if (isInlineLinkPolicyError(error)) await writeRecordDeniedAudit(deps, ctx, descriptor)
    throw error
  }
}
