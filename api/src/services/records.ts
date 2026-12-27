import type { PolicyAction } from '@deepcrm/db'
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
  type UpdateRecordInput,
} from '@deepcrm/schema-engine'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'
import type { AppDeps } from '../deps.js'
import type { ApprovalConsumption } from './approvals.js'
import { getRequestWriteGuard, loadRequestSchema } from './context.js'
import { loadPolicyEvaluator, type PolicyEvaluator, type PolicyRequest } from './policy.js'
import {
  asInlineLinkPolicyError,
  createInlineLinkAuthorizer,
  preflightInlineLinks,
  reauthorizeAssertReplay,
} from './record-inline-links.js'
import {
  assertDeferredRecordWrite,
  attributePolicies,
  commonArgs,
  metadataArgs,
  objectIdScopes,
  objectScopes,
  recordPolicy,
  recordScopes,
  writeRecordDeniedAudit,
} from './record-write-authorization.js'
import { recordBoundary } from './record-boundary.js'
import { validateActorReferences } from './principals.js'
import { requireVisibleRecord } from './record-visibility.js'
import type { RecordServiceResult } from './record-idempotency.js'
export type { RecordServiceResult } from './record-idempotency.js'
import { standardRecordWrite, type RecordWriteIntegration } from './record-write-integration.js'
import {
  loadTxWriteEvaluator,
  runWrite,
  type CommonWriteInput,
  type RecordServiceTx,
  type WriteDescriptor,
} from './record-write-runner.js'

export type CreateRecordServiceInput = CreateRecordInput & CommonWriteInput
export type UpdateRecordServiceInput = UpdateRecordInput & CommonWriteInput
export type AssertRecordServiceInput = AssertRecordInput & CommonWriteInput
export type DeleteRecordServiceInput = {
  recordId: string; expectedVersion?: number; idempotencyKey?: string; reason?: string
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
      deps, ctx, descriptor, authorization, true, schema,
      async (tx, setEvaluator) => {
        const txEvaluator = await loadTxWriteEvaluator(tx, ctx, ['create'])
        setEvaluator(txEvaluator)
        assertDeferredRecordWrite(txEvaluator, authorization)
        const txPolicyHints = duplicatePolicyHints(ctx, txEvaluator, objectTypeId)
        const inlineLinkAuthorizer = await inlineAuthorizer(tx, ctx, schema)
        const result = await engineCreateRecord(
          tx, ctx, schema,
          { ...engineInput, reason, inlineLinkAuthorizer, policyHints: txPolicyHints,
            writeGuard: getRequestWriteGuard(ctx) },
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
    return runWrite(deps, ctx, descriptor, authorization, false, schema, async (tx, setEvaluator) => {
      const inlineLinkAuthorizer = await inlineAuthorizer(tx, ctx, schema)
      const authorizeLoadedRecord = async (loaded: { id: string; objectTypeId: string }) => {
        const loadedScopes = recordScopes(ctx, loaded)
        const txEvaluator = await loadTxWriteEvaluator(tx, ctx, ['edit'])
        setEvaluator(txEvaluator)
        assertDeferredRecordWrite(txEvaluator, [
          recordPolicy(descriptor.action, loadedScopes),
          ...attributePolicies(schema, loaded.objectTypeId, input.data, loadedScopes),
        ])
        if (preloadedRecord === null) {
          const objectType = schema.objectTypesById.get(loaded.objectTypeId)
          if (objectType === undefined) throw new ServiceError(ErrorCode.INTERNAL, 'Record schema is missing')
          await validateActorReferences(tx, ctx, schema, {
            objectType: objectType.slug, data: input.data, owner: input.owner, visibleTo: input.visibleTo,
          })
        }
      }
      const result = await engineUpdateRecord(tx, ctx, schema, {
        ...engineInput,
        reason,
        inlineLinkAuthorizer,
        writeGuard: getRequestWriteGuard(ctx),
        requireVisible: true,
        authorizeLoadedRecord,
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
      deps,
      ctx,
      descriptor,
      null,
      true,
      schema,
      async (tx, setEvaluator) => {
        let txEvaluator: PolicyEvaluator | undefined
        const onResolved = async (resolution: AssertResolvedAction): Promise<void> => {
          const record = resolution.recordId === null
            ? null
            : await requireVisibleRecord(tx, ctx, resolution.recordId)
          const resolvedScopes = record === null
            ? objectIdScopes(ctx, resolution.objectTypeId)
            : recordScopes(ctx, record)
          const resolved = {
            ...descriptor, action: resolution.action,
            scopes: resolvedScopes, resourceId: resolution.recordId,
          }
          txEvaluator = await loadTxWriteEvaluator(tx, ctx, ['create', 'edit'])
          setEvaluator(txEvaluator)
          assertDeferredRecordWrite(txEvaluator, [
            recordPolicy(resolution.action, resolvedScopes),
            ...attributePolicies(schema, resolution.objectTypeId, input.data, resolvedScopes),
          ], resolved)
        }
        const inlineLinkAuthorizer = await inlineAuthorizer(tx, ctx, schema)
        const result = await engineAssertRecord(
          tx, ctx, schema,
          { ...engineInput, reason, inlineLinkAuthorizer, writeGuard: getRequestWriteGuard(ctx) },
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
      deps, ctx, descriptor, [recordPolicy(action, scopes)], false, schema,
      (tx, setEvaluator) => {
        const authorizeLocked = async (loaded: { id: string; objectTypeId: string }) => {
          const txEvaluator = await loadTxWriteEvaluator(tx, ctx, [action])
          setEvaluator(txEvaluator)
          assertDeferredRecordWrite(txEvaluator, [recordPolicy(action, recordScopes(ctx, loaded))])
        }
        return restore
          ? engineRestoreRecord(
            tx, ctx, schema, input.recordId, input.expectedVersion, deps.linkWriter, input.reason, authorizeLocked,
          )
          : engineDeleteRecord(
            tx, ctx, schema, input.recordId, input.expectedVersion, deps.linkWriter, input.reason, authorizeLocked,
          )
      },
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
