import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { AnyObjectSchema, SchemaOutput } from '@modelcontextprotocol/sdk/server/zod-compat.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type Notification,
  type Request,
  type Result,
  type ServerNotification,
  type ServerRequest,
  type ServerResult,
} from '@modelcontextprotocol/sdk/types.js'
import type { ActorContext } from '@deepcrm/schemas'
import { z } from 'zod'
import type { AppDeps } from '../deps.js'
import { registerResources } from './resources.js'
import { registerPrompts } from './prompts.js'
import { registerSchemaTools } from './tools/schema.js'
import { registerRecordTools } from './tools/records.js'
import { registerIntakeTools } from './tools/intake.js'
import { registerContactPointTools } from './tools/contact-points.js'
import { registerLinkTools } from './tools/links.js'
import { registerListTools } from './tools/lists.js'
import { registerActivityTools } from './tools/activity.js'
import { registerPipelineTools } from './tools/pipeline.js'
import { registerIoTools } from './tools/io.js'
import { registerSearchTools } from './tools/search.js'
import { registerQualityTools } from './tools/quality.js'
import { registerComplianceTools } from './tools/compliance.js'
import { registerConsentTools } from './tools/consent.js'
import {
  logToolEntry, StaticToolRegistry, type ToolExposure,
} from './tools/register.js'
import { registerTaskMethods } from './tasks.js'

const PROTOCOL_VERSION = '2026-07-28'
const CACHE_TTL_MS = 300_000
const MAX_FILTER_NODES = 100
const MAX_PAGE_ROWS = 200

const ServerDiscoverRequestSchema = z.object({
  method: z.literal('server/discover'),
  params: z.object({}).optional(),
})

type Handler<T extends AnyObjectSchema> = (
  request: SchemaOutput<T>,
  extra: RequestHandlerExtra<ServerRequest | Request, ServerNotification | Notification>,
) => ServerResult | Result | Promise<ServerResult | Result>

function serverMeta(version: string): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/serverInfo': { name: 'deepcrm', version },
  }
}

const CACHEABLE_SCHEMAS: ReadonlySet<object> = new Set([
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema,
])

function decorateResult(
  result: ServerResult | Result,
  version: string,
  cacheable: boolean,
  toolList: boolean,
): ServerResult | Result {
  const taskShaped = 'taskId' in result || 'task' in result
  const hasResultType = 'resultType' in result && result.resultType !== undefined
  const resultType = !hasResultType && !taskShaped
    ? { resultType: 'complete' }
    : {}
  const cache = cacheable
    ? { ttlMs: CACHE_TTL_MS, cacheScope: 'private' }
    : {}
  const etag = toolList ? { 'live.deepcrm/etag': version } : {}
  return {
    ...result,
    ...resultType,
    ...cache,
    _meta: {
      ...result._meta,
      ...serverMeta(version),
      ...etag,
    },
  }
}

function installResultWrappers(server: McpServer, version: string): void {
  const protocol = server.server
  const setRequestHandler = protocol.setRequestHandler.bind(protocol)

  // SDK 1.30 exposes result interception at the low-level Server handler seam.
  // Wrapping registration keeps McpServer's registries authoritative while
  // adding 2026-07-28 result metadata. The five list/read methods carry their
  // cache fields at result top level because SDK 1.30 has no list-result options.
  protocol.setRequestHandler = <T extends AnyObjectSchema>(
    schema: T,
    handler: Handler<T>,
  ): void => {
    setRequestHandler(schema, async (request, extra) => (
      decorateResult(
        await handler(request, extra),
        version,
        CACHEABLE_SCHEMAS.has(schema),
        Object.is(schema, ListToolsRequestSchema),
      )
    ))
  }
}

export function installTransportResultWrapper(transport: Transport, version: string): void {
  const send = transport.send.bind(transport)

  // Server installs initialize and ping handlers in its constructor, before
  // installResultWrappers can intercept handler registration. The transport
  // seam covers those built-ins and safely re-applies decoration to later
  // handlers without removing cache, task, or MRTR fields already present.
  transport.send = async (message, options): Promise<void> => {
    if (!('result' in message)) {
      await send(message, options)
      return
    }
    const existingMeta = message.result._meta
    if (
      existingMeta !== undefined
      && 'io.modelcontextprotocol/serverInfo' in existingMeta
      && ('resultType' in message.result || 'taskId' in message.result || 'task' in message.result)
    ) {
      await send(message, options)
      return
    }
    await send({
      ...message,
      result: decorateResult(message.result, version, false, false),
    }, options)
  }
}

const ALL_TOOLS: ToolExposure = { kind: 'all' }

function buildStaticToolRegistry(): StaticToolRegistry {
  const registry = new StaticToolRegistry()
  registerSchemaTools(registry)
  registerRecordTools(registry)
  registerIntakeTools(registry)
  registerContactPointTools(registry)
  registerLinkTools(registry)
  registerListTools(registry)
  registerActivityTools(registry)
  registerPipelineTools(registry)
  registerIoTools(registry)
  registerSearchTools(registry)
  registerQualityTools(registry)
  registerComplianceTools(registry)
  registerConsentTools(registry)
  return registry
}

const staticTools = buildStaticToolRegistry()
const toolsListPrefixCache = new Map<string, string>()

/**
 * Pre-serializes the decorated `tools/list` JSON-RPC SSE frame prefix once per
 * `(exposure, version)` so stateless HTTP `tools/list` requests avoid building
 * a per-request `McpServer`, `StreamableHTTPServerTransport`, and re-stringifying
 * the ~75 KB tool catalog on every call.
 */
export function renderToolsListSse(
  exposure: ToolExposure,
  version: string,
  id: string | number,
): string {
  const key = exposure.kind === 'all' ? `all:${version}` : `only:${exposure.tool}:${version}`
  let prefix = toolsListPrefixCache.get(key)
  if (prefix === undefined) {
    const decorated = decorateResult(staticTools.listFor(exposure), version, true, true)
    prefix = `event: message\ndata: {"result":${JSON.stringify(decorated)},"jsonrpc":"2.0","id":`
    if (toolsListPrefixCache.size < 256) toolsListPrefixCache.set(key, prefix)
  }
  return `${prefix}${JSON.stringify(id)}}\n\n`
}

export function buildMcpServer(
  ctx: ActorContext,
  deps: AppDeps,
  exposure: ToolExposure = ALL_TOOLS,
): McpServer {
  const server = new McpServer(
    { name: 'deepcrm', version: deps.version },
    {
      capabilities: {
        tasks: { cancel: {}, requests: { tools: { call: {} } } },
        extensions: { 'io.modelcontextprotocol/tasks': {} },
      },
    },
  )
  installResultWrappers(server, deps.version)
  staticTools.attach(
    server,
    { ctx, deps },
    {
      requestId: ctx.requestId,
      clock: () => deps.clock().getTime(),
      log: logToolEntry,
    },
    exposure,
  )
  // A subject-attested call runs its one tool and reads nothing else: no
  // resources, prompts or task methods are served to it.
  if (exposure.kind === 'all') {
    registerResources(server, ctx, deps)
    registerPrompts(server)
    registerTaskMethods(server, ctx, deps)
  }

  server.server.setRequestHandler(ServerDiscoverRequestSchema, async () => {
    const result = {
      protocolVersions: [PROTOCOL_VERSION],
      capabilities: {
        tools: {},
        tasks: { cancel: {}, requests: { tools: { call: {} } } },
        extensions: { 'io.modelcontextprotocol/tasks': {} },
      },
      serverInfo: { name: 'deepcrm', version: deps.version },
      limits: {
        maxBulkRows: deps.maxBulkRows,
        maxExportRows: deps.maxExportRows,
        maxFilterNodes: MAX_FILTER_NODES,
        maxPageRows: MAX_PAGE_ROWS,
      },
      resultType: 'complete',
      _meta: serverMeta(deps.version),
    }
    return result
  })

  return server
}
