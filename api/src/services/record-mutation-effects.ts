import type { Db, Prisma } from '@deepcrm/db'
import { enqueue, type QueueEnqueueTx } from '@deepcrm/queue'
import type { ChangeWriteTeamState, LoadedSchema } from '@deepcrm/schema-engine'
import { ErrorCode, requireOnBehalfOf, ServiceError, type ActorContext } from '@deepcrm/schemas'

type RawQueryFn = <T = unknown>(
  query: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>
type MutationEffectsTx = QueueEnqueueTx & Pick<Db, 'webhook' | 'list'> & {
  attribute?: Pick<Db['attribute'], 'count'>
  $queryRaw?: RawQueryFn
}
type DerivedRefreshTx = QueueEnqueueTx & {
  attribute?: Pick<Db['attribute'], 'count'>
  $queryRaw?: RawQueryFn
}

async function hasLiveDerivedAttributes(
  tx: DerivedRefreshTx,
  ctx: ActorContext,
  schema?: LoadedSchema,
  teamState?: ChangeWriteTeamState,
): Promise<boolean> {
  if (schema !== undefined && teamState !== undefined && teamState.schemaVersion === schema.schemaVersion) {
    return schema.hasDerivedAttributes
  }
  if (tx.$queryRaw !== undefined) {
    const rows = await tx.$queryRaw<Array<{ hasDerived: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM attributes
        WHERE organization_id = ${ctx.tenant.organizationId}::uuid
          AND team_id = ${ctx.tenant.teamId}::uuid
          AND value_source NOT IN ('stored', 'system')
          AND archived_at IS NULL
      ) AS "hasDerived"
    `
    return rows[0]?.hasDerived ?? false
  }
  if (tx.attribute !== undefined) {
    const count = await tx.attribute.count({
      where: {
        organizationId: ctx.tenant.organizationId,
        teamId: ctx.tenant.teamId,
        valueSource: { notIn: ['stored', 'system'] },
        archivedAt: null,
      },
    })
    return count > 0
  }
  return true
}

export async function enqueueDerivedRefresh(
  tx: DerivedRefreshTx,
  ctx: ActorContext,
  touchedRecordIds: readonly string[],
  idempotencyKey: string,
  schema?: LoadedSchema,
  teamState?: ChangeWriteTeamState,
): Promise<void> {
  if (!await hasLiveDerivedAttributes(tx, ctx, schema, teamState)) return
  const sourceRecordIds = [...new Set(touchedRecordIds)].sort()
  if (sourceRecordIds.length === 0) return
  await enqueue(tx, {
    organizationId: ctx.tenant.organizationId,
    teamId: ctx.tenant.teamId,
    type: 'derived.refresh',
    payload: {
      organizationId: ctx.tenant.organizationId,
      teamId: ctx.tenant.teamId,
      sourceRecordIds,
      actorContext: actorContextPayload(ctx),
    },
    idempotencyKey,
    priority: 90,
  })
}

function actorContextPayload(ctx: ActorContext): Prisma.InputJsonObject {
  return {
    app: ctx.app,
    actChain: ctx.actChain,
    actor: ctx.actor,
    onBehalfOf: requireOnBehalfOf(ctx),
    provenance: ctx.provenance,
    requestId: ctx.requestId,
  }
}

export async function enqueueDynamicListRefresh(
  tx: QueueEnqueueTx,
  ctx: ActorContext,
  listId: string,
  evaluationVersion: number,
  idempotencyKey: string,
): Promise<void> {
  await enqueue(tx, {
    organizationId: ctx.tenant.organizationId,
    teamId: ctx.tenant.teamId,
    type: 'list.refresh',
    payload: {
      organizationId: ctx.tenant.organizationId,
      teamId: ctx.tenant.teamId,
      listId,
      evaluationVersion,
      actorContext: actorContextPayload(ctx),
    },
    idempotencyKey,
    priority: 80,
  })
}

type DynamicListRow = { id: string; evaluationVersion: number }
type MutationTargets = {
  dynamicLists: DynamicListRow[]
  hasActiveWebhooks: boolean
  hasDerivedAttributes: boolean
}

async function loadMutationTargets(
  tx: MutationEffectsTx,
  ctx: ActorContext,
  includePersonTargets: boolean,
  schema?: LoadedSchema,
  teamState?: ChangeWriteTeamState,
): Promise<MutationTargets> {
  // When `teamState` came from the locked `UPDATE teams SET feed_seq ... RETURNING`
  // inside this same transaction and `schema_version` has not advanced, both the
  // webhook count and schema-derived targets are authoritative with 0 extra queries.
  if (schema !== undefined && teamState !== undefined && teamState.schemaVersion === schema.schemaVersion) {
    const dynamicLists: DynamicListRow[] = includePersonTargets
      ? schema.dynamicLists
        .map((list) => ({ id: list.id, evaluationVersion: list.evaluationVersion }))
        .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      : []
    return {
      dynamicLists,
      hasActiveWebhooks: teamState.activeWebhookCount > 0,
      hasDerivedAttributes: includePersonTargets && schema.hasDerivedAttributes,
    }
  }
  const hasKnownWebhookCount = teamState !== undefined
  const knownHasActiveWebhooks = teamState !== undefined && teamState.activeWebhookCount > 0
  if (tx.$queryRaw !== undefined) {
    const rows = await tx.$queryRaw<Array<{
      hasWebhooks: boolean
      hasDerived: boolean
      lists: DynamicListRow[]
    }>>`
      SELECT
        CASE WHEN ${hasKnownWebhookCount} THEN ${knownHasActiveWebhooks} ELSE EXISTS (
          SELECT 1 FROM webhooks
          WHERE organization_id = ${ctx.tenant.organizationId}::uuid
            AND team_id = ${ctx.tenant.teamId}::uuid
            AND active = true
        ) END AS "hasWebhooks",
        CASE WHEN ${includePersonTargets} THEN EXISTS (
          SELECT 1 FROM attributes
          WHERE organization_id = ${ctx.tenant.organizationId}::uuid
            AND team_id = ${ctx.tenant.teamId}::uuid
            AND value_source NOT IN ('stored', 'system')
            AND archived_at IS NULL
        ) ELSE false END AS "hasDerived",
        CASE WHEN ${includePersonTargets} THEN COALESCE((
          SELECT jsonb_agg(
            jsonb_build_object('id', id::text, 'evaluationVersion', evaluation_version)
            ORDER BY id ASC
          )
          FROM lists
          WHERE organization_id = ${ctx.tenant.organizationId}::uuid
            AND team_id = ${ctx.tenant.teamId}::uuid
            AND kind = 'dynamic'
        ), '[]'::jsonb) ELSE '[]'::jsonb END AS lists
    `
    const row = rows[0]
    return {
      dynamicLists: row?.lists ?? [],
      hasActiveWebhooks: row?.hasWebhooks ?? false,
      hasDerivedAttributes: row?.hasDerived ?? false,
    }
  }
  const dynamicLists = includePersonTargets
    ? await tx.list.findMany({
      where: { organizationId: ctx.tenant.organizationId, teamId: ctx.tenant.teamId, kind: 'dynamic' },
      select: { id: true, evaluationVersion: true },
      orderBy: { id: 'asc' },
    })
    : []
  const hasActiveWebhooks = hasKnownWebhookCount
    ? knownHasActiveWebhooks
    : (await tx.webhook.count({
      where: { organizationId: ctx.tenant.organizationId, teamId: ctx.tenant.teamId, active: true },
    })) > 0
  const hasDerivedAttributes = includePersonTargets
    ? await hasLiveDerivedAttributes(tx, ctx)
    : false
  return { dynamicLists, hasActiveWebhooks, hasDerivedAttributes }
}

export async function enqueueRecordMutationEffects(
  tx: MutationEffectsTx,
  ctx: ActorContext,
  sequences: readonly number[],
  touchedRecordIds: readonly string[],
  schema?: LoadedSchema,
  teamState?: ChangeWriteTeamState,
): Promise<void> {
  const lastSeq = sequences.at(-1)
  if (lastSeq === undefined || touchedRecordIds.length === 0) {
    throw new ServiceError(ErrorCode.INTERNAL, 'Changed record result is incomplete')
  }
  const hasPerson = ctx.onBehalfOf !== null
  const { dynamicLists, hasActiveWebhooks, hasDerivedAttributes } = await loadMutationTargets(
    tx, ctx, hasPerson, schema, teamState,
  )
  const visibleNow = new Date(0)
  const jobs: Prisma.QueueJobCreateManyInput[] = []
  for (const recordId of touchedRecordIds) {
    jobs.push({
      organizationId: ctx.tenant.organizationId,
      teamId: ctx.tenant.teamId,
      type: 'record.reindex',
      payload: { organizationId: ctx.tenant.organizationId, teamId: ctx.tenant.teamId, recordId },
      idempotencyKey: `reindex:${recordId}:${lastSeq}`,
      visibleAt: visibleNow,
      priority: 100,
    })
  }
  // Derived values and dynamic list membership are evaluated as the person a
  // write was made for. A subject-attested write is made for nobody, so they
  // refresh on the next write made for a person; search and the feed refresh now.
  if (hasPerson) {
    const actorPayload = (hasDerivedAttributes || dynamicLists.length > 0)
      ? actorContextPayload(ctx)
      : undefined
    if (hasDerivedAttributes && actorPayload !== undefined) {
      const sourceRecordIds = [...new Set(touchedRecordIds)].sort()
      if (sourceRecordIds.length > 0) {
        jobs.push({
          organizationId: ctx.tenant.organizationId,
          teamId: ctx.tenant.teamId,
          type: 'derived.refresh',
          payload: {
            organizationId: ctx.tenant.organizationId,
            teamId: ctx.tenant.teamId,
            sourceRecordIds,
            actorContext: actorPayload,
          },
          idempotencyKey: `derived:${ctx.tenant.teamId}:${lastSeq}`,
          visibleAt: visibleNow,
          priority: 90,
        })
      }
    }
    if (actorPayload !== undefined) {
      for (const list of dynamicLists) {
        jobs.push({
          organizationId: ctx.tenant.organizationId,
          teamId: ctx.tenant.teamId,
          type: 'list.refresh',
          payload: {
            organizationId: ctx.tenant.organizationId,
            teamId: ctx.tenant.teamId,
            listId: list.id,
            evaluationVersion: list.evaluationVersion,
            actorContext: actorPayload,
          },
          idempotencyKey: `list:${ctx.tenant.teamId}:${list.id}:${list.evaluationVersion}:${lastSeq}`,
          visibleAt: visibleNow,
          priority: 80,
        })
      }
    }
  }
  if (hasActiveWebhooks) {
    const bucket = Math.floor(ctx.now.getTime() / 30_000)
    jobs.push({
      organizationId: ctx.tenant.organizationId,
      teamId: ctx.tenant.teamId,
      type: 'change.deliver',
      payload: { organizationId: ctx.tenant.organizationId, teamId: ctx.tenant.teamId },
      idempotencyKey: `deliver:${ctx.tenant.teamId}:${bucket}`,
      visibleAt: new Date(ctx.now.getTime() + 30_000),
      priority: 100,
      maxAttempts: 6,
    })
  }
  if (jobs.length > 0) {
    await tx.queueJob.createMany({ data: jobs, skipDuplicates: true })
  }
}
