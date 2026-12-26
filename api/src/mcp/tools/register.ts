import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js'
import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js'
import {
  CallToolRequestSchema,
  ErrorCode as McpErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type ServerNotification,
  type ServerRequest,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'
import { z } from 'zod'
import { z as z4 } from 'zod/v4'
import type { AppDeps } from '../../deps.js'
import {
  isToolAccess,
  isToolGroupId,
  toolClassMeta,
  type ToolAccess,
  type ToolGroupId,
} from '../tool-groups.js'
import { readMrtr, type MrtrInput } from './input-required.js'
import { toolError, type ToolLogger } from './result.js'

export type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>

export type ToolInvocationContext = {
  ctx: ActorContext
  deps: AppDeps
}

type ToolRuntime = {
  invoke(params: unknown, extra: ToolExtra): Promise<CallToolResult>
}

type StaticToolRuntime = {
  invoke(
    invocation: ToolInvocationContext,
    runtime: ToolRuntimeOptions,
    params: unknown,
    extra: ToolExtra,
  ): Promise<CallToolResult>
}

/**
 * Which tools a per-request server runs: every tool, or only the one a
 * subject attestation names (auth-and-tenancy §1). Every other tool is
 * absent from `tools/list` and answers `POLICY_DENIED`.
 */
export type ToolExposure = { kind: 'all' } | { kind: 'only'; tool: string }

type RuntimeConfig = {
  requestId: string
  clock: () => number
  log: ToolLogger
  tools: Map<string, ToolRuntime>
  installed: boolean
  exposure: ToolExposure
}

const runtimes = new WeakMap<McpServer, RuntimeConfig>()

const MrtrCallToolRequestSchema = CallToolRequestSchema.extend({
  params: CallToolRequestSchema.shape.params.extend({
    inputResponses: z4.unknown().optional(),
    requestState: z4.unknown().optional(),
  }),
})

export type ToolRuntimeOptions = {
  requestId: string
  clock: () => number
  log: ToolLogger
}

/** A person reads `Tool.title` ("Using DeepCRM: Create record"); an agent reads the description. */
export const MAX_TOOL_TITLE_LENGTH = 40

type ToolMetaDefinition<Shape extends z.ZodRawShape> = {
  name: string
  /** Short sentence-case action shown to people, e.g. "Create record"; unique, at most 40 characters. */
  title: string
  /** The `tools/list` group (`_meta["live.deepcrm/group"]`); see ../tool-groups.ts. */
  group: ToolGroupId
  /** `standard` (on by default for a caller's agents) or `explicit` (off until granted). */
  access: ToolAccess
  description: string
  input: Shape
}

export type ToolDefinition<Shape extends z.ZodRawShape> = ToolMetaDefinition<Shape> & {
  handler: (
    args: z.output<z.ZodObject<Shape>>,
    mrtr: MrtrInput,
    extra: ToolExtra,
  ) => CallToolResult | Promise<CallToolResult>
}

export type StaticToolDefinition<Shape extends z.ZodRawShape> = ToolMetaDefinition<Shape> & {
  handler: (
    args: z.output<z.ZodObject<Shape>>,
    mrtr: MrtrInput,
    extra: ToolExtra,
    invocation: ToolInvocationContext,
  ) => CallToolResult | Promise<CallToolResult>
}

function jsonPointer(path: Array<string | number>): string {
  if (path.length === 0) return ''
  return `/${path.map((part) => String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`
}

function invalidArguments(error: z.ZodError): ServiceError {
  return new ServiceError(ErrorCode.VALIDATION_FAILED, 'Tool arguments are invalid', {
    issues: error.issues.map((issue) => ({ path: jsonPointer(issue.path), message: issue.message })),
  })
}

function assertDiscoverableTool<Shape extends z.ZodRawShape>(
  definition: ToolMetaDefinition<Shape>,
): void {
  if (definition.description.length > 300) {
    throw new Error(`Tool '${definition.name}' description exceeds 300 characters`)
  }
  const title: unknown = definition.title
  if (
    typeof title !== 'string' || title.length === 0
    || title.length > MAX_TOOL_TITLE_LENGTH || title.trim() !== title
  ) {
    throw new Error(`Tool '${definition.name}' needs a trimmed title of 1–${MAX_TOOL_TITLE_LENGTH} characters`)
  }
  if (!isToolGroupId(definition.group) || !isToolAccess(definition.access)) {
    throw new Error(`Tool '${definition.name}' must declare its group and access class`)
  }
  const missingDescriptions = Object.entries(definition.input)
    .filter(([, field]) => (field.description?.trim().length ?? 0) === 0)
    .map(([name]) => name)
  if (missingDescriptions.length > 0) {
    throw new Error(
      `Tool '${definition.name}' input fields lack descriptions: ${missingDescriptions.join(', ')}`,
    )
  }
}

function compileToolInputSchema(inputSchema: z.ZodObject<z.ZodRawShape>): Tool['inputSchema'] {
  const json = toJsonSchemaCompat(inputSchema, {
    strictUnions: true,
    pipeStrategy: 'input',
  })
  if (json['type'] !== 'object') {
    throw new Error('Compiled tool input schema must be a JSON Schema object')
  }
  return { ...json, type: 'object' }
}

/**
 * Process-scoped compiled tool registry: validates tool metadata, builds strict
 * Zod parsers, and compiles JSON Schemas once instead of on every `/mcp` request.
 * Request-scoped `(ctx, deps, exposure)` are bound explicitly on each call.
 */
export class StaticToolRegistry {
  private readonly toolsByName = new Map<string, StaticToolRuntime>()
  private readonly descriptorBuilders = new Map<string, () => Tool>()
  private readonly compiledDescriptors = new Map<string, Tool>()
  private readonly orderedNames: string[] = []
  private readonly singleLists = new Map<string, { tools: Tool[] }>()
  private allList: { tools: Tool[] } | undefined

  define<Shape extends z.ZodRawShape>(definition: StaticToolDefinition<Shape>): void {
    assertDiscoverableTool(definition)
    if (this.toolsByName.has(definition.name)) {
      throw new Error(`Tool '${definition.name}' is already registered`)
    }
    const inputSchema = z.object(definition.input).strict()
    const buildDescriptor = (): Tool => ({
      name: definition.name,
      title: definition.title,
      description: definition.description,
      inputSchema: compileToolInputSchema(inputSchema),
      _meta: toolClassMeta(definition.group, definition.access),
    })
    const runtime: StaticToolRuntime = {
      async invoke(invocation, options, params, extra): Promise<CallToolResult> {
        const startedAt = options.clock()
        try {
          const unwrapped = readMrtr(params)
          const parsed = inputSchema.safeParse(unwrapped.arguments)
          if (!parsed.success) throw invalidArguments(parsed.error)
          const result = await definition.handler(parsed.data, {
            inputResponses: unwrapped.inputResponses,
            requestState: unwrapped.requestState,
          }, extra, invocation)
          options.log({
            level: 'info',
            tool: definition.name,
            requestId: options.requestId,
            durationMs: options.clock() - startedAt,
          })
          return result
        } catch (error) {
          return toolError(error, {
            tool: definition.name,
            requestId: options.requestId,
            durationMs: options.clock() - startedAt,
            log: options.log,
          })
        }
      },
    }
    this.toolsByName.set(definition.name, runtime)
    this.descriptorBuilders.set(definition.name, buildDescriptor)
    this.orderedNames.push(definition.name)
    this.allList = undefined
  }

  private descriptorFor(name: string): Tool | undefined {
    const cached = this.compiledDescriptors.get(name)
    if (cached !== undefined) return cached
    const build = this.descriptorBuilders.get(name)
    if (build === undefined) return undefined
    const built = build()
    this.compiledDescriptors.set(name, built)
    return built
  }

  listFor(exposure: ToolExposure): { tools: Tool[] } {
    if (exposure.kind === 'all') {
      if (this.allList === undefined) {
        const tools: Tool[] = []
        for (const name of this.orderedNames) {
          const descriptor = this.descriptorFor(name)
          if (descriptor !== undefined) tools.push(descriptor)
        }
        this.allList = { tools }
      }
      return this.allList
    }
    const existing = this.singleLists.get(exposure.tool)
    if (existing !== undefined) return existing
    const descriptor = this.descriptorFor(exposure.tool)
    if (descriptor === undefined) return { tools: [] }
    const listed = { tools: [descriptor] }
    this.singleLists.set(exposure.tool, listed)
    return listed
  }

  async callDirect(
    name: string,
    params: unknown,
    invocation: ToolInvocationContext,
    options: ToolRuntimeOptions,
    exposure: ToolExposure,
    extra: ToolExtra,
  ): Promise<CallToolResult> {
    const tool = this.toolsByName.get(name)
    if (tool === undefined) throw new McpError(McpErrorCode.InvalidParams, 'Tool not found')
    if (!exposes(exposure, name)) {
      const refused = new ServiceError(
        ErrorCode.POLICY_DENIED,
        'This call may run only the tool its caller attested',
      )
      return toolError(refused, {
        tool: name,
        requestId: options.requestId,
        durationMs: 0,
        log: options.log,
      })
    }
    return tool.invoke(invocation, options, params, extra)
  }

  attach(
    server: McpServer,
    invocation: ToolInvocationContext,
    options: ToolRuntimeOptions,
    exposure: ToolExposure,
  ): void {
    server.server.registerCapabilities({ tools: { listChanged: true } })
    const listed = this.listFor(exposure)
    server.server.setRequestHandler(ListToolsRequestSchema, () => listed)
    server.server.setRequestHandler(MrtrCallToolRequestSchema, async (request, extra) => (
      this.callDirect(
        request.params.name,
        {
          arguments: request.params.arguments,
          inputResponses: request.params.inputResponses,
          requestState: request.params.requestState,
          _meta: request.params._meta,
        },
        invocation,
        options,
        exposure,
        extra,
      )
    ))
  }
}

export function defineStaticTool<Shape extends z.ZodRawShape>(
  registry: StaticToolRegistry,
  definition: StaticToolDefinition<Shape>,
): void {
  registry.define(definition)
}

export function logToolEntry(entry: Parameters<ToolLogger>[0]): void {
  process.stderr.write(`${JSON.stringify({ event: 'mcp_tool', ...entry })}\n`)
}

export function configureToolRuntime(server: McpServer, options: ToolRuntimeOptions): void {
  if (runtimes.has(server)) throw new Error('Tool runtime is already configured')
  runtimes.set(server, { ...options, tools: new Map(), installed: false, exposure: { kind: 'all' } })
}

/** Narrows a configured runtime to one tool; call before any tool is defined. */
export function restrictToolRuntime(server: McpServer, tool: string): void {
  const runtime = runtimeFor(server)
  if (runtime.tools.size > 0) throw new Error('Tool exposure must be set before tools are defined')
  runtime.exposure = { kind: 'only', tool }
}

function exposes(exposure: ToolExposure, name: string): boolean {
  return exposure.kind === 'all' || exposure.tool === name
}

function runtimeFor(server: McpServer): RuntimeConfig {
  const runtime = runtimes.get(server)
  if (runtime === undefined) throw new Error('Tool runtime is not configured')
  return runtime
}

function installCallHandler(server: McpServer, runtime: RuntimeConfig): void {
  if (runtime.installed) return
  server.server.setRequestHandler(MrtrCallToolRequestSchema, async (request, extra) => {
    const tool = runtime.tools.get(request.params.name)
    if (tool === undefined) throw new McpError(McpErrorCode.InvalidParams, 'Tool not found')
    if (!exposes(runtime.exposure, request.params.name)) {
      const refused = new ServiceError(ErrorCode.POLICY_DENIED, 'This call may run only the tool its caller attested')
      return toolError(refused, {
        tool: request.params.name, requestId: runtime.requestId, durationMs: 0, log: runtime.log,
      })
    }
    return tool.invoke({
      arguments: request.params.arguments,
      inputResponses: request.params.inputResponses,
      requestState: request.params.requestState,
      _meta: request.params._meta,
    }, extra)
  })
  runtime.installed = true
}

export function defineTool<Shape extends z.ZodRawShape>(
  server: McpServer,
  definition: ToolDefinition<Shape>,
): void {
  assertDiscoverableTool(definition)
  const runtime = runtimeFor(server)
  const inputSchema = z.object(definition.input).strict()
  const tool: ToolRuntime = {
    async invoke(params, extra): Promise<CallToolResult> {
      const startedAt = runtime.clock()
      try {
        const unwrapped = readMrtr(params)
        const parsed = inputSchema.safeParse(unwrapped.arguments)
        if (!parsed.success) throw invalidArguments(parsed.error)
        const result = await definition.handler(parsed.data, {
          inputResponses: unwrapped.inputResponses,
          requestState: unwrapped.requestState,
        }, extra)
        runtime.log({
          level: 'info',
          tool: definition.name,
          requestId: runtime.requestId,
          durationMs: runtime.clock() - startedAt,
        })
        return result
      } catch (error) {
        return toolError(error, {
          tool: definition.name,
          requestId: runtime.requestId,
          durationMs: runtime.clock() - startedAt,
          log: runtime.log,
        })
      }
    },
  }
  runtime.tools.set(definition.name, tool)
  const registered = server.registerTool(definition.name, {
    title: definition.title,
    description: definition.description,
    inputSchema,
    _meta: toolClassMeta(definition.group, definition.access),
  }, async (args, requestExtra) => {
    return tool.invoke({ arguments: args }, requestExtra)
  })
  if (!exposes(runtime.exposure, definition.name)) registered.disable()
  installCallHandler(server, runtime)
}
