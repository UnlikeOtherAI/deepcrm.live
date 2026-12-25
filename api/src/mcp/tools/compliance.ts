import {
  CrmSuppressionAdd,
  CrmSuppressionCheck,
  CrmSuppressionList,
  CrmSuppressionRemove,
  CrmRecordErase,
  CrmWriteGuardSet,
} from '@deepcrm/schemas'

import {
  addSuppression,
  checkSuppression,
  listSuppressions,
  removeSuppression,
  setWriteGuard,
} from '../../services/compliance.js'
import { eraseCrmRecord } from '../../services/erasure.js'
import { withStaticApproval } from './approval.js'
import { defineStaticTool, type StaticToolRegistry } from './register.js'
import { ok } from './result.js'

function jsonResult(value: Record<string, unknown>) {
  return ok(value, JSON.stringify(value))
}

export function registerComplianceTools(registry: StaticToolRegistry): void {
  defineStaticTool(registry, {
    name: 'crm_suppression_add', title: 'Add suppression', group: 'compliance', access: 'standard',
    description: 'Add a hashed suppression entry. Use for objections, erasure, bounces, and manual channel holds. Values are normalized in memory and never stored raw.',
    input: CrmSuppressionAdd.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await addSuppression(deps, ctx, args)),
  })
  defineStaticTool(registry, {
    name: 'crm_suppression_check', title: 'Check suppression', group: 'compliance', access: 'standard',
    description: 'Call before outbound contact on the exact channel. all entries and unexpired channel entries suppress; expired entries return suppressed false.',
    input: CrmSuppressionCheck.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await checkSuppression(deps, ctx, args)),
  })
  defineStaticTool(registry, {
    name: 'crm_suppression_list', title: 'List suppressions', group: 'compliance', access: 'standard',
    description: 'List suppression metadata and hashes only. Use filters to inspect compliance state; raw suppressed values are never returned.',
    input: CrmSuppressionList.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await listSuppressions(deps, ctx, args)),
  })
  defineStaticTool(registry, {
    name: 'crm_suppression_remove', title: 'Remove suppression', group: 'compliance', access: 'explicit',
    description: 'Remove one hashed suppression entry by value and channel. This is owner approval-gated because it may re-enable outbound contact.',
    input: CrmSuppressionRemove.in.shape,
    handler: withStaticApproval('crm_suppression_remove', CrmSuppressionRemove.in.shape, {
      resourceType: 'suppression',
      reason: (args) => args.reason,
      message: () => 'Approve removing this suppression entry? Requires an owner.',
    }, async (args, _mrtr, { deps, ctx }, approval) => jsonResult(
      await removeSuppression(deps, ctx, args, approval),
    )),
  })
  defineStaticTool(registry, {
    name: 'crm_record_erase', title: 'Erase record', group: 'compliance', access: 'explicit',
    description: 'Right-to-erasure operation. Suppresses contact facts first, scrubs record, link data, list entry data, historical values, search, keys, and grants, emits record.erased, and leaves a permanent ERASED tombstone. Owner approval-gated and irreversible.',
    input: CrmRecordErase.in.shape,
    handler: withStaticApproval('crm_record_erase', CrmRecordErase.in.shape, {
      resourceType: 'record',
      resourceId: (args) => args.id,
      reason: (args) => args.reason,
      message: () => 'Approve irreversible record erasure? Requires an owner.',
    }, async (args, _mrtr, { deps, ctx }, approval) => jsonResult(
      await eraseCrmRecord(deps, ctx, args, approval),
    )),
  })
  defineStaticTool(registry, {
    name: 'crm_write_guard_set', title: 'Set write guard', group: 'compliance', access: 'explicit',
    description: 'Set rejected origins, require_origin, and app keys forced to team-visible writes. Owner-only; rejected writes return ORIGIN_REJECTED or VISIBILITY_REJECTED.',
    input: CrmWriteGuardSet.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await setWriteGuard(deps, ctx, args)),
  })
}
