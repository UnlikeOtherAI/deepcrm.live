import {
  Prisma,
  type Db,
  type PolicyAction,
  type PolicyEffect,
  type PolicyResourceType,
  type PolicyScope,
} from '@deepcrm/db'
import type { ActorContext } from '@deepcrm/schemas'

export { seedDefaultPolicies } from './policy-seed.js'

export type PolicyScopeRef = { scope: PolicyScope; id: string }
export type PolicyDecision = { allowed: boolean; requiresApproval: boolean }
export type PolicyRequest = {
  resourceType: PolicyResourceType
  action: PolicyAction
  scopes: PolicyScopeRef[]
  sensitivity?: 'public' | 'internal' | 'confidential' | 'restricted'
}
export type PolicyEvaluator = {
  evaluate: (request: PolicyRequest) => PolicyDecision
  hasRecordScopedRule: (resourceType: PolicyResourceType, action: PolicyAction) => boolean
}

type Sensitivity = NonNullable<PolicyRequest['sensitivity']>

const defaultDenied = new Set<PolicyAction>([
  'define',
  'merge',
  'export',
  'delete',
  'restore',
  'erase',
  'admin',
])

function directClientRequiresGrant(request: PolicyRequest): boolean {
  return (request.resourceType === 'schema' && request.action === 'define')
    || (request.resourceType === 'merge' && request.action === 'merge')
    || (request.resourceType === 'record' && (
      request.action === 'delete' || request.action === 'erase'
    ))
    || (request.resourceType === 'export' && request.action === 'export')
    || (request.resourceType === 'webhook' && request.action === 'admin')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isHardDenied(decision: PolicyDecision): boolean {
  return !decision.allowed && !decision.requiresApproval
}

type IndexedRule = {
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

type RawPolicyRow = {
  scope: PolicyScope
  scopeId: string
  resourceType: PolicyResourceType
  action: PolicyAction
  effect: PolicyEffect
  priority: number
  requiresApproval: boolean
  conditions: unknown
  isHuman: boolean
  isAgent: boolean
  isDirect: boolean
}

function classifyConditions(value: unknown): {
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

function matchesCondition(rule: IndexedRule, sensitivity: PolicyRequest['sensitivity']): boolean {
  if (rule.conditionKind === 'unconditional') return true
  return rule.conditionKind === 'sensitivity' && rule.conditionSensitivity === sensitivity
}

function matchesScope(rule: IndexedRule, scopes: readonly PolicyScopeRef[]): boolean {
  for (let i = 0; i < scopes.length; i += 1) {
    const scope = scopes[i]
    if (scope !== undefined && scope.scope === rule.scope && scope.id === rule.scopeId) return true
  }
  return false
}

function decideChannel(
  bucket: readonly IndexedRule[],
  request: PolicyRequest,
  pick: 'human' | 'agent' | 'direct',
): { matched: boolean; decision: PolicyDecision } {
  let matched = false
  let hasSoftDeny = false
  let hasAllow = false
  let maxAllowPriority = -Infinity
  let maxAllowRequiresApproval = false

  for (let i = 0; i < bucket.length; i += 1) {
    const rule = bucket[i]
    if (rule === undefined) continue
    if (pick === 'human' ? !rule.isHuman : pick === 'agent' ? !rule.isAgent : !rule.isDirect) continue
    if (!matchesScope(rule, request.scopes) || !matchesCondition(rule, request.sensitivity)) continue
    matched = true
    if (rule.effect === 'deny') {
      if (!rule.requiresApproval) return { matched: true, decision: { allowed: false, requiresApproval: false } }
      hasSoftDeny = true
    } else if (!hasSoftDeny) {
      if (!hasAllow || rule.priority > maxAllowPriority) {
        hasAllow = true
        maxAllowPriority = rule.priority
        maxAllowRequiresApproval = rule.requiresApproval
      } else if (rule.priority === maxAllowPriority && rule.requiresApproval) {
        maxAllowRequiresApproval = true
      }
    }
  }
  if (hasSoftDeny) return { matched: true, decision: { allowed: false, requiresApproval: true } }
  if (!hasAllow) return { matched, decision: { allowed: false, requiresApproval: false } }
  return { matched: true, decision: { allowed: true, requiresApproval: maxAllowRequiresApproval } }
}

function buildIndexedEvaluator(
  ctx: ActorContext,
  indexed: readonly IndexedRule[],
): PolicyEvaluator {
  const onBehalfOf = ctx.onBehalfOf
  if (onBehalfOf === null) {
    return {
      evaluate: () => ({ allowed: false, requiresApproval: false }),
      hasRecordScopedRule: () => false,
    }
  }
  const byPair = new Map<string, IndexedRule[]>()
  const recordScopedPairs = new Set<string>()
  for (const rule of indexed) {
    const key = `${rule.resourceType}:${rule.action}`
    let bucket = byPair.get(key)
    if (bucket === undefined) {
      bucket = []
      byPair.set(key, bucket)
    }
    bucket.push(rule)
    if (rule.scope === 'record') recordScopedPairs.add(key)
  }

  return {
    hasRecordScopedRule: (resourceType, action) => recordScopedPairs.has(`${resourceType}:${action}`),
    evaluate: (request) => {
      const bucket = byPair.get(`${request.resourceType}:${request.action}`) ?? []
      const humanResult = decideChannel(bucket, request, 'human')
      if (ctx.app === 'direct' && directClientRequiresGrant(request)) {
        const directResult = decideChannel(bucket, request, 'direct')
        if (isHardDenied(humanResult.decision) || isHardDenied(directResult.decision)) {
          return { allowed: false, requiresApproval: false }
        }
        if (!humanResult.decision.allowed || !directResult.decision.allowed) {
          return { allowed: false, requiresApproval: false }
        }
        return {
          allowed: true,
          requiresApproval: humanResult.decision.requiresApproval || directResult.decision.requiresApproval,
        }
      }
      const humanSide = humanResult.matched
        ? humanResult.decision
        : { allowed: !defaultDenied.has(request.action), requiresApproval: false }
      if (ctx.actor.type !== 'agent') return humanSide
      const agentResult = decideChannel(bucket, request, 'agent')
      if (isHardDenied(humanSide) || isHardDenied(agentResult.decision)) {
        return { allowed: false, requiresApproval: false }
      }
      if (!humanSide.allowed || !agentResult.decision.allowed) {
        return { allowed: false, requiresApproval: true }
      }
      return {
        allowed: true,
        requiresApproval: humanSide.requiresApproval || agentResult.decision.requiresApproval,
      }
    },
  }
}

function requestKey(request: PolicyRequest): string {
  return `${request.resourceType}:${request.action}`
}

type RawQueryFn = <T = unknown>(
  query: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>
type PolicyReadDb = Pick<Db, 'policyRule'> & { $queryRaw?: RawQueryFn }

async function loadPolicyRowsRaw(
  queryRaw: RawQueryFn,
  ctx: ActorContext,
  pairs: readonly PolicyRequest[],
): Promise<IndexedRule[]> {
  const onBehalfOf = ctx.onBehalfOf
  if (onBehalfOf === null || pairs.length === 0) return []
  const humanPred = onBehalfOf.role === null
    ? Prisma.sql`(b.actor_type = 'human' AND b.actor_id = ${onBehalfOf.uoaUserId})`
    : Prisma.sql`((b.actor_type = 'human' AND b.actor_id = ${onBehalfOf.uoaUserId}) OR (b.actor_type = 'role' AND b.actor_id = ${onBehalfOf.role}))`
  const isAgent = ctx.actor.type === 'agent'
  const agentExact = `agent:${ctx.app}:${ctx.actor.id}`
  const agentWildcard = `agent:${ctx.app}:*`
  const agentPred = isAgent
    ? Prisma.sql`(b.actor_type = 'agent' AND b.actor_id IN (${agentExact}, ${agentWildcard}))`
    : Prisma.sql`false`
  const isDirect = ctx.app === 'direct'
  const directPred = isDirect
    ? Prisma.sql`(b.actor_type = 'agent' AND b.actor_id = 'agent:direct:*')`
    : Prisma.sql`false`
  const relevantPreds: Prisma.Sql[] = [humanPred]
  if (isAgent) relevantPreds.push(agentPred)
  if (isDirect) relevantPreds.push(directPred)
  const pairPred = Prisma.join(
    pairs.map((pair) => Prisma.sql`(p.resource_type = ${pair.resourceType}::"PolicyResourceType" AND p.action = ${pair.action}::"PolicyAction")`),
    ' OR ',
  )
  const rows = await queryRaw<RawPolicyRow[]>`
    SELECT
      p.scope::text AS scope,
      p.scope_id AS "scopeId",
      p.resource_type::text AS "resourceType",
      p.action::text AS action,
      p.effect::text AS effect,
      p.priority,
      p.requires_approval AS "requiresApproval",
      p.conditions,
      bool_or(${humanPred}) AS "isHuman",
      bool_or(${agentPred}) AS "isAgent",
      bool_or(${directPred}) AS "isDirect"
    FROM policy_rules p
    JOIN policy_bindings b ON b.policy_rule_id = p.id
    WHERE p.organization_id = ${ctx.tenant.organizationId}::uuid
      AND p.team_id = ${ctx.tenant.teamId}::uuid
      AND (${pairPred})
      AND (${Prisma.join(relevantPreds, ' OR ')})
    GROUP BY p.id
  `
  return rows.map((row) => ({
    scope: row.scope,
    scopeId: row.scopeId,
    resourceType: row.resourceType,
    action: row.action,
    effect: row.effect,
    priority: row.priority,
    requiresApproval: row.requiresApproval,
    ...classifyConditions(row.conditions),
    isHuman: row.isHuman,
    isAgent: row.isAgent,
    isDirect: row.isDirect,
  }))
}

async function loadPolicyRowsPrisma(
  db: Pick<Db, 'policyRule'>,
  ctx: ActorContext,
  pairs: readonly PolicyRequest[],
): Promise<IndexedRule[]> {
  const onBehalfOf = ctx.onBehalfOf
  if (onBehalfOf === null || pairs.length === 0) return []
  const rules = await db.policyRule.findMany({
    where: {
      organizationId: ctx.tenant.organizationId,
      teamId: ctx.tenant.teamId,
      OR: pairs.map((request) => ({
        resourceType: request.resourceType,
        action: request.action,
      })),
    },
    include: { bindings: true },
  })
  const humanIds = new Set([
    `human:${onBehalfOf.uoaUserId}`,
    ...(onBehalfOf.role === null ? [] : [`role:${onBehalfOf.role}`]),
  ])
  const agentIds = new Set([`agent:${ctx.app}:${ctx.actor.id}`, `agent:${ctx.app}:*`])
  return rules.map((rule) => ({
    scope: rule.scope,
    scopeId: rule.scopeId,
    resourceType: rule.resourceType,
    action: rule.action,
    effect: rule.effect,
    priority: rule.priority,
    requiresApproval: rule.requiresApproval,
    ...classifyConditions(rule.conditions),
    isHuman: rule.bindings.some((binding) => humanIds.has(`${binding.actorType}:${binding.actorId}`)),
    isAgent: rule.bindings.some((binding) => binding.actorType === 'agent' && agentIds.has(binding.actorId)),
    isDirect: rule.bindings.some((binding) => binding.actorType === 'agent' && binding.actorId === 'agent:direct:*'),
  }))
}

export async function loadPolicyEvaluator(
  db: PolicyReadDb,
  ctx: ActorContext,
  requests: readonly PolicyRequest[],
): Promise<PolicyEvaluator> {
  if (ctx.onBehalfOf === null || requests.length === 0) {
    return buildIndexedEvaluator(ctx, [])
  }
  const distinct = new Map<string, PolicyRequest>()
  for (const request of requests) {
    const key = requestKey(request)
    if (!distinct.has(key)) distinct.set(key, request)
  }
  const pairs = [...distinct.values()]
  const indexed = db.$queryRaw !== undefined
    ? await loadPolicyRowsRaw(db.$queryRaw.bind(db), ctx, pairs)
    : await loadPolicyRowsPrisma(db, ctx, pairs)
  return buildIndexedEvaluator(ctx, indexed)
}

export async function checkPolicy(
  db: Db,
  ctx: ActorContext,
  request: PolicyRequest,
): Promise<PolicyDecision> {
  const evaluator = await loadPolicyEvaluator(db, ctx, [request])
  return evaluator.evaluate(request)
}
