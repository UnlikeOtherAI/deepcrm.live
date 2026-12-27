import { createDb, dropTenant, seedTenant, writeAudit } from '@deepcrm/db'
import { createProjectionLinkWriter, defineObjectType, FakeEmbedder } from '@deepcrm/schema-engine'
import { parseSecretBox, type ActorContext } from '@deepcrm/schemas'
import { afterAll, describe, expect, it } from 'vitest'

import type { AppDeps } from '../../src/deps.js'
import { buildActorContextFromResolution } from '../../src/services/context.js'
import { createHistoryCursorCodec } from '../../src/services/history-cursor.js'
import { changesSince } from '../../src/services/io.js'
import { seedDefaultPolicies } from '../../src/services/policy.js'
import { createQueryCursorCodec } from '../../src/services/query-cursor.js'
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

function makeCtx(tenant: { organizationId: string; teamId: string }, schemaVersion: number): ActorContext {
  return buildActorContextFromResolution(
    { ...tenant, schemaVersion, policyVersion: 1, policyRevision: '0' },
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
})
