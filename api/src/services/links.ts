import { tenantWhere, type Db } from '@deepcrm/db'
import type { QueueEnqueueTx } from '@deepcrm/queue'
import {
  linkRecords as engineLinkRecords,
  unlinkRecords as engineUnlinkRecords,
  writeChangesWithTeamState,
  type LinkInput,
  type LinkOperationResult,
  type LoadedSchema,
  type RecordTx,
} from '@deepcrm/schema-engine'
import { onBehalfOfUserId, ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import type { AppDeps } from '../deps.js'
import { clearRequestSchemaVersion, loadRequestSchema } from './context.js'
import {
  authorizeLinkRequest,
  authorizeReplayLinkEndpoints,
  authorizeResolvedLink,
  DeferredLinkPolicyError,
  linkAuditMetadata,
  linkPolicyRequests,
  relationBySlug,
  requireVisibleLinkBatch,
  writeLinkDeniedAudit,
} from './link-authorization.js'
import {
  linkArgumentHash,
  reserveLinkReplay,
  storeLinkReplay,
  type LinkDescriptor,
} from './link-idempotency.js'
import { presentLink, type PublicLink } from './link-presenter.js'
import { recordBoundary } from './record-boundary.js'
import { findVisibleRecord } from './record-visibility.js'
import { enqueueRecordMutationEffects } from './record-mutation-effects.js'
import { SchemaVersionDriftedError } from './record-write-runner.js'

export { assertLinkPolicies, linkPolicyRequests } from './link-authorization.js'

const MAX_SCHEMA_DRIFT_RETRIES = 2

type LinkServiceTx = RecordTx & QueueEnqueueTx & Pick<Db, 'webhook' | 'list' | 'attribute' | 'policyRule'>
type CommonInput = { idempotencyKey?: string; reason?: string }
export type LinkRecordsServiceInput = LinkInput & CommonInput
type UnlinkById = {
  linkId: string; relationType?: never; fromRecordId?: never; toRecordId?: never
}
type UnlinkByTriple = {
  linkId?: never; relationType: string; fromRecordId: string; toRecordId: string
}
export type UnlinkRecordsServiceInput = (UnlinkById | UnlinkByTriple) & CommonInput

export type LinkServiceResult = {
  link: PublicLink
  ended_links: string[]
  changed: boolean
}

type ResolvedTarget = {
  relationType: string
  fromRecordId: string
  toRecordId: string
  linkId: string | null
}

async function serviceResult(
  tx: LinkServiceTx,
  ctx: ActorContext,
  result: LinkOperationResult,
): Promise<LinkServiceResult> {
  return {
    link: await presentLink(tx, ctx, result.link.id),
    ended_links: [...result.endedLinks],
    changed: result.changes.length > 0,
  }
}

async function liveSchemaVersion(db: Pick<Db, 'team'>, ctx: ActorContext): Promise<number | null> {
  const team = await db.team.findFirst({
    where: { id: ctx.tenant.teamId, organizationId: ctx.tenant.organizationId },
    select: { schemaVersion: true },
  })
  return team?.schemaVersion ?? null
}

async function runWrite(
  deps: AppDeps,
  ctx: ActorContext,
  schema: LoadedSchema,
  descriptor: LinkDescriptor,
  operation: (tx: LinkServiceTx, activeSchema: LoadedSchema) => Promise<LinkOperationResult>,
  replayAuthorizer: (tx: LinkServiceTx, activeSchema: LoadedSchema) => Promise<void>,
): Promise<LinkServiceResult> {
  const hash = linkArgumentHash(descriptor.args)
  let currentSchema = schema
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await deps.db.$transaction(async (tx) => {
        const serviceTx: LinkServiceTx = tx
        const reservation = await reserveLinkReplay(serviceTx, ctx, descriptor, hash)
        if (reservation.kind === 'replay') {
          const liveVersion = await liveSchemaVersion(serviceTx, ctx)
          if (liveVersion !== null && liveVersion !== currentSchema.schemaVersion) {
            throw new SchemaVersionDriftedError(liveVersion)
          }
          await replayAuthorizer(serviceTx, currentSchema)
          return reservation.result
        }
        const engineResult = await operation(serviceTx, currentSchema)
        const result = await serviceResult(serviceTx, ctx, engineResult)
        const changes = engineResult.changes.map((change) => ({
          ...change,
          reason: descriptor.reason ?? change.reason,
        }))
        const { sequences, teamState } = await writeChangesWithTeamState(serviceTx, ctx, changes)
        const observedVersion = teamState?.schemaVersion ?? await liveSchemaVersion(serviceTx, ctx)
        if (observedVersion !== null && observedVersion !== currentSchema.schemaVersion) {
          throw new SchemaVersionDriftedError(observedVersion)
        }
        const lastSeq = sequences.at(-1)
        if (lastSeq !== undefined) {
          await enqueueRecordMutationEffects(
            serviceTx, ctx, sequences, engineResult.touchedRecordIds, currentSchema, teamState,
          )
        }
        await storeLinkReplay(serviceTx, ctx, reservation, result)
        if (lastSeq === undefined) return result
        await deps.writeAudit(serviceTx, {
          organizationId: ctx.tenant.organizationId,
          teamId: ctx.tenant.teamId,
          actorType: ctx.actor.type,
          actorId: ctx.actor.id,
          onBehalfOf: onBehalfOfUserId(ctx),
          action: descriptor.tool,
          resourceType: 'link',
          resourceId: result.link.id,
          outcome: 'success',
          reason: descriptor.reason ?? null,
          metadata: linkAuditMetadata(ctx),
          requestId: ctx.requestId,
          ipAddress: null,
          userAgent: null,
        })
        return result
      })
    } catch (error) {
      if (error instanceof SchemaVersionDriftedError) {
        if (attempt >= MAX_SCHEMA_DRIFT_RETRIES) {
          throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Schema changed concurrently during link write')
        }
        clearRequestSchemaVersion(ctx)
        currentSchema = await loadRequestSchema(deps, ctx, { knownSchemaVersion: error.schemaVersion })
        continue
      }
      if (error instanceof DeferredLinkPolicyError) {
        await writeLinkDeniedAudit(deps, ctx, error.descriptor)
        throw error.causeError
      }
      if (attempt < MAX_SCHEMA_DRIFT_RETRIES) {
        const liveVersion = await liveSchemaVersion(deps.db, ctx)
        if (liveVersion !== null && liveVersion !== currentSchema.schemaVersion) {
          clearRequestSchemaVersion(ctx)
          currentSchema = await loadRequestSchema(deps, ctx, { knownSchemaVersion: liveVersion })
          continue
        }
      }
      throw error
    }
  }
}

async function resolveUnlinkTarget(
  deps: AppDeps,
  ctx: ActorContext,
  input: UnlinkRecordsServiceInput,
): Promise<ResolvedTarget> {
  if (input.linkId === undefined) {
    return {
      relationType: input.relationType,
      fromRecordId: input.fromRecordId,
      toRecordId: input.toRecordId,
      linkId: null,
    }
  }
  const link = await deps.db.recordLink.findFirst({
    where: { ...tenantWhere(ctx.tenant), id: input.linkId.toLowerCase() },
    select: {
      id: true,
      fromRecordId: true,
      toRecordId: true,
      relationType: { select: { slug: true } },
    },
  })
  if (link === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Link not found')
  return {
    relationType: link.relationType.slug,
    fromRecordId: link.fromRecordId,
    toRecordId: link.toRecordId,
    linkId: link.id,
  }
}

async function redactInvisibleCardinality(
  deps: AppDeps,
  ctx: ActorContext,
  error: unknown,
): Promise<never> {
  if (!(error instanceof ServiceError) || error.code !== ErrorCode.CARDINALITY_VIOLATION) {
    throw error
  }
  const linkId = error.details['link_id']
  if (typeof linkId !== 'string') throw error
  const link = await deps.db.recordLink.findFirst({
    where: { ...tenantWhere(ctx.tenant), id: linkId },
    select: { fromRecordId: true, toRecordId: true },
  })
  if (link === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  const visible = await Promise.all([
    findVisibleRecord(deps.db, ctx, link.fromRecordId),
    findVisibleRecord(deps.db, ctx, link.toRecordId),
  ])
  if (visible.some((record) => record === null)) {
    throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  }
  throw error
}

export function linkRecords(
  deps: AppDeps,
  ctx: ActorContext,
  input: LinkRecordsServiceInput,
): Promise<LinkServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    try {
      const [schema, initialRecords] = await Promise.all([
        loadRequestSchema(deps, ctx),
        requireVisibleLinkBatch(deps.db, ctx, [input.fromRecordId, input.toRecordId]),
      ])
      const { idempotencyKey, reason, ...engineInput } = input
      const descriptor: LinkDescriptor = {
        tool: 'crm_link',
        args: {
          relationType: input.relationType,
          fromRecordId: input.fromRecordId,
          toRecordId: input.toRecordId,
          ...(input.data === undefined ? {} : { data: input.data }),
          ...(input.label === undefined ? {} : { label: input.label }),
          ...(reason === undefined ? {} : { reason }),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        },
        idempotencyKey,
        reason,
        resourceId: null,
      }
      const relation = relationBySlug(schema, input.relationType)
      await authorizeLinkRequest(deps, ctx, descriptor, linkPolicyRequests(
        ctx, relation, initialRecords, input.data,
      ))
      return runWrite(
        deps, ctx, schema, descriptor,
        (tx, activeSchema) => engineLinkRecords(
          tx,
          ctx,
          activeSchema,
          engineInput,
          (resolved) => authorizeResolvedLink(
            tx, ctx, activeSchema, descriptor, resolved, input.data,
          ),
        ),
        (tx, activeSchema) => authorizeReplayLinkEndpoints(
          tx, ctx, activeSchema, descriptor, input.relationType,
          [input.fromRecordId, input.toRecordId], input.data,
        ),
      )
    } catch (error) {
      return redactInvisibleCardinality(deps, ctx, error)
    }
  })
}

export function unlinkRecords(
  deps: AppDeps,
  ctx: ActorContext,
  input: UnlinkRecordsServiceInput,
): Promise<LinkServiceResult> {
  return recordBoundary(deps.db, deps.ids, ctx, async () => {
    try {
      const target = await resolveUnlinkTarget(deps, ctx, input)
      const [schema, initialRecords] = await Promise.all([
        loadRequestSchema(deps, ctx),
        requireVisibleLinkBatch(deps.db, ctx, [target.fromRecordId, target.toRecordId]),
      ])
      const descriptor: LinkDescriptor = {
        tool: 'crm_unlink',
        args: {
          ...(input.linkId === undefined
            ? {
                relationType: input.relationType,
                fromRecordId: input.fromRecordId,
                toRecordId: input.toRecordId,
              }
            : { linkId: input.linkId }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        idempotencyKey: input.idempotencyKey,
        reason: input.reason,
        resourceId: target.linkId,
      }
      const relation = relationBySlug(schema, target.relationType)
      await authorizeLinkRequest(
        deps,
        ctx,
        descriptor,
        linkPolicyRequests(ctx, relation, initialRecords, undefined),
      )
      return runWrite(
        deps, ctx, schema, descriptor,
        (tx, activeSchema) => engineUnlinkRecords(
          tx,
          ctx,
          activeSchema,
          target.relationType,
          target.fromRecordId,
          target.toRecordId,
          (resolved) => authorizeResolvedLink(
            tx, ctx, activeSchema, descriptor, resolved, undefined,
          ),
          target.linkId ?? undefined,
        ),
        (tx, activeSchema) => authorizeReplayLinkEndpoints(
          tx, ctx, activeSchema, descriptor, target.relationType,
          [target.fromRecordId, target.toRecordId], undefined,
        ),
      )
    } catch (error) {
      return redactInvisibleCardinality(deps, ctx, error)
    }
  })
}
