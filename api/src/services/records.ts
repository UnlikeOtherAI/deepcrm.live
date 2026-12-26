import type { Db, PolicyAction, Prisma } from '@deepcrm/db'
import type { QueueEnqueueTx } from '@deepcrm/queue'
import {
  assertRecord as engineAssertRecord,
  createRecord as engineCreateRecord,
  deleteRecord as engineDeleteRecord,
  restoreRecord as engineRestoreRecord,
  updateRecord as engineUpdateRecord,
  type AssertResolvedAction,
  type AssertRecordInput,
  type CreateRecordInput,
  type InlineLinkAuthorizer,
  type LoadedSchema,
  type QueryPolicyHints,
  type RecordTx,
  type RecordWriteResult,
  type UpdateRecordInput,
} from '@deepcrm/schema-engine'
import { onBehalfOfUserId, ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'
import type { AppDeps } from '../deps.js'
import type { ApprovalConsumption } from './approvals.js'
import { getRequestWriteGuard, loadRequestSchema } from './context.js'
import { loadPolicyEvaluator, type PolicyEvaluator, type PolicyRequest, type PolicyScopeRef } from './policy.js'
import {
  asInlineLinkPolicyError,
  createInlineLinkAuthorizer,
  isInlineLinkPolicyError,
  preflightInlineLinks,
  reauthorizeAssertReplay,
} from './record-inline-links.js'
import {
  assertDeferredRecordWrite,
  authorizeRecordWrite,
  attributePolicies,
  commonArgs,
  DeferredRecordPolicyError,
  metadataArgs,
  objectIdScopes,
  objectScopes,
  recordAuditMetadata,
  recordPolicy,
  recordScopes,
  writeRecordDeniedAudit,
} from './record-write-authorization.js'
import { recordContactPointWrite } from './contact-point-sync.js'
import { recordBoundary } from './record-boundary.js'
import { enqueueRecordMutationEffects } from './record-mutation-effects.js'
import { validateActorReferences } from './principals.js'
import { presentDuplicates, type PresentedDuplicates } from './record-results.js'
import { requireVisibleRecord } from './record-visibility.js'
import {
  argumentHash,
  reserveIdempotency,
  storeIdempotencyReplay,
  type RecordServiceResult,
} from './record-idempotency.js'
import { presentWriteRecord } from './record-write-presenter.js'
export type { RecordServiceResult } from './record-idempotency.js'
import { standardRecordWrite, type RecordWriteIntegration } from './record-write-integration.js'
type RecordServiceTx = RecordTx & QueueEnqueueTx & Pick<Db, 'webhook' | 'policyRule' | 'list' | 'recordContactPoint'>
type CommonWriteInput = { idempotencyKey?: string; reason?: string }
export type CreateRecordServiceInput = CreateRecordInput & CommonWriteInput
export type UpdateRecordServiceInput = UpdateRecordInput & CommonWriteInput
export type AssertRecordServiceInput = AssertRecordInput & CommonWriteInput
export type DeleteRecordServiceInput = {
  recordId: string; expectedVersion?: number; idempotencyKey?: string; reason?: string
}
type EngineServiceResult = { record: {
    id: string; version: number; data: Prisma.JsonObject
    displayName: string; deletedAt: string | null
  }
  created: boolean; changed: boolean; duplicates?: PresentedDuplicates
}
type WriteDescriptor = {
  tool: string; action: PolicyAction; scopes: PolicyScopeRef[]
  args: Record<string, unknown>; idempotencyKey: string | undefined
  reason: string | undefined; resourceId: string | null
}
function serviceResult(result: RecordWriteResult, duplicates: PresentedDuplicates): EngineServiceResult {
  return {
    record: {
      id: result.record.id, version: result.record.version, data: result.record.data,
      displayName: result.record.displayName,
      deletedAt: result.record.deletedAt?.toISOString() ?? null,
    },
    created: result.created, changed: result.changed,
    ...(duplicates.length === 0 ? {} : { duplicates }),
  }
}
async function runWrite(
  deps: AppDeps, ctx: ActorContext, descriptor: WriteDescriptor,
  authorization: readonly PolicyRequest[] | null,
  duplicateEvaluator: PolicyEvaluator | null,
  schema: LoadedSchema,
  operation: (tx: RecordServiceTx) => Promise<RecordWriteResult>,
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
      const engineResult = await operation(serviceTx)
      await recordContactPointWrite(serviceTx, ctx, schema, engineResult)
      const duplicates = duplicateEvaluator === null
        ? [] : await presentDuplicates(serviceTx, ctx, duplicateEvaluator, schema, engineResult.duplicates)
      const initial = serviceResult(engineResult, duplicates)
      const result: RecordServiceResult = {
        record: await presentWriteRecord(
          serviceTx, ctx, schema, initial.record.id, engineResult.record,
          writeEvaluator ?? duplicateEvaluator ?? undefined,
        ),
        created: initial.created, changed: initial.changed,
        ...(initial.duplicates === undefined ? {} : { duplicates: initial.duplicates }),
      }
      if (engineResult.changed) await enqueueRecordMutationEffects(
        serviceTx, ctx, engineResult.sequences, engineResult.touchedRecordIds, schema,
      )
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
      await writeRecordDeniedAudit(deps, ctx, descriptor)
      throw error.causeError
    }
    if (isInlineLinkPolicyError(error)) await writeRecordDeniedAudit(deps, ctx, descriptor)
    throw error
  }
}

async function inlineAuthorizer(
  tx: RecordServiceTx, ctx: ActorContext, schema: LoadedSchema,
): Promise<InlineLinkAuthorizer> {
  return createInlineLinkAuthorizer(tx, ctx, schema)
}

function duplicatePolicyHints(
  ctx: ActorContext,
  evaluator: PolicyEvaluator,
  objectTypeId: string | undefined,
): QueryPolicyHints | undefined {
  if (objectTypeId === undefined || evaluator.hasRecordScopedRule('record', 'view')) return undefined
  const decision = evaluator.evaluate({
    resourceType: 'record',
    action: 'view',
    scopes: [{ scope: 'team', id: ctx.tenant.teamId }, { scope: 'object_type', id: objectTypeId }],
  })
  return { recordViewAllowed: decision.allowed && !decision.requiresApproval }
}

async function createRecordOperation(
  deps: AppDeps, ctx: ActorContext, input: CreateRecordServiceInput,
  integration: RecordWriteIntegration,
): Promise<RecordServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const [schema, evaluator] = await Promise.all([
      loadRequestSchema(deps, ctx),
      loadPolicyEvaluator(deps.db, ctx, [
        { resourceType: 'record', action: 'create', scopes: teamScopes },
        { resourceType: 'attribute', action: 'edit', scopes: teamScopes },
        { resourceType: 'record', action: 'view', scopes: teamScopes },
        { resourceType: 'attribute', action: 'view', scopes: teamScopes },
      ]),
    ])
    const { reason, idempotencyKey, ...engineInput } = input
    const descriptor: WriteDescriptor = {
      tool: integration.tool, action: 'create',
      scopes: objectScopes(ctx, schema, input.objectType),
      args: { objectType: input.objectType, data: input.data, ...metadataArgs(input), ...commonArgs(input) },
      idempotencyKey, reason, resourceId: null,
    }
    const objectTypeId = schema.objectTypesBySlug.get(input.objectType)?.id
    const policyHints = duplicatePolicyHints(ctx, evaluator, objectTypeId)
    const authorization = [
      recordPolicy(descriptor.action, descriptor.scopes),
      ...attributePolicies(schema, objectTypeId, input.data, descriptor.scopes),
    ]
    await validateActorReferences(deps.db, ctx, schema, input)
    try {
      await preflightInlineLinks(deps.db, ctx, schema, input.links)
    } catch (error) {
      if (error instanceof ServiceError && (
        error.code === ErrorCode.POLICY_DENIED || error.code === ErrorCode.APPROVAL_REQUIRED
      )) await writeRecordDeniedAudit(deps, ctx, descriptor)
      throw error
    }
    return runWrite(
      deps, ctx, descriptor, authorization, evaluator, schema,
      async (tx) => {
        const inlineLinkAuthorizer = await inlineAuthorizer(tx, ctx, schema)
        const result = await engineCreateRecord(
          tx, ctx, schema,
          { ...engineInput, reason, inlineLinkAuthorizer, policyHints, writeGuard: getRequestWriteGuard(ctx) },
          deps.linkWriter,
        )
        await integration.afterWrite(tx)
        return result
      },
      undefined,
      undefined,
      evaluator,
    )
  })
}

export function createRecord(
  deps: AppDeps, ctx: ActorContext, input: CreateRecordServiceInput,
): Promise<RecordServiceResult> {
  return createRecordOperation(deps, ctx, input, standardRecordWrite('crm_record_create'))
}

export function createRecordWithIntegration(
  deps: AppDeps, ctx: ActorContext, input: CreateRecordServiceInput,
  integration: RecordWriteIntegration,
): Promise<RecordServiceResult> {
  return createRecordOperation(deps, ctx, input, integration)
}

async function updateRecordOperation(
  deps: AppDeps, ctx: ActorContext, input: UpdateRecordServiceInput,
  integration: RecordWriteIntegration,
): Promise<RecordServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const deferRecordRead = input.idempotencyKey === undefined
      && (input.links === undefined || input.links.length === 0)
    const [schema, preloadedRecord, evaluator] = await Promise.all([
      loadRequestSchema(deps, ctx),
      deferRecordRead ? Promise.resolve(null) : requireVisibleRecord(deps.db, ctx, input.recordId),
      loadPolicyEvaluator(deps.db, ctx, [
        { resourceType: 'record', action: 'edit', scopes: teamScopes },
        { resourceType: 'attribute', action: 'edit', scopes: teamScopes },
        { resourceType: 'record', action: 'view', scopes: teamScopes },
        { resourceType: 'attribute', action: 'view', scopes: teamScopes },
      ]),
    ])
    const { reason, idempotencyKey, ...engineInput } = input
    const scopes = preloadedRecord === null ? teamScopes : recordScopes(ctx, preloadedRecord)
    const descriptor: WriteDescriptor = {
      tool: integration.tool, action: 'edit', scopes,
      args: {
        recordId: input.recordId, data: input.data, ...metadataArgs(input),
        ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
        ...commonArgs(input),
      },
      idempotencyKey, reason, resourceId: input.recordId,
    }
    let authorization: PolicyRequest[] | null = null
    if (preloadedRecord !== null) {
      authorization = [
        recordPolicy(descriptor.action, scopes),
        ...attributePolicies(schema, preloadedRecord.objectTypeId, input.data, scopes),
      ]
      const objectType = schema.objectTypesById.get(preloadedRecord.objectTypeId)
      if (objectType === undefined) throw new ServiceError(ErrorCode.INTERNAL, 'Record schema is missing')
      await validateActorReferences(deps.db, ctx, schema, {
        objectType: objectType.slug, data: input.data, owner: input.owner, visibleTo: input.visibleTo,
      })
      try {
        await preflightInlineLinks(deps.db, ctx, schema, input.links, input.recordId)
      } catch (error) {
        if (error instanceof ServiceError && (
          error.code === ErrorCode.POLICY_DENIED || error.code === ErrorCode.APPROVAL_REQUIRED
        )) await writeRecordDeniedAudit(deps, ctx, descriptor)
        throw error
      }
    }
    return runWrite(deps, ctx, descriptor, authorization, null, schema, async (tx) => {
      const inlineLinkAuthorizer = await inlineAuthorizer(tx, ctx, schema)
      const deferred = preloadedRecord === null ? {
        requireVisible: true,
        authorizeLoadedRecord: async (loaded: { id: string; objectTypeId: string }) => {
          const loadedScopes = recordScopes(ctx, loaded)
          assertDeferredRecordWrite(evaluator, [
            recordPolicy(descriptor.action, loadedScopes),
            ...attributePolicies(schema, loaded.objectTypeId, input.data, loadedScopes),
          ])
          const objectType = schema.objectTypesById.get(loaded.objectTypeId)
          if (objectType === undefined) throw new ServiceError(ErrorCode.INTERNAL, 'Record schema is missing')
          await validateActorReferences(deps.db, ctx, schema, {
            objectType: objectType.slug, data: input.data, owner: input.owner, visibleTo: input.visibleTo,
          })
        },
      } : {}
      const result = await engineUpdateRecord(tx, ctx, schema, {
        ...engineInput, reason, inlineLinkAuthorizer, writeGuard: getRequestWriteGuard(ctx), ...deferred,
      }, deps.linkWriter)
      await integration.afterWrite(tx)
      return result
    }, undefined, undefined, evaluator)
  })
}
export function updateRecord(
  deps: AppDeps, ctx: ActorContext, input: UpdateRecordServiceInput,
): Promise<RecordServiceResult> {
  return updateRecordOperation(deps, ctx, input, standardRecordWrite('crm_record_update'))
}
export function updateRecordWithIntegration(
  deps: AppDeps, ctx: ActorContext, input: UpdateRecordServiceInput, integration: RecordWriteIntegration,
): Promise<RecordServiceResult> {
  return updateRecordOperation(deps, ctx, input, integration)
}
async function assertRecordOperation(
  deps: AppDeps, ctx: ActorContext, input: AssertRecordServiceInput,
  integration: RecordWriteIntegration,
): Promise<RecordServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const [schema, evaluator] = await Promise.all([
      loadRequestSchema(deps, ctx),
      loadPolicyEvaluator(deps.db, ctx, [
        { resourceType: 'record', action: 'create', scopes: teamScopes },
        { resourceType: 'record', action: 'edit', scopes: teamScopes },
        { resourceType: 'attribute', action: 'edit', scopes: teamScopes },
        { resourceType: 'record', action: 'view', scopes: teamScopes },
        { resourceType: 'attribute', action: 'view', scopes: teamScopes },
      ]),
    ])
    const { reason, idempotencyKey, ...engineInput } = input
    const scopes = objectScopes(ctx, schema, input.objectType)
    const args: Record<string, unknown> = {
      objectType: input.objectType, matchAttribute: input.matchAttribute, data: input.data,
      ...metadataArgs(input),
      ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
      ...commonArgs(input),
    }
    const descriptor: WriteDescriptor = {
      tool: integration.tool, action: 'create', scopes, args,
      idempotencyKey, reason, resourceId: null,
    }
    const onResolved = async (resolution: AssertResolvedAction): Promise<void> => {
      const record = resolution.recordId === null
        ? null
        : await requireVisibleRecord(deps.db, ctx, resolution.recordId)
      const resolvedScopes = record === null
        ? objectIdScopes(ctx, resolution.objectTypeId)
        : recordScopes(ctx, record)
      const resolved = {
        ...descriptor, action: resolution.action,
        scopes: resolvedScopes, resourceId: resolution.recordId,
      }
      await authorizeRecordWrite(deps, ctx, resolved, [
        recordPolicy(resolution.action, resolvedScopes),
        ...attributePolicies(schema, resolution.objectTypeId, input.data, resolvedScopes),
      ], evaluator)
    }
    await validateActorReferences(deps.db, ctx, schema, input)
    try {
      await preflightInlineLinks(deps.db, ctx, schema, input.links)
    } catch (error) {
      if (error instanceof ServiceError && (
        error.code === ErrorCode.POLICY_DENIED || error.code === ErrorCode.APPROVAL_REQUIRED
      )) await writeRecordDeniedAudit(deps, ctx, descriptor)
      throw error
    }
    const policyHints = duplicatePolicyHints(ctx, evaluator, schema.objectTypesBySlug.get(input.objectType)?.id)
    return runWrite(
      deps,
      ctx,
      descriptor,
      null,
      evaluator,
      schema,
      async (tx) => {
        const inlineLinkAuthorizer = await inlineAuthorizer(tx, ctx, schema)
        const result = await engineAssertRecord(
          tx, ctx, schema,
          { ...engineInput, reason, inlineLinkAuthorizer, policyHints, writeGuard: getRequestWriteGuard(ctx) },
          deps.linkWriter, onResolved,
        )
        await integration.afterWrite(tx)
        return result
      },
      async (tx, result) => {
        try {
          await reauthorizeAssertReplay(
            tx, ctx, schema, result.record.id, result.created, input.links,
          )
        } catch (error) {
          asInlineLinkPolicyError(error)
        }
      },
      undefined,
      evaluator,
    )
  })
}

export function assertRecord(
  deps: AppDeps, ctx: ActorContext, input: AssertRecordServiceInput,
): Promise<RecordServiceResult> {
  return assertRecordOperation(deps, ctx, input, standardRecordWrite('crm_record_assert'))
}

export function assertRecordWithIntegration(
  deps: AppDeps, ctx: ActorContext, input: AssertRecordServiceInput,
  integration: RecordWriteIntegration,
): Promise<RecordServiceResult> {
  return assertRecordOperation(deps, ctx, input, integration)
}

async function changeDeletedState(
  deps: AppDeps, ctx: ActorContext, input: DeleteRecordServiceInput,
  restore: boolean, approval?: ApprovalConsumption,
): Promise<RecordServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    const action: PolicyAction = restore ? 'restore' : 'delete'
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const [schema, record, evaluator] = await Promise.all([
      loadRequestSchema(deps, ctx),
      requireVisibleRecord(deps.db, ctx, input.recordId),
      loadPolicyEvaluator(deps.db, ctx, [
        { resourceType: 'record', action, scopes: teamScopes },
        { resourceType: 'record', action: 'view', scopes: teamScopes },
        { resourceType: 'attribute', action: 'view', scopes: teamScopes },
      ]),
    ])
    const scopes = recordScopes(ctx, record)
    const tool = restore ? 'crm_record_restore' : 'crm_record_delete'
    const descriptor: WriteDescriptor = {
      tool, action, scopes,
      args: {
        recordId: input.recordId,
        ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
        ...commonArgs(input),
      },
      idempotencyKey: input.idempotencyKey, reason: input.reason, resourceId: input.recordId,
    }
    return runWrite(
      deps, ctx, descriptor, [recordPolicy(action, scopes)], null, schema,
      (tx) => (
        restore
          ? engineRestoreRecord(
            tx, ctx, schema, input.recordId, input.expectedVersion, deps.linkWriter, input.reason,
          )
          : engineDeleteRecord(
            tx, ctx, schema, input.recordId, input.expectedVersion, deps.linkWriter, input.reason,
          )
      ),
      undefined,
      approval,
      evaluator,
    )
  })
}

export function deleteRecord(
  deps: AppDeps, ctx: ActorContext, input: DeleteRecordServiceInput,
  approval?: ApprovalConsumption,
): Promise<RecordServiceResult> {
  return changeDeletedState(deps, ctx, input, false, approval)
}

export function restoreRecord(
  deps: AppDeps, ctx: ActorContext, input: DeleteRecordServiceInput,
  approval?: ApprovalConsumption,
): Promise<RecordServiceResult> {
  return changeDeletedState(deps, ctx, input, true, approval)
}

export { recordAt, recordHistory } from './record-history.js'
export type {
  RecordAtServiceInput,
  RecordAtServiceResult,
  RecordHistoryServiceInput,
  RecordHistoryServiceResult,
} from './record-history.js'
