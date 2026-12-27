import type { Db, PolicyAction, Prisma } from '@deepcrm/db'
import type { QueueEnqueueTx } from '@deepcrm/queue'
import type { LoadedSchema, RecordTx, RecordWriteResult } from '@deepcrm/schema-engine'
import { ErrorCode, onBehalfOfUserId, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import type { ApprovalConsumption } from './approvals.js'
import { clearRequestSchemaVersion, loadRequestSchema } from './context.js'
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
  assertDeferredRecordWrite,
  authorizeRecordWrite,
  DeferredRecordPolicyError,
  recordAuditMetadata,
  writeRecordDeniedAudit,
} from './record-write-authorization.js'
import { presentWriteRecord } from './record-write-presenter.js'

const MAX_SCHEMA_DRIFT_RETRIES = 2

export class SchemaVersionDriftedError extends Error {
  constructor(readonly schemaVersion: number) {
    super('Schema version drifted during transaction')
  }
}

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

async function liveSchemaVersion(
  db: Pick<Db, 'team'>,
  ctx: ActorContext,
): Promise<number | null> {
  const team = await db.team.findFirst({
    where: { id: ctx.tenant.teamId, organizationId: ctx.tenant.organizationId },
    select: { schemaVersion: true },
  })
  return team?.schemaVersion ?? null
}

export async function runWrite(
  deps: AppDeps,
  ctx: ActorContext,
  descriptor: WriteDescriptor,
  authorization: readonly PolicyRequest[] | null,
  includeDuplicates: boolean,
  schema: LoadedSchema,
  operation: (
    tx: RecordServiceTx,
    currentSchema: LoadedSchema,
    setEvaluator: (evaluator: PolicyEvaluator) => void,
    attempt: number,
  ) => Promise<RecordWriteResult>,
  replayAuthorizer?: (
    tx: RecordServiceTx,
    currentSchema: LoadedSchema,
    result: RecordServiceResult,
  ) => Promise<void>,
  approval?: ApprovalConsumption,
  writeEvaluator?: PolicyEvaluator,
): Promise<RecordServiceResult> {
  if (authorization !== null) await authorizeRecordWrite(deps, ctx, descriptor, authorization, writeEvaluator)
  const hash = argumentHash(descriptor.args)
  let currentSchema = schema
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await deps.db.$transaction(async (tx) => {
        const serviceTx: RecordServiceTx = tx
        await approval?.consume(serviceTx)
        const reservation = await reserveIdempotency(serviceTx, ctx, descriptor, hash)
        if (reservation.kind === 'replay') {
          const liveVersion = await liveSchemaVersion(serviceTx, ctx)
          if (liveVersion !== null && liveVersion !== currentSchema.schemaVersion) {
            throw new SchemaVersionDriftedError(liveVersion)
          }
          if (replayAuthorizer !== undefined) {
            await replayAuthorizer(serviceTx, currentSchema, reservation.result)
          } else if (authorization !== null) {
            const txEvaluator = await loadTxWriteEvaluator(serviceTx, ctx, [descriptor.action])
            assertDeferredRecordWrite(txEvaluator, authorization, descriptor)
          }
          return reservation.result
        }
        let txEvaluator: PolicyEvaluator | undefined
        const engineResult = await operation(serviceTx, currentSchema, (loaded) => { txEvaluator = loaded }, attempt)
        const observedSchemaVersion = engineResult.teamState?.schemaVersion
          ?? await liveSchemaVersion(serviceTx, ctx)
        if (observedSchemaVersion !== null && observedSchemaVersion !== currentSchema.schemaVersion) {
          throw new SchemaVersionDriftedError(observedSchemaVersion)
        }
        const effectiveEvaluator = txEvaluator ?? writeEvaluator
        await recordContactPointWrite(serviceTx, ctx, currentSchema, engineResult)
        const duplicates = !includeDuplicates || effectiveEvaluator === undefined
          ? []
          : await presentDuplicates(serviceTx, ctx, effectiveEvaluator, currentSchema, engineResult.duplicates)
        const initial = serviceResult(engineResult, duplicates)
        const result: RecordServiceResult = {
          record: await presentWriteRecord(
            serviceTx, ctx, currentSchema, initial.record.id, engineResult.record, effectiveEvaluator,
          ),
          created: initial.created,
          changed: initial.changed,
          ...(initial.duplicates === undefined ? {} : { duplicates: initial.duplicates }),
        }
        if (engineResult.changed) {
          await enqueueRecordMutationEffects(
            serviceTx, ctx, engineResult.sequences, engineResult.touchedRecordIds,
            currentSchema, engineResult.teamState,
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
      if (error instanceof SchemaVersionDriftedError) {
        if (attempt >= MAX_SCHEMA_DRIFT_RETRIES) {
          throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Schema changed concurrently during write')
        }
        clearRequestSchemaVersion(ctx)
        currentSchema = await loadRequestSchema(deps, ctx, { knownSchemaVersion: error.schemaVersion })
        continue
      }
      if (error instanceof DeferredRecordPolicyError) {
        await writeRecordDeniedAudit(deps, ctx, error.descriptor ?? descriptor)
        throw error.causeError
      }
      if (isInlineLinkPolicyError(error)) {
        await writeRecordDeniedAudit(deps, ctx, descriptor)
        throw error
      }
      if (attempt < MAX_SCHEMA_DRIFT_RETRIES) {
        const liveVersion = await liveSchemaVersion(deps.db, ctx)
        if (liveVersion !== null && liveVersion !== currentSchema.schemaVersion) {
          clearRequestSchemaVersion(ctx)
          currentSchema = await loadRequestSchema(deps, ctx, { knownSchemaVersion: liveVersion })
          continue
        }
      }
      throw error
    }
  }
}
