import {
  countQueryRecords as engineCountQueryRecords,
  queryRecords as engineQueryRecords,
  type LoadedAttribute,
  type QueryInput,
  type QueryPolicyHints,
} from '@deepcrm/schema-engine'
import {
  ErrorCode,
  Filter as FilterSchema,
  ServiceError,
  Slug,
  Sort as SortSchema,
  type ActorContext,
  type Filter,
  type Sort,
} from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import { loadRequestSchema } from './context.js'
import {
  loadPolicyEvaluator,
  type PolicyEvaluator,
  type PolicyRequest,
  type PolicyScopeRef,
} from './policy.js'
import type { QueryCursorBinding } from './query-cursor.js'
import { recordBoundary } from './record-boundary.js'
import {
  attributeRequest,
  filterAttributes,
  preauthorize,
  queryScopes,
  selectedAttribute,
  selectedObjectType,
} from './record-query-authorization.js'
import { buildRedactionMatrix, redactForActor, type RecordOut } from './redact.js'

export type RecordQueryInput = {
  recordState?: 'active' | 'deleted'
  objectType: string
  filter?: Filter
  sort?: Sort
  attributes?: readonly string[]
  includeTotal?: boolean
  cursor?: string
  limit?: number
  prevalidated?: boolean
}

export type RecordQueryResult = {
  records: RecordOut[]
  next_cursor: string | null
  total?: number
}

type NormalizedQuery = {
  recordState: 'active' | 'deleted'
  objectType: string
  filter?: Filter
  sort: Sort
  attributes?: readonly string[]
  includeTotal: boolean
  limit: number
}
export type RecordQueryIntegration = {
  tool: string
  cursorArguments: (query: NormalizedQuery) => Record<string, unknown>
}

function pointer(path: readonly PropertyKey[]): string {
  if (path.length === 0) return ''
  return `/${path.map((part) => String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`
}

function invalidQuery(path: string, message: string): never {
  throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Record query is invalid', {
    issues: [{ path, message }],
  })
}

function parseQuery(input: RecordQueryInput, maxLimit = 200): NormalizedQuery {
  if (input.prevalidated === true) {
    const limit = input.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
      invalidQuery('/limit', `Limit must be an integer from 1 to ${maxLimit}`)
    }
    const parsedAttributes = input.attributes === undefined
      ? undefined
      : (input.attributes.length <= 1 ? input.attributes : [...new Set(input.attributes)].sort())
    return {
      recordState: input.recordState ?? 'active',
      objectType: input.objectType,
      ...(input.filter === undefined ? {} : { filter: input.filter }),
      sort: input.sort ?? [{ system: 'created_at', direction: 'desc' }],
      ...(parsedAttributes === undefined ? {} : { attributes: parsedAttributes }),
      includeTotal: input.includeTotal ?? false,
      limit,
    }
  }
  if (input.recordState !== undefined && input.recordState !== 'active' && input.recordState !== 'deleted') {
    invalidQuery('/record_state', 'Record state must be active or deleted')
  }
  if (input.includeTotal !== undefined && typeof input.includeTotal !== 'boolean') {
    invalidQuery('/include_total', 'Include total must be boolean')
  }
  const objectType = Slug.safeParse(input.objectType)
  if (!objectType.success) invalidQuery('/object_type', 'Invalid object type slug')
  let parsedFilter: Filter | undefined
  if (input.filter !== undefined) {
    const filter = FilterSchema.safeParse(input.filter)
    if (!filter.success) {
      const issue = filter.error.issues[0]
      invalidQuery(pointer(issue?.path ?? []), issue?.message ?? 'Invalid filter')
    }
    parsedFilter = filter.data
  }
  let parsedSort: Sort = [{ system: 'created_at', direction: 'desc' }]
  if (input.sort !== undefined) {
    const sort = SortSchema.safeParse(input.sort)
    if (!sort.success) {
      const issue = sort.error.issues[0]
      invalidQuery(pointer(issue?.path ?? []), issue?.message ?? 'Invalid sort')
    }
    parsedSort = sort.data
  }
  let parsedAttributes: readonly string[] | undefined
  if (input.attributes !== undefined) {
    const attributes = Slug.array().max(100).safeParse(input.attributes)
    if (!attributes.success) {
      const issue = attributes.error.issues[0]
      invalidQuery(pointer(issue?.path ?? []), issue?.message ?? 'Invalid attributes')
    }
    parsedAttributes = [...new Set(attributes.data)].sort()
  }
  const limit = input.limit ?? 50
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    invalidQuery('/limit', `Limit must be an integer from 1 to ${maxLimit}`)
  }
  return {
    recordState: input.recordState ?? 'active',
    objectType: objectType.data,
    ...(parsedFilter === undefined ? {} : { filter: parsedFilter }),
    sort: parsedSort,
    ...(parsedAttributes === undefined ? {} : { attributes: parsedAttributes }),
    includeTotal: input.includeTotal ?? false,
    limit,
  }
}

function recordCursorArguments(query: NormalizedQuery): Record<string, unknown> {
  return {
    object_type: query.objectType,
    record_state: query.recordState,
    filter: query.filter ?? null,
    sort: query.sort,
    attributes: query.attributes ?? null,
    include_total: query.includeTotal,
    limit: query.limit,
  }
}

function binding(
  ctx: ActorContext, query: NormalizedQuery, integration: RecordQueryIntegration,
): QueryCursorBinding {
  return {
    tool: integration.tool,
    tenant: ctx.tenant,
    arguments: integration.cursorArguments(query),
  }
}

export function buildQueryPolicyHints(
  evaluator: PolicyEvaluator,
  scopes: PolicyScopeRef[],
  sensitiveAttributes: readonly LoadedAttribute[],
): QueryPolicyHints | undefined {
  const noRecordRule = !evaluator.hasRecordScopedRule('record', 'view')
  const noAttributeRule = !evaluator.hasRecordScopedRule('attribute', 'view')
  if (!noRecordRule && !noAttributeRule) return undefined
  const hints: QueryPolicyHints = {}
  if (noRecordRule) {
    const decision = evaluator.evaluate({ resourceType: 'record', action: 'view', scopes })
    hints.recordViewAllowed = decision.allowed && !decision.requiresApproval
  }
  if (noAttributeRule && sensitiveAttributes.length > 0) {
    const bySensitivity = new Map<LoadedAttribute['sensitivity'], boolean>()
    for (const attribute of sensitiveAttributes) {
      if (bySensitivity.has(attribute.sensitivity)) continue
      const decision = evaluator.evaluate(attributeRequest(scopes, attribute))
      bySensitivity.set(attribute.sensitivity, decision.allowed && !decision.requiresApproval)
    }
    hints.attributeViewAllowedBySensitivity = bySensitivity
  }
  return hints
}

async function queryRecordsOperation(
  deps: AppDeps,
  ctx: ActorContext,
  input: RecordQueryInput,
  integration: RecordQueryIntegration,
  maxLimit = 200,
): Promise<RecordQueryResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    const query = parseQuery(input, maxLimit)
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const [schema, evaluator] = await Promise.all([
      loadRequestSchema(deps, ctx),
      loadPolicyEvaluator(deps.db, ctx, [
        { resourceType: 'record', action: 'view', scopes: teamScopes },
        { resourceType: 'attribute', action: 'view', scopes: teamScopes },
      ]),
    ])
    const objectType = selectedObjectType(schema, query.objectType)
    const scopes = queryScopes(ctx, objectType)
    const sensitiveSlugs = filterAttributes(query.filter)
    for (const sort of query.sort) if (sort.attribute !== undefined) sensitiveSlugs.add(sort.attribute)
    const sensitiveAttributes = [...sensitiveSlugs].sort().map((slug) => (
      selectedAttribute(schema, objectType, slug)
    ))
    if (query.attributes !== undefined) {
      for (const slug of query.attributes) selectedAttribute(schema, objectType, slug)
    }
    const recordRequest: PolicyRequest = {
      resourceType: 'record', action: 'view', scopes,
    }
    const sensitiveRequests = sensitiveAttributes.map((attribute) => (
      attributeRequest(scopes, attribute)
    ))
    await preauthorize(
      deps, ctx, objectType, evaluator, [recordRequest, ...sensitiveRequests], integration.tool,
    )
    const cursorBinding = binding(ctx, query, integration)
    const after = input.cursor === undefined
      ? undefined
      : deps.queryCursor.open(input.cursor, cursorBinding)
    const policyHints = buildQueryPolicyHints(evaluator, scopes, sensitiveAttributes)
    const engineInput: QueryInput = {
      recordState: query.recordState,
      ...(query.filter === undefined ? {} : { filter: query.filter }),
      sort: query.sort,
      ...(after === undefined ? {} : { after }),
      limit: query.limit,
      includeTotal: query.includeTotal,
      ...(query.attributes === undefined ? {} : { projectAttributes: query.attributes }),
      ...(policyHints === undefined ? {} : { policyHints }),
    }
    const page = await engineQueryRecords(
      deps.db, ctx.tenant, ctx, schema, objectType, engineInput,
    )
    const matrix = buildRedactionMatrix(
      evaluator, ctx, schema, page.records, query.attributes,
    )
    const records = page.records.map((record) => (
      redactForActor(ctx, schema, record, matrix, query.attributes)
    ))
    return {
      records,
      next_cursor: page.next === null ? null : deps.queryCursor.seal(page.next, cursorBinding),
      ...(query.includeTotal ? { total: page.total ?? 0 } : {}),
    }
  })
}

export function queryRecords(
  deps: AppDeps, ctx: ActorContext, input: RecordQueryInput,
): Promise<RecordQueryResult> {
  return queryRecordsOperation(deps, ctx, input, {
    tool: 'crm_records_query', cursorArguments: recordCursorArguments,
  })
}

export async function countRecords(
  deps: AppDeps,
  ctx: ActorContext,
  input: Pick<RecordQueryInput, 'objectType' | 'filter' | 'prevalidated'>,
): Promise<{ count: number }> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    const query = parseQuery({
      objectType: input.objectType,
      ...(input.filter === undefined ? {} : { filter: input.filter }),
      attributes: [],
      includeTotal: true,
      limit: 1,
      prevalidated: input.prevalidated,
    })
    const teamScopes = [{ scope: 'team' as const, id: ctx.tenant.teamId }]
    const [schema, evaluator] = await Promise.all([
      loadRequestSchema(deps, ctx),
      loadPolicyEvaluator(deps.db, ctx, [
        { resourceType: 'record', action: 'view', scopes: teamScopes },
        { resourceType: 'attribute', action: 'view', scopes: teamScopes },
      ]),
    ])
    const objectType = selectedObjectType(schema, query.objectType)
    const scopes = queryScopes(ctx, objectType)
    const sensitiveAttributes = [...filterAttributes(query.filter)].sort().map((slug) => (
      selectedAttribute(schema, objectType, slug)
    ))
    const recordRequest: PolicyRequest = { resourceType: 'record', action: 'view', scopes }
    const sensitiveRequests = sensitiveAttributes.map((attribute) => (
      attributeRequest(scopes, attribute)
    ))
    await preauthorize(
      deps, ctx, objectType, evaluator, [recordRequest, ...sensitiveRequests], 'crm_records_count',
    )
    const policyHints = buildQueryPolicyHints(evaluator, scopes, sensitiveAttributes)
    const count = await engineCountQueryRecords(deps.db, ctx.tenant, ctx, schema, objectType, {
      recordState: query.recordState,
      ...(query.filter === undefined ? {} : { filter: query.filter }),
      sort: query.sort,
      ...(policyHints === undefined ? {} : { policyHints }),
    })
    return { count }
  })
}

export function queryRecordsForTool(
  deps: AppDeps, ctx: ActorContext, input: RecordQueryInput, integration: RecordQueryIntegration,
): Promise<RecordQueryResult> {
  return queryRecordsOperation(deps, ctx, input, integration)
}

export function queryRecordsForExport(
  deps: AppDeps, ctx: ActorContext, input: RecordQueryInput,
): Promise<RecordQueryResult> {
  return queryRecordsOperation(deps, ctx, input, {
    tool: 'crm_export', cursorArguments: recordCursorArguments,
  }, 500)
}
