import type { ActorContext } from '@deepcrm/schemas'

import type { ResolvedLinkOperation } from '../links/types.js'
import type { MatchCandidateFact } from '../matching/index.js'
import type { LoadedSchema } from '../schema/load.js'
import type { RecordTx } from '../schema/tx.js'
import type { ChangeIntent, ChangeWriteTeamState } from './changes.js'
import type { JsonValue } from './json.js'
import type { RecordMetadataInput } from './metadata.js'
import type { LinkIntent } from './types.js'
import type { QueryPolicyHints } from './visibility.js'
import type { WriteGuardPolicy } from './write-guard.js'

export type RecordData = Record<string, JsonValue>

export type LinkWriter = {
  apply(
    tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, recordId: string, linkOps: readonly LinkIntent[],
  ): Promise<LinkWriteResult>
  delete(tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, recordId: string): Promise<LinkWriteResult>
  restore(
    tx: RecordTx, ctx: ActorContext, schema: LoadedSchema, recordId: string, deleteSnapshot: JsonValue,
  ): Promise<LinkWriteResult>
}

export type LinkWriteResult = {
  changes: readonly ChangeIntent[]
  touchedRecordIds: readonly string[]
  snapshot?: JsonValue
}

export type AssertResolvedAction =
  | { action: 'create'; objectTypeId: string; recordId: null }
  | { action: 'edit'; objectTypeId: string; recordId: string }

export type AssertResolvedActionHandler = (resolution: AssertResolvedAction) => Promise<void>

export type StoredRecordRow = {
  id: string
  objectTypeId: string
  version: number
  data: unknown
  displayName: string
  ownerType: 'human' | 'agent' | 'system' | null
  ownerId: string | null
  visibility: 'team' | 'users' | 'private'
  createdOnBehalfOf: string | null
  origin: string | null
  lastActivityAt: Date | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
}

export type RecordWriteResult = {
  record: Omit<StoredRecordRow, 'data'> & { data: RecordData }
  created: boolean
  changed: boolean
  changes: readonly ChangeIntent[]
  sequences: readonly number[]
  touchedRecordIds: readonly string[]
  duplicates: readonly MatchCandidateFact[]
  teamState?: ChangeWriteTeamState
}

export type InlineLinkInput = {
  relationType: string
  toRecordId: string
  data?: Record<string, unknown>
  label?: string
}

export type InlineLinkAuthorizer = (resolved: ResolvedLinkOperation, link: InlineLinkInput) => Promise<void>

export type CreateRecordInput = {
  objectType: string
  data: Record<string, unknown>
  links?: readonly InlineLinkInput[]
  inlineLinkAuthorizer?: InlineLinkAuthorizer
  authorizeLocked?: () => Promise<void>
  resolvePolicyHints?: () => QueryPolicyHints | undefined
  reason?: string
  policyHints?: QueryPolicyHints
  writeGuard?: WriteGuardPolicy
} & RecordMetadataInput

export type UpdateRecordInput = {
  recordId: string
  data: Record<string, unknown>
  links?: readonly InlineLinkInput[]
  inlineLinkAuthorizer?: InlineLinkAuthorizer
  expectedVersion?: number
  reason?: string
  policyHints?: QueryPolicyHints
  writeGuard?: WriteGuardPolicy
  requireVisible?: boolean
  authorizeLoadedRecord?: (record: { id: string; objectTypeId: string }) => Promise<void>
  /** `waived` only for the three system consent attributes (schema-engine §4d′). */
  originRequirement?: 'waived'
} & RecordMetadataInput

export type AssertRecordInput = CreateRecordInput & { matchAttribute: string; expectedVersion?: number }
