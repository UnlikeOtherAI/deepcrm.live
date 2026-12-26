import { type Prisma, tenantWhere, type TenantRef, writeAudit } from '@deepcrm/db'
import { ErrorCode, ServiceError } from '@deepcrm/schemas'

import { definePipelineBatch } from '../pipeline/index.js'
import { defineDerivedAttributeBatch } from '../schema/derived-attributes.js'
import {
  ensureBackingRelation,
  jsonValue,
  setMatchingRulesBatch,
  updateObjectTypeBatch,
  validateAttributeValue,
  type AttributeInput,
  type AuditActor,
} from '../schema/mutate.js'
import { bumpSchemaVersion } from '../schema/changes.js'
import type { SchemaTx } from '../schema/tx.js'
import standardCommerceJson from './standard_commerce.json' with { type: 'json' }
import standardCrmJson from './standard_crm.json' with { type: 'json' }
import standardSalesJson from './standard_sales.json' with { type: 'json' }
import standardServiceJson from './standard_service.json' with { type: 'json' }
import systemJson from './system.json' with { type: 'json' }
import { TemplateSchema, type Template, type TemplateAdded } from './types.js'

const templates = [
  TemplateSchema.parse(systemJson),
  TemplateSchema.parse(standardCrmJson),
  TemplateSchema.parse(standardSalesJson),
  TemplateSchema.parse(standardServiceJson),
  TemplateSchema.parse(standardCommerceJson),
] as const

function isUniqueConstraint(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'
}

function schemaConflict(detail: string): ServiceError {
  return new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Schema conflicts with existing metadata', { detail })
}

function emptyAdded(): TemplateAdded {
  return { objectTypes: 0, attributes: 0, relationTypes: 0, pipelines: 0, matchingRules: 0 }
}

function total(added: TemplateAdded): number {
  return added.objectTypes + added.attributes + added.relationTypes + added.pipelines + added.matchingRules
}

function templateFor(slug: string): Template {
  const template = templates.find((candidate) => candidate.slug === slug)
  if (template === undefined) {
    throw new ServiceError(ErrorCode.UNKNOWN_TEMPLATE, 'Unknown template', {
      available: templates.map((candidate) => candidate.slug),
    })
  }
  return template
}

export function listTemplates(): readonly { slug: string; description: string }[] {
  return templates.map(({ slug, description }) => ({ slug, description }))
}

export async function applyTemplateBatch(
  tx: SchemaTx,
  tenant: TenantRef,
  actor: AuditActor,
  slug: string,
  affected?: Set<string>,
): Promise<{ added: TemplateAdded }> {
  const template = templateFor(slug)
  const added = emptyAdded()
  const created = new Set<string>()
  const scope = tenantWhere(tenant)
  const [existingObjects, existingRelations, existingAttributes, existingPipelines] = await Promise.all([
    tx.objectType.findMany({
      where: { ...scope, archivedAt: null },
      select: { id: true, slug: true },
    }),
    tx.relationType.findMany({
      where: { ...scope, archivedAt: null },
      select: { slug: true },
    }),
    tx.attribute.findMany({
      where: { ...scope, objectTypeId: { not: null } },
      select: { objectTypeId: true, slug: true, archivedAt: true },
    }),
    tx.pipeline.findMany({
      where: { ...scope, archivedAt: null },
      select: { slug: true },
    }),
  ])
  const objectIdBySlug = new Map(existingObjects.map((row) => [row.slug, row.id]))
  const existingRelationSlugs = new Set(existingRelations.map((row) => row.slug))
  const existingAttrKeys = new Set<string>()
  const attrCountByObjectId = new Map<string, number>()
  for (const row of existingAttributes) {
    if (row.objectTypeId === null) continue
    attrCountByObjectId.set(row.objectTypeId, (attrCountByObjectId.get(row.objectTypeId) ?? 0) + 1)
    if (row.archivedAt === null) existingAttrKeys.add(`${row.objectTypeId}:${row.slug}`)
  }
  const existingPipelineSlugs = new Set(existingPipelines.map((row) => row.slug))

  const missingObjects = template.object_types.filter((item) => !objectIdBySlug.has(item.slug))
  if (missingObjects.length > 0) {
    let createdObjects: { id: string; slug: string }[]
    try {
      createdObjects = await tx.objectType.createManyAndReturn({
        data: missingObjects.map((item) => ({
          ...scope,
          slug: item.slug,
          singularName: item.singular_name,
          pluralName: item.plural_name,
          description: item.description,
          icon: item.icon ?? null,
          kind: item.kind,
          createdByType: actor.type,
          createdById: actor.id,
        })),
        select: { id: true, slug: true },
      })
    } catch (error) {
      if (isUniqueConstraint(error)) throw schemaConflict('object_type_slug')
      throw error
    }
    for (const row of createdObjects) {
      objectIdBySlug.set(row.slug, row.id)
      created.add(row.slug)
      affected?.add(row.slug)
    }
    added.objectTypes += createdObjects.length
  }

  const relationRows: Prisma.RelationTypeCreateManyInput[] = []
  for (const item of template.relation_types) {
    if (existingRelationSlugs.has(item.slug)) continue
    const edgeAttributes = item.edge_attributes ?? []
    if (edgeAttributes.length > 20) throw schemaConflict('too_many_edge_attributes')
    for (const edgeAttribute of edgeAttributes) validateAttributeValue(edgeAttribute)
    const fromId = item.from_object_type === null ? null : objectIdBySlug.get(item.from_object_type)
    if (item.from_object_type !== null && fromId === undefined) {
      throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Object type is not active in this tenant', {
        slug: item.from_object_type,
      })
    }
    const toId = item.to_object_type === null ? null : objectIdBySlug.get(item.to_object_type)
    if (item.to_object_type !== null && toId === undefined) {
      throw new ServiceError(ErrorCode.UNKNOWN_OBJECT_TYPE, 'Object type is not active in this tenant', {
        slug: item.to_object_type,
      })
    }
    relationRows.push({
      ...scope,
      slug: item.slug,
      fromObjectTypeId: fromId ?? null,
      toObjectTypeId: toId ?? null,
      forwardName: item.forward_name,
      inverseName: item.inverse_name,
      description: item.description ?? '',
      cardinality: item.cardinality,
      maxActiveEdgesFrom: null,
      maxActiveEdgesTo: null,
      edgeLimitConfig: jsonValue({}),
      onDelete: item.on_delete ?? 'unlink',
      edgeAttributes: jsonValue(edgeAttributes),
      projectionAttributeSlug: null,
      isSystem: item.is_system ?? false,
    })
    existingRelationSlugs.add(item.slug)
    if (affected !== undefined) {
      if (item.from_object_type === null || item.to_object_type === null) {
        for (const objectSlug of objectIdBySlug.keys()) affected.add(objectSlug)
      } else {
        affected.add(item.from_object_type)
        affected.add(item.to_object_type)
      }
    }
  }
  if (relationRows.length > 0) {
    try {
      await tx.relationType.createMany({ data: relationRows })
    } catch (error) {
      if (isUniqueConstraint(error)) throw schemaConflict('relation_type_slug')
      throw error
    }
    added.relationTypes += relationRows.length
  }

  const attributeRows: Prisma.AttributeCreateManyInput[] = []
  const referenceAttributes: { ownerId: string; input: AttributeInput }[] = []
  for (const object of template.object_types) {
    const ownerId = objectIdBySlug.get(object.slug)
    if (ownerId === undefined) throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Template object missing')
    for (const item of object.attributes) {
      const key = `${ownerId}:${item.slug}`
      if (existingAttrKeys.has(key)) continue
      const values = validateAttributeValue(item)
      const position = attrCountByObjectId.get(ownerId) ?? 0
      attrCountByObjectId.set(ownerId, position + 1)
      attributeRows.push({
        ...scope,
        objectTypeId: ownerId,
        slug: item.slug,
        name: item.name,
        description: item.description,
        type: item.type,
        config: values.config,
        isMulti: item.is_multi,
        isRequired: item.is_required,
        isUnique: item.is_unique,
        isIndexed: item.is_indexed,
        isSystem: item.is_system ?? false,
        sensitivity: item.sensitivity,
        defaultValue: values.defaultValue,
        position,
      })
      if (item.type === 'record_reference') {
        referenceAttributes.push({ ownerId, input: { ...item, objectType: object.slug, isSystem: item.is_system } })
      }
      existingAttrKeys.add(key)
      affected?.add(object.slug)
    }
  }
  if (attributeRows.length > 0) {
    try {
      await tx.attribute.createMany({ data: attributeRows })
    } catch (error) {
      if (isUniqueConstraint(error)) throw schemaConflict('attribute_slug')
      throw error
    }
    for (const ref of referenceAttributes) {
      await ensureBackingRelation(tx, tenant, ref.input, ref.ownerId, objectIdBySlug)
    }
    added.attributes += attributeRows.length
  }

  for (const object of template.object_types) {
    const ownerId = objectIdBySlug.get(object.slug)
    if (ownerId === undefined) throw new ServiceError(ErrorCode.SCHEMA_CONFLICT, 'Template object missing')
    for (const item of object.derived_attributes) {
      const key = `${ownerId}:${item.slug}`
      if (existingAttrKeys.has(key)) continue
      await defineDerivedAttributeBatch(tx, tenant, actor, {
        objectType: object.slug,
        slug: item.slug,
        name: item.name,
        description: item.description,
        type: item.type,
        config: item.config,
        isRequired: item.is_required,
        isIndexed: item.is_indexed,
        sensitivity: item.sensitivity,
        valueSource: item.value_source,
        derivationConfig: item.derivation_config,
      })
      existingAttrKeys.add(key)
      affected?.add(object.slug)
      added.attributes += 1
    }
  }

  for (const item of template.pipelines) {
    if (existingPipelineSlugs.has(item.slug)) continue
    await definePipelineBatch(tx, tenant, actor, {
      objectType: item.object_type,
      slug: item.slug,
      name: item.name,
      description: item.description,
      isDefault: item.is_default,
      stages: item.stages,
    })
    existingPipelineSlugs.add(item.slug)
    affected?.add(item.object_type)
    added.pipelines += 1
  }

  for (const object of template.object_types) {
    if (!created.has(object.slug)) continue
    await updateObjectTypeBatch(tx, tenant, actor, object.slug, {
      primaryAttribute: object.primary_attribute,
    })
    const rules = template.matching_rules[object.slug] ?? []
    await setMatchingRulesBatch(tx, tenant, actor, object.slug, rules)
    added.matchingRules += rules.length
  }
  return { added }
}

export async function applyTemplate(
  tx: SchemaTx,
  tenant: TenantRef,
  actor: AuditActor,
  slug: string,
): Promise<{ added: TemplateAdded }> {
  const affected = new Set<string>()
  const result = await applyTemplateBatch(tx, tenant, actor, slug, affected)
  if (total(result.added) === 0) return result
  await bumpSchemaVersion(tx, tenant, actor, [...affected])
  await writeAudit(tx, {
    organizationId: tenant.organizationId,
    teamId: tenant.teamId,
    actorType: actor.type,
    actorId: actor.id,
    onBehalfOf: actor.onBehalfOf,
    action: 'schema.template.apply',
    resourceType: 'template',
    resourceId: slug,
    outcome: 'success',
    reason: null,
    metadata: null,
    requestId: actor.requestId,
    ipAddress: null,
    userAgent: null,
  })
  return result
}
