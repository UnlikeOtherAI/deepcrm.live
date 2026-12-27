import { tenantWhere } from '@deepcrm/db'
import { ErrorCode, ServiceError, onBehalfOfUserId, type ActorContext } from '@deepcrm/schemas'

import { computeDisplayName } from './display-name.js'
import {
  createChanges,
  diffChanges,
  type ChangeIntent,
  writeChangesWithTeamState,
} from './changes.js'
import { canonicalJsonValue } from './json.js'
import { planRecordMetadata, replaceVisibilityGrants, requestedVisibility } from './metadata.js'
import { enforceWriteGuard } from './write-guard.js'
import {
  lockKeys, lockLinkTopology, lockLinkTopologyShared, lockRecords,
  lockTopologyAndRecords, lockTopologySharedAndRecords,
} from './locks.js'
import {
  findMatches, matchingInputsChanged, matchingRulesNeedLinks, refreshMatchingRecords,
  type FinalMatchingRecord, type MatchCandidateFact,
} from '../matching/index.js'
import {
  keyHash, normalizedAttributeValue, syncUniqueKeys, uniqueKeysChanged,
} from './unique-keys.js'
import { validateRecordData } from './validate.js'
import { canSee, type QueryPolicyHints } from './visibility.js'
import { linkRecords } from '../links/mutate.js'
import type { LoadedObjectType, LoadedSchema } from '../schema/load.js'
import type { RecordTx } from '../schema/tx.js'
import type {
  AssertRecordInput, AssertResolvedActionHandler, CreateRecordInput, InlineLinkAuthorizer,
  InlineLinkInput, LinkWriteResult, LinkWriter, RecordData, RecordWriteResult,
  StoredRecordRow, UpdateRecordInput,
} from './write-types.js'

export type {
  AssertRecordInput, AssertResolvedAction, AssertResolvedActionHandler, CreateRecordInput,
  InlineLinkAuthorizer, InlineLinkInput, LinkWriteResult, LinkWriter,
  RecordWriteResult, UpdateRecordInput,
} from './write-types.js'

type Data = RecordData

function object(schema: LoadedSchema, slug: string): LoadedObjectType {
  const result = schema.objectTypesBySlug.get(slug)
  if (result === undefined) throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Unknown object type')
  return result
}

function data(value: unknown): Data {
  const parsed = canonicalJsonValue(value)
  if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') {
    throw new ServiceError(ErrorCode.INTERNAL, 'Stored record data is invalid')
  }
  return parsed
}

function output(record: StoredRecordRow, canonicalData?: Data): RecordWriteResult['record'] {
  return {
    id: record.id,
    objectTypeId: record.objectTypeId,
    version: record.version,
    data: canonicalData ?? data(record.data),
    displayName: record.displayName,
    ownerType: record.ownerType,
    ownerId: record.ownerId,
    visibility: record.visibility,
    createdOnBehalfOf: record.createdOnBehalfOf,
    origin: record.origin,
    lastActivityAt: record.lastActivityAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  }
}

async function activeRecord(
  tx: RecordTx, ctx: ActorContext, recordId: string, skipLock = false, requireVisible = false,
) {
  if (!skipLock) await lockRecords(tx, ctx.tenant.teamId, [recordId])
  const record = await tx.record.findFirst({ where: { ...tenantWhere(ctx.tenant), id: recordId } })
  if (record === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  if (requireVisible) {
    const userId = ctx.onBehalfOf?.uoaUserId ?? null
    const grants = record.visibility === 'users' && userId !== null && record.createdOnBehalfOf !== userId
      ? await tx.recordVisibilityGrant.findMany({
        where: { recordId: record.id, uoaUserId: userId },
        select: { uoaUserId: true },
      })
      : []
    const visible = canSee(ctx, {
      visibility: record.visibility,
      createdOnBehalfOf: record.createdOnBehalfOf,
      visibilityGrants: grants,
    })
    if (!visible) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  }
  if (record.mergedIntoId !== null) throw new ServiceError(ErrorCode.MERGED, 'Record has been merged', { redirect_to: record.mergedIntoId })
  if (record.deletedAt !== null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  return record
}

function version(record: { version: number }, expectedVersion: number | undefined): void {
  if (expectedVersion !== undefined && expectedVersion !== record.version) {
    throw new ServiceError(ErrorCode.VERSION_CONFLICT, 'Record version does not match', { current: record.version })
  }
}

async function finish(
  tx: RecordTx,
  ctx: ActorContext,
  record: StoredRecordRow,
  changes: ChangeIntent[],
  created: boolean,
  linkResult: LinkWriteResult = { changes: [], touchedRecordIds: [] },
  reason: string | undefined = undefined,
  canonicalData: Data | undefined = undefined,
): Promise<RecordWriteResult> {
  const allChanges = [...changes, ...linkResult.changes]
    .map((change) => ({ ...change, reason: reason ?? change.reason }))
  const { sequences, teamState } = await writeChangesWithTeamState(tx, ctx, allChanges)
  return {
    record: output(record, canonicalData), created, changed: true, changes: allChanges, sequences,
    ...(teamState === undefined ? {} : { teamState }),
    touchedRecordIds: [...new Set([record.id, ...linkResult.touchedRecordIds])].sort(),
    duplicates: [],
  }
}

async function matchingDuplicates(
  tx: RecordTx,
  ctx: ActorContext,
  schema: LoadedSchema,
  objectTypeId: string,
  recordId: string,
  preloadedSource?: FinalMatchingRecord,
  policyHints?: QueryPolicyHints,
  skipActiveBlockingRules = false,
): Promise<readonly MatchCandidateFact[]> {
  if ((schema.matchingRulesByObjectTypeId.get(objectTypeId)?.length ?? 0) === 0) return []
  const candidates = await findMatches(tx, ctx.tenant, ctx, schema, { objectTypeId, recordId }, {
    preloadedSource,
    policyHints,
    skipActiveBlockingRules,
  })
  return candidates.filter((candidate) => candidate.recordId !== recordId)
}

type PreparedCreate = {
  record: StoredRecordRow
  canonicalData: Data
  changes: ChangeIntent[]
  links: LinkWriteResult
  preloadedSource?: FinalMatchingRecord
}

function combineLinks(results: readonly LinkWriteResult[]): LinkWriteResult {
  return {
    changes: results.flatMap((result) => result.changes),
    touchedRecordIds: [...new Set(results.flatMap((result) => result.touchedRecordIds))].sort(),
  }
}

function inputMayMutateLinks(
  schema: LoadedSchema,
  inputData: Record<string, unknown>,
  directLinks: readonly InlineLinkInput[] | undefined,
): boolean {
  if ((directLinks?.length ?? 0) > 0) return true
  const keys = Object.keys(inputData)
  if (keys.length === 0) return false
  for (const objectType of schema.objectTypes) {
    if ((schema.backingRelationsByObjectTypeId.get(objectType.id)?.length ?? 0) === 0) continue
    const attrs = schema.attributesByObjectTypeId.get(objectType.id)
    if (attrs === undefined) continue
    for (const key of keys) {
      if (attrs.get(key)?.type === 'record_reference') return true
    }
  }
  return false
}

function createMayMutateLinks(
  schema: LoadedSchema, objectSlug: string,
  inputData: Record<string, unknown>, directLinks: readonly InlineLinkInput[] | undefined,
): boolean {
  if (inputMayMutateLinks(schema, inputData, directLinks)) return true
  const objectType = schema.objectTypesBySlug.get(objectSlug)
  return objectType !== undefined && objectType.attributes.some(
    (attr) => attr.archivedAt === null && attr.type === 'record_reference' && attr.defaultValue !== null,
  )
}

async function applyInlineLinks(
  tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, fromRecordId: string,
  links: readonly InlineLinkInput[] | undefined, inlineLinkAuthorizer: InlineLinkAuthorizer | undefined,
): Promise<LinkWriteResult[]> {
  if (links === undefined || links.length === 0) return []
  const results: LinkWriteResult[] = []
  for (const link of links) {
    const result = await linkRecords(tx, ctx, schema, {
      relationType: link.relationType, fromRecordId, toRecordId: link.toRecordId,
      ...(link.data === undefined ? {} : { data: link.data }),
      ...(link.label === undefined ? {} : { label: link.label }),
    }, inlineLinkAuthorizer === undefined ? undefined : (resolved) => inlineLinkAuthorizer(resolved, link))
    results.push({ changes: result.changes, touchedRecordIds: result.touchedRecordIds })
  }
  return results
}

async function prepareCreate(
  tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, input: CreateRecordInput, linkWriter: LinkWriter,
  alreadyLockedTopology = true,
): Promise<PreparedCreate> {
  if (!alreadyLockedTopology) {
    if (createMayMutateLinks(schema, input.objectType, input.data, input.links)) {
      await lockLinkTopology(tx, ctx.tenant.teamId)
    } else {
      await lockLinkTopologyShared(tx, ctx.tenant.teamId)
    }
  }
  if (input.authorizeLocked !== undefined) await input.authorizeLocked()
  const objectType = object(schema, input.objectType)
  await enforceWriteGuard(tx, ctx, input, null, true, input.writeGuard)
  const validated = validateRecordData(schema, objectType, {}, input.data, 'create')
  const hasLinks = validated.linkOps.length > 0 || (input.links?.length ?? 0) > 0
  const validatedData = validated.data
  const displayName = computeDisplayName(schema, objectType, validatedData)
  const record = await tx.record.create({
    data: {
      ...tenantWhere(ctx.tenant), objectTypeId: objectType.id, data: validatedData, displayName,
      visibility: requestedVisibility(input) ?? 'team', createdOnBehalfOf: onBehalfOfUserId(ctx),
      origin: input.origin ?? null, ownerType: input.owner?.type ?? null, ownerId: input.owner?.id ?? null,
      createdByType: ctx.actor.type, createdById: ctx.actor.id,
    },
  })
  await replaceVisibilityGrants(tx, record.id, input.visibleTo)
  await syncUniqueKeys(tx, schema, objectType, record.id, validatedData, true)
  const projected = validated.linkOps.length === 0
    ? { changes: [], touchedRecordIds: [] }
    : await linkWriter.apply(tx, ctx, schema, record.id, validated.linkOps)
  const direct = await applyInlineLinks(tx, ctx, schema, record.id, input.links, input.inlineLinkAuthorizer)
  const links = combineLinks([projected, ...direct])
  const preloadedSource: FinalMatchingRecord | undefined = hasLinks
    ? undefined
    : { id: record.id, objectType, data: validatedData, displayName: record.displayName }
  await refreshMatchingRecords(tx, ctx.tenant, schema, [record.id, ...links.touchedRecordIds], {
    alreadyLockedTopology: true,
    isNewRecord: !hasLinks,
    ...(preloadedSource === undefined ? {} : { preloadedRecords: [preloadedSource] }),
  })
  const current = hasLinks
    ? await tx.record.findFirst({ where: { ...tenantWhere(ctx.tenant), id: record.id } })
    : record
  if (current === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  return {
    record: current, canonicalData: validatedData, changes: createChanges(validatedData, record.id),
    links, preloadedSource,
  }
}

export async function createRecord(
  tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, input: CreateRecordInput, linkWriter: LinkWriter,
): Promise<RecordWriteResult> {
  const prepared = await prepareCreate(tx, ctx, schema, input, linkWriter, false)
  const result = await finish(
    tx, ctx, prepared.record, prepared.changes, true, prepared.links, input.reason, prepared.canonicalData,
  )
  const duplicates = await matchingDuplicates(
    tx, ctx, schema, prepared.record.objectTypeId, prepared.record.id,
    prepared.preloadedSource, input.resolvePolicyHints?.() ?? input.policyHints, true,
  )
  return { ...result, duplicates }
}

async function updateRecordInternal(
  tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, input: UpdateRecordInput, linkWriter: LinkWriter,
  includeDuplicates: boolean,
  alreadyLockedTopology = false,
): Promise<RecordWriteResult> {
  if (alreadyLockedTopology) {
    await lockRecords(tx, ctx.tenant.teamId, [input.recordId])
  } else if (inputMayMutateLinks(schema, input.data, input.links)) {
    await lockTopologyAndRecords(tx, ctx.tenant.teamId, [input.recordId])
  } else {
    await lockTopologySharedAndRecords(tx, ctx.tenant.teamId, [input.recordId])
  }
  const record = await activeRecord(tx, ctx, input.recordId, true, input.requireVisible === true)
  if (input.authorizeLoadedRecord !== undefined) {
    await input.authorizeLoadedRecord({ id: record.id, objectTypeId: record.objectTypeId })
  }
  version(record, input.expectedVersion)
  const objectType = schema.objectTypesById.get(record.objectTypeId)
  if (objectType === undefined) throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Schema metadata is inconsistent')
  await enforceWriteGuard(tx, ctx, input, record, input.originRequirement !== 'waived', input.writeGuard)
  const before = data(record.data)
  const validated = validateRecordData(schema, objectType, before, input.data, 'update', true)
  const validatedData = validated.data
  const metadata = await planRecordMetadata(tx, record, input)
  const changes = [...diffChanges(before, validatedData, record.id, record.version + 1), ...metadata.changes]
  const hasLinks = validated.linkOps.length > 0 || (input.links?.length ?? 0) > 0
  if (changes.length === 0 && !hasLinks) {
    const result: RecordWriteResult = {
      record: output(record, before), created: false, changed: false, changes: [], sequences: [], touchedRecordIds: [],
      duplicates: [],
    }
    if (!includeDuplicates) return result
    const noLinkPreload = !matchingRulesNeedLinks(schema, objectType)
      ? { id: record.id, objectType, data: before, displayName: record.displayName }
      : undefined
    return {
      ...result,
      duplicates: await matchingDuplicates(
        tx, ctx, schema, objectType.id, record.id, noLinkPreload, input.policyHints,
      ),
    }
  }
  const needsSavepoint = changes.length === 0
  if (needsSavepoint) await tx.$executeRaw`SAVEPOINT record_update`
  const updated = await tx.record.update({
    where: { id: record.id },
    data: {
      data: validatedData,
      displayName: computeDisplayName(schema, objectType, validatedData),
      version: { increment: 1 },
      ...metadata.data,
    },
  })
  await replaceVisibilityGrants(tx, record.id, metadata.visibleTo)
  if (uniqueKeysChanged(objectType, before, validatedData)) {
    await syncUniqueKeys(tx, schema, objectType, record.id, validatedData)
  }
  const projected = validated.linkOps.length === 0
    ? { changes: [], touchedRecordIds: [] }
    : await linkWriter.apply(tx, ctx, schema, record.id, validated.linkOps)
  const direct = await applyInlineLinks(tx, ctx, schema, record.id, input.links, input.inlineLinkAuthorizer)
  const links = combineLinks([projected, ...direct])
  if (needsSavepoint && links.changes.length === 0 && links.touchedRecordIds.length === 0) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT record_update`
    await tx.$executeRaw`RELEASE SAVEPOINT record_update`
    const result: RecordWriteResult = {
      record: output(record, before), created: false, changed: false, changes: [], sequences: [], touchedRecordIds: [],
      duplicates: [],
    }
    if (!includeDuplicates) return result
    return {
      ...result,
      duplicates: await matchingDuplicates(
        tx, ctx, schema, objectType.id, record.id, undefined, input.policyHints,
      ),
    }
  }
  const shouldRefreshMatching = hasLinks
    || matchingInputsChanged(schema, objectType, before, validatedData, record.displayName, updated.displayName)
  const canPreloadNoLinks = !hasLinks && !matchingRulesNeedLinks(schema, objectType)
  const preloadedUpdated: FinalMatchingRecord | undefined = canPreloadNoLinks
    ? { id: updated.id, objectType, data: validatedData, displayName: updated.displayName }
    : undefined
  if (shouldRefreshMatching) {
    await refreshMatchingRecords(tx, ctx.tenant, schema, [record.id, ...links.touchedRecordIds], {
      alreadyLockedTopology: true,
      ...(preloadedUpdated === undefined ? {} : { preloadedRecords: [preloadedUpdated] }),
    })
  }
  if (needsSavepoint) await tx.$executeRaw`RELEASE SAVEPOINT record_update`
  const current = hasLinks
    ? await tx.record.findFirst({ where: { ...tenantWhere(ctx.tenant), id: record.id } })
    : updated
  if (current === null) throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  const result = await finish(
    tx, ctx, current, changes, false, links, input.reason, hasLinks ? undefined : validatedData,
  )
  const duplicates = includeDuplicates
    ? await matchingDuplicates(
      tx, ctx, schema, objectType.id, record.id, preloadedUpdated, input.policyHints,
    )
    : []
  return { ...result, duplicates }
}

export function updateRecord(
  tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, input: UpdateRecordInput, linkWriter: LinkWriter,
): Promise<RecordWriteResult> {
  return updateRecordInternal(tx, ctx, schema, input, linkWriter, false)
}

export { deleteRecord, restoreRecord } from './lifecycle.js'

async function resolveAssertMatches(
  tx: RecordTx,
  tenant: { organizationId: string; teamId: string },
  attributeId: string,
  hashes: readonly string[],
  firstHash: string,
): Promise<{ existingId: string | null; otherIds: string[] }> {
  const matchedKeys = await tx.recordUniqueKey.findMany({
    where: { ...tenantWhere(tenant), attributeId, normalizedHash: { in: [...hashes] } },
    select: { normalizedHash: true, recordId: true },
  })
  const matchedByHash = new Map(matchedKeys.map((row) => [row.normalizedHash, row.recordId]))
  const existingId = matchedByHash.get(firstHash) ?? null
  const otherIds = new Set<string>()
  for (const hash of hashes.slice(1)) {
    const candidateId = matchedByHash.get(hash) ?? null
    if (candidateId !== null && candidateId !== existingId) otherIds.add(candidateId)
  }
  return { existingId, otherIds: [...otherIds].sort() }
}

function assertUpdateInput(recordId: string, input: AssertRecordInput): UpdateRecordInput {
  return {
    recordId, data: input.data, links: input.links, inlineLinkAuthorizer: input.inlineLinkAuthorizer,
    owner: input.owner, visibility: input.visibility, visibleTo: input.visibleTo, origin: input.origin,
    expectedVersion: input.expectedVersion, reason: input.reason,
    policyHints: input.resolvePolicyHints?.() ?? input.policyHints, writeGuard: input.writeGuard,
  }
}

export async function assertRecord(
  tx: RecordTx,
  ctx: ActorContext,
  schema: LoadedSchema,
  input: AssertRecordInput,
  linkWriter: LinkWriter,
  onResolved: AssertResolvedActionHandler,
): Promise<RecordWriteResult> {
  await lockLinkTopology(tx, ctx.tenant.teamId)
  const objectType = object(schema, input.objectType)
  const attribute = schema.attributesByObjectTypeId.get(objectType.id)?.get(input.matchAttribute)
  if (attribute === undefined || !attribute.isUnique) {
    throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Match attribute must be unique', { issues: [{ path: '/match_attribute', message: 'Match attribute must be unique' }] })
  }
  const validated = validateRecordData(schema, objectType, {}, input.data, 'create')
  const candidate = validated.data[attribute.slug]
  const first = attribute.isMulti && Array.isArray(candidate) ? candidate[0] : candidate
  if (first === undefined) throw new ServiceError(ErrorCode.VALIDATION_FAILED, 'Match attribute is required', { issues: [{ path: '/data', message: 'Match attribute is required' }] })
  const values = attribute.isMulti && Array.isArray(candidate) ? candidate : [candidate]
  const normalized = values.map((value) => normalizedAttributeValue(attribute, canonicalJsonValue(value)))
  const hashes = normalized.map(keyHash)
  await lockKeys(tx, ctx.tenant.teamId, hashes.map((hash) => `${attribute.id}:${hash}`))
  const firstHash = hashes[0]
  if (firstHash === undefined) throw new ServiceError(ErrorCode.INTERNAL, 'Match key is missing')
  const initial = await resolveAssertMatches(tx, ctx.tenant, attribute.id, hashes, firstHash)
  if (initial.existingId !== null && input.expectedVersion !== undefined) {
    const existing = await tx.record.findFirst({
      where: { ...tenantWhere(ctx.tenant), id: initial.existingId },
      select: { version: true },
    })
    if (existing !== null && existing.version > input.expectedVersion) {
      throw new ServiceError(ErrorCode.IDEMPOTENCY_MISMATCH, 'Expected version is older than the current record version', {
        current: existing.version,
      })
    }
  }
  if (initial.otherIds.length > 0) {
    throw new ServiceError(ErrorCode.DUPLICATE_FOUND, 'Multiple records match assert values', {
      record_ids: initial.otherIds,
    })
  }
  if (initial.existingId !== null) {
    await onResolved({ action: 'edit', objectTypeId: objectType.id, recordId: initial.existingId })
    return updateRecordInternal(tx, ctx, schema, assertUpdateInput(initial.existingId, input), linkWriter, true, true)
  }
  await onResolved({ action: 'create', objectTypeId: objectType.id, recordId: null })
  await tx.$executeRaw`SAVEPOINT assert_create`
  try {
    const prepared = await prepareCreate(tx, ctx, schema, input, linkWriter, true)
    const created = await finish(
      tx, ctx, prepared.record, prepared.changes, true, prepared.links, input.reason, prepared.canonicalData,
    )
    const duplicates = await matchingDuplicates(
      tx, ctx, schema, objectType.id, prepared.record.id, prepared.preloadedSource,
      input.resolvePolicyHints?.() ?? input.policyHints, true,
    )
    await tx.$executeRaw`RELEASE SAVEPOINT assert_create`
    return { ...created, duplicates }
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT assert_create`
    if (!(error instanceof ServiceError) || error.code !== ErrorCode.DUPLICATE_FOUND) throw error
    const retried = await resolveAssertMatches(tx, ctx.tenant, attribute.id, hashes, firstHash)
    if (retried.otherIds.length > 0) {
      throw new ServiceError(ErrorCode.DUPLICATE_FOUND, 'Multiple records match assert values', {
        record_ids: retried.otherIds,
      })
    }
    if (retried.existingId === null) throw error
    await onResolved({ action: 'edit', objectTypeId: objectType.id, recordId: retried.existingId })
    return updateRecordInternal(tx, ctx, schema, assertUpdateInput(retried.existingId, input), linkWriter, true, true)
  }
}
