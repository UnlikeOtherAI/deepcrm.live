import { loadSchema, type LoadedSchema, type WriteGuardPolicy } from '@deepcrm/schema-engine'
import { subjectActorId, type ActorContext, type Principal } from '@deepcrm/schemas'
import type { AppDeps } from '../deps.js'
import { resolveTenant, type TenantResolution } from './tenancy.js'

const requestSchemaVersions = new WeakMap<ActorContext, number>()
const requestPolicyRevisions = new WeakMap<ActorContext, string>()
const requestActiveWebhookCounts = new WeakMap<ActorContext, number>()
const requestWriteGuards = new WeakMap<ActorContext, WriteGuardPolicy>()

export function getRequestSchemaVersion(ctx: ActorContext): number | undefined {
  return requestSchemaVersions.get(ctx)
}

export function clearRequestSchemaVersion(ctx: ActorContext): void {
  requestSchemaVersions.delete(ctx)
}

export function getRequestPolicyRevision(ctx: ActorContext): string | undefined {
  return requestPolicyRevisions.get(ctx)
}

export function clearRequestPolicyRevision(ctx: ActorContext): void {
  requestPolicyRevisions.delete(ctx)
}

export function getRequestActiveWebhookCount(ctx: ActorContext): number | undefined {
  return requestActiveWebhookCounts.get(ctx)
}

export function clearRequestActiveWebhookCount(ctx: ActorContext): void {
  requestActiveWebhookCounts.delete(ctx)
}

export function getRequestWriteGuard(ctx: ActorContext): WriteGuardPolicy | undefined {
  return requestWriteGuards.get(ctx)
}

export function clearRequestWriteGuard(ctx: ActorContext): void {
  requestWriteGuards.delete(ctx)
}

export function loadRequestSchema(
  deps: Pick<AppDeps, 'db'>,
  ctx: ActorContext,
  options: { useCache?: boolean; refreshVersion?: boolean } = {},
): Promise<LoadedSchema> {
  const knownSchemaVersion = options.refreshVersion === true
    ? undefined
    : requestSchemaVersions.get(ctx)
  return loadSchema(deps.db, ctx.tenant, {
    useCache: options.useCache,
    knownSchemaVersion,
  })
}

export function buildActorContextFromResolution(
  tenant: TenantResolution,
  principal: Principal,
  requestId: string,
  now: Date,
): ActorContext {
  const base = {
    tenant: { organizationId: tenant.organizationId, teamId: tenant.teamId },
    app: principal.app,
    requestId,
    now,
  }
  let ctx: ActorContext
  // The data subject's own act: no person acts, so there is no one to act
  // for and no role; the app's subject actor carries the write.
  if (principal.kind === 'subject') {
    ctx = {
      ...base,
      actChain: [],
      actor: { type: 'system', id: subjectActorId(principal.app) },
      onBehalfOf: null,
      provenance: null,
    }
  } else {
    const actor: ActorContext['actor'] = principal.agentId === null
      ? { type: 'human', id: principal.uoaUserId }
      : { type: 'agent', id: principal.agentId }

    ctx = {
      ...base,
      actChain: principal.actChain,
      actor,
      onBehalfOf: { uoaUserId: principal.uoaUserId, role: principal.role },
      provenance: principal.provenance,
    }
  }
  requestSchemaVersions.set(ctx, tenant.schemaVersion)
  if (tenant.policyRevision !== undefined) requestPolicyRevisions.set(ctx, tenant.policyRevision)
  if (tenant.activeWebhookCount !== undefined) requestActiveWebhookCounts.set(ctx, tenant.activeWebhookCount)
  if (tenant.writeGuard !== undefined) requestWriteGuards.set(ctx, tenant.writeGuard)
  return ctx
}

export async function buildActorContext(
  deps: AppDeps,
  principal: Principal,
  requestId: string,
): Promise<ActorContext> {
  const tenant = await resolveTenant(deps, principal, requestId)
  return buildActorContextFromResolution(tenant, principal, requestId, deps.clock())
}
