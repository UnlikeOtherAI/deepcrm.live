import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { UriTemplate, type Variables } from '@modelcontextprotocol/sdk/shared/uriTemplate.js'
import {
  ErrorCode as McpErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js'
import { ErrorCode, ServiceError, Slug, type ActorContext } from '@deepcrm/schemas'
import type { AppDeps } from '../deps.js'
import { getList, getView, listLists, listViews } from '../services/lists.js'
import { getSchema, getSchemaOverview, listSchemaTemplates } from '../services/schema.js'
import { presentObjectType, presentSchema } from './schema-presenters.js'

function jsonResource(uri: URL, value: unknown): ReadResourceResult {
  return {
    contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(value) }],
  }
}

function preSerializedJsonResource(uri: URL, text: string): ReadResourceResult {
  return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] }
}

const filteringHelp = {
  caps: { max_depth: 8, max_nodes: 100, max_json_bytes: 16_384 },
  grammar: {
    combinators: ['and', 'or', 'not'],
    leaves: ['attribute', 'system', 'linked_to', 'quality', 'text'],
    null_ops: ['is_null', 'is_not_null'],
    value_arity: {
      one: ['eq', 'neq', 'contains', 'starts_with', 'gt', 'gte', 'lt', 'lte'],
      array_1_to_100: ['in', 'not_in'],
      pair: ['between'],
    },
  },
  operators_by_type: [
    { types: ['all'], ops: ['is_null', 'is_not_null'] },
    { types: ['non_json'], ops: ['eq', 'neq', 'in', 'not_in'] },
    { types: ['text', 'email', 'url', 'domain', 'registry_id', 'personal_name', 'select'], ops: ['contains', 'starts_with'] },
    { types: ['rich_text'], ops: ['contains'] },
    { types: ['number', 'percent', 'rating', 'date', 'datetime', 'timestamp_system'], ops: ['gt', 'gte', 'lt', 'lte', 'between'] },
    { types: ['currency'], ops: ['gt', 'gte', 'lt', 'lte', 'between'], note: 'requires fixedCurrency' },
    { types: ['actor_reference (multi)'], ops: ['contains'], note: 'canonical {type,id} element membership' },
    { types: ['record_reference (multi)'], ops: ['contains'], note: 'active backing-link membership' },
    { types: ['system:display_name'], ops: ['eq', 'neq', 'in', 'not_in', 'contains', 'starts_with', 'is_null', 'is_not_null'] },
    { types: ['system:created_at', 'system:updated_at', 'system:last_activity_at'], ops: ['eq', 'neq', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'between', 'is_null', 'is_not_null'] },
    { types: ['system:owner'], ops: ['eq', 'neq', 'in', 'not_in', 'is_null', 'is_not_null'], note: 'filter only; not sortable' },
  ],
  examples: [
    {
      name: 'qualified_or_proposal_deals_over_amount',
      filter: { and: [
        { attribute: 'stage', op: 'in', value: ['qualified', 'proposal'] },
        { attribute: 'amount', op: 'gte', value: 10000 },
        { not: { attribute: 'close_date', op: 'is_null' } },
      ] },
    },
    {
      name: 'owned_or_enterprise_tag',
      filter: { or: [
        { system: 'owner', op: 'eq', value: { type: 'human', id: 'usr_1' } },
        { attribute: 'tags', op: 'contains', value: 'enterprise' },
      ] },
    },
    {
      name: 'company_linked_deals_with_recent_activity_filter',
      filter: { and: [
        { linked_to: { relation: 'deal_for_company', record_id: '018f2e65-7a7b-7d2f-8c4d-111111111111', direction: 'from' } },
        { system: 'last_activity_at', op: 'lt', value: '2026-07-01T00:00:00Z' },
        { text: 'packaging' },
      ] },
    },
    {
      name: 'visible_line_items_for_sku',
      filter: { attribute: 'sku', op: 'eq', value: 'SKU-123' },
    },
    {
      name: 'data_quality_orphans',
      filter: { quality: { category: 'orphans' } },
    },
  ],
}

function limitsHelp(deps: AppDeps) {
  return {
    numeric_caps: {
      default_page_limit: 50,
      max_page_limit: 200,
      max_projection_attributes: 50,
      max_filter_depth: 8,
      max_filter_nodes: 100,
      max_filter_json_bytes: 16_384,
      max_bulk_rows: deps.maxBulkRows,
      max_export_rows: deps.maxExportRows,
      search_limit: 50,
    },
    choice_points: [
      {
        topic: 'static_vs_dynamic_lists',
        static: 'Use a static list when a human or integration curates explicit memberships.',
        dynamic: 'Use a dynamic list when membership is the current result of a structured filter.',
      },
      {
        topic: 'product_vs_line_item',
        product: 'Use product for current catalogue state.',
        line_item: 'Use line_item for copied commercial snapshots; later product or parent edits do not rewrite it.',
      },
      {
        topic: 'activity_vs_event',
        activity: 'Use activity/note/task for CRM interactions and timeline work.',
        event: 'Use behavioural events for immutable product/integration facts.',
      },
      {
        topic: 'stored_vs_derived_attributes',
        stored: 'Write ordinary facts to stored attributes.',
        derived: 'Read formula/rollup/relation_sync/score attributes; direct writes fail.',
      },
      {
        topic: 'pipeline_vs_lifecycle',
        pipeline: 'Use pipeline tools for process stage movement and summaries.',
        lifecycle: 'Use lifecycle/status attributes for tenant-customizable labels that are not a process engine.',
      },
    ],
  }
}

const FILTERING_HELP_JSON = JSON.stringify(filteringHelp)

type StaticResource = {
  uri: string
  name: string
  title: string
  description: string
  mimeType: string
  read: (uri: URL, ctx: ActorContext, deps: AppDeps) => Promise<ReadResourceResult> | ReadResourceResult
}

type StaticResourceTemplate = {
  name: string
  uriTemplate: string
  matcher: UriTemplate
  title: string
  description: string
  mimeType: string
  read: (
    uri: URL,
    variables: Variables,
    ctx: ActorContext,
    deps: AppDeps,
  ) => Promise<ReadResourceResult>
}

const STATIC_RESOURCES: readonly StaticResource[] = [
  {
    uri: 'crm://help/filtering',
    name: 'filtering-help',
    title: 'Filtering grammar',
    description: 'Filter operators, limits, and examples for crm_records_query.',
    mimeType: 'application/json',
    read: (uri) => preSerializedJsonResource(uri, FILTERING_HELP_JSON),
  },
  {
    uri: 'crm://help/limits',
    name: 'limits-help',
    title: 'DeepCRM limits and modelling choices',
    description: 'Numeric MCP caps and guidance for choosing equivalent CRM capability shapes.',
    mimeType: 'application/json',
    read: (uri, _ctx, deps) => jsonResource(uri, limitsHelp(deps)),
  },
  {
    uri: 'crm://schema',
    name: 'schema',
    title: 'Workspace schema',
    description: 'Current object types, relation types, and matching rules for this workspace. For recovery, discover crm_records_query record_state=deleted and crm_record_get include_deleted=true (UUID only) in tools/list; current read policy and visibility still apply.',
    mimeType: 'application/json',
    read: async (uri, ctx, deps) => {
      const { schema, lists, views } = await getSchemaOverview(deps, ctx)
      return jsonResource(uri, presentSchema(schema, lists, views))
    },
  },
  {
    uri: 'crm://views',
    name: 'views',
    title: 'Saved views',
    description: 'Policy-filtered saved view index with slug, name, and object type.',
    mimeType: 'application/json',
    read: async (uri, ctx, deps) => jsonResource(uri, { views: await listViews(deps, ctx) }),
  },
  {
    uri: 'crm://lists',
    name: 'lists',
    title: 'Lists and dynamic segments',
    description: 'Policy-filtered list index with kind, object scope, refresh state, and evaluation version.',
    mimeType: 'application/json',
    read: async (uri, ctx, deps) => jsonResource(uri, { lists: await listLists(deps, ctx) }),
  },
  {
    uri: 'crm://templates',
    name: 'templates',
    title: 'Schema templates',
    description: 'Available schema template slugs and descriptions for crm_template_apply.',
    mimeType: 'application/json',
    read: async (uri, ctx, deps) => jsonResource(uri, {
      templates: await listSchemaTemplates(deps, ctx),
    }),
  },
]

const STATIC_RESOURCE_TEMPLATES: readonly StaticResourceTemplate[] = [
  {
    name: 'schema-object',
    uriTemplate: 'crm://schema/{object_type}',
    matcher: new UriTemplate('crm://schema/{object_type}'),
    title: 'Object type schema',
    description: 'Full schema detail for one object type addressed by slug.',
    mimeType: 'application/json',
    read: async (uri, variables, ctx, deps) => {
      const objectType = variables['object_type']
      if (typeof objectType !== 'string') {
        throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Object type resource is invalid')
      }
      const schema = await getSchema(deps, ctx)
      const selected = schema.objectTypesBySlug.get(objectType)
      if (selected === undefined) throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Unknown object type')
      return jsonResource(uri, presentObjectType(schema, selected))
    },
  },
  {
    name: 'list',
    uriTemplate: 'crm://lists/{slug}',
    matcher: new UriTemplate('crm://lists/{slug}'),
    title: 'List definition',
    description: 'Full policy-filtered static or dynamic list definition addressed by slug.',
    mimeType: 'application/json',
    read: async (uri, variables, ctx, deps) => {
      const slug = Slug.safeParse(variables['slug'])
      if (!slug.success) {
        throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'List resource is invalid')
      }
      return jsonResource(uri, await getList(deps, ctx, slug.data))
    },
  },
  {
    name: 'view',
    uriTemplate: 'crm://views/{slug}',
    matcher: new UriTemplate('crm://views/{slug}'),
    title: 'Saved view definition',
    description: 'Full policy-filtered saved view definition addressed by slug.',
    mimeType: 'application/json',
    read: async (uri, variables, ctx, deps) => {
      const slug = Slug.safeParse(variables['slug'])
      if (!slug.success) {
        throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'View resource is invalid')
      }
      return jsonResource(uri, await getView(deps, ctx, slug.data))
    },
  },
]

const RESOURCES_BY_URI = new Map(STATIC_RESOURCES.map((entry) => [entry.uri, entry]))
export const LIST_RESOURCES_RESULT = {
  resources: STATIC_RESOURCES.map(({ uri, name, title, description, mimeType }) => ({
    uri, name, title, description, mimeType,
  })),
}
export const LIST_RESOURCE_TEMPLATES_RESULT = {
  resourceTemplates: STATIC_RESOURCE_TEMPLATES.map(({ name, uriTemplate, title, description, mimeType }) => ({
    name, uriTemplate, title, description, mimeType,
  })),
}

export async function readResourceDirect(
  rawUri: string,
  ctx: ActorContext,
  deps: AppDeps,
): Promise<ReadResourceResult> {
  const uri = new URL(rawUri)
  const exact = RESOURCES_BY_URI.get(uri.toString())
  if (exact !== undefined) return exact.read(uri, ctx, deps)
  for (const template of STATIC_RESOURCE_TEMPLATES) {
    const variables = template.matcher.match(uri.toString())
    if (variables !== null) return template.read(uri, variables, ctx, deps)
  }
  throw new McpError(McpErrorCode.InvalidParams, `Resource ${uri} not found`)
}

export function registerResources(server: McpServer, ctx: ActorContext, deps: AppDeps): void {
  server.server.registerCapabilities({ resources: { listChanged: true } })
  server.server.setRequestHandler(ListResourcesRequestSchema, () => LIST_RESOURCES_RESULT)
  server.server.setRequestHandler(ListResourceTemplatesRequestSchema, () => LIST_RESOURCE_TEMPLATES_RESULT)
  server.server.setRequestHandler(
    ReadResourceRequestSchema,
    async (request) => readResourceDirect(request.params.uri, ctx, deps),
  )
}
