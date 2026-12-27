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
  return lock(tx, RECORD_LOCK_NAMESPACE, teamId, recordIds.map((id) => id.toLowerCase()))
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

/**
 * Acquires a SHARED link topology lock so concurrent link-free writes proceed
 * in parallel while still serializing against exclusive topology operations
 * (links, lifecycle cascades, and matching-rule generation activation).
 */
export async function lockLinkTopologyShared(tx: RecordTx, teamId: string): Promise<void> {
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock_shared(${LINK_TOPOLOGY_LOCK_NAMESPACE}::integer, hashtext(${`${teamId}:topology`}))
  `
}

/** Acquires the link topology lock first, then sorted record locks in one round-trip. */
export async function lockTopologyAndRecords(
  tx: RecordTx,
  teamId: string,
  recordIds: readonly string[],
): Promise<void> {
  const ordered = sorted(recordIds.map((id) => id.toLowerCase()))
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

/**
 * Acquires a SHARED link topology lock first (allowing concurrent link-free updates
 * on distinct records in the same team while still serializing against exclusive
 * link/delete/restore operations), then exclusive sorted record locks in one round-trip.
 */
export async function lockTopologySharedAndRecords(
  tx: RecordTx,
  teamId: string,
  recordIds: readonly string[],
): Promise<void> {
  const ordered = sorted(recordIds.map((id) => id.toLowerCase()))
  const keys = ordered.map((id) => `${teamId}:${id}`)
  await tx.$executeRaw`
    WITH topo AS MATERIALIZED (
      SELECT pg_advisory_xact_lock_shared(${LINK_TOPOLOGY_LOCK_NAMESPACE}::integer, hashtext(${`${teamId}:topology`})) AS ok
    ),
    ordered AS MATERIALIZED (
      SELECT k
      FROM topo, unnest(${keys}::text[]) WITH ORDINALITY AS u(k, ord)
      ORDER BY ord
    )
    SELECT pg_advisory_xact_lock(${RECORD_LOCK_NAMESPACE}::integer, hashtext(k)) FROM ordered
  `
}
