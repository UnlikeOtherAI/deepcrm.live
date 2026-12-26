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
import {
  decorateResult,
  renderToolsListSse,
  serverDiscoverResult,
  staticTools,
} from './runtime.js'
import { logToolEntry, type ToolExposure } from './tools/register.js'
import { registerTaskMethods } from './tasks.js'

export { decorateResult, renderToolsListSse, serverDiscoverResult, staticTools }

const ServerDiscoverRequestSchema = z.object({
  method: z.literal('server/discover'),
  params: z.object({}).optional(),
})

type Handler<T extends AnyObjectSchema> = (
  request: SchemaOutput<T>,
  extra: RequestHandlerExtra<ServerRequest | Request, ServerNotification | Notification>,
) => ServerResult | Result | Promise<ServerResult | Result>

const CACHEABLE_SCHEMAS: ReadonlySet<object> = new Set([
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListResourceTemplatesRequestSchema,
])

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

  server.server.setRequestHandler(ServerDiscoverRequestSchema, async () => serverDiscoverResult(deps))

  return server
}
