import {
  CrmRecordAssert, CrmRecordAt, CrmRecordCreate, CrmRecordCreateAdmission, CrmRecordDelete, CrmRecordGetInput,
  CrmRecordHistory, CrmRecordRestore, CrmRecordsQueryToolInput, CrmRecordUpdate, Filter,
  CrmRecordsBulkAssert, CrmRecordsCountToolInput, CrmRecordsGetMany,
} from '@deepcrm/schemas'

import { getManyRecords } from '../../services/record-collection.js'
import { readRecordCreateAdmission } from '../../services/record-create-admission.js'
import { getRecord } from '../../services/record-read.js'
import { countRecords, queryRecords } from '../../services/record-query.js'
import { enqueueBulkAssert } from '../../services/bulk-assert.js'
import { withFirstSource } from '../../services/record-source.js'
import {
  assertRecord, createRecord, deleteRecord, recordAt, recordHistory, restoreRecord, updateRecord,
} from '../../services/records.js'
import { withStaticApproval } from './approval.js'
import { defineStaticTool, type StaticToolRegistry } from './register.js'
import { okJson, taskCreated } from './result.js'

type ToolLink = {
  relation_type: string; to_record_id: string; data?: Record<string, unknown>; label?: string
}

function jsonResult(value: Record<string, unknown>) {
  return okJson(value)
}

function inlineLinks(links: readonly ToolLink[] | undefined) {
  return links?.map((link) => ({
    relationType: link.relation_type, toRecordId: link.to_record_id,
    ...(link.data === undefined ? {} : { data: link.data }),
    ...(link.label === undefined ? {} : { label: link.label }),
  }))
}

export function registerRecordTools(registry: StaticToolRegistry): void {
  defineStaticTool(registry, {
    name: 'crm_record_create_admission', title: 'Check record creation', group: 'records', access: 'standard',
    description: 'Check whether the current caller may start creating records of one object type. Returns allowed, approval_required or denied. Requires schema view. This is not a grant: create still checks current policy, fields and links. Unknown/archived types return UNKNOWN_OBJECT_TYPE.',
    input: CrmRecordCreateAdmission.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(
      await readRecordCreateAdmission(deps, ctx, args.object_type),
    ),
  })
  defineStaticTool(registry, {
    name: 'crm_record_create', title: 'Create record', group: 'records', access: 'standard',
    description: 'Create one record. Use crm_record_assert for sync-safe upserts. Inline links are atomic. source names the form, widget or import it came from (stored as first_source_*). Unique or block collisions return DUPLICATE_FOUND; warn matches return duplicates. Refused values return VALIDATION_FAILED.',
    input: CrmRecordCreate.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => {
      const data = args.source === undefined
        ? args.data : await withFirstSource(deps, ctx, args.object_type, args.data, args.source)
      const result = await createRecord(deps, ctx, {
        objectType: args.object_type, data, links: inlineLinks(args.links), owner: args.owner,
        visibility: args.visibility, visibleTo: args.visible_to, origin: args.origin, reason: args.reason,
        idempotencyKey: args.idempotency_key,
      })
      return jsonResult({
        record: result.record,
        ...(result.duplicates === undefined ? {} : { duplicates: result.duplicates }),
      })
    },
  })
  defineStaticTool(registry, {
    name: 'crm_record_update', title: 'Update record', group: 'records', access: 'standard',
    description: 'Patch attributes; null clears an attribute. Supply expected_version for concurrency protection. Metadata changes are policy enforced.',
    input: CrmRecordUpdate.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => {
      const result = await updateRecord(deps, ctx, {
        recordId: args.id, data: args.data, owner: args.owner, visibility: args.visibility,
        visibleTo: args.visible_to, origin: args.origin, expectedVersion: args.expected_version,
        reason: args.reason, idempotencyKey: args.idempotency_key,
      })
      return jsonResult({ record: result.record })
    },
  })
  defineStaticTool(registry, {
    name: 'crm_record_assert', title: 'Create or update record', group: 'records', access: 'standard',
    description: 'Create or patch by a unique attribute for sync/import writes. Multiple multi-value matches return DUPLICATE_FOUND. Inline links are atomic.',
    input: CrmRecordAssert.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => {
      const result = await assertRecord(deps, ctx, {
        objectType: args.object_type, matchAttribute: args.match_attribute, data: args.data,
        links: inlineLinks(args.links), owner: args.owner, reason: args.reason,
        idempotencyKey: args.idempotency_key,
      })
      return jsonResult({
        record: result.record, created: result.created,
        ...(result.duplicates === undefined ? {} : { duplicates: result.duplicates }),
      })
    },
  })
  defineStaticTool(registry, {
    name: 'crm_record_get', title: 'Read record', group: 'records', access: 'standard',
    description: 'Read visible active records by id/unique value. Recovery: include_deleted requires UUID id; returns deleted_at. Same policy/redaction. include_links shows active visible links. Errors: NOT_FOUND, ERASED, MERGED, POLICY_DENIED, APPROVAL_REQUIRED, VALIDATION_FAILED. Use query for lists.',
    input: CrmRecordGetInput.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await getRecord(deps, ctx, {
      id: args.id, objectType: args.object_type, matchAttribute: args.match_attribute, value: args.value,
      includeDeleted: args.include_deleted, includeLinks: args.include_links, includeTimeline: args.include_timeline,
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_records_query', title: 'Query records', group: 'records', access: 'standard',
    description: 'List active or record_state=deleted recoverable rows; excludes merged/erased. Same visibility/policy/redaction. Exact filters/sort/projection and bounded cursors. Changed state/scope/args: VALIDATION_FAILED. Read gates: POLICY_DENIED/APPROVAL_REQUIRED. Use get for UUIDs, search for fuzzy text.',
    input: CrmRecordsQueryToolInput.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await queryRecords(deps, ctx, {
      objectType: args.object_type, recordState: args.record_state,
      filter: args.filter === undefined ? undefined : Filter.parse(args.filter),
      sort: args.sort, attributes: args.attributes, includeTotal: args.include_total,
      cursor: args.cursor, limit: args.limit, prevalidated: true,
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_records_count', title: 'Count records', group: 'records', access: 'standard',
    description: 'Count visible records matching an exact structured filter. This shares crm_records_query policy and visibility rules and avoids pagination.',
    input: CrmRecordsCountToolInput.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await countRecords(deps, ctx, {
      objectType: args.object_type,
      filter: args.filter === undefined ? undefined : Filter.parse(args.filter),
      prevalidated: true,
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_records_get_many', title: 'Read records by id', group: 'records', access: 'standard',
    description: 'Fetch up to 100 visible records by id in input order. Hidden, unavailable, and foreign-tenant ids are reported only as missing.',
    input: CrmRecordsGetMany.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await getManyRecords(deps, ctx, args.ids)),
  })
  defineStaticTool(registry, {
    name: 'crm_records_bulk_assert', title: 'Bulk create or update records', group: 'records', access: 'standard',
    description: 'Queue 1–10,000 sync-safe record upserts by one unique attribute. Returns a Task immediately; poll tasks/get, then read tasks/result. Each row is independently reported.',
    input: CrmRecordsBulkAssert.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => {
      const result = await enqueueBulkAssert(deps, ctx, {
        objectType: args.object_type,
        matchAttribute: args.match_attribute,
        rows: args.rows.map((row) => ({ data: row.data, links: inlineLinks(row.links) })),
        reason: args.reason,
        idempotencyKey: args.idempotency_key,
      })
      return taskCreated(result.task)
    },
  })
  defineStaticTool(registry, {
    name: 'crm_record_delete', title: 'Delete record', group: 'records', access: 'explicit',
    description: 'Soft-delete a visible record and end links according to relation policy. Requires delete entitlement or approval.',
    input: CrmRecordDelete.in.shape,
    handler: withStaticApproval('crm_record_delete', CrmRecordDelete.in.shape, {
      resourceType: 'record',
      resourceId: (args) => args.id,
      reason: (args) => args.reason,
      message: (args) => `Approve deleting record '${args.id}'? Requires an admin.`,
    }, async (args, _mrtr, { deps, ctx }, approval) => {
      await deleteRecord(deps, ctx, {
        recordId: args.id, expectedVersion: args.expected_version, reason: args.reason,
      }, approval)
      return jsonResult({ deleted: true })
    }),
  })
  defineStaticTool(registry, {
    name: 'crm_record_restore', title: 'Restore record', group: 'records', access: 'standard',
    description: 'Restore a soft-deleted record and recoverable links. Restore conflicts identify a current unique-key holder.',
    input: CrmRecordRestore.in.shape,
    handler: withStaticApproval('crm_record_restore', CrmRecordRestore.in.shape, {
      resourceType: 'record',
      resourceId: (args) => args.id,
      message: (args) => `Approve restoring record '${args.id}'? Requires an admin.`,
    }, async (args, _mrtr, { deps, ctx }, approval) => {
      const result = await restoreRecord(deps, ctx, {
        recordId: args.id,
      }, approval)
      return jsonResult({ record: result.record })
    }),
  })
  defineStaticTool(registry, {
    name: 'crm_record_at', title: 'Read record at a point in time', group: 'records', access: 'standard',
    description: 'Reconstruct visible record values and reference links at an ISO timestamp from change history.',
    input: CrmRecordAt.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(
      await recordAt(deps, ctx, { recordId: args.id, at: args.at }),
    ),
  })
  defineStaticTool(registry, {
    name: 'crm_record_history', title: 'Read record history', group: 'records', access: 'standard',
    description: 'Read field-level history for one visible record. Cursor is bound to id, attributes and limit.',
    input: CrmRecordHistory.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await recordHistory(deps, ctx, {
      recordId: args.id, attributes: args.attributes, cursor: args.cursor, limit: args.limit,
    })),
  })
}
