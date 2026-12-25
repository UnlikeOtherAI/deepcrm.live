import { CrmRecordCreateAdmission, ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'
import type { AppDeps } from '../deps.js'
import { loadRequestSchema } from './context.js'
import { loadPolicyEvaluator, type PolicyRequest } from './policy.js'
import { objectScopes, recordPolicy } from './record-write-authorization.js'
import { recordBoundary } from './record-boundary.js'

/** Observe the canonical base create policy. Field/link and actual-write admission remain independent. */
export const readRecordCreateAdmission = (deps: AppDeps, ctx: ActorContext, objectType: string) =>
  recordBoundary(deps.db, deps.ids, ctx, async () => {
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const view: PolicyRequest = { resourceType: 'schema', action: 'view', scopes: teamScopes }
    // Both final decisions use one current policy query; schema version is not a policy generation.
    const [schema, evaluator] = await Promise.all([
      loadRequestSchema(deps, ctx),
      loadPolicyEvaluator(deps.db, ctx, [view, { resourceType: 'record', action: 'create', scopes: teamScopes }]),
    ])
    const visible = evaluator.evaluate(view)
    if (!visible.allowed || visible.requiresApproval) throw new ServiceError(
      visible.requiresApproval ? ErrorCode.APPROVAL_REQUIRED : ErrorCode.POLICY_DENIED,
      'Schema access is not permitted',
    )
    const selected = schema.objectTypesBySlug.get(objectType)
    if (!selected || selected.archivedAt !== null)
      throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Unknown object type')
    const create = recordPolicy('create', objectScopes(ctx, schema, objectType))
    const decision = evaluator.evaluate(create)
    return CrmRecordCreateAdmission.out.parse({ object_type_id: selected.id, schema_version: schema.schemaVersion,
      create: decision.requiresApproval ? 'approval_required' : decision.allowed ? 'allowed' : 'denied',
      observed_at: deps.clock().toISOString() })
  })
