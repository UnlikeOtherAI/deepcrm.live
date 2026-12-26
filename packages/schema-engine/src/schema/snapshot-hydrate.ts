import type {
  Attribute,
  AttributeDerivation,
  AttributeDerivationDependency,
  AttributeGroup,
  List,
  MatchingRule,
  MatchingRuleGeneration,
  ObjectType,
  Pipeline,
  PipelineStage,
  RelationType,
  TenantRef,
  View,
} from '@deepcrm/db'

export type LoadedAttrRow = Attribute & {
  derivation?: (AttributeDerivation & { dependencies: AttributeDerivationDependency[] }) | null
}

export type TeamVersion = { id: string; schemaVersion: number }
export type MetadataRows = {
  objectTypes: Array<ObjectType & { attributes: LoadedAttrRow[]; attributeGroups?: AttributeGroup[] }>
  relationTypes: RelationType[]
  allRelationTypes?: RelationType[]
  pipelines: Array<Pipeline & { stages: PipelineStage[] }>
  lists: Array<List & { attributes: Attribute[] }>
  views: View[]
  matchingRules: Array<MatchingRule & { generation: MatchingRuleGeneration }>
}
export type SchemaLoadSource = {
  readVersion: (tenant: TenantRef) => Promise<TeamVersion | null>
  readMetadata: (tenant: TenantRef) => Promise<MetadataRows>
}

type JsonDates<T> = {
  [K in keyof T]: T[K] extends Date
    ? string
    : T[K] extends Date | null
      ? string | null
      : T[K]
}

type RawDepRow = JsonDates<AttributeDerivationDependency>
type RawDerivationRow = JsonDates<AttributeDerivation> & { dependencies: RawDepRow[] }
type RawAttrRow = JsonDates<Attribute> & { derivation?: RawDerivationRow | null }
type RawGroupRow = JsonDates<AttributeGroup>
type RawObjectTypeRow = JsonDates<ObjectType> & {
  attributes: RawAttrRow[]
  attributeGroups: RawGroupRow[]
}
type RawRelationTypeRow = JsonDates<RelationType>
type RawPipelineStageRow = JsonDates<PipelineStage>
type RawPipelineRow = JsonDates<Pipeline> & { stages: RawPipelineStageRow[] }
type RawListRow = JsonDates<List> & { attributes: JsonDates<Attribute>[] }
type RawViewRow = JsonDates<View>
type RawGenerationRow = JsonDates<MatchingRuleGeneration>
type RawMatchingRuleRow = JsonDates<MatchingRule> & { generation: RawGenerationRow }

export type RawSnapshot = {
  id: string
  schemaVersion: number
  objectTypes: RawObjectTypeRow[]
  allRelationTypes: RawRelationTypeRow[]
  pipelines: RawPipelineRow[]
  lists: RawListRow[]
  views: RawViewRow[]
  matchingRules: RawMatchingRuleRow[]
}

function asDate(value: string): Date {
  return new Date(value)
}

function asNullableDate(value: string | null): Date | null {
  return value === null ? null : new Date(value)
}

function hydrateDerivation(raw: RawDerivationRow | null | undefined): LoadedAttrRow['derivation'] {
  if (raw === undefined) return undefined
  if (raw === null) return null
  return {
    ...raw,
    lastRefreshedAt: asNullableDate(raw.lastRefreshedAt),
    createdAt: asDate(raw.createdAt),
    updatedAt: asDate(raw.updatedAt),
    dependencies: raw.dependencies.map((dep) => ({
      ...dep,
      createdAt: asDate(dep.createdAt),
    })),
  }
}

function hydrateAttribute(raw: RawAttrRow): LoadedAttrRow {
  const { derivation, ...rest } = raw
  return {
    ...rest,
    archivedAt: asNullableDate(raw.archivedAt),
    createdAt: asDate(raw.createdAt),
    updatedAt: asDate(raw.updatedAt),
    ...(derivation === undefined ? {} : { derivation: hydrateDerivation(derivation) }),
  }
}

export function hydrateSnapshot(raw: RawSnapshot): { team: TeamVersion; rows: MetadataRows } {
  const objectTypes: MetadataRows['objectTypes'] = raw.objectTypes.map((ot) => ({
    ...ot,
    archivedAt: asNullableDate(ot.archivedAt),
    createdAt: asDate(ot.createdAt),
    updatedAt: asDate(ot.updatedAt),
    attributes: ot.attributes.map(hydrateAttribute),
    attributeGroups: ot.attributeGroups.map((g) => ({
      ...g,
      archivedAt: asNullableDate(g.archivedAt),
      createdAt: asDate(g.createdAt),
      updatedAt: asDate(g.updatedAt),
    })),
  }))

  const allRelationTypes: RelationType[] = raw.allRelationTypes.map((rt) => ({
    ...rt,
    archivedAt: asNullableDate(rt.archivedAt),
    createdAt: asDate(rt.createdAt),
    updatedAt: asDate(rt.updatedAt),
  }))
  const relationTypes = allRelationTypes.filter((rt) => rt.archivedAt === null)

  const pipelines: MetadataRows['pipelines'] = raw.pipelines.map((p) => ({
    ...p,
    archivedAt: asNullableDate(p.archivedAt),
    createdAt: asDate(p.createdAt),
    updatedAt: asDate(p.updatedAt),
    stages: p.stages.map((s) => ({
      ...s,
      archivedAt: asNullableDate(s.archivedAt),
      createdAt: asDate(s.createdAt),
      updatedAt: asDate(s.updatedAt),
    })),
  }))

  const lists: MetadataRows['lists'] = raw.lists.map((l) => ({
    ...l,
    lastEvaluatedAt: asNullableDate(l.lastEvaluatedAt),
    createdAt: asDate(l.createdAt),
    updatedAt: asDate(l.updatedAt),
    attributes: l.attributes.map((a) => ({
      ...a,
      archivedAt: asNullableDate(a.archivedAt),
      createdAt: asDate(a.createdAt),
      updatedAt: asDate(a.updatedAt),
    })),
  }))

  const views: View[] = raw.views.map((v) => ({
    ...v,
    createdAt: asDate(v.createdAt),
    updatedAt: asDate(v.updatedAt),
  }))

  const matchingRules: MetadataRows['matchingRules'] = raw.matchingRules.map((mr) => ({
    ...mr,
    createdAt: asDate(mr.createdAt),
    generation: {
      ...mr.generation,
      keysReadyAt: asNullableDate(mr.generation.keysReadyAt),
      createdAt: asDate(mr.generation.createdAt),
      activatedAt: asNullableDate(mr.generation.activatedAt),
    },
  }))

  return {
    team: { id: raw.id, schemaVersion: raw.schemaVersion },
    rows: {
      objectTypes,
      relationTypes,
      allRelationTypes,
      pipelines,
      lists,
      views,
      matchingRules,
    },
  }
}
