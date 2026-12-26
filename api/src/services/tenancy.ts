import { writeAudit, type Db, type TenantRef } from '@deepcrm/db'
import { enqueue } from '@deepcrm/queue'
import { applyTemplateBatch, type TemplateAdded, type WriteGuardPolicy } from '@deepcrm/schema-engine'
import {
  ErrorCode, ServiceError, type DelegatedPrincipal, type Principal, type SubjectPrincipal,
} from '@deepcrm/schemas'
import type { AppDeps } from '../deps.js'
import { seedDefaultPolicies } from './policy.js'
import { enforceTokenVersion, TokenVersionRegressionError } from './principals.js'

const CACHE_TTL_MS = 60_000
const CACHE_LIMIT = 1_000
const LAST_SEEN_REFRESH_WINDOW_MS = 15_000
const LIVENESS_CACHE_LIMIT = 4_096
const PROVISIONING_ACTOR_ID = 'provisioning'
const TENANT_REPARENT_JOB = 'tenant.reparent'

type CachedTenantIds = {
  organizationId: string
  teamId: string
  expiresAt: number
}

export type TenantResolution = {
  organizationId: string
  teamId: string
  schemaVersion: number
  policyVersion: number
  policyRevision?: string
  activeWebhookCount?: number
  writeGuard?: WriteGuardPolicy
}

const tenantCache = new Map<string, CachedTenantIds>()
const lastSeenRecordedAtByDb = new WeakMap<Db, Map<string, number>>()
const webhookResumeBucketByDb = new WeakMap<Db, Map<string, number>>()

function getBoundedDbMap(store: WeakMap<Db, Map<string, number>>, db: Db): Map<string, number> {
  let map = store.get(db)
  if (map === undefined) {
    map = new Map()
    store.set(db, map)
  }
  return map
}

function setBoundedEntry(map: Map<string, number>, key: string, value: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > LIVENESS_CACHE_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export function markPrincipalSeenLocally(
  db: Db,
  teamId: string,
  uoaUserId: string,
  nowMs: number,
): void {
  setBoundedEntry(getBoundedDbMap(lastSeenRecordedAtByDb, db), `${teamId}:${uoaUserId}`, nowMs)
}

function cacheKey(principal: Principal): string {
  return `${principal.uoaOrgId}:${principal.uoaTeamId}`
}

function totalAdded(added: TemplateAdded): number {
  return added.objectTypes + added.attributes + added.relationTypes + added.pipelines + added.matchingRules
}

function enforceOrgAllowlist(deps: AppDeps, principal: Principal): void {
  if (deps.orgAllowlist === null || deps.orgAllowlist.has(principal.uoaOrgId)) return
  throw new ServiceError(
    ErrorCode.POLICY_DENIED,
    'Organisation is not allowed to provision a tenant',
  )
}

function cacheTenant(key: string, ids: Omit<CachedTenantIds, 'expiresAt'>): void {
  tenantCache.delete(key)
  tenantCache.set(key, { ...ids, expiresAt: Date.now() + CACHE_TTL_MS })
  if (tenantCache.size > CACHE_LIMIT) {
    const oldestKey = tenantCache.keys().next().value
    if (oldestKey !== undefined) tenantCache.delete(oldestKey)
  }
}

const TEAM_RESOLUTION_SELECT = {
  id: true,
  organizationId: true,
  schemaVersion: true,
  policyVersion: true,
  rejectedOrigins: true,
  requireOrigin: true,
  teamVisibilityOnlyApps: true,
} as const

function toTenantResolution(team: {
  id: string
  organizationId: string
  schemaVersion: number
  policyVersion: number
  rejectedOrigins: string[]
  requireOrigin: boolean
  teamVisibilityOnlyApps: string[]
}): TenantResolution {
  return {
    organizationId: team.organizationId,
    teamId: team.id,
    schemaVersion: team.schemaVersion,
    policyVersion: team.policyVersion,
    writeGuard: {
      rejectedOrigins: team.rejectedOrigins,
      requireOrigin: team.requireOrigin,
      teamVisibilityOnlyApps: team.teamVisibilityOnlyApps,
    },
  }
}

async function readCurrentVersions(
  deps: AppDeps,
  cached: CachedTenantIds,
): Promise<TenantResolution | null> {
  const team = await deps.db.team.findFirst({
    where: { id: cached.teamId, organizationId: cached.organizationId },
    select: TEAM_RESOLUTION_SELECT,
  })
  return team === null ? null : toTenantResolution(team)
}

/**
 * A subject-attested call reaches only a tenant that already exists, by the
 * UOA organisation and team ids its app attests; it never provisions. A team
 * that is absent, or paired with another organisation, is `TENANT_NOT_FOUND`.
 */
async function resolveExistingTenant(
  deps: AppDeps,
  principal: SubjectPrincipal,
): Promise<TenantResolution> {
  const team = await deps.db.team.findUnique({
    where: { externalTeamId: principal.uoaTeamId },
    select: {
      ...TEAM_RESOLUTION_SELECT,
      organization: { select: { externalOrgId: true } },
    },
  })
  if (team === null || team.organization.externalOrgId !== principal.uoaOrgId) {
    throw new ServiceError(ErrorCode.TENANT_NOT_FOUND, 'No CRM workspace exists for this team')
  }
  cacheTenant(cacheKey(principal), { organizationId: team.organizationId, teamId: team.id })
  return toTenantResolution(team)
}

export async function resolveTenant(
  deps: AppDeps,
  principal: Principal,
  requestId: string,
): Promise<TenantResolution> {
  enforceOrgAllowlist(deps, principal)
  const key = cacheKey(principal)
  const cached = tenantCache.get(key)
  if (cached !== undefined && cached.expiresAt > Date.now()) {
    tenantCache.delete(key)
    tenantCache.set(key, cached)
    const current = await readCurrentVersions(deps, cached)
    if (current !== null) return current
  }
  tenantCache.delete(key)
  if (principal.kind === 'subject') return resolveExistingTenant(deps, principal)
  return provisionTenant(deps, principal, requestId, key)
}

async function writePrincipalLastSeen(
  db: Db,
  teamId: string,
  uoaUserId: string,
  now: Date,
): Promise<void> {
  await db.$executeRaw`
    INSERT INTO principal_last_seen (team_id, uoa_user_id, last_seen_at)
    VALUES (${teamId}::uuid, ${uoaUserId}, ${now})
    ON CONFLICT (team_id, uoa_user_id) DO UPDATE
      SET last_seen_at = EXCLUDED.last_seen_at
      WHERE principal_last_seen.last_seen_at < EXCLUDED.last_seen_at
  `
  markPrincipalSeenLocally(db, teamId, uoaUserId, now.getTime())
}

async function enqueueWebhookResumeIfSubscribed(
  db: Db,
  organizationId: string,
  teamId: string,
  uoaUserId: string,
  bucket: number,
): Promise<void> {
  const idempotencyKey = `deliver-resume:${teamId}:${uoaUserId}:${bucket}`
  const visibleAt = new Date(0)
  await db.$executeRaw`
    INSERT INTO queue_jobs (
      id, organization_id, team_id, type, priority, payload,
      idempotency_key, max_attempts, visible_at, created_at, updated_at
    )
    SELECT
      gen_random_uuid(),
      ${organizationId}::uuid,
      ${teamId}::uuid,
      'change.deliver',
      100,
      jsonb_build_object('organizationId', ${organizationId}::text, 'teamId', ${teamId}::text),
      ${idempotencyKey},
      6,
      ${visibleAt},
      CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP
    WHERE EXISTS (
      SELECT 1 FROM webhooks w
      WHERE w.organization_id = ${organizationId}::uuid
        AND w.team_id = ${teamId}::uuid
        AND w.active = true
        AND w.subscribing_uoa_user_id = ${uoaUserId}
    )
    ON CONFLICT (idempotency_key) DO NOTHING
  `
  setBoundedEntry(getBoundedDbMap(webhookResumeBucketByDb, db), `${teamId}:${uoaUserId}`, bucket)
}

/**
 * Hot-path tenant resolution for a cached delegated principal: runs a pure
 * read-only 1-row PK lookup on `teams` (plus PK `LEFT JOIN principal_token_versions`
 * when `tokenVersion !== null`) on steady-state traffic — 0 WAL, 0 XID, 0 write
 * CTEs. Writes `principal_last_seen` at most once per 15s window per principal,
 * upserts `principal_token_versions` only when a higher version arrives, and
 * probes `webhooks` only when `teams.active_webhook_count > 0` once per 30s bucket.
 */
export async function resolveCachedDelegatedAndRecordSeen(
  deps: AppDeps,
  principal: DelegatedPrincipal,
  now: Date,
): Promise<TenantResolution | null> {
  const key = cacheKey(principal)
  const cached = tenantCache.get(key)
  if (cached === undefined || cached.expiresAt <= Date.now()) return null
  enforceOrgAllowlist(deps, principal)
  tenantCache.delete(key)
  tenantCache.set(key, cached)

  const nowMs = now.getTime()
  const livenessKey = `${cached.teamId}:${principal.uoaUserId}`
  const lastSeenMap = getBoundedDbMap(lastSeenRecordedAtByDb, deps.db)
  const lastRecordedMs = lastSeenMap.get(livenessKey)
  const needLastSeenWrite = lastRecordedMs === undefined
    || nowMs < lastRecordedMs
    || nowMs - lastRecordedMs >= LAST_SEEN_REFRESH_WINDOW_MS

  let row: {
    teamId: string
    organizationId: string
    schemaVersion: number
    policyVersion: number
    policyRevision: string
    activeWebhookCount: number
    rejectedOrigins: string[]
    requireOrigin: boolean
    teamVisibilityOnlyApps: string[]
    storedTokenVersion?: bigint | null
  } | undefined

  if (principal.tokenVersion !== null) {
    const rows = await deps.db.$queryRaw<Array<{
      teamId: string
      organizationId: string
      schemaVersion: number
      policyVersion: number
      policyRevision: string
      activeWebhookCount: number
      rejectedOrigins: string[]
      requireOrigin: boolean
      teamVisibilityOnlyApps: string[]
      storedTokenVersion: bigint | null
    }>>`
      SELECT
        t.id AS "teamId",
        t.organization_id AS "organizationId",
        t.schema_version AS "schemaVersion",
        t.policy_version AS "policyVersion",
        t.policy_revision::text AS "policyRevision",
        t.active_webhook_count AS "activeWebhookCount",
        t.rejected_origins AS "rejectedOrigins",
        t.require_origin AS "requireOrigin",
        t.team_visibility_only_apps AS "teamVisibilityOnlyApps",
        ptv.token_version AS "storedTokenVersion"
      FROM teams t
      LEFT JOIN principal_token_versions ptv ON ptv.uoa_user_id = ${principal.uoaUserId}
      WHERE t.id = ${cached.teamId}::uuid AND t.organization_id = ${cached.organizationId}::uuid
    `
    row = rows[0]
    if (row === undefined) {
      tenantCache.delete(key)
      return null
    }
    if (row.storedTokenVersion !== null) {
      const stored = Number(row.storedTokenVersion)
      if (stored > principal.tokenVersion) throw new TokenVersionRegressionError()
      if (stored < principal.tokenVersion) await enforceTokenVersion(deps.db, principal)
    } else {
      await enforceTokenVersion(deps.db, principal)
    }
  } else {
    const rows = await deps.db.$queryRaw<Array<{
      teamId: string
      organizationId: string
      schemaVersion: number
      policyVersion: number
      policyRevision: string
      activeWebhookCount: number
      rejectedOrigins: string[]
      requireOrigin: boolean
      teamVisibilityOnlyApps: string[]
    }>>`
      SELECT
        id AS "teamId",
        organization_id AS "organizationId",
        schema_version AS "schemaVersion",
        policy_version AS "policyVersion",
        policy_revision::text AS "policyRevision",
        active_webhook_count AS "activeWebhookCount",
        rejected_origins AS "rejectedOrigins",
        require_origin AS "requireOrigin",
        team_visibility_only_apps AS "teamVisibilityOnlyApps"
      FROM teams
      WHERE id = ${cached.teamId}::uuid AND organization_id = ${cached.organizationId}::uuid
    `
    row = rows[0]
    if (row === undefined) {
      tenantCache.delete(key)
      return null
    }
  }

  const bucket = Math.floor(nowMs / 30_000)
  const needResume = row.activeWebhookCount > 0
    && getBoundedDbMap(webhookResumeBucketByDb, deps.db).get(livenessKey) !== bucket

  if (needLastSeenWrite && needResume) {
    await Promise.all([
      writePrincipalLastSeen(deps.db, row.teamId, principal.uoaUserId, now),
      enqueueWebhookResumeIfSubscribed(deps.db, row.organizationId, row.teamId, principal.uoaUserId, bucket),
    ])
  } else if (needLastSeenWrite) {
    await writePrincipalLastSeen(deps.db, row.teamId, principal.uoaUserId, now)
  } else if (needResume) {
    await enqueueWebhookResumeIfSubscribed(deps.db, row.organizationId, row.teamId, principal.uoaUserId, bucket)
  }

  return {
    teamId: row.teamId,
    organizationId: row.organizationId,
    schemaVersion: row.schemaVersion,
    policyVersion: row.policyVersion,
    policyRevision: row.policyRevision,
    activeWebhookCount: row.activeWebhookCount,
    writeGuard: {
      rejectedOrigins: row.rejectedOrigins,
      requireOrigin: row.requireOrigin,
      teamVisibilityOnlyApps: row.teamVisibilityOnlyApps,
    },
  }
}

async function provisionTenant(
  deps: AppDeps,
  principal: DelegatedPrincipal,
  requestId: string,
  key: string,
): Promise<TenantResolution> {
  const resolved = await deps.db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(3, hashtext(${principal.uoaTeamId}))`

    const organization = await tx.organization.upsert({
      where: { externalOrgId: principal.uoaOrgId },
      create: {
        externalOrgId: principal.uoaOrgId,
        name: `Organisation ${principal.uoaOrgId.slice(0, 8)}`,
      },
      update: {},
      select: { id: true },
    })
    const existingTeam = await tx.team.findUnique({
      where: { externalTeamId: principal.uoaTeamId },
      select: TEAM_RESOLUTION_SELECT,
    })
    if (existingTeam !== null) {
      if (existingTeam.organizationId !== organization.id) {
        await enqueue(tx, {
          organizationId: existingTeam.organizationId,
          teamId: existingTeam.id,
          type: TENANT_REPARENT_JOB,
          priority: 100,
          maxAttempts: 10,
          idempotencyKey: `tenant-reparent:${principal.uoaTeamId}:${organization.id}`,
          payload: {
            teamId: existingTeam.id,
            sourceOrganizationId: existingTeam.organizationId,
            targetOrganizationId: organization.id,
            externalOrgId: principal.uoaOrgId,
            externalTeamId: principal.uoaTeamId,
            requestId,
            uoaUserId: principal.uoaUserId,
          },
        })
        return { status: 'reparenting' as const }
      }
      return { status: 'resolved' as const, team: existingTeam }
    }
    const created = await tx.team.create({
      data: {
        organizationId: organization.id,
        externalTeamId: principal.uoaTeamId,
        name: `Team ${principal.uoaTeamId.slice(0, 8)}`,
      },
      select: { id: true, organizationId: true, schemaVersion: true, policyVersion: true },
    })
    const tenant: TenantRef = {
      organizationId: created.organizationId,
      teamId: created.id,
    }
    const actor: {
      type: 'system'
      id: string
      onBehalfOf: string
      requestId: string
    } = {
      type: 'system',
      id: PROVISIONING_ACTOR_ID,
      onBehalfOf: principal.uoaUserId,
      requestId,
    }
    const policy = await seedDefaultPolicies(tx, tenant)
    const template = await applyTemplateBatch(tx, tenant, actor, 'system')
    const versioned = await tx.team.update({
      where: { id: created.id, organizationId: created.organizationId },
      data: {
        policyVersion: { increment: policy.seeded ? 1 : 0 },
        schemaVersion: { increment: totalAdded(template.added) === 0 ? 0 : 1 },
      },
      select: TEAM_RESOLUTION_SELECT,
    })
    await writeAudit(tx, {
      organizationId: tenant.organizationId,
      teamId: tenant.teamId,
      actorType: 'system',
      actorId: PROVISIONING_ACTOR_ID,
      onBehalfOf: principal.uoaUserId,
      action: 'tenant.provisioned',
      resourceType: 'team',
      resourceId: tenant.teamId,
      outcome: 'success',
      reason: null,
      metadata: null,
      requestId,
      ipAddress: null,
      userAgent: null,
    })
    return { status: 'resolved' as const, team: versioned }
  })

  if (resolved.status === 'reparenting') {
    throw new ServiceError(
      ErrorCode.TENANT_REPARENTING,
      'The UOA team is being reconciled to its current organisation',
    )
  }
  const team = resolved.team
  cacheTenant(key, { organizationId: team.organizationId, teamId: team.id })
  return toTenantResolution(team)
}
