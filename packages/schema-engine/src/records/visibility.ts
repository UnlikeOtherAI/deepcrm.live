import { Prisma, type TenantRef } from '@deepcrm/db'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { LoadedAttribute, LoadedObjectType } from '../schema/load.js'

export type VisibilityRecord = {
  visibility: 'team' | 'users' | 'private'
  createdOnBehalfOf: string | null
  visibilityGrants: readonly { uoaUserId: string }[]
}

/**
 * Live-loaded policy hints for a single request when the caller already ran
 * `loadPolicyEvaluator` and proved no `scope = 'record'` rule binds the actor.
 * Eliminates redundant correlated subqueries per row while preserving exact
 * semantics whenever a record-scoped rule exists (hint omitted).
 */
export type QueryPolicyHints = {
  recordViewAllowed?: boolean
  attributeViewAllowedBySensitivity?: ReadonlyMap<LoadedAttribute['sensitivity'], boolean>
}

// Visibility and policy are decided for a person. A call made for nobody (a
// subject-attested call, auth-and-tenancy §1) sees no record through these
// gates; the one tool it may run decides its own reach.
export function canSee(ctx: ActorContext, record: VisibilityRecord): boolean {
  const onBehalfOf = ctx.onBehalfOf
  if (onBehalfOf === null) return false
  return record.visibility === 'team'
    || record.createdOnBehalfOf === onBehalfOf.uoaUserId
    || (
      record.visibility === 'users'
      && record.visibilityGrants.some((grant) => grant.uoaUserId === onBehalfOf.uoaUserId)
    )
}

function policyPredicateForScope(
  tenant: TenantRef,
  ctx: ActorContext,
  objectTypeScopeExpr: Prisma.Sql,
  resourceType: 'record' | 'attribute',
  sensitivity: LoadedAttribute['sensitivity'] | undefined,
): Prisma.Sql {
  if (ctx.onBehalfOf === null) return Prisma.sql`false`
  const userId = ctx.onBehalfOf.uoaUserId
  const role = ctx.onBehalfOf.role
  // An agent is decided from its exact binding or its app's wildcard, as in
  // api/src/services/policy.ts.
  const agentExact = `agent:${ctx.app}:${ctx.actor.id}`
  const agentWildcard = `agent:${ctx.app}:*`
  const scopes = Prisma.sql`(p.scope = 'record' AND p.scope_id = r.id::text)
    OR (p.scope = 'object_type' AND p.scope_id = ${objectTypeScopeExpr})
    OR (p.scope = 'team' AND p.scope_id = CAST(${tenant.teamId} AS text))`
  const unconditional = Prisma.sql`(p.conditions IS NULL OR p.conditions = 'null'::jsonb)`
  const conditions = sensitivity === undefined
    ? unconditional
    : Prisma.sql`(${unconditional} OR p.conditions = ${JSON.stringify({ sensitivity })}::jsonb)`
  const binding = (agent: boolean): Prisma.Sql => {
    if (agent) {
      return Prisma.sql`b.actor_type = 'agent' AND b.actor_id IN (${agentExact}, ${agentWildcard})`
    }
    return role === null
      ? Prisma.sql`b.actor_type = 'human' AND b.actor_id = ${userId}`
      : Prisma.sql`(b.actor_type = 'human' AND b.actor_id = ${userId})
        OR (b.actor_type = 'role' AND b.actor_id = ${role})`
  }
  // Equivalent single-scan decision per channel:
  // - Any matching deny (with or without approval) sorts first -> false
  // - Otherwise highest-priority allow; any tie with requires_approval=true sorts first -> false
  // - Empty rule set -> fallback (true for human view, false for agent)
  const channel = (agent: boolean, fallback: boolean): Prisma.Sql => Prisma.sql`COALESCE((
    SELECT (p.effect = 'allow' AND NOT p.requires_approval)
    FROM policy_rules p
    WHERE p.organization_id = r.organization_id
      AND p.team_id = r.team_id
      AND p.resource_type = ${resourceType}::"PolicyResourceType"
      AND p.action = 'view'
      AND (${scopes})
      AND ${conditions}
      AND EXISTS (
        SELECT 1 FROM policy_bindings b
        WHERE b.policy_rule_id = p.id AND (${binding(agent)})
      )
    ORDER BY (p.effect = 'deny') DESC, p.priority DESC, p.requires_approval DESC
    LIMIT 1
  ), ${fallback ? Prisma.sql`true` : Prisma.sql`false`})`
  const human = channel(false, true)
  return ctx.actor.type === 'agent'
    ? Prisma.sql`(${human} AND ${channel(true, false)})`
    : human
}

function assertTenant(tenant: TenantRef, ctx: ActorContext): void {
  if (tenant.organizationId !== ctx.tenant.organizationId || tenant.teamId !== ctx.tenant.teamId) {
    throw new ServiceError(ErrorCode.TENANT_MISMATCH, 'Tenant does not match actor context')
  }
}

export function rowAccess(
  tenant: TenantRef,
  ctx: ActorContext,
  objectType: LoadedObjectType,
  recordState: 'active' | 'deleted' = 'active',
  policyHints?: QueryPolicyHints,
): Prisma.Sql {
  assertTenant(tenant, ctx)
  if (ctx.onBehalfOf === null || policyHints?.recordViewAllowed === false) return Prisma.sql`false`
  const userId = ctx.onBehalfOf.uoaUserId
  const policyClause = policyHints?.recordViewAllowed === true
    ? Prisma.empty
    : Prisma.sql` AND ${policyPredicateForScope(
      tenant, ctx, Prisma.sql`CAST(${objectType.id} AS text)`, 'record', undefined,
    )}`
  return Prisma.sql`r.organization_id = ${tenant.organizationId}::uuid
    AND r.team_id = ${tenant.teamId}::uuid AND r.object_type_id = ${objectType.id}::uuid
    AND ${recordState === 'deleted' ? Prisma.sql`r.deleted_at IS NOT NULL` : Prisma.sql`r.deleted_at IS NULL`}
    AND r.merged_into_id IS NULL AND r.erased_at IS NULL
    AND (r.visibility = 'team' OR r.created_on_behalf_of = ${userId}
      OR (r.visibility = 'users' AND EXISTS (SELECT 1 FROM record_visibility_grants g
        WHERE g.record_id = r.id AND g.uoa_user_id = ${userId})))${policyClause}`
}

/** Shared multi-object-type row access predicate (e.g. search across object types). */
export function multiObjectRowAccess(
  tenant: TenantRef,
  ctx: ActorContext,
  objectTypes: readonly LoadedObjectType[],
  allowedByObjectTypeId?: ReadonlyMap<string, boolean>,
): Prisma.Sql {
  assertTenant(tenant, ctx)
  if (ctx.onBehalfOf === null || objectTypes.length === 0) return Prisma.sql`false`
  const userId = ctx.onBehalfOf.uoaUserId
  const allHinted = allowedByObjectTypeId !== undefined
    && objectTypes.every((objectType) => allowedByObjectTypeId.has(objectType.id))
  const selectedIds = allHinted
    ? objectTypes.filter((objectType) => allowedByObjectTypeId.get(objectType.id) === true).map((ot) => ot.id)
    : objectTypes.map((objectType) => objectType.id)
  if (selectedIds.length === 0) return Prisma.sql`false`
  const typeClause = selectedIds.length === 1
    ? Prisma.sql`r.object_type_id = ${selectedIds[0]}::uuid`
    : Prisma.sql`r.object_type_id IN (${Prisma.join(selectedIds.map((id) => Prisma.sql`${id}::uuid`))})`
  const policyClause = allHinted
    ? Prisma.empty
    : Prisma.sql` AND ${policyPredicateForScope(
      tenant, ctx, Prisma.sql`r.object_type_id::text`, 'record', undefined,
    )}`
  return Prisma.sql`r.organization_id = ${tenant.organizationId}::uuid
    AND r.team_id = ${tenant.teamId}::uuid
    AND ${typeClause}
    AND r.deleted_at IS NULL AND r.merged_into_id IS NULL AND r.erased_at IS NULL
    AND (r.visibility = 'team' OR r.created_on_behalf_of = ${userId}
      OR (r.visibility = 'users' AND EXISTS (SELECT 1 FROM record_visibility_grants g
        WHERE g.record_id = r.id AND g.uoa_user_id = ${userId})))${policyClause}`
}

/** Correlated attribute-view gate for filter/sort membership; output redaction remains API-owned. */
export function attributeReadAccess(
  tenant: TenantRef,
  ctx: ActorContext,
  objectType: LoadedObjectType,
  attributes: readonly LoadedAttribute[],
  policyHints?: QueryPolicyHints,
): Prisma.Sql {
  assertTenant(tenant, ctx)
  if (attributes.length === 0) return Prisma.empty
  const sensitivities = [...new Set(attributes.map((attribute) => attribute.sensitivity))]
  const predicates: Prisma.Sql[] = []
  for (const sensitivity of sensitivities) {
    const hinted = policyHints?.attributeViewAllowedBySensitivity?.get(sensitivity)
    if (hinted === true) continue
    if (hinted === false) return Prisma.sql` AND false`
    predicates.push(policyPredicateForScope(
      tenant, ctx, Prisma.sql`CAST(${objectType.id} AS text)`, 'attribute', sensitivity,
    ))
  }
  if (predicates.length === 0) return Prisma.empty
  return Prisma.sql` AND ${Prisma.join(predicates, ' AND ')}`
}
