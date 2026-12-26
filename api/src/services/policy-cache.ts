import type {
  PolicyAction,
  PolicyEffect,
  PolicyResourceType,
  PolicyScope,
} from '@deepcrm/db'
import type { ActorContext } from '@deepcrm/schemas'

type Sensitivity = 'public' | 'internal' | 'confidential' | 'restricted'

export type RawQueryFn = <T = unknown>(
  query: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>

export type IndexedRule = {
  scope: PolicyScope
  scopeId: string
  resourceType: PolicyResourceType
  action: PolicyAction
  effect: PolicyEffect
  priority: number
  requiresApproval: boolean
  conditionKind: 'unconditional' | 'sensitivity' | 'invalid'
  conditionSensitivity: Sensitivity | undefined
  isHuman: boolean
  isAgent: boolean
  isDirect: boolean
}

export type PolicyEvaluatorLike = {
  evaluate: (request: {
    resourceType: PolicyResourceType
    action: PolicyAction
    scopes: { scope: PolicyScope; id: string }[]
    sensitivity?: Sensitivity
  }) => { allowed: boolean; requiresApproval: boolean }
  hasRecordScopedRule: (resourceType: PolicyResourceType, action: PolicyAction) => boolean
}

type SnapshotBinding = {
  actorType: string
  actorId: string
}

type SnapshotRule = {
  scope: PolicyScope
  scopeId: string
  resourceType: PolicyResourceType
  action: PolicyAction
  effect: PolicyEffect
  priority: number
  requiresApproval: boolean
  conditionKind: 'unconditional' | 'sensitivity' | 'invalid'
  conditionSensitivity: Sensitivity | undefined
  bindings: readonly SnapshotBinding[]
}

type TeamPolicySnapshot = {
  teamId: string
  policyRevision: string
  rules: readonly SnapshotRule[]
  evaluators: Map<string, PolicyEvaluatorLike>
}

type RawSnapshotRow = {
  scope: PolicyScope
  scopeId: string
  resourceType: PolicyResourceType
  action: PolicyAction
  effect: PolicyEffect
  priority: number
  requiresApproval: boolean
  conditions: unknown
  bindings: SnapshotBinding[]
}

const TEAM_POLICY_CACHE_LIMIT = 256
const ACTOR_EVALUATOR_CACHE_LIMIT = 64
const teamPolicyCache = new Map<string, TeamPolicySnapshot>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function classifyPolicyConditions(value: unknown): {
  conditionKind: 'unconditional' | 'sensitivity' | 'invalid'
  conditionSensitivity: Sensitivity | undefined
} {
  if (value === null || value === undefined) {
    return { conditionKind: 'unconditional', conditionSensitivity: undefined }
  }
  if (!isRecord(value)) return { conditionKind: 'invalid', conditionSensitivity: undefined }
  const keys = Object.keys(value)
  if (keys.length === 1 && keys[0] === 'sensitivity') {
    const raw = value['sensitivity']
    if (raw === 'public' || raw === 'internal' || raw === 'confidential' || raw === 'restricted') {
      return { conditionKind: 'sensitivity', conditionSensitivity: raw }
    }
  }
  return { conditionKind: 'invalid', conditionSensitivity: undefined }
}

function actorCacheKey(ctx: ActorContext): string {
  const role = ctx.onBehalfOf?.role ?? ''
  const userId = ctx.onBehalfOf?.uoaUserId ?? ''
  return `${ctx.app}\0${ctx.actor.type}\0${ctx.actor.id}\0${userId}\0${role}`
}

async function loadTeamPolicySnapshot(
  queryRaw: RawQueryFn,
  ctx: ActorContext,
  policyRevision: string,
): Promise<TeamPolicySnapshot> {
  const key = `${ctx.tenant.teamId}:${policyRevision}`
  const existing = teamPolicyCache.get(key)
  if (existing !== undefined) {
    teamPolicyCache.delete(key)
    teamPolicyCache.set(key, existing)
    return existing
  }
  const rows = await queryRaw<RawSnapshotRow[]>`
    SELECT
      p.scope::text AS scope,
      p.scope_id AS "scopeId",
      p.resource_type::text AS "resourceType",
      p.action::text AS action,
      p.effect::text AS effect,
      p.priority,
      p.requires_approval AS "requiresApproval",
      p.conditions,
      json_agg(json_build_object('actorType', b.actor_type, 'actorId', b.actor_id)) AS bindings
    FROM policy_rules p
    JOIN policy_bindings b ON b.policy_rule_id = p.id
    WHERE p.organization_id = ${ctx.tenant.organizationId}::uuid
      AND p.team_id = ${ctx.tenant.teamId}::uuid
    GROUP BY p.id
  `
  const rules: SnapshotRule[] = rows.map((row) => ({
    scope: row.scope,
    scopeId: row.scopeId,
    resourceType: row.resourceType,
    action: row.action,
    effect: row.effect,
    priority: row.priority,
    requiresApproval: row.requiresApproval,
    ...classifyPolicyConditions(row.conditions),
    bindings: Array.isArray(row.bindings) ? row.bindings : [],
  }))
  const snapshot: TeamPolicySnapshot = {
    teamId: ctx.tenant.teamId,
    policyRevision,
    rules,
    evaluators: new Map(),
  }
  const prefix = `${ctx.tenant.teamId}:`
  for (const existingKey of teamPolicyCache.keys()) {
    if (existingKey.startsWith(prefix)) teamPolicyCache.delete(existingKey)
  }
  teamPolicyCache.set(key, snapshot)
  if (teamPolicyCache.size > TEAM_POLICY_CACHE_LIMIT) {
    const oldest = teamPolicyCache.keys().next().value
    if (oldest !== undefined) teamPolicyCache.delete(oldest)
  }
  return snapshot
}

export async function loadCachedPolicyEvaluator<E extends PolicyEvaluatorLike>(
  queryRaw: RawQueryFn,
  ctx: ActorContext,
  policyRevision: string,
  buildEvaluator: (ctx: ActorContext, indexed: readonly IndexedRule[]) => E,
): Promise<E> {
  const snapshot = await loadTeamPolicySnapshot(queryRaw, ctx, policyRevision)
  const key = actorCacheKey(ctx)
  const cached = snapshot.evaluators.get(key)
  if (cached !== undefined) {
    snapshot.evaluators.delete(key)
    snapshot.evaluators.set(key, cached)
    return cached as E
  }
  const onBehalfOf = ctx.onBehalfOf
  if (onBehalfOf === null) return buildEvaluator(ctx, [])
  const isAgentActor = ctx.actor.type === 'agent'
  const agentExact = `agent:${ctx.app}:${ctx.actor.id}`
  const agentWildcard = `agent:${ctx.app}:*`
  const isDirectApp = ctx.app === 'direct'
  const indexed: IndexedRule[] = []
  for (let i = 0; i < snapshot.rules.length; i += 1) {
    const rule = snapshot.rules[i]
    if (rule === undefined) continue
    let isHuman = false
    let isAgent = false
    let isDirect = false
    for (let j = 0; j < rule.bindings.length; j += 1) {
      const binding = rule.bindings[j]
      if (binding === undefined) continue
      if (
        (binding.actorType === 'human' && binding.actorId === onBehalfOf.uoaUserId)
        || (onBehalfOf.role !== null && binding.actorType === 'role' && binding.actorId === onBehalfOf.role)
      ) {
        isHuman = true
      }
      if (
        isAgentActor
        && binding.actorType === 'agent'
        && (binding.actorId === agentExact || binding.actorId === agentWildcard)
      ) {
        isAgent = true
      }
      if (isDirectApp && binding.actorType === 'agent' && binding.actorId === 'agent:direct:*') {
        isDirect = true
      }
    }
    if (!isHuman && !isAgent && !isDirect) continue
    indexed.push({
      scope: rule.scope,
      scopeId: rule.scopeId,
      resourceType: rule.resourceType,
      action: rule.action,
      effect: rule.effect,
      priority: rule.priority,
      requiresApproval: rule.requiresApproval,
      conditionKind: rule.conditionKind,
      conditionSensitivity: rule.conditionSensitivity,
      isHuman,
      isAgent,
      isDirect,
    })
  }
  const evaluator = buildEvaluator(ctx, indexed)
  snapshot.evaluators.set(key, evaluator)
  if (snapshot.evaluators.size > ACTOR_EVALUATOR_CACHE_LIMIT) {
    const oldest = snapshot.evaluators.keys().next().value
    if (oldest !== undefined) snapshot.evaluators.delete(oldest)
  }
  return evaluator
}
