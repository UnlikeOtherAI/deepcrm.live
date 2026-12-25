import {
  CrmListAdd,
  CrmListCreate,
  CrmListEntries,
  CrmListRemove,
  CrmListStatus,
  CrmListUpdate,
  CrmViewDelete,
  CrmViewRun,
  CrmViewSaveToolInput,
  Filter,
} from '@deepcrm/schemas'

import {
  addListEntries,
  createList,
  deleteView,
  listStatus,
  listEntries,
  removeListEntries,
  runView,
  saveView,
  updateList,
} from '../../services/lists.js'
import { defineStaticTool, type StaticToolRegistry } from './register.js'
import { ok } from './result.js'

function jsonResult(value: Record<string, unknown>) {
  return ok(value, JSON.stringify(value))
}

export function registerListTools(registry: StaticToolRegistry): void {
  defineStaticTool(registry, {
    name: 'crm_list_create', title: 'Create list', group: 'lists-views', access: 'standard',
    description: 'Create a curated single-object or mixed-record list with optional typed entry attributes. Entry metadata uses the same validation rules as record data. Errors: policy denial, unknown object type, or schema conflict.',
    input: CrmListCreate.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await createList(deps, ctx, {
      slug: args.slug, name: args.name, description: args.description,
      kind: args.kind, objectType: args.object_type, filter: args.filter, attributes: args.attributes,
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_list_update', title: 'Update list', group: 'lists-views', access: 'standard',
    description: 'Update list metadata; for dynamic lists, replacing filter schedules a membership refresh and advances evaluation_version. Static lists reject filter changes.',
    input: CrmListUpdate.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await updateList(deps, ctx, {
      list: args.list, name: args.name, description: args.description, filter: args.filter,
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_list_status', title: 'Read list status', group: 'lists-views', access: 'standard',
    description: 'Read dynamic-list evaluation state, object scope, filter, version, error code and last completed evaluation time.',
    input: CrmListStatus.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await listStatus(deps, ctx, args.list)),
  })
  defineStaticTool(registry, {
    name: 'crm_list_add', title: 'Add records to list', group: 'lists-views', access: 'standard',
    description: 'Add visible live records to a curated list. Data is validated against list attributes; existing memberships are unchanged and excluded from added. Errors: policy denial, NOT_FOUND, or invalid object type/data.',
    input: CrmListAdd.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await addListEntries(deps, ctx, {
      list: args.list,
      entries: args.entries.map((entry) => ({ recordId: entry.record_id, data: entry.data })),
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_list_remove', title: 'Remove records from list', group: 'lists-views', access: 'standard',
    description: 'Remove visible record memberships from a curated list. Missing memberships are ignored. Errors: policy denial or NOT_FOUND for the list or a hidden/foreign record.',
    input: CrmListRemove.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await removeListEntries(
      deps, ctx, args.list, args.record_ids,
    )),
  })
  defineStaticTool(registry, {
    name: 'crm_list_entries', title: 'Read list entries', group: 'lists-views', access: 'standard',
    description: 'Read a cursor page of list entries joined to visible, policy-permitted live records. Entry attributes and record data are redacted independently. Errors: policy denial, NOT_FOUND, or cursor mismatch.',
    input: CrmListEntries.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await listEntries(deps, ctx, {
      list: args.list, cursor: args.cursor, limit: args.limit,
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_view_save', title: 'Save view', group: 'lists-views', access: 'standard',
    description: 'Create or replace a reusable structured record query. Filters, sort keys and projected attributes are validated against the active schema. Exact replays are no-ops. Errors: policy denial or invalid query metadata.',
    input: CrmViewSaveToolInput.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await saveView(deps, ctx, {
      slug: args.slug, name: args.name, objectType: args.object_type,
      filter: Filter.parse(args.filter), sort: args.sort, attributes: args.attributes,
      description: args.description,
    })),
  })
  defineStaticTool(registry, {
    name: 'crm_view_run', title: 'Run view', group: 'lists-views', access: 'standard',
    description: 'Run a saved view with current row visibility, policy and attribute redaction. The opaque cursor is bound to the saved definition. Use crm_records_query for an ad hoc filter. Errors: policy denial, NOT_FOUND, or cursor mismatch.',
    input: CrmViewRun.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await runView(
      deps, ctx, args.view, args.cursor, args.limit,
    )),
  })
  defineStaticTool(registry, {
    name: 'crm_view_delete', title: 'Delete view', group: 'lists-views', access: 'standard',
    description: 'Delete a saved view by slug and invalidate the schema resource version. This does not delete records. Errors: policy denial or NOT_FOUND.',
    input: CrmViewDelete.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await deleteView(deps, ctx, args.view)),
  })
}
