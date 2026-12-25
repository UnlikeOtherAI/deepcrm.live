import {
  CrmDataQuality,
  CrmMergeRecords,
  CrmUnmerge,
} from '@deepcrm/schemas'

import { mergeRecords, unmergeRecords } from '../../services/merge.js'
import { dataQualityReport } from '../../services/quality.js'
import { withStaticApproval } from './approval.js'
import { defineStaticTool, type StaticToolRegistry } from './register.js'
import { ok } from './result.js'

export function registerQualityTools(registry: StaticToolRegistry): void {
  defineStaticTool(registry, {
    name: 'crm_data_quality', title: 'Check data quality', group: 'search-quality', access: 'standard',
    description: 'Find visible records with missing required values, stale activity, required-relation orphans, or duplicate values on unique attributes. Each bucket includes a reusable crm_records_query filter.',
    input: CrmDataQuality.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => {
      const result = await dataQualityReport(deps, ctx, {
        ...(args.object_type === undefined ? {} : { objectType: args.object_type }),
        staleDays: args.stale_days,
      })
      return ok(result, JSON.stringify(result))
    },
  })
  defineStaticTool(registry, {
    name: 'crm_merge_records', title: 'Merge records', group: 'search-quality', access: 'explicit',
    description: 'Merge visible same-type duplicates into one survivor. Re-points links and lists, moves surviving unique keys, and leaves reversible redirects. Requires merge entitlement; use crm_find_duplicates first.',
    input: CrmMergeRecords.in.shape,
    handler: withStaticApproval('crm_merge_records', CrmMergeRecords.in.shape, {
      resourceType: 'merge',
      resourceId: (args) => args.survivor_id,
      reason: (args) => args.reason,
      message: (args) => `Approve merging ${args.merged_ids.length} record(s) into '${args.survivor_id}'? Requires an admin.`,
    }, async (args, _mrtr, { deps, ctx }, approval) => {
      const result = await mergeRecords(deps, ctx, {
        survivorId: args.survivor_id,
        mergedIds: args.merged_ids,
        ...(args.field_choices === undefined ? {} : { fieldChoices: args.field_choices }),
        reason: args.reason,
      }, approval)
      return ok(result, JSON.stringify(result))
    }),
  })
  defineStaticTool(registry, {
    name: 'crm_unmerge', title: 'Undo merge', group: 'search-quality', access: 'explicit',
    description: 'Undo one crm_merge_records operation from its merge_change_id. Restores records, links, lists, and derived keys atomically; returns conflicts without partial restoration.',
    input: CrmUnmerge.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => {
      const result = await unmergeRecords(deps, ctx, {
        mergeChangeId: args.merge_change_id,
        reason: args.reason,
      })
      return ok(result, JSON.stringify(result))
    },
  })
}
