import { buildApp } from './app.js'
import { createAppDeps, type AppDeps } from './deps.js'
import { parseEnv } from './env.js'
import type { JobHandler, WorkerDeps } from '@deepcrm/worker'
import type { createHandlers as CreateHandlers } from '@deepcrm/worker/dist/jobs/registry.js'
import type { scheduleRetention as ScheduleRetention } from '@deepcrm/worker/dist/jobs/retention.js'
import { assertRecordWithIntegration } from './services/records.js'
import { standardRecordWrite } from './services/record-write-integration.js'
import { queryRecordsForExport } from './services/record-query.js'

const env = parseEnv(process.env)

// Fail-closed boot check (docs/auth-and-tenancy.md §1, review S2.3): with
// auth off, only localhost origins are ever safe, and never in production.
function assertAuthOffIsSafe(publicUrl: string): void {
  if (env.NODE_ENV === 'production') {
    throw new Error('REQUIRE_AUTH=false is not allowed when NODE_ENV=production')
  }
  const url = new URL(publicUrl)
  const local =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '::1' ||
    url.hostname === '[::1]'
  if (!local) {
    throw new Error(`REQUIRE_AUTH=false requires a localhost DEEPCRM_API_PUBLIC_URL, got ${url.hostname}`)
  }
}

// Worker-mode seam (docs/plans/01-scaffold.md T04). T07 fills the handler
// registry and replaces the no-op implementation with the queue-processing loop.
const WORKER_MODULE = '@deepcrm/worker'

type WorkerModule = {
  startWorker: (deps: WorkerDeps, handlers: Record<string, JobHandler>, signal?: AbortSignal) => Promise<void>
}

function isWorkerModule(loaded: unknown): loaded is WorkerModule {
  if (typeof loaded !== 'object' || loaded === null) return false
  return 'startWorker' in loaded && typeof loaded.startWorker === 'function'
}

async function startWorkerIfNeeded(deps: AppDeps, signal: AbortSignal): Promise<void> {
  if (env.DEEPCRM_PROCESS_MODE === 'api') return
  const [loaded, registryMod, retentionMod] = await Promise.all([
    import(WORKER_MODULE) as Promise<unknown>,
    import('@deepcrm/worker/dist/jobs/registry.js') as Promise<{ createHandlers: typeof CreateHandlers }>,
    import('@deepcrm/worker/dist/jobs/retention.js') as Promise<{ scheduleRetention: typeof ScheduleRetention }>,
  ])
  if (!isWorkerModule(loaded)) {
    throw new Error(
      `DEEPCRM_PROCESS_MODE=${env.DEEPCRM_PROCESS_MODE} requires ${WORKER_MODULE} to export startWorker`,
    )
  }
  // T07 fills the handler registry at this call site (T04 passes {}).
  const recordAssert = async (
    ctx: Parameters<typeof assertRecordWithIntegration>[1],
    input: Parameters<typeof assertRecordWithIntegration>[2],
  ) => {
    const result = await assertRecordWithIntegration(
      deps, ctx, input, standardRecordWrite('crm_records_bulk_assert'),
    )
    return { created: result.created }
  }
  const exportPage = async (
    ctx: Parameters<typeof queryRecordsForExport>[1],
    input: Parameters<typeof queryRecordsForExport>[2],
  ) => {
    const result = await queryRecordsForExport(deps, ctx, input)
    return {
      records: result.records.map((record) => ({ data: record.data })),
      nextCursor: result.next_cursor,
      ...(result.total === undefined ? {} : { total: result.total }),
    }
  }
  await retentionMod.scheduleRetention(deps.db, deps.clock())
  await loaded.startWorker(deps, registryMod.createHandlers(
    recordAssert,
    deps.embedder,
    deps.secretBox,
    exportPage,
    {
      exportDir: env.DEEPCRM_EXPORT_DIR,
      maxExportRows: env.DEEPCRM_MAX_EXPORT_ROWS,
      publicUrl: env.DEEPCRM_API_PUBLIC_URL,
      retentionDays: env.DEEPCRM_RETENTION_DAYS,
      webhookPrincipalStaleDays: env.DEEPCRM_WEBHOOK_PRINCIPAL_STALE_DAYS,
    },
  ), signal)
}

async function main(): Promise<void> {
  if (!env.REQUIRE_AUTH) {
    assertAuthOffIsSafe(env.DEEPCRM_API_PUBLIC_URL)
  }

  const deps = createAppDeps(env)
  const workerAbort = new AbortController()

  if (env.DEEPCRM_PROCESS_MODE === 'worker') {
    await startWorkerIfNeeded(deps, workerAbort.signal)
    return
  }

  // Start the worker first: an unbootable worker mode must never leave a
  // listening-but-half-started API behind.
  const worker = startWorkerIfNeeded(deps, workerAbort.signal)

  const app = buildApp(deps, env)
  await app.listen({ port: env.DEEPCRM_API_PORT, host: '0.0.0.0' })

  let shuttingDown = false
  const shutdown = (): void => {
    if (shuttingDown) return
    shuttingDown = true
    workerAbort.abort()
    app.log.info({ signal: 'SIGTERM' }, 'shutting down')
    void Promise.all([worker, app.close()]).then(() => process.exit(0))
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`boot failed: ${message}\n`)
  process.exit(1)
})
