import { createDb, dropTenant, seedTenant, writeAudit } from '@deepcrm/db'
import {
  applyTemplate,
  createProjectionLinkWriter,
  defineAttribute,
  defineObjectType,
  defineRelationType,
  FakeEmbedder,
  updateAttribute,
} from '@deepcrm/schema-engine'
import { ErrorCode, parseSecretBox, type ActorContext } from '@deepcrm/schemas'
import { afterAll, describe, expect, it } from 'vitest'

import type { AppDeps } from '../../src/deps.js'
import { setConsent } from '../../src/services/consent.js'
import { buildActorContextFromResolution } from '../../src/services/context.js'
import { createHistoryCursorCodec } from '../../src/services/history-cursor.js'
import { changesSince } from '../../src/services/io.js'
import { linkRecords, unlinkRecords } from '../../src/services/links.js'
import { addListEntries, createList, saveView } from '../../src/services/lists.js'
import { seedDefaultPolicies } from '../../src/services/policy.js'
import { createQueryCursorCodec } from '../../src/services/query-cursor.js'
import { getManyRecords } from '../../src/services/record-collection.js'
import { createRecord } from '../../src/services/records.js'
import { testFileAccess } from '../file-access-fixture.js'

const databaseUrl = process.env.DATABASE_URL
if (databaseUrl === undefined) throw new Error('DATABASE_URL is required')

const db = createDb(databaseUrl)
const orgs: string[] = []
const now = new Date('2026-10-20T12:00:00.000Z')
const keyring = Buffer.from(JSON.stringify({
  active: 'perf-reg-v1', keys: { 'perf-reg-v1': Buffer.alloc(32, 7).toString('base64') },
}), 'utf8').toString('base64')
const secretBox = parseSecretBox(keyring)
const deps: AppDeps = {
  db,
  clock: () => now,
  ids: () => crypto.randomUUID(),
  version: '0.0.0',
  maxBulkRows: 10_000,
  maxExportRows: 100_000,
  embedder: new FakeEmbedder('perf-reg'),
  orgAllowlist: null,
  linkWriter: createProjectionLinkWriter(),
  historyCursor: createHistoryCursorCodec(secretBox),
  queryCursor: createQueryCursorCodec(secretBox),
  secretBox,
  fileAccess: testFileAccess,
  writeAudit,
}

async function createTenantFixture() {
  const seeded = await seedTenant(db)
  const tenant = { organizationId: seeded.organizationId, teamId: seeded.teamId }
  orgs.push(tenant.organizationId)
  await db.$transaction(async (tx) => {
    await seedDefaultPolicies(tx, tenant)
    await defineObjectType(tx, tenant, {
      type: 'system', id: 'perf_reg', onBehalfOf: null, requestId: crypto.randomUUID(),
    }, {
      slug: 'note', singularName: 'Note', pluralName: 'Notes', description: 'Note',
    })
  })
  return tenant
}

function makeCtx(
  tenant: { organizationId: string; teamId: string },
  schemaVersion: number,
  policyRevision = '0',
): ActorContext {
  return buildActorContextFromResolution(
    { ...tenant, schemaVersion, policyVersion: 1, policyRevision },
    {
      kind: 'delegated', app: 'test', actChain: [], agentId: null,
      uoaUserId: 'uoa_admin', uoaOrgId: 'org_test', uoaTeamId: 'team_test',
      role: 'admin', sourceDomain: 'direct', product: 'direct',
      tokenVersion: null, provenance: null,
    },
    crypto.randomUUID(),
    now,
  )
}

function withConnectionLimitOne(url: string): string {
  const withoutLimit = url.replace(/([?&])connection_limit=[^&#]*&?/gu, '$1').replace(/[?&]$/u, '')
  const sep = withoutLimit.includes('?') ? '&' : '?'
  return `${withoutLimit}${sep}connection_limit=1`
}

function textAttribute(
  objectType: string,
  slug: string,
  sensitivity: 'public' | 'internal' | 'confidential' | 'restricted' = 'internal',
) {
  return {
    objectType,
    slug,
    name: slug,
    description: slug,
    type: 'text' as const,
    config: { maxLength: 200 },
    is_multi: false,
    is_required: false,
    is_unique: false,
    is_indexed: false,
    sensitivity,
  }
}

afterAll(async () => {
  await db.auditLog.deleteMany({ where: { organizationId: { in: orgs } } })
  for (const id of orgs) await dropTenant(db, id)
  await db.$disconnect()
})

describe('performance review regressions', () => {
  it('enqueues webhook delivery even when a webhook activates after request context resolution', async () => {
    const tenant = await createTenantFixture()
    const staleCtx = makeCtx(tenant, 1)

    await db.webhook.create({
      data: {
        ...tenant,
        url: 'https://hooks.example.test/late',
        events: ['record.create'],
        secretCiphertext: 'secret-ciphertext',
        subscribingUoaUserId: 'uoa_admin',
        active: true,
      },
    })

    await createRecord(deps, staleCtx, { objectType: 'note', data: {} })
    const deliverJobs = await db.queueJob.count({
      where: { ...tenant, type: 'change.deliver' },
    })
    expect(deliverJobs).toBeGreaterThan(0)
  })

  it('refreshes schema_version in feed() so changes for newly created object types are never skipped', async () => {
    const tenant = await createTenantFixture()
    const staleCtx = makeCtx(tenant, 1)
    const initial = await changesSince(deps, staleCtx, {})

    await db.$transaction((tx) => defineObjectType(tx, tenant, {
      type: 'system', id: 'perf_reg', onBehalfOf: null, requestId: crypto.randomUUID(),
    }, {
      slug: 'late_object', singularName: 'Late Object', pluralName: 'Late Objects', description: 'Late',
    }))
    const freshCtx = makeCtx(tenant, 2)
    const created = await createRecord(deps, freshCtx, { objectType: 'late_object', data: {} })

    const page = await changesSince(deps, staleCtx, { cursor: initial.next_cursor })
    expect(page.changes.some((item) => item.record?.id === created.record.id)).toBe(true)
  })

  it('keeps audit chain linear under concurrent writers', async () => {
    const tenant = await createTenantFixture()
    const beforeCount = await db.auditLog.count({ where: { organizationId: tenant.organizationId } })
    await Promise.all(Array.from({ length: 10 }, (_, idx) => db.$transaction((tx) => writeAudit(tx, {
      ...tenant,
      actorType: 'system',
      actorId: 'concurrency_test',
      onBehalfOf: null,
      action: `concurrent_${idx}`,
      resourceType: 'record',
      resourceId: null,
      outcome: 'success',
      reason: null,
      metadata: null,
      requestId: crypto.randomUUID(),
      ipAddress: null,
      userAgent: null,
    }))))
    const rows = await db.auditLog.findMany({
      where: { organizationId: tenant.organizationId },
      select: { entryHash: true, prevHash: true },
    })
    const prevCounts = new Map<string | null, number>()
    for (const row of rows) {
      prevCounts.set(row.prevHash, (prevCounts.get(row.prevHash) ?? 0) + 1)
    }
    expect(rows.length).toBe(beforeCount + 10)
    expect([...prevCounts.values()].every((count) => count === 1)).toBe(true)
  })

  it('writes a single occurred_at across all change rows in one atomic mutation', async () => {
    const tenant = await createTenantFixture()
    const actor = { type: 'system' as const, id: 'perf_reg', onBehalfOf: null, requestId: crypto.randomUUID() }
    await db.$transaction(async (tx) => {
      await defineAttribute(tx, tenant, actor, textAttribute('note', 'title'))
      await defineAttribute(tx, tenant, actor, textAttribute('note', 'body'))
    })
    const team = await db.team.findUniqueOrThrow({ where: { id: tenant.teamId }, select: { schemaVersion: true } })
    const created = await createRecord(deps, makeCtx(tenant, team.schemaVersion), {
      objectType: 'note', data: { title: 'Hello', body: 'World' },
    })
    const changes = await db.recordChange.findMany({
      where: { ...tenant, recordId: created.record.id },
      select: { occurredAt: true },
    })
    expect(changes.length).toBe(3)
    const uniqueTimestamps = new Set(changes.map((row) => row.occurredAt.toISOString()))
    expect(uniqueTimestamps.size).toBe(1)
  })

  it('applies inline links sequentially on many_to_one relations and unlinks exact linkId only', async () => {
    const tenant = await createTenantFixture()
    const actor = { type: 'system' as const, id: 'perf_reg', onBehalfOf: null, requestId: crypto.randomUUID() }
    await db.$transaction((tx) => defineRelationType(tx, tenant, actor, {
      slug: 'primary_parent',
      forwardName: 'Primary Parent',
      inverseName: 'Primary Children',
      fromObjectType: 'note',
      toObjectType: 'note',
      cardinality: 'many_to_one',
    }))
    const team = await db.team.findUniqueOrThrow({ where: { id: tenant.teamId }, select: { schemaVersion: true } })
    const ctx = makeCtx(tenant, team.schemaVersion)
    const targetA = await createRecord(deps, ctx, { objectType: 'note', data: {} })
    const targetB = await createRecord(deps, ctx, { objectType: 'note', data: {} })
    const child = await createRecord(deps, ctx, {
      objectType: 'note',
      data: {},
      links: [
        { relationType: 'primary_parent', toRecordId: targetA.record.id },
        { relationType: 'primary_parent', toRecordId: targetB.record.id },
      ],
    })
    const activeLinks = await db.recordLink.findMany({
      where: { ...tenant, fromRecordId: child.record.id, activeUntil: null },
      select: { id: true, toRecordId: true },
    })
    expect(activeLinks).toHaveLength(1)
    expect(activeLinks[0]?.toRecordId).toBe(targetB.record.id)

    const endedLinks = await db.recordLink.findMany({
      where: { ...tenant, fromRecordId: child.record.id, activeUntil: { not: null } },
      select: { id: true },
    })
    expect(endedLinks).toHaveLength(1)

    const firstLink = activeLinks[0]
    if (firstLink === undefined) throw new Error('Expected active link')
    await unlinkRecords(deps, ctx, { linkId: firstLink.id, idempotencyKey: 'unlink-replay-1' })
    const replayed = await unlinkRecords(deps, ctx, { linkId: firstLink.id, idempotencyKey: 'unlink-replay-1' })
    expect(replayed.ended_links).toEqual([firstLink.id])

    const replacement = await linkRecords(deps, ctx, {
      relationType: 'primary_parent',
      fromRecordId: child.record.id,
      toRecordId: targetB.record.id,
    })
    await expect(unlinkRecords(deps, ctx, { linkId: firstLink.id })).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
    })
    const stillActive = await db.recordLink.findFirst({
      where: { ...tenant, id: replacement.link.id, activeUntil: null },
      select: { id: true },
    })
    expect(stillActive?.id).toBe(replacement.link.id)
  })

  it('validates object_types on initial changesSince and canonicalizes uppercase UUIDs', async () => {
    const tenant = await createTenantFixture()
    const team = await db.team.findUniqueOrThrow({ where: { id: tenant.teamId }, select: { schemaVersion: true } })
    const ctx = makeCtx(tenant, team.schemaVersion)
    await expect(changesSince(deps, ctx, { objectTypes: ['does_not_exist'] })).rejects.toMatchObject({
      code: ErrorCode.UNKNOWN_OBJECT_TYPE,
    })
    const created = await createRecord(deps, ctx, { objectType: 'note', data: {} })
    const upperId = created.record.id.toUpperCase()
    const fetched = await getManyRecords(deps, ctx, [upperId])
    expect(fetched.missing).toEqual([])
    expect(fetched.records.map((record) => record.id)).toEqual([created.record.id])

    await createList(deps, ctx, { slug: 'case_list', name: 'Case List', objectType: 'note' })
    await expect(addListEntries(deps, ctx, {
      list: 'case_list',
      entries: [{ recordId: created.record.id }, { recordId: upperId }],
    })).rejects.toMatchObject({ code: ErrorCode.VALIDATION_FAILED })
  })

  it('retries createRecord on schema drift and enforces newly restricted attribute policy', async () => {
    const tenant = await createTenantFixture()
    const actor = { type: 'system' as const, id: 'perf_reg', onBehalfOf: null, requestId: crypto.randomUUID() }
    await db.$transaction((tx) => defineAttribute(tx, tenant, actor, textAttribute('note', 'secret_note', 'public')))
    const [before] = await db.$queryRaw<Array<{ schemaVersion: number; policyRevision: string }>>`
      SELECT schema_version AS "schemaVersion", policy_revision::text AS "policyRevision"
      FROM teams WHERE id = ${tenant.teamId}::uuid AND organization_id = ${tenant.organizationId}::uuid
    `
    if (!before) throw new Error('Missing fixture team')
    const staleCtx = makeCtx(tenant, before.schemaVersion, before.policyRevision)

    await db.$transaction(async (tx) => {
      await updateAttribute(tx, tenant, actor, 'note', 'secret_note', { sensitivity: 'restricted' })
      await tx.policyRule.create({
        data: {
          ...tenant,
          createdById: actor.id, scope: 'team',
          scopeId: tenant.teamId,
          resourceType: 'attribute',
          action: 'edit',
          effect: 'deny',
          priority: 100,
          requiresApproval: false,
          conditions: { sensitivity: 'restricted' },
          bindings: { create: [{ actorType: 'role', actorId: 'admin' }] },
        },
      })
    })

    await expect(createRecord(deps, staleCtx, {
      objectType: 'note', data: { secret_note: 'classified' },
    })).rejects.toMatchObject({ code: ErrorCode.POLICY_DENIED })
    expect(await db.record.count({ where: tenant })).toBe(0)
  })

  it('enforces live policy revocation on lists/views and runs setConsent without pool self-deadlock', async () => {
    const seeded = await seedTenant(db)
    const tenant = { organizationId: seeded.organizationId, teamId: seeded.teamId }
    orgs.push(tenant.organizationId)
    const actor = { type: 'system' as const, id: 'perf_reg', onBehalfOf: null, requestId: crypto.randomUUID() }
    await db.$transaction(async (tx) => {
      await seedDefaultPolicies(tx, tenant)
      await applyTemplate(tx, tenant, actor, 'standard_crm')
    }, { timeout: 60_000 })
    const [before] = await db.$queryRaw<Array<{ schemaVersion: number; policyRevision: string }>>`
      SELECT schema_version AS "schemaVersion", policy_revision::text AS "policyRevision"
      FROM teams WHERE id = ${tenant.teamId}::uuid AND organization_id = ${tenant.organizationId}::uuid
    `
    if (!before) throw new Error('Missing fixture team')
    const staleCtx = makeCtx(tenant, before.schemaVersion, before.policyRevision)

    await db.policyRule.create({
      data: {
        ...tenant,
        createdById: actor.id, scope: 'team',
        scopeId: tenant.teamId,
        resourceType: 'list',
        action: 'create',
        effect: 'deny',
        priority: 100,
        requiresApproval: false,
        bindings: { create: [{ actorType: 'role', actorId: 'admin' }] },
      },
    })
    await db.policyRule.create({
      data: {
        ...tenant,
        createdById: actor.id, scope: 'team',
        scopeId: tenant.teamId,
        resourceType: 'view',
        action: 'create',
        effect: 'deny',
        priority: 100,
        requiresApproval: false,
        bindings: { create: [{ actorType: 'role', actorId: 'admin' }] },
      },
    })

    await expect(createList(deps, staleCtx, { slug: 'blocked_list', name: 'Blocked' })).rejects.toMatchObject({ code: ErrorCode.POLICY_DENIED })
    await expect(saveView(deps, staleCtx, {
      slug: 'blocked_view', name: 'Blocked', objectType: 'person', filter: { text: 'Pool' },
    })).rejects.toMatchObject({ code: ErrorCode.POLICY_DENIED })

    const singleConnDb = createDb(withConnectionLimitOne(databaseUrl))
    try {
      const singleConnDeps: AppDeps = { ...deps, db: singleConnDb }
      const consentResult = await setConsent(singleConnDeps, staleCtx, {
        email: 'pool-safe@example.test',
        state: 'confirmed',
        source: 'signup_form',
        reason: 'Double opt-in',
        create: { data: { name: { full: 'Pool Safe' } } },
      })
      expect(consentResult.created).toBe(true)
      expect(consentResult.state).toBe('confirmed')
    } finally {
      await singleConnDb.$disconnect()
    }
  })
})
