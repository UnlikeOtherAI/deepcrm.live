import { CrmIntakeSubmit, CrmProposalDecide, CrmProposalsList } from '@deepcrm/schemas'

import { submitIntake } from '../../services/intake.js'
import { decideProposal } from '../../services/proposal-decide.js'
import { listProposals } from '../../services/proposals.js'
import { defineStaticTool, type StaticToolRegistry } from './register.js'
import { ok } from './result.js'

function jsonResult(value: Record<string, unknown>) {
  return ok(value, JSON.stringify(value))
}

export function registerIntakeTools(registry: StaticToolRegistry): void {
  defineStaticTool(registry, {
    name: 'crm_intake_submit', title: 'Record a form or chat submission', group: 'records', access: 'explicit',
    description: 'A data subject\'s own form or chat submission, subject-attested only. No email/phone match creates the person; one match pairs (fills empty fields, adds new emails/phones beside); else a pending match. Logs the activity and note. Never refused for pending proposals. Returns outcome and record_id.',
    input: CrmIntakeSubmit.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await submitIntake(deps, ctx, args)),
  })
  defineStaticTool(registry, {
    name: 'crm_proposals_list', title: 'List proposals', group: 'records', access: 'standard',
    description: 'List what form or chat submissions proposed: amendments (one field: proposed vs current value) and unresolved matches (candidates, submitted values), with latest source and count. Newest 5 per field or email/phone and 1,000 per team stay pending, older superseded. Decide with crm_proposal_decide.',
    input: CrmProposalsList.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await listProposals(deps, ctx, args)),
  })
  defineStaticTool(registry, {
    name: 'crm_proposal_decide', title: 'Decide proposal', group: 'records', access: 'standard',
    description: 'Approve or reject a pending or superseded proposal as yourself. Approving an amendment writes its value (expected_version guards it); approving a match pairs it with record_id or creates the person. Rejecting writes nothing. NOT_FOUND once decided.',
    input: CrmProposalDecide.in.shape,
    handler: async (args, _mrtr, _extra, { deps, ctx }) => jsonResult(await decideProposal(deps, ctx, args)),
  })
}
