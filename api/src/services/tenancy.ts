import { writeAudit, type TenantRef } from '@deepcrm/db'
import { enqueue } from '@deepcrm/queue'
import { applyTemplateBatch, type TemplateAdded, type WriteGuardPolicy } from '@deepcrm/schema-engine'
import {
  ErrorCode, ServiceError, type DelegatedPrincipal, type Principal, type SubjectPrincipal,
} from '@deepcrm/schemas'
import type { AppDeps } from '../deps.js'
import { seedDefaultPolicies } from './policy.js'
import { TokenVersionRegressionError } from './principals.js'

const CACHE_TTL_MS = 60_000
const CACHE_LIMIT = 1_000
const LAST_SEEN_REFRESH_WINDOW_MS = 15_000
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
  writeGuard?: WriteGuardPolicy
}

const tenantCache = new Map<string, CachedTenantIds>()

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

/**
 * Hot-path tenant resolution for a cached delegated principal: verifies the
 * team still exists, reads live schema/policy versions, updates liveness, and
 * resumes active webhook delivery in a single SQL statement. Returns null on
 * cache miss so the caller can run the first-contact / provisioning path.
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
  const bucket = Math.floor(now.getTime() / 30_000)
  const idempotencyKey = `deliver-resume:${cached.teamId}:${principal.uoaUserId}:${bucket}`
  const visibleAt = new Date(0)
  const recentThreshold = new Date(now.getTime() - LAST_SEEN_REFRESH_WINDOW_MS)
  if (principal.tokenVersion !== null) {
    const rows = await deps.db.$queryRaw<Array<{
      tvOk: boolean
      teamId: string | null
      organizationId: string | null
      schemaVersion: number | null
      policyVersion: number | null
      rejectedOrigins: string[] | null
      requireOrigin: boolean | null
      teamVisibilityOnlyApps: string[] | null
    }>>`
      WITH existing_tv AS (
        SELECT token_version
        FROM principal_token_versions
        WHERE uoa_user_id = ${principal.uoaUserId}
      ),
      tv_upsert AS (
        INSERT INTO principal_token_versions (uoa_user_id, token_version)
        SELECT ${principal.uoaUserId}, ${principal.tokenVersion}
        WHERE NOT EXISTS (
          SELECT 1 FROM existing_tv WHERE token_version >= ${principal.tokenVersion}
        )
        ON CONFLICT (uoa_user_id) DO UPDATE
          SET token_version = EXCLUDED.token_version, updated_at = now()
          WHERE principal_token_versions.token_version <= EXCLUDED.token_version
        RETURNING token_version
      ),
      tv_ok AS (
        SELECT (
          EXISTS (SELECT 1 FROM existing_tv WHERE token_version = ${principal.tokenVersion})
          OR EXISTS (SELECT 1 FROM tv_upsert)
        ) AS ok
      ),
      team_row AS (
        SELECT t.id, t.organization_id, t.schema_version, t.policy_version,
               t.rejected_origins, t.require_origin, t.team_visibility_only_apps
        FROM teams t, tv_ok
        WHERE tv_ok.ok AND t.id = ${cached.teamId}::uuid AND t.organization_id = ${cached.organizationId}::uuid
      ),
      seen AS (
        INSERT INTO principal_last_seen (team_id, uoa_user_id, last_seen_at)
        SELECT t.id, ${principal.uoaUserId}, ${now}
        FROM team_row t
        WHERE NOT EXISTS (
          SELECT 1 FROM principal_last_seen s
          WHERE s.team_id = t.id
            AND s.uoa_user_id = ${principal.uoaUserId}
            AND s.last_seen_at >= ${recentThreshold}
        )
        ON CONFLICT (team_id, uoa_user_id) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE principal_last_seen.last_seen_at < EXCLUDED.last_seen_at
        RETURNING team_id
      ),
      enqueued AS (
        INSERT INTO queue_jobs (
          id, organization_id, team_id, type, priority, payload,
          idempotency_key, max_attempts, visible_at, created_at, updated_at
        )
        SELECT
          gen_random_uuid(),
          t.organization_id,
          t.id,
          'change.deliver',
          100,
          jsonb_build_object('organizationId', t.organization_id::text, 'teamId', t.id::text),
          ${idempotencyKey},
          6,
          ${visibleAt},
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        FROM team_row t
        WHERE EXISTS (
          SELECT 1 FROM webhooks w
          WHERE w.organization_id = t.organization_id
            AND w.team_id = t.id
            AND w.active = true
            AND w.subscribing_uoa_user_id = ${principal.uoaUserId}
        )
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id
      )
      SELECT
        tv_ok.ok AS "tvOk",
        t.id AS "teamId",
        t.organization_id AS "organizationId",
        t.schema_version AS "schemaVersion",
        t.policy_version AS "policyVersion",
        t.rejected_origins AS "rejectedOrigins",
        t.require_origin AS "requireOrigin",
        t.team_visibility_only_apps AS "teamVisibilityOnlyApps"
      FROM tv_ok
      LEFT JOIN team_row t ON true
    `
    const row = rows[0]
    if (row === undefined || !row.tvOk) throw new TokenVersionRegressionError()
    if (
      row.teamId !== null && row.organizationId !== null
      && row.schemaVersion !== null && row.policyVersion !== null
    ) {
      return {
        teamId: row.teamId,
        organizationId: row.organizationId,
        schemaVersion: row.schemaVersion,
        policyVersion: row.policyVersion,
        ...(row.rejectedOrigins !== null && row.requireOrigin !== null && row.teamVisibilityOnlyApps !== null
          ? {
            writeGuard: {
              rejectedOrigins: row.rejectedOrigins,
              requireOrigin: row.requireOrigin,
              teamVisibilityOnlyApps: row.teamVisibilityOnlyApps,
            },
          }
          : {}),
      }
    }
    tenantCache.delete(key)
    return null
  }
  const rows = await deps.db.$queryRaw<Array<{
    teamId: string
    organizationId: string
    schemaVersion: number
    policyVersion: number
    rejectedOrigins: string[]
    requireOrigin: boolean
    teamVisibilityOnlyApps: string[]
  }>>`
    WITH team_row AS (
      SELECT id, organization_id, schema_version, policy_version,
             rejected_origins, require_origin, team_visibility_only_apps
      FROM teams
      WHERE id = ${cached.teamId}::uuid AND organization_id = ${cached.organizationId}::uuid
    ),
    seen AS (
      INSERT INTO principal_last_seen (team_id, uoa_user_id, last_seen_at)
      SELECT t.id, ${principal.uoaUserId}, ${now}
      FROM team_row t
      WHERE NOT EXISTS (
        SELECT 1 FROM principal_last_seen s
        WHERE s.team_id = t.id
          AND s.uoa_user_id = ${principal.uoaUserId}
          AND s.last_seen_at >= ${recentThreshold}
      )
      ON CONFLICT (team_id, uoa_user_id) DO UPDATE
        SET last_seen_at = EXCLUDED.last_seen_at
        WHERE principal_last_seen.last_seen_at < EXCLUDED.last_seen_at
      RETURNING team_id
    ),
    enqueued AS (
      INSERT INTO queue_jobs (
        id, organization_id, team_id, type, priority, payload,
        idempotency_key, max_attempts, visible_at, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        t.organization_id,
        t.id,
        'change.deliver',
        100,
        jsonb_build_object('organizationId', t.organization_id::text, 'teamId', t.id::text),
        ${idempotencyKey},
        6,
        ${visibleAt},
        CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP
      FROM team_row t
      WHERE EXISTS (
        SELECT 1 FROM webhooks w
        WHERE w.organization_id = t.organization_id
          AND w.team_id = t.id
          AND w.active = true
          AND w.subscribing_uoa_user_id = ${principal.uoaUserId}
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING id
    )
    SELECT
      id AS "teamId",
      organization_id AS "organizationId",
      schema_version AS "schemaVersion",
      policy_version AS "policyVersion",
      rejected_origins AS "rejectedOrigins",
      require_origin AS "requireOrigin",
      team_visibility_only_apps AS "teamVisibilityOnlyApps"
    FROM team_row
  `
  const current = rows[0]
  if (current !== undefined) {
    return {
      teamId: current.teamId,
      organizationId: current.organizationId,
      schemaVersion: current.schemaVersion,
      policyVersion: current.policyVersion,
      writeGuard: {
        rejectedOrigins: current.rejectedOrigins,
        requireOrigin: current.requireOrigin,
        teamVisibilityOnlyApps: current.teamVisibilityOnlyApps,
      },
    }
  }
  tenantCache.delete(key)
  return null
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
