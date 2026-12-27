import { tenantWhere, type Db, type TenantRef } from '@deepcrm/db'
import {
  hydrateSnapshot,
  type MetadataRows,
  type RawSnapshot,
  type SchemaLoadSource,
  type TeamVersion,
} from './snapshot-hydrate.js'

export type { MetadataRows, SchemaLoadSource, TeamVersion } from './snapshot-hydrate.js'

/**
 * Loads the team's schema_version and all schema metadata in a single
 * MVCC-consistent PostgreSQL query (replacing 13+ Prisma queries on cache miss).
 *
 * Note: all schema metadata timestamp columns are `TIMESTAMP(3) WITHOUT TIME ZONE`
 * storing UTC (matching Prisma's PostgreSQL mapping), so `to_char(col, ...)`
 * formats the stored UTC wall-clock fields identically under any session `TimeZone`.
 * Do NOT apply `AT TIME ZONE 'UTC'` here, which converts `timestamp` to `timestamptz`
 * and would shift output into the session time zone.
 */
export async function loadSchemaSnapshotSql(
  db: Pick<Db, '$queryRaw'>,
  tenant: TenantRef,
): Promise<{ team: TeamVersion; rows: MetadataRows } | null> {
  const rows = await db.$queryRaw<RawSnapshot[]>`
    SELECT
      t.id,
      t.schema_version AS "schemaVersion",
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', ot.id,
            'organizationId', ot.organization_id,
            'teamId', ot.team_id,
            'slug', ot.slug,
            'singularName', ot.singular_name,
            'pluralName', ot.plural_name,
            'description', ot.description,
            'icon', ot.icon,
            'kind', ot.kind::text,
            'templateSlug', ot.template_slug,
            'primaryAttributeId', ot.primary_attribute_id,
            'archivedAt', to_char(ot.archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'createdByType', ot.created_by_type::text,
            'createdById', ot.created_by_id,
            'createdAt', to_char(ot.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'updatedAt', to_char(ot.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'attributes', COALESCE((
              SELECT jsonb_agg(
                jsonb_build_object(
                  'id', a.id,
                  'organizationId', a.organization_id,
                  'teamId', a.team_id,
                  'objectTypeId', a.object_type_id,
                  'listId', a.list_id,
                  'groupId', a.group_id,
                  'slug', a.slug,
                  'name', a.name,
                  'description', a.description,
                  'type', a.type::text,
                  'valueSource', a.value_source::text,
                  'config', a.config,
                  'isMulti', a.is_multi,
                  'isRequired', a.is_required,
                  'isUnique', a.is_unique,
                  'isSystem', a.is_system,
                  'isIndexed', a.is_indexed,
                  'sensitivity', a.sensitivity::text,
                  'defaultValue', a.default_value,
                  'position', a.position,
                  'archivedAt', to_char(a.archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'createdAt', to_char(a.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'updatedAt', to_char(a.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'derivation', (
                    SELECT jsonb_build_object(
                      'attributeId', d.attribute_id,
                      'organizationId', d.organization_id,
                      'teamId', d.team_id,
                      'valueSource', d.value_source::text,
                      'config', d.config,
                      'materialized', d.materialized,
                      'refreshState', d.refresh_state::text,
                      'refreshErrorCode', d.refresh_error_code,
                      'lastRefreshedAt', to_char(d.last_refreshed_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                      'createdAt', to_char(d.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                      'updatedAt', to_char(d.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                      'dependencies', COALESCE((
                        SELECT jsonb_agg(jsonb_build_object(
                          'id', dep.id,
                          'organizationId', dep.organization_id,
                          'teamId', dep.team_id,
                          'attributeId', dep.attribute_id,
                          'sourceAttributeId', dep.source_attribute_id,
                          'relationTypeId', dep.relation_type_id,
                          'sourceKind', dep.source_kind,
                          'sourcePath', dep.source_path,
                          'createdAt', to_char(dep.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                        ))
                        FROM attribute_derivation_dependencies dep
                        WHERE dep.organization_id = t.organization_id
                          AND dep.team_id = t.id
                          AND dep.attribute_id = d.attribute_id
                      ), '[]'::jsonb)
                    )
                    FROM attribute_derivations d
                    WHERE d.organization_id = t.organization_id
                      AND d.team_id = t.id
                      AND d.attribute_id = a.id
                  )
                )
                ORDER BY a.position ASC
              )
              FROM attributes a
              WHERE a.organization_id = t.organization_id
                AND a.team_id = t.id
                AND a.object_type_id = ot.id
            ), '[]'::jsonb),
            'attributeGroups', COALESCE((
              SELECT jsonb_agg(
                jsonb_build_object(
                  'id', g.id,
                  'organizationId', g.organization_id,
                  'teamId', g.team_id,
                  'objectTypeId', g.object_type_id,
                  'slug', g.slug,
                  'name', g.name,
                  'description', g.description,
                  'position', g.position,
                  'archivedAt', to_char(g.archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'createdByType', g.created_by_type::text,
                  'createdById', g.created_by_id,
                  'createdAt', to_char(g.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'updatedAt', to_char(g.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
                ORDER BY g.position ASC
              )
              FROM attribute_groups g
              WHERE g.organization_id = t.organization_id
                AND g.team_id = t.id
                AND g.object_type_id = ot.id
            ), '[]'::jsonb)
          )
          ORDER BY ot.slug ASC
        )
        FROM object_types ot
        WHERE ot.organization_id = t.organization_id
          AND ot.team_id = t.id
          AND ot.archived_at IS NULL
      ), '[]'::jsonb) AS "objectTypes",
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', rt.id,
            'organizationId', rt.organization_id,
            'teamId', rt.team_id,
            'slug', rt.slug,
            'fromObjectTypeId', rt.from_object_type_id,
            'toObjectTypeId', rt.to_object_type_id,
            'forwardName', rt.forward_name,
            'inverseName', rt.inverse_name,
            'description', rt.description,
            'cardinality', rt.cardinality::text,
            'maxActiveEdgesFrom', rt.max_active_edges_from,
            'maxActiveEdgesTo', rt.max_active_edges_to,
            'edgeLimitConfig', rt.edge_limit_config,
            'onDelete', rt.on_delete::text,
            'edgeAttributes', rt.edge_attributes,
            'projectionAttributeSlug', rt.projection_attribute_slug,
            'isSystem', rt.is_system,
            'archivedAt', to_char(rt.archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'createdAt', to_char(rt.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'updatedAt', to_char(rt.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
          ORDER BY rt.slug ASC
        )
        FROM relation_types rt
        WHERE rt.organization_id = t.organization_id AND rt.team_id = t.id
      ), '[]'::jsonb) AS "allRelationTypes",
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', p.id,
            'organizationId', p.organization_id,
            'teamId', p.team_id,
            'objectTypeId', p.object_type_id,
            'slug', p.slug,
            'name', p.name,
            'description', p.description,
            'isDefault', p.is_default,
            'archivedAt', to_char(p.archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'createdByType', p.created_by_type::text,
            'createdById', p.created_by_id,
            'createdAt', to_char(p.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'updatedAt', to_char(p.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'stages', COALESCE((
              SELECT jsonb_agg(
                jsonb_build_object(
                  'id', ps.id,
                  'organizationId', ps.organization_id,
                  'teamId', ps.team_id,
                  'pipelineId', ps.pipeline_id,
                  'slug', ps.slug,
                  'name', ps.name,
                  'position', ps.position,
                  'probability', ps.probability,
                  'category', ps.category::text,
                  'archivedAt', to_char(ps.archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'createdAt', to_char(ps.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'updatedAt', to_char(ps.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
                ORDER BY ps.position ASC, ps.slug ASC
              )
              FROM pipeline_stages ps
              WHERE ps.organization_id = t.organization_id
                AND ps.team_id = t.id
                AND ps.pipeline_id = p.id
            ), '[]'::jsonb)
          )
          ORDER BY p.slug ASC
        )
        FROM pipelines p
        WHERE p.organization_id = t.organization_id
          AND p.team_id = t.id
          AND p.archived_at IS NULL
      ), '[]'::jsonb) AS pipelines,
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', l.id,
            'organizationId', l.organization_id,
            'teamId', l.team_id,
            'kind', l.kind::text,
            'slug', l.slug,
            'name', l.name,
            'description', l.description,
            'objectTypeId', l.object_type_id,
            'definition', l.definition,
            'evaluationVersion', l.evaluation_version,
            'refreshState', l.refresh_state::text,
            'refreshErrorCode', l.refresh_error_code,
            'lastEvaluatedAt', to_char(l.last_evaluated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'createdByType', l.created_by_type::text,
            'createdById', l.created_by_id,
            'createdAt', to_char(l.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'updatedAt', to_char(l.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'attributes', COALESCE((
              SELECT jsonb_agg(
                jsonb_build_object(
                  'id', la.id,
                  'organizationId', la.organization_id,
                  'teamId', la.team_id,
                  'objectTypeId', la.object_type_id,
                  'listId', la.list_id,
                  'groupId', la.group_id,
                  'slug', la.slug,
                  'name', la.name,
                  'description', la.description,
                  'type', la.type::text,
                  'valueSource', la.value_source::text,
                  'config', la.config,
                  'isMulti', la.is_multi,
                  'isRequired', la.is_required,
                  'isUnique', la.is_unique,
                  'isSystem', la.is_system,
                  'isIndexed', la.is_indexed,
                  'sensitivity', la.sensitivity::text,
                  'defaultValue', la.default_value,
                  'position', la.position,
                  'archivedAt', to_char(la.archived_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'createdAt', to_char(la.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                  'updatedAt', to_char(la.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
                ORDER BY la.position ASC
              )
              FROM attributes la
              WHERE la.organization_id = t.organization_id
                AND la.team_id = t.id
                AND la.list_id = l.id
                AND la.archived_at IS NULL
            ), '[]'::jsonb)
          )
          ORDER BY l.slug ASC
        )
        FROM lists l
        WHERE l.organization_id = t.organization_id AND l.team_id = t.id
      ), '[]'::jsonb) AS lists,
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', v.id,
            'organizationId', v.organization_id,
            'teamId', v.team_id,
            'objectTypeId', v.object_type_id,
            'slug', v.slug,
            'name', v.name,
            'description', v.description,
            'filter', v.filter,
            'sort', v.sort,
            'attributes', v.attributes,
            'createdByType', v.created_by_type::text,
            'createdById', v.created_by_id,
            'createdAt', to_char(v.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'updatedAt', to_char(v.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          )
          ORDER BY v.slug ASC
        )
        FROM views v
        WHERE v.organization_id = t.organization_id AND v.team_id = t.id
      ), '[]'::jsonb) AS views,
      COALESCE((
        SELECT jsonb_agg(
          jsonb_build_object(
            'id', mr.id,
            'organizationId', mr.organization_id,
            'teamId', mr.team_id,
            'objectTypeId', mr.object_type_id,
            'generationId', mr.generation_id,
            'position', mr.position,
            'attributeSlugs', mr.attribute_slugs,
            'method', mr.method::text,
            'threshold', mr.threshold,
            'action', mr.action::text,
            'createdAt', to_char(mr.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'generation', jsonb_build_object(
              'id', g.id,
              'organizationId', g.organization_id,
              'teamId', g.team_id,
              'objectTypeId', g.object_type_id,
              'state', g.state::text,
              'fingerprint', g.fingerprint,
              'backfillJobId', g.backfill_job_id,
              'backfillAttempt', g.backfill_attempt,
              'bootstrapJobId', g.bootstrap_job_id,
              'bootstrapAttempt', g.bootstrap_attempt,
              'processedRecords', g.processed_records,
              'totalRecords', g.total_records,
              'collisionGroups', g.collision_groups,
              'collisionRecords', g.collision_records,
              'keysReadyAt', to_char(g.keys_ready_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'requestId', g.request_id,
              'provenance', g.provenance,
              'createdAt', to_char(g.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
              'activatedAt', to_char(g.activated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            )
          )
          ORDER BY mr.object_type_id ASC, mr.position ASC
        )
        FROM matching_rules mr
        JOIN matching_rule_generations g
          ON g.id = mr.generation_id
          AND g.organization_id = t.organization_id
          AND g.team_id = t.id
        WHERE mr.organization_id = t.organization_id AND mr.team_id = t.id
      ), '[]'::jsonb) AS "matchingRules"
    FROM teams t
    WHERE t.id = ${tenant.teamId}::uuid AND t.organization_id = ${tenant.organizationId}::uuid
  `
  const first = rows[0]
  return first === undefined ? null : hydrateSnapshot(first)
}

export function prismaSchemaSource(db: Db): SchemaLoadSource {
  return {
    readVersion: (target) => db.team.findFirst({
      where: { id: target.teamId, organizationId: target.organizationId },
      select: { id: true, schemaVersion: true },
    }),
    readMetadata: async (target) => {
      const activeWhere = { ...tenantWhere(target), archivedAt: null }
      const [objectTypes, allRelationTypes, pipelines, lists, views, matchingRules] = await Promise.all([
        db.objectType.findMany({
          where: activeWhere,
          include: {
            attributes: {
              where: tenantWhere(target),
              include: { derivation: { include: { dependencies: true } } },
              orderBy: { position: 'asc' },
            },
            attributeGroups: { where: tenantWhere(target), orderBy: { position: 'asc' } },
          },
          orderBy: { slug: 'asc' },
        }),
        db.relationType.findMany({ where: tenantWhere(target), orderBy: { slug: 'asc' } }),
        db.pipeline.findMany({
          where: activeWhere,
          include: { stages: { where: tenantWhere(target), orderBy: [{ position: 'asc' }, { slug: 'asc' }] } },
          orderBy: { slug: 'asc' },
        }),
        db.list.findMany({
          where: tenantWhere(target),
          include: {
            attributes: {
              where: { ...tenantWhere(target), archivedAt: null },
              orderBy: { position: 'asc' },
            },
          },
          orderBy: { slug: 'asc' },
        }),
        db.view.findMany({ where: tenantWhere(target), orderBy: { slug: 'asc' } }),
        db.matchingRule.findMany({
          where: tenantWhere(target),
          include: { generation: true },
          orderBy: [{ objectTypeId: 'asc' }, { position: 'asc' }],
        }),
      ])
      const relationTypes = allRelationTypes.filter((rt) => rt.archivedAt === null)
      return { objectTypes, relationTypes, allRelationTypes, pipelines, lists, views, matchingRules }
    },
  }
}
