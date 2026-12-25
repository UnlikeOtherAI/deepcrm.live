import { randomUUID } from 'node:crypto'
import {
  Prisma,
  policyDefaults,
  type Db,
  type PolicyAction,
  type PolicyEffect,
  type PolicyResourceType,
  type TenantRef,
} from '@deepcrm/db'
import { ErrorCode, ServiceError } from '@deepcrm/schemas'

type Sensitivity = 'public' | 'internal' | 'confidential' | 'restricted'
type PolicyConditions = { sensitivity: Sensitivity } | null
type SeedBinding = { actorType: string; actorId: string }
type SeedRule = {
  resourceType: PolicyResourceType
  action: PolicyAction
  effect: PolicyEffect
  priority: number
  requiresApproval: boolean
  conditions: PolicyConditions
  bindings: SeedBinding[]
}
type NormalizedRule = Omit<SeedRule, 'bindings'> & {
  bindings: string[]
  createdById: string
}
type SeedTx = Pick<Db, '$executeRaw' | 'policyRule' | 'policyBinding'>

function invalidDefault(detail: string): ServiceError {
  return new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Invalid policy default', { detail })
}

function seedDrift(): ServiceError {
  return new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Policy seed drift')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseResourceType(value: unknown): PolicyResourceType {
  switch (value) {
    case 'schema':
    case 'object_type':
    case 'attribute':
    case 'record':
    case 'link':
    case 'list':
    case 'view':
    case 'merge':
    case 'export':
    case 'webhook':
    case 'approval':
    case 'suppression':
    case 'contact_point':
      return value
    default:
      throw invalidDefault('resource_type')
  }
}

function parseAction(value: unknown): PolicyAction {
  switch (value) {
    case 'view':
    case 'create':
    case 'edit':
    case 'delete':
    case 'restore':
    case 'erase':
    case 'link':
    case 'merge':
    case 'export':
    case 'define':
    case 'admin':
      return value
    default:
      throw invalidDefault('action')
  }
}

function parseEffect(value: unknown): PolicyEffect {
  if (value === 'allow' || value === 'deny') return value
  throw invalidDefault('effect')
}

function parseSensitivity(value: unknown): Sensitivity {
  switch (value) {
    case 'public':
    case 'internal':
    case 'confidential':
    case 'restricted':
      return value
    default:
      throw invalidDefault('conditions.sensitivity')
  }
}

function parseConditions(value: unknown): PolicyConditions {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) throw invalidDefault('conditions')
  if (Object.keys(value).length !== 1 || !Object.hasOwn(value, 'sensitivity')) {
    throw invalidDefault('conditions')
  }
  return { sensitivity: parseSensitivity(value['sensitivity']) }
}

function parseBinding(value: unknown): SeedBinding {
  if (
    !Array.isArray(value)
    || value.length !== 2
    || typeof value[0] !== 'string'
    || typeof value[1] !== 'string'
  ) {
    throw invalidDefault('binding')
  }
  return { actorType: value[0], actorId: value[1] }
}

function parseRule(value: unknown): SeedRule {
  if (!isRecord(value)) throw invalidDefault('rule')
  if (!Array.isArray(value['bindings'])) throw invalidDefault('bindings')
  const priority = value['priority']
  if (typeof priority !== 'number' || !Number.isInteger(priority)) {
    throw invalidDefault('priority')
  }
  const requiresApproval = value['requires_approval'] ?? false
  if (typeof requiresApproval !== 'boolean') throw invalidDefault('requires_approval')
  return {
    resourceType: parseResourceType(value['resource_type']),
    action: parseAction(value['action']),
    effect: parseEffect(value['effect']),
    priority,
    requiresApproval,
    conditions: parseConditions(value['conditions']),
    bindings: value['bindings'].map(parseBinding),
  }
}

function normalizeExpected(rule: SeedRule): NormalizedRule {
  return {
    resourceType: rule.resourceType,
    action: rule.action,
    effect: rule.effect,
    priority: rule.priority,
    requiresApproval: rule.requiresApproval,
    conditions: rule.conditions,
    bindings: rule.bindings.map((binding) => `${binding.actorType}:${binding.actorId}`).sort(),
    createdById: 'system',
  }
}

function encodeRule(rule: NormalizedRule): string {
  const encoded = JSON.stringify(rule)
  if (encoded === undefined) throw invalidDefault('serialization')
  return encoded
}

const EXPECTED_RULES: readonly SeedRule[] = policyDefaults.rules.map(parseRule)
const EXPECTED_ENCODED: readonly string[] = EXPECTED_RULES.map(normalizeExpected).map(encodeRule).sort()

export async function seedDefaultPolicies(
  tx: SeedTx,
  tenant: TenantRef,
): Promise<{ seeded: boolean }> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(4, hashtext(${tenant.teamId}))`
  const existing = await tx.policyRule.findMany({
    where: {
      organizationId: tenant.organizationId,
      teamId: tenant.teamId,
      scope: 'team',
      scopeId: tenant.teamId,
    },
    include: { bindings: true },
  })
  if (existing.length > 0) {
    const actualRules = existing.map((rule) => encodeRule({
      resourceType: rule.resourceType,
      action: rule.action,
      effect: rule.effect,
      priority: rule.priority,
      requiresApproval: rule.requiresApproval,
      conditions: parseConditions(rule.conditions),
      bindings: rule.bindings.map(
        (binding) => `${binding.actorType}:${binding.actorId}`,
      ).sort(),
      createdById: rule.createdById,
    })).sort()
    if (
      actualRules.length !== EXPECTED_ENCODED.length
      || actualRules.some((rule, index) => rule !== EXPECTED_ENCODED[index])
    ) {
      throw seedDrift()
    }
    return { seeded: false }
  }
  const ruleRows: Prisma.PolicyRuleCreateManyInput[] = []
  const bindingRows: Prisma.PolicyBindingCreateManyInput[] = []
  for (const rule of EXPECTED_RULES) {
    const ruleId = randomUUID()
    ruleRows.push({
      id: ruleId,
      organizationId: tenant.organizationId,
      teamId: tenant.teamId,
      scope: 'team',
      scopeId: tenant.teamId,
      resourceType: rule.resourceType,
      action: rule.action,
      effect: rule.effect,
      priority: rule.priority,
      requiresApproval: rule.requiresApproval,
      conditions: rule.conditions === null ? Prisma.DbNull : rule.conditions,
      createdById: 'system',
    })
    for (const binding of rule.bindings) {
      bindingRows.push({
        policyRuleId: ruleId,
        actorType: binding.actorType,
        actorId: binding.actorId,
      })
    }
  }
  await tx.policyRule.createMany({ data: ruleRows })
  if (bindingRows.length > 0) {
    await tx.policyBinding.createMany({ data: bindingRows })
  }
  return { seeded: true }
}
