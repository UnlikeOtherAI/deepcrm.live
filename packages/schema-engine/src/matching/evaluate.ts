import { Prisma, type TenantRef } from '@deepcrm/db'
import { ErrorCode, ServiceError, type ActorContext } from '@deepcrm/schemas'

import { rowAccess, type QueryPolicyHints } from '../records/visibility.js'
import type { LoadedObjectType, LoadedSchema } from '../schema/load.js'
import type { RecordTx } from '../schema/tx.js'
import {
  finalMatchingRecords,
  matchingTupleHash,
  matchingTuples,
  type FinalMatchingRecord,
} from './keys.js'
import type { FindMatchesInput, MatchCandidateFact } from './types.js'

function object(schema: LoadedSchema, id: string): LoadedObjectType {
  const value = schema.objectTypesById.get(id)
  if (value === undefined) throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Matching object type is unknown')
  return value
}

type Row = { id: string; score: number | null }
type KeyMatchRow = { ruleId: string; id: string }

function score(candidate: MatchCandidateFact): number | null {
  return candidate.evidence.find((item) => item.kind === 'fuzzy')?.score ?? null
}

export type FindMatchesOptions = {
  preloadedSource?: FinalMatchingRecord
  policyHints?: QueryPolicyHints
  skipActiveBlockingRules?: boolean
}

export async function findMatches(
  tx: RecordTx,
  tenant: TenantRef,
  ctx: ActorContext,
  schema: LoadedSchema,
  input: FindMatchesInput,
  options: FindMatchesOptions = {},
): Promise<readonly MatchCandidateFact[]> {
  const objectType = object(schema, input.objectTypeId)
  const rules = schema.matchingRulesByObjectTypeId.get(objectType.id) ?? []
  const source = options.preloadedSource
    ?? (await finalMatchingRecords(tx, tenant, schema, [input.recordId]))[0]
  if (source === undefined || source.objectType.id !== objectType.id) {
    throw new ServiceError(ErrorCode.NOT_FOUND, 'Record not found')
  }
  if (rules.length === 0) return []
  const data = source.data
  const candidates: MatchCandidateFact[] = []
  const accessSql = rowAccess(tenant, ctx, objectType, 'active', options.policyHints)
  const keyRules: Array<{ rule: (typeof rules)[number]; hashes: string[] }> = []

  for (const rule of rules) {
    if (rule.method === 'fuzzy') {
      if (source.displayName.trim().length === 0) continue
      const threshold = rule.threshold ?? 1
      // validateMatchingRule guarantees threshold >= 0.5, which is always >= pg_trgm's default 0.3,
      // so `r.display_name % ...` safely enables the records_display_name_trgm GIN index.
      const rows = await tx.$queryRaw<Row[]>`
        SELECT r.id, similarity(r.display_name, ${source.displayName})::double precision AS score
        FROM records r
        WHERE ${accessSql} AND r.id <> ${input.recordId}::uuid
          AND r.display_name % ${source.displayName}
          AND similarity(r.display_name, ${source.displayName}) >= ${threshold}
        ORDER BY similarity(r.display_name, ${source.displayName}) DESC, r.id ASC LIMIT 20
      `
      for (const row of rows) candidates.push({
        recordId: row.id, objectTypeId: objectType.id, ruleId: rule.id, rulePosition: rule.position,
        evidence: [{
          attribute: rule.attributeSlugs[0] ?? '', kind: 'fuzzy',
          value: data[rule.attributeSlugs[0] ?? ''] ?? null, score: row.score,
        }],
      })
      continue
    }
    if (
      options.skipActiveBlockingRules === true
      && rule.action === 'block'
      && rule.generation.state === 'active'
      && rule.generation.keysReadyAt !== null
    ) {
      continue
    }
    const hashes = matchingTuples(schema, objectType, rule, data).map(matchingTupleHash)
    if (hashes.length > 0) keyRules.push({ rule, hashes })
  }

  if (keyRules.length === 1) {
    const first = keyRules[0]!
    const visible = await tx.$queryRaw<Row[]>`
      SELECT DISTINCT r.id, NULL::double precision AS score
      FROM record_match_lookup_keys k
      JOIN records r ON r.id = k.record_id
      WHERE k.organization_id = ${tenant.organizationId}::uuid
        AND k.team_id = ${tenant.teamId}::uuid
        AND k.matching_rule_id = ${first.rule.id}::uuid
        AND k.normalized_hash IN (${Prisma.join(first.hashes)})
        AND r.id <> ${input.recordId}::uuid
        AND ${accessSql}
      ORDER BY r.id ASC
      LIMIT 20
    `
    for (const row of visible) candidates.push({
      recordId: row.id, objectTypeId: objectType.id, ruleId: first.rule.id, rulePosition: first.rule.position,
      evidence: first.rule.attributeSlugs.map((attribute) => ({
        attribute, kind: first.rule.method, value: data[attribute] ?? null, score: null,
      })),
    })
  } else if (keyRules.length > 1) {
    const rulePreds = Prisma.join(
      keyRules.map(({ rule, hashes }) => (
        Prisma.sql`(k.matching_rule_id = ${rule.id}::uuid AND k.normalized_hash IN (${Prisma.join(hashes)}))`
      )),
      ' OR ',
    )
    const visible = await tx.$queryRaw<KeyMatchRow[]>`
      SELECT DISTINCT k.matching_rule_id::text AS "ruleId", r.id
      FROM record_match_lookup_keys k
      JOIN records r ON r.id = k.record_id
      WHERE k.organization_id = ${tenant.organizationId}::uuid
        AND k.team_id = ${tenant.teamId}::uuid
        AND (${rulePreds})
        AND r.id <> ${input.recordId}::uuid
        AND ${accessSql}
      ORDER BY k.matching_rule_id::text ASC, r.id ASC
    `
    const countsByRule = new Map<string, number>()
    const rulesById = new Map(keyRules.map(({ rule }) => [rule.id, rule]))
    for (const row of visible) {
      const rule = rulesById.get(row.ruleId)
      if (rule === undefined) continue
      const count = countsByRule.get(row.ruleId) ?? 0
      if (count >= 20) continue
      countsByRule.set(row.ruleId, count + 1)
      candidates.push({
        recordId: row.id, objectTypeId: objectType.id, ruleId: rule.id, rulePosition: rule.position,
        evidence: rule.attributeSlugs.map((attribute) => ({
          attribute, kind: rule.method, value: data[attribute] ?? null, score: null,
        })),
      })
    }
  }
  return candidates.sort((left, right) => {
    const byRule = left.rulePosition - right.rulePosition
    if (byRule !== 0) return byRule
    const leftScore = score(left)
    const rightScore = score(right)
    if (leftScore !== null || rightScore !== null) {
      if (leftScore === null) return 1
      if (rightScore === null) return -1
      if (leftScore !== rightScore) return rightScore - leftScore
    }
    return left.recordId.localeCompare(right.recordId)
  })
}
