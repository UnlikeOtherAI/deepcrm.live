import type { Db, Prisma } from '@deepcrm/db'
import { enqueue, type QueueEnqueueTx } from '@deepcrm/queue'
import { ErrorCode, requireOnBehalfOf, ServiceError, type ActorContext } from '@deepcrm/schemas'

type RawQueryFn = <T = unknown>(
  query: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>
type MutationEffectsTx = QueueEnqueueTx & Pick<Db, 'webhook' | 'list'> & { $queryRaw?: RawQueryFn }

export async function enqueueDerivedRefresh(
  tx: QueueEnqueueTx,
  ctx: ActorContext,
  touchedRecordIds: readonly string[],
  idempotencyKey: string,
): Promise<void> {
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

async function loadMutationTargets(
  tx: MutationEffectsTx,
  ctx: ActorContext,
  includeDynamicLists: boolean,
): Promise<{ dynamicLists: DynamicListRow[]; hasActiveWebhooks: boolean }> {
  if (tx.$queryRaw !== undefined) {
    const rows = await tx.$queryRaw<Array<{ hasWebhooks: boolean; lists: DynamicListRow[] }>>`
      SELECT
        EXISTS (
          SELECT 1 FROM webhooks
          WHERE organization_id = ${ctx.tenant.organizationId}::uuid
            AND team_id = ${ctx.tenant.teamId}::uuid
            AND active = true
        ) AS "hasWebhooks",
        CASE WHEN ${includeDynamicLists} THEN COALESCE((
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
    }
  }
  const dynamicLists = includeDynamicLists
    ? await tx.list.findMany({
      where: { organizationId: ctx.tenant.organizationId, teamId: ctx.tenant.teamId, kind: 'dynamic' },
      select: { id: true, evaluationVersion: true },
      orderBy: { id: 'asc' },
    })
    : []
  const activeWebhooks = await tx.webhook.count({
    where: { organizationId: ctx.tenant.organizationId, teamId: ctx.tenant.teamId, active: true },
  })
  return { dynamicLists, hasActiveWebhooks: activeWebhooks > 0 }
}

export async function enqueueRecordMutationEffects(
  tx: MutationEffectsTx,
  ctx: ActorContext,
  sequences: readonly number[],
  touchedRecordIds: readonly string[],
): Promise<void> {
  const lastSeq = sequences.at(-1)
  if (lastSeq === undefined || touchedRecordIds.length === 0) {
    throw new ServiceError(ErrorCode.INTERNAL, 'Changed record result is incomplete')
  }
  const hasPerson = ctx.onBehalfOf !== null
  const { dynamicLists, hasActiveWebhooks } = await loadMutationTargets(tx, ctx, hasPerson)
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
    const sourceRecordIds = [...new Set(touchedRecordIds)].sort()
    const actorPayload = actorContextPayload(ctx)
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
