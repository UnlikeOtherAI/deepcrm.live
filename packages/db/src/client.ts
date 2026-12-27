import { PrismaClient } from '@prisma/client'

import { withTenantGuard } from './tenant-guard.js'

// Prisma defaults to `2 * num_cpus + 1` connections per process, which inflates
// PostgreSQL backend RAM on multi-core hosts. Cap the default pool to 10 unless
// the caller explicitly sets `connection_limit` in DATABASE_URL.
const DEFAULT_CONNECTION_LIMIT = '10'

const HOST_LIST_PATTERN = '(?:\\[[0-9A-Fa-f:.%]+\\]|[A-Za-z0-9._-]+)(?::\\d+)?'
  + '(?:,(?:\\[[0-9A-Fa-f:.%]+\\]|[A-Za-z0-9._-]+)(?::\\d+)?)*'
const BARE_HOST_END_RE = new RegExp(`^${HOST_LIST_PATTERN}(?=[/#]|$)`, 'u')
const BARE_HOST_QUERY_RE = new RegExp(`^${HOST_LIST_PATTERN}(?=\\?[^/?#@]*=)`, 'u')
const AT_HOST_RE = new RegExp(`^${HOST_LIST_PATTERN}(?=[/?#]|$)`, 'u')

function findAuthorityEnd(rest: string): number {
  if (rest.startsWith('/') || rest.startsWith('?') || rest.startsWith('#')) return 0
  const bareEnd = BARE_HOST_END_RE.exec(rest)
  if (bareEnd !== null) return bareEnd[0].length
  const bareQuery = BARE_HOST_QUERY_RE.exec(rest)
  if (bareQuery !== null) return bareQuery[0].length
  let searchFrom = 0
  while (searchFrom < rest.length) {
    const at = rest.indexOf('@', searchFrom)
    if (at === -1) break
    const hostMatch = AT_HOST_RE.exec(rest.slice(at + 1))
    if (hostMatch !== null) return at + 1 + hostMatch[0].length
    searchFrom = at + 1
  }
  return 0
}

export function applyDefaultPoolParams(rawUrl: string): string {
  const schemeMatch = /^postgres(?:ql)?:\/\//iu.exec(rawUrl)
  if (schemeMatch === null) return rawUrl
  const schemeEnd = schemeMatch[0].length
  const rest = rawUrl.slice(schemeEnd)
  // Locate the authority end without reparsing userinfo through `new URL()`,
  // preserving unencoded `#`, `?`, and `@` in passwords even on path-less URLs.
  const authorityEnd = findAuthorityEnd(rest)

  const queryStart = rest.indexOf('?', authorityEnd)
  const hashStart = rest.indexOf('#', queryStart !== -1 ? queryStart : authorityEnd)
  const suffixStart = hashStart === -1 ? rawUrl.length : schemeEnd + hashStart
  const prefix = rawUrl.slice(0, suffixStart)
  const fragment = rawUrl.slice(suffixStart)

  if (queryStart === -1) {
    return `${prefix}?connection_limit=${DEFAULT_CONNECTION_LIMIT}${fragment}`
  }
  const query = rest.slice(queryStart + 1, hashStart === -1 ? rest.length : hashStart)
  if (/(?:^|&)connection_limit(?:=|&|$)/u.test(query)) return rawUrl
  const separator = query.length === 0 || query.endsWith('&') ? '' : '&'
  return `${prefix}${separator}connection_limit=${DEFAULT_CONNECTION_LIMIT}${fragment}`
}

export function createDb(url: string) {
  return withTenantGuard(
    new PrismaClient({ datasources: { db: { url: applyDefaultPoolParams(url) } } }),
  )
}

export type Db = ReturnType<typeof createDb>
