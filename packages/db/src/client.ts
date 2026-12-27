import { PrismaClient } from '@prisma/client'

import { withTenantGuard } from './tenant-guard.js'

// Prisma defaults to `2 * num_cpus + 1` connections per process, which inflates
// PostgreSQL backend RAM on multi-core hosts. Cap the default pool to 10 unless
// the caller explicitly sets `connection_limit` in DATABASE_URL.
const DEFAULT_CONNECTION_LIMIT = '10'

export function applyDefaultPoolParams(rawUrl: string): string {
  const schemeMatch = /^postgres(?:ql)?:\/\//iu.exec(rawUrl)
  if (schemeMatch === null) return rawUrl
  const schemeEnd = schemeMatch[0].length
  const rest = rawUrl.slice(schemeEnd)
  // Locate the host/path start without reparsing userinfo through `new URL()`,
  // which would treat an unencoded `#` in the password as a URL fragment.
  const firstSlash = rest.indexOf('/')
  const firstQuestion = rest.indexOf('?')
  let hostStart = 0
  if (firstSlash !== -1) {
    const atBeforeSlash = rest.lastIndexOf('@', firstSlash)
    if (atBeforeSlash !== -1) hostStart = atBeforeSlash + 1
  } else if (firstQuestion !== -1) {
    const atBeforeQuestion = rest.lastIndexOf('@', firstQuestion)
    if (atBeforeQuestion !== -1) hostStart = atBeforeQuestion + 1
  } else {
    const lastAt = rest.lastIndexOf('@')
    if (lastAt !== -1) hostStart = lastAt + 1
  }

  const queryStart = rest.indexOf('?', hostStart)
  const hashStart = rest.indexOf('#', queryStart !== -1 ? queryStart : hostStart)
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
