import {
  CallToolRequestParamsSchema,
  ErrorCode as McpErrorCode,
  GetPromptRequestParamsSchema,
  InitializeRequestParamsSchema,
  JSONRPCErrorResponseSchema,
  JSONRPCNotificationSchema,
  JSONRPCRequestSchema,
  JSONRPCResultResponseSchema,
  LATEST_PROTOCOL_VERSION,
  McpError,
  PaginatedRequestParamsSchema,
  ReadResourceRequestParamsSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type Result,
  type ServerResult,
} from '@modelcontextprotocol/sdk/types.js'
import type { ActorContext } from '@deepcrm/schemas'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { AppDeps } from '../deps.js'
import { getPromptDirect, LIST_PROMPTS_RESULT } from './prompts.js'
import {
  LIST_RESOURCES_RESULT,
  LIST_RESOURCE_TEMPLATES_RESULT,
  readResourceDirect,
} from './resources.js'
import {
  decorateResult,
  renderToolsListSse,
  serverDiscoverResult,
  staticTools,
} from './runtime.js'
import { handleTaskMethodDirect } from './tasks.js'
import { logToolEntry, type ToolExposure, type ToolExtra } from './tools/register.js'
import { preencodedStructuredJson } from './tools/result.js'

const SUPPORTED_VERSIONS_SET: ReadonlySet<string> = new Set(SUPPORTED_PROTOCOL_VERSIONS)
const SUPPORTED_VERSIONS_LIST = SUPPORTED_PROTOCOL_VERSIONS.join(', ')
const NEVER_ABORTED_SIGNAL = new AbortController().signal

const FULL_CAPABILITIES = {
  tools: { listChanged: true },
  resources: { listChanged: true },
  prompts: { listChanged: true },
  tasks: { cancel: {}, requests: { tools: { call: {} } } },
  extensions: { 'io.modelcontextprotocol/tasks': {} },
}

const RESTRICTED_CAPABILITIES = {
  tools: { listChanged: true },
  tasks: { cancel: {}, requests: { tools: { call: {} } } },
  extensions: { 'io.modelcontextprotocol/tasks': {} },
}

const staticSsePrefixCache = new Map<string, Buffer>()
const toolResultSuffixCache = new Map<string, string>()

function toolResultSuffix(version: string): string {
  let suffix = toolResultSuffixCache.get(version)
  if (suffix === undefined) {
    suffix = ',"resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":'
      + `{"name":"deepcrm","version":${JSON.stringify(version)}}}},"jsonrpc":"2.0","id":`
    if (toolResultSuffixCache.size < 32) toolResultSuffixCache.set(version, suffix)
  }
  return suffix
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function headerString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value.join(', ')
  return undefined
}

function isJsonContentType(header: string | undefined): boolean {
  if (header === 'application/json') return true
  if (header === undefined || header === '') return false
  const semi = header.indexOf(';')
  const essence = (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase()
  if (essence !== 'application/json') return false
  return semi === -1 || !header.slice(semi).includes(',')
}

function sendJsonError(
  reply: FastifyReply,
  status: number,
  code: number,
  message: string,
): FastifyReply {
  return reply
    .code(status)
    .header('content-type', 'application/json')
    .send({ jsonrpc: '2.0', error: { code, message }, id: null })
}

function sendSse(reply: FastifyReply, payload: string | Buffer): FastifyReply {
  return reply
    .code(200)
    .header('content-type', 'text/event-stream')
    .header('cache-control', 'no-cache, no-transform')
    .header('connection', 'keep-alive')
    .header('x-accel-buffering', 'no')
    .send(payload)
}

function cachedStaticSse(
  key: string,
  id: string | number,
  build: () => ServerResult | Result,
): Buffer {
  let prefix = staticSsePrefixCache.get(key)
  if (prefix === undefined) {
    prefix = Buffer.from(
      `event: message\ndata: {"result":${JSON.stringify(build())},"jsonrpc":"2.0","id":`,
      'utf8',
    )
    if (staticSsePrefixCache.size < 256) staticSsePrefixCache.set(key, prefix)
  }
  return Buffer.concat([prefix, Buffer.from(`${JSON.stringify(id)}}\n\n`, 'utf8')])
}

function sseResultFrame(result: ServerResult | Result, id: string | number): string {
  return `event: message\ndata: ${JSON.stringify({ result, jsonrpc: '2.0', id })}\n\n`
}

function sseToolResultFrame(
  result: Awaited<ReturnType<typeof staticTools.callDirect>>,
  version: string,
  id: string | number,
): string {
  const rawJson = preencodedStructuredJson(result)
  if (
    rawJson !== undefined
    && result.isError !== true
    && !('taskId' in result)
    && !('task' in result)
    && result._meta === undefined
    && !('resultType' in result)
  ) {
    return (
      `event: message\ndata: {"result":{"content":[{"type":"text","text":${JSON.stringify(rawJson)}}],`
      + `"structuredContent":${rawJson}${toolResultSuffix(version)}${JSON.stringify(id)}}\n\n`
    )
  }
  return sseResultFrame(decorateResult(result, version, false, false), id)
}

function sseErrorFrame(error: unknown, id: string | number): string {
  const rec = typeof error === 'object' && error !== null
    ? (error as { code?: unknown; message?: unknown; data?: unknown })
    : undefined
  const code = rec !== undefined && typeof rec.code === 'number' && Number.isSafeInteger(rec.code)
    ? rec.code
    : McpErrorCode.InternalError
  const message = rec !== undefined && typeof rec.message === 'string'
    ? rec.message
    : 'Internal error'
  const payload = rec !== undefined && rec.data !== undefined
    ? { jsonrpc: '2.0', id, error: { code, message, data: rec.data } }
    : { jsonrpc: '2.0', id, error: { code, message } }
  return `event: message\ndata: ${JSON.stringify(payload)}\n\n`
}

function createDirectToolExtra(id: string | number): ToolExtra {
  return {
    signal: NEVER_ABORTED_SIGNAL,
    requestId: id,
    sendNotification: async () => undefined,
    sendRequest: async () => {
      throw new McpError(McpErrorCode.ConnectionClosed, 'Stateless transport cannot send server requests')
    },
  }
}

function validateProtocolVersion(request: FastifyRequest, reply: FastifyReply): FastifyReply | null {
  const version = headerString(request.headers['mcp-protocol-version'])
  if (version !== undefined && !SUPPORTED_VERSIONS_SET.has(version)) {
    return sendJsonError(
      reply,
      400,
      -32000,
      `Bad Request: Unsupported protocol version: ${version} (supported versions: ${SUPPORTED_VERSIONS_LIST})`,
    )
  }
  return null
}

function handleInitialize(
  params: Record<string, unknown> | undefined,
  deps: AppDeps,
  exposure: ToolExposure,
): ServerResult | Result {
  const parsed = InitializeRequestParamsSchema.safeParse(params)
  if (!parsed.success) {
    throw new McpError(McpErrorCode.InvalidParams, 'Invalid initialize parameters')
  }
  const requested = parsed.data.protocolVersion
  const protocolVersion = SUPPORTED_VERSIONS_SET.has(requested) ? requested : LATEST_PROTOCOL_VERSION
  return decorateResult(
    {
      protocolVersion,
      capabilities: exposure.kind === 'all' ? FULL_CAPABILITIES : RESTRICTED_CAPABILITIES,
      serverInfo: { name: 'deepcrm', version: deps.version },
    },
    deps.version,
    false,
    false,
  )
}

function assertValidListParams(method: string, params: Record<string, unknown> | undefined): void {
  if (params !== undefined && !PaginatedRequestParamsSchema.safeParse(params).success) {
    throw new McpError(McpErrorCode.InvalidParams, `Invalid ${method} parameters`)
  }
}

async function dispatchMethod(
  method: string,
  params: Record<string, unknown> | undefined,
  id: string | number,
  ctx: ActorContext,
  deps: AppDeps,
  exposure: ToolExposure,
): Promise<string | Buffer> {
  if (method !== 'tools/call' && params !== undefined && params['task'] !== undefined) {
    throw new McpError(McpErrorCode.InvalidParams, `Server does not support task creation for ${method}`)
  }

  switch (method) {
    case 'tools/list':
      assertValidListParams(method, params)
      return renderToolsListSse(exposure, deps.version, id)

    case 'tools/call': {
      const parsed = CallToolRequestParamsSchema.safeParse(params)
      if (!parsed.success || params === undefined) {
        throw new McpError(McpErrorCode.InvalidParams, 'Invalid tools/call request')
      }
      const result = await staticTools.callDirect(
        parsed.data.name,
        params,
        { ctx, deps },
        {
          requestId: ctx.requestId,
          clock: () => deps.clock().getTime(),
          log: logToolEntry,
        },
        exposure,
        createDirectToolExtra(id),
      )
      return sseToolResultFrame(result, deps.version, id)
    }

    case 'ping':
      return cachedStaticSse(
        `ping:${deps.version}`,
        id,
        () => decorateResult({}, deps.version, false, false),
      )

    case 'initialize':
      return sseResultFrame(handleInitialize(params, deps, exposure), id)

    case 'server/discover':
      return cachedStaticSse(
        `discover:${deps.version}:${deps.maxBulkRows}:${deps.maxExportRows}`,
        id,
        () => serverDiscoverResult(deps),
      )

    case 'resources/list':
      if (exposure.kind !== 'all') throw new McpError(McpErrorCode.MethodNotFound, 'Method not found')
      assertValidListParams(method, params)
      return cachedStaticSse(
        `resources/list:${deps.version}`,
        id,
        () => decorateResult(LIST_RESOURCES_RESULT, deps.version, true, false),
      )

    case 'resources/templates/list':
      if (exposure.kind !== 'all') throw new McpError(McpErrorCode.MethodNotFound, 'Method not found')
      assertValidListParams(method, params)
      return cachedStaticSse(
        `resources/templates/list:${deps.version}`,
        id,
        () => decorateResult(LIST_RESOURCE_TEMPLATES_RESULT, deps.version, true, false),
      )

    case 'resources/read': {
      if (exposure.kind !== 'all') throw new McpError(McpErrorCode.MethodNotFound, 'Method not found')
      const parsed = ReadResourceRequestParamsSchema.safeParse(params)
      if (!parsed.success) {
        throw new McpError(McpErrorCode.InvalidParams, 'Invalid resources/read parameters')
      }
      const result = await readResourceDirect(parsed.data.uri, ctx, deps)
      return sseResultFrame(decorateResult(result, deps.version, true, false), id)
    }

    case 'prompts/list':
      if (exposure.kind !== 'all') throw new McpError(McpErrorCode.MethodNotFound, 'Method not found')
      assertValidListParams(method, params)
      return cachedStaticSse(
        `prompts/list:${deps.version}`,
        id,
        () => decorateResult(LIST_PROMPTS_RESULT, deps.version, true, false),
      )

    case 'prompts/get': {
      if (exposure.kind !== 'all') throw new McpError(McpErrorCode.MethodNotFound, 'Method not found')
      const parsed = GetPromptRequestParamsSchema.safeParse(params)
      if (!parsed.success) {
        throw new McpError(McpErrorCode.InvalidParams, 'Invalid prompts/get parameters')
      }
      const result = getPromptDirect(parsed.data.name, parsed.data.arguments)
      return sseResultFrame(decorateResult(result, deps.version, false, false), id)
    }

    case 'tasks/get':
    case 'tasks/cancel':
    case 'tasks/result':
    case 'tasks/update': {
      if (exposure.kind !== 'all') throw new McpError(McpErrorCode.MethodNotFound, 'Method not found')
      const result = await handleTaskMethodDirect(method, params, ctx, deps)
      return sseResultFrame(decorateResult(result, deps.version, false, false), id)
    }

    default:
      throw new McpError(McpErrorCode.MethodNotFound, 'Method not found')
  }
}

/**
 * Direct stateless Streamable HTTP dispatcher for single JSON-RPC POST `/mcp`
 * messages. Avoids constructing a per-request `McpServer`, Ajv validator,
 * `StreamableHTTPServerTransport`, `@hono/node-server` adapter, and Web
 * `Request`/`Response`/`ReadableStream` pipeline on every request while
 * preserving exact MCP Streamable HTTP headers, status codes, and result
 * decoration. Batch JSON-RPC arrays fall back to `buildMcpServer`.
 */
export async function dispatchMcpHttp(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: ActorContext,
  deps: AppDeps,
  exposure: ToolExposure,
): Promise<void> {
  const accept = headerString(request.headers.accept)
  if (accept === undefined || !accept.includes('application/json') || !accept.includes('text/event-stream')) {
    await sendJsonError(
      reply,
      406,
      -32000,
      'Not Acceptable: Client must accept both application/json and text/event-stream',
    )
    return
  }

  const contentType = headerString(request.headers['content-type'])
  if (!isJsonContentType(contentType)) {
    await sendJsonError(
      reply,
      415,
      -32000,
      'Unsupported Media Type: Content-Type must be application/json',
    )
    return
  }

  const body = request.body
  if (!isPlainObject(body) || body['jsonrpc'] !== '2.0') {
    await sendJsonError(reply, 400, -32700, 'Parse error: Invalid JSON-RPC message')
    return
  }

  // Notification (method without id)
  if ('method' in body && !('id' in body)) {
    if (!JSONRPCNotificationSchema.safeParse(body).success) {
      await sendJsonError(reply, 400, -32700, 'Parse error: Invalid JSON-RPC message')
      return
    }
    const protocolFailure = validateProtocolVersion(request, reply)
    if (protocolFailure !== null) {
      await protocolFailure
      return
    }
    await reply.code(202).send()
    return
  }

  // Client JSON-RPC response (result or error, no method)
  if (!('method' in body) && ('result' in body || 'error' in body)) {
    const validResponse = 'result' in body
      ? JSONRPCResultResponseSchema.safeParse(body).success
      : JSONRPCErrorResponseSchema.safeParse(body).success
    if (!validResponse) {
      await sendJsonError(reply, 400, -32700, 'Parse error: Invalid JSON-RPC message')
      return
    }
    const protocolFailure = validateProtocolVersion(request, reply)
    if (protocolFailure !== null) {
      await protocolFailure
      return
    }
    await reply.code(202).send()
    return
  }

  // Request (method + id)
  const parsedRequest = JSONRPCRequestSchema.safeParse(body)
  if (!parsedRequest.success) {
    await sendJsonError(reply, 400, -32700, 'Parse error: Invalid JSON-RPC message')
    return
  }

  const { method, id } = parsedRequest.data
  const rawParams = body['params']
  const params = isPlainObject(rawParams) ? rawParams : undefined

  if (method !== 'initialize') {
    const protocolFailure = validateProtocolVersion(request, reply)
    if (protocolFailure !== null) {
      await protocolFailure
      return
    }
  }

  try {
    const frame = await dispatchMethod(method, params, id, ctx, deps, exposure)
    await sendSse(reply, frame)
  } catch (error) {
    await sendSse(reply, sseErrorFrame(error, id))
  }
}
