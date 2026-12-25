import type { RecordTx } from '../schema/tx.js'

const RECORD_LOCK_NAMESPACE = 1
const KEY_LOCK_NAMESPACE = 2
const LINK_TOPOLOGY_LOCK_NAMESPACE = 7

function sorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
}

async function lock(tx: RecordTx, namespace: number, teamId: string, keys: readonly string[]): Promise<void> {
  const ordered = sorted(keys)
  if (ordered.length === 0) return
  if (ordered.length === 1) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${namespace}::integer, hashtext(${`${teamId}:${ordered[0]}`}))`
    return
  }
  const prefixed = ordered.map((key) => `${teamId}:${key}`)
  await tx.$executeRaw`
    WITH ordered AS MATERIALIZED (
      SELECT k FROM unnest(${prefixed}::text[]) WITH ORDINALITY AS u(k, ord) ORDER BY ord
    )
    SELECT pg_advisory_xact_lock(${namespace}::integer, hashtext(k)) FROM ordered
  `
}

export function lockRecords(tx: RecordTx, teamId: string, recordIds: readonly string[]): Promise<void> {
  return lock(tx, RECORD_LOCK_NAMESPACE, teamId, recordIds)
}

export function lockKeys(tx: RecordTx, teamId: string, keys: readonly string[]): Promise<void> {
  return lock(tx, KEY_LOCK_NAMESPACE, teamId, keys)
}

/**
 * Serializes one team's link topology before a caller obtains record or key
 * locks. Link projection, direct cardinality replacement, and lifecycle
 * cascade discovery all may expand their affected-record set dynamically.
 */
export function lockLinkTopology(tx: RecordTx, teamId: string): Promise<void> {
  return lock(tx, LINK_TOPOLOGY_LOCK_NAMESPACE, teamId, ['topology'])
}

/** Acquires the link topology lock first, then sorted record locks in one round-trip. */
export async function lockTopologyAndRecords(
  tx: RecordTx,
  teamId: string,
  recordIds: readonly string[],
): Promise<void> {
  const ordered = sorted(recordIds)
  if (ordered.length === 0) return lockLinkTopology(tx, teamId)
  const namespaces = [LINK_TOPOLOGY_LOCK_NAMESPACE, ...ordered.map(() => RECORD_LOCK_NAMESPACE)]
  const keys = [`${teamId}:topology`, ...ordered.map((id) => `${teamId}:${id}`)]
  await tx.$executeRaw`
    WITH ordered AS MATERIALIZED (
      SELECT ns, k
      FROM unnest(${namespaces}::integer[], ${keys}::text[]) WITH ORDINALITY AS u(ns, k, ord)
      ORDER BY ord
    )
    SELECT pg_advisory_xact_lock(ns, hashtext(k)) FROM ordered
  `
}
