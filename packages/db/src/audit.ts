import { createHash } from 'node:crypto'
import { Prisma, type AuditLog } from '@prisma/client'
import { canonicalJson } from './canonical-json.js'

export type AuditEntryInput = {
  organizationId: string | null; teamId: string | null; actorType: 'human' | 'agent' | 'system'; actorId: string
  onBehalfOf: string | null; action: string; resourceType: string; resourceId: string | null
  outcome: 'success' | 'denied' | 'failure'; reason: string | null; metadata: Prisma.InputJsonValue | null
  requestId: string; ipAddress: string | null; userAgent: string | null
}

export type AuditTx = {
  $queryRaw<T>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<number>
  auditLog: { create(args: Prisma.AuditLogCreateArgs): Promise<AuditLog> }
}

const auditQueues = new WeakMap<AuditTx, Promise<void>>()

async function queueAuditWrite<T>(tx: AuditTx, operation: () => Promise<T>): Promise<T> {
  const previous = auditQueues.get(tx) ?? Promise.resolve()
  let release: () => void = () => {}
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = previous.then(() => current)
  auditQueues.set(tx, queued)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (auditQueues.get(tx) === queued) auditQueues.delete(tx)
  }
}

export async function writeAudit(tx: AuditTx, entry: AuditEntryInput): Promise<AuditLog> {
  return queueAuditWrite(tx, async () => writeAuditQueued(tx, entry))
}

async function writeAuditQueued(tx: AuditTx, entry: AuditEntryInput): Promise<AuditLog> {
  const chainKey = entry.organizationId ?? 'auth:null'
  // Fast path: lock the existing chain head row directly with FOR UPDATE OF h.
  // Under READ COMMITTED, PostgreSQL's EvalPlanQual re-fetches the committed head
  // after waiting on the row lock, verifying chain integrity in 1 round-trip instead
  // of advisory lock + head SELECT. Fall back to advisory lock + scan only when no
  // valid head row exists yet (first entry for an org or after tampering/deletion).
  const fastHead = entry.organizationId === null
    ? await tx.$queryRaw<Array<{ entry_hash: string }>>`
        SELECT h.entry_hash
        FROM audit_chain_heads h
        WHERE h.chain_key = ${chainKey}
          AND EXISTS (
            SELECT 1 FROM audit_logs a
            WHERE a.organization_id IS NULL AND a.entry_hash = h.entry_hash
          )
          AND NOT EXISTS (
            SELECT 1 FROM audit_logs c
            WHERE c.organization_id IS NULL AND c.prev_hash = h.entry_hash
          )
        FOR UPDATE OF h
      `
    : await tx.$queryRaw<Array<{ entry_hash: string }>>`
        SELECT h.entry_hash
        FROM audit_chain_heads h
        WHERE h.chain_key = ${chainKey}
          AND EXISTS (
            SELECT 1 FROM audit_logs a
            WHERE a.organization_id = ${entry.organizationId}::uuid AND a.entry_hash = h.entry_hash
          )
          AND NOT EXISTS (
            SELECT 1 FROM audit_logs c
            WHERE c.organization_id = ${entry.organizationId}::uuid AND c.prev_hash = h.entry_hash
          )
        FOR UPDATE OF h
      `
  let prevHash: string | null
  if (fastHead.length === 1) {
    prevHash = fastHead[0]?.entry_hash ?? null
  } else {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(5, hashtext(${chainKey}))`
    // Serialize against any concurrent fast-path writer that may have raced
    // right after the head row was created (lock order: advisory -> head row).
    await tx.$queryRaw<Array<{ ok: number }>>`
      SELECT 1 AS ok FROM audit_chain_heads WHERE chain_key = ${chainKey} FOR UPDATE
    `
    const previous = entry.organizationId === null
      ? await tx.$queryRaw<Array<{ entry_hash: string }>>`
          WITH fast AS (
            SELECT h.entry_hash
            FROM audit_chain_heads h
            WHERE h.chain_key = ${chainKey}
              AND EXISTS (
                SELECT 1 FROM audit_logs a
                WHERE a.organization_id IS NULL AND a.entry_hash = h.entry_hash
              )
              AND NOT EXISTS (
                SELECT 1 FROM audit_logs c
                WHERE c.organization_id IS NULL AND c.prev_hash = h.entry_hash
              )
          )
          SELECT entry_hash FROM fast
          UNION ALL
          SELECT current.entry_hash
          FROM audit_logs current
          WHERE NOT EXISTS (SELECT 1 FROM fast)
            AND current.organization_id IS NULL
            AND current.entry_hash IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM audit_logs child
              WHERE child.organization_id IS NULL
                AND child.prev_hash = current.entry_hash
            )
        `
      : await tx.$queryRaw<Array<{ entry_hash: string }>>`
          WITH fast AS (
            SELECT h.entry_hash
            FROM audit_chain_heads h
            WHERE h.chain_key = ${chainKey}
              AND EXISTS (
                SELECT 1 FROM audit_logs a
                WHERE a.organization_id = ${entry.organizationId}::uuid AND a.entry_hash = h.entry_hash
              )
              AND NOT EXISTS (
                SELECT 1 FROM audit_logs c
                WHERE c.organization_id = ${entry.organizationId}::uuid AND c.prev_hash = h.entry_hash
              )
          )
          SELECT entry_hash FROM fast
          UNION ALL
          SELECT current.entry_hash
          FROM audit_logs current
          WHERE NOT EXISTS (SELECT 1 FROM fast)
            AND current.organization_id = ${entry.organizationId}::uuid
            AND current.entry_hash IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM audit_logs child
              WHERE child.organization_id = ${entry.organizationId}::uuid
                AND child.prev_hash = current.entry_hash
            )
        `
    if (previous.length > 1) throw new Error('audit chain has multiple heads')
    prevHash = previous[0]?.entry_hash ?? null
  }
  const createdAt = new Date().toISOString()
  const hashEntry = { ...entry, createdAt }
  const entryHash = createHash('sha256').update(`${prevHash ?? ''}\n${canonicalJson(hashEntry)}`, 'utf8').digest('hex')
  return tx.auditLog.create({
    data: {
      ...entry,
      metadata: entry.metadata === null ? Prisma.JsonNull : entry.metadata,
      createdAt: new Date(createdAt),
      prevHash,
      entryHash,
    },
  })
}
