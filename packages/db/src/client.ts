import { PrismaClient } from '@prisma/client'

import { withTenantGuard } from './tenant-guard.js'

// Prisma defaults to `2 * num_cpus + 1` connections per process, which inflates
// PostgreSQL backend RAM on multi-core hosts. Cap the default pool to 10 unless
// the caller explicitly sets `connection_limit` in DATABASE_URL.
const DEFAULT_CONNECTION_LIMIT = '10'

function applyDefaultPoolParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if (!parsed.searchParams.has('connection_limit')) {
      parsed.searchParams.set('connection_limit', DEFAULT_CONNECTION_LIMIT)
    }
    return parsed.toString()
  } catch {
    return rawUrl
  }
}

export function createDb(url: string) {
  return withTenantGuard(
    new PrismaClient({ datasources: { db: { url: applyDefaultPoolParams(url) } } }),
  )
}

export type Db = ReturnType<typeof createDb>
