import { type AuditTx, type Db, type TenantRef } from '@deepcrm/db'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { ChangeIntent } from './records/changes.js'
import type { JsonValue } from './records/json.js'

export type ChangeLogTx = Pick<AuditTx, '$queryRaw'> & Pick<Db, 'recordChange'>
export type ChangeAuthor = {
  tenant: TenantRef
  actor: ActorContext['actor']
  onBehalfOf: string | null
  requestId: string
  provenance?: ActorContext['provenance']
}
export type SchemaChangeIntent = Omit<ChangeIntent, 'recordId' | 'kind'> & {
  recordId: null
  kind: 'schema_change'
}

type SerializedChangeRow = {
  ord: number
  record_id: string | null
  group_id: string | null
  kind: string
  attribute_slug: string | null
  relation_type_id: string | null
  link_id: string | null
  old_value: JsonValue | null
  new_value: JsonValue | null
  snapshot: JsonValue | null
  reason: string | null
  resulting_version: number
}

export type ChangeWriteTeamState = {
  schemaVersion: number
  activeWebhookCount: number
}

/**
 * Allocates commit-ordered `teams.feed_seq` and inserts all `record_changes`
 * rows in a single atomic SQL CTE, returning the locked team's current
 * `schema_version` and `active_webhook_count` so downstream job enqueueing
 * cannot miss concurrently committed webhooks, dynamic lists, or derivations.
 */
export async function writeChangeRowsWithTeamState(
  tx: ChangeLogTx,
  author: ChangeAuthor,
  changes: readonly (ChangeIntent | SchemaChangeIntent)[],
): Promise<{ sequences: number[]; teamState?: ChangeWriteTeamState }> {
  if (changes.length === 0) return { sequences: [] }
  const count = changes.length
  const payload: SerializedChangeRow[] = new Array<SerializedChangeRow>(count)
  for (let i = 0; i < count; i += 1) {
    const change = changes[i]
    if (change === undefined) throw new ServiceError(ErrorCode.INTERNAL, 'Missing change intent')
    payload[i] = {
      ord: i + 1,
      record_id: change.recordId,
      group_id: change.groupId,
      kind: change.kind === 'schema_change' ? 'schema' : change.kind,
      attribute_slug: change.attributeSlug,
      relation_type_id: change.relationTypeId,
      link_id: change.linkId,
      old_value: change.oldValue,
      new_value: change.newValue,
      snapshot: change.snapshot,
      reason: change.reason,
      resulting_version: change.resultingVersion,
    }
  }
  const rowsJson = JSON.stringify(payload)
  const runId = author.provenance?.runId ?? null
  const toolCallId = author.provenance?.toolCallId ?? null
  const [team] = await tx.$queryRaw<{
    feedSeq: bigint
    schemaVersion: number
    activeWebhookCount: number
  }[]>`
    WITH alloc AS (
      UPDATE teams
      SET feed_seq = feed_seq + ${count}::bigint,
          updated_at = GREATEST(updated_at, clock_timestamp() AT TIME ZONE 'UTC')
      WHERE id = ${author.tenant.teamId}::uuid
        AND organization_id = ${author.tenant.organizationId}::uuid
      RETURNING feed_seq, schema_version, active_webhook_count,
                clock_timestamp() AT TIME ZONE 'UTC' AS occurred_at
    ),
    inserted AS (
      INSERT INTO record_changes (
        id, organization_id, team_id, record_id, group_id, kind, attribute_slug,
        relation_type_id, link_id, old_value, new_value, snapshot,
        actor_type, actor_id, on_behalf_of, run_id, tool_call_id, request_id,
        reason, resulting_version, seq, occurred_at
      )
      SELECT
        gen_random_uuid(),
        ${author.tenant.organizationId}::uuid,
        ${author.tenant.teamId}::uuid,
        r.record_id,
        r.group_id,
        r.kind::"ChangeKind",
        r.attribute_slug,
        r.relation_type_id,
        r.link_id,
        COALESCE(r.old_value, 'null'::jsonb),
        COALESCE(r.new_value, 'null'::jsonb),
        COALESCE(r.snapshot, 'null'::jsonb),
        ${author.actor.type}::"ActorType",
        ${author.actor.id},
        ${author.onBehalfOf},
        ${runId},
        ${toolCallId},
        ${author.requestId},
        r.reason,
        r.resulting_version,
        alloc.feed_seq - ${count}::bigint + r.ord,
        alloc.occurred_at
      FROM alloc
      CROSS JOIN jsonb_to_recordset(${rowsJson}::jsonb) AS r(
        ord integer,
        record_id uuid,
        group_id uuid,
        kind text,
        attribute_slug text,
        relation_type_id uuid,
        link_id uuid,
        old_value jsonb,
        new_value jsonb,
        snapshot jsonb,
        reason text,
        resulting_version integer
      )
      RETURNING seq
    )
    SELECT
      feed_seq AS "feedSeq",
      schema_version AS "schemaVersion",
      active_webhook_count AS "activeWebhookCount"
    FROM alloc
  `
  if (team === undefined) throw new ServiceError(ErrorCode.NOT_FOUND, 'Tenant team not found')
  const first = Number(team.feedSeq) - count + 1
  const sequences: number[] = new Array<number>(count)
  for (let i = 0; i < count; i += 1) sequences[i] = first + i
  return {
    sequences,
    teamState: {
      schemaVersion: Number(team.schemaVersion),
      activeWebhookCount: Number(team.activeWebhookCount),
    },
  }
}

export async function writeChangeRows(
  tx: ChangeLogTx,
  author: ChangeAuthor,
  changes: readonly (ChangeIntent | SchemaChangeIntent)[],
): Promise<number[]> {
  const result = await writeChangeRowsWithTeamState(tx, author, changes)
  return result.sequences
}
