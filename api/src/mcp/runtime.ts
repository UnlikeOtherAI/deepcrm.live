import type { Result, ServerResult } from '@modelcontextprotocol/sdk/types.js'
import type { AppDeps } from '../deps.js'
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
import { StaticToolRegistry, type ToolExposure } from './tools/register.js'

const PROTOCOL_VERSION = '2026-07-28'
const CACHE_TTL_MS = 300_000
const MAX_FILTER_NODES = 100
const MAX_PAGE_ROWS = 200

function serverMeta(version: string): Record<string, unknown> {
  return {
    'io.modelcontextprotocol/serverInfo': { name: 'deepcrm', version },
  }
}

export function decorateResult(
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

export const staticTools = buildStaticToolRegistry()
const toolsListPrefixCache = new Map<string, Buffer>()

export function serverDiscoverResult(deps: AppDeps): Result {
  return {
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
}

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
): Buffer {
  const key = exposure.kind === 'all' ? `all:${version}` : `only:${exposure.tool}:${version}`
  let prefix = toolsListPrefixCache.get(key)
  if (prefix === undefined) {
    const decorated = decorateResult(staticTools.listFor(exposure), version, true, true)
    prefix = Buffer.from(
      `event: message\ndata: {"result":${JSON.stringify(decorated)},"jsonrpc":"2.0","id":`,
      'utf8',
    )
    if (toolsListPrefixCache.size < 256) toolsListPrefixCache.set(key, prefix)
  }
  const suffix = Buffer.from(`${JSON.stringify(id)}}\n\n`, 'utf8')
  return Buffer.concat([prefix, suffix])
}
