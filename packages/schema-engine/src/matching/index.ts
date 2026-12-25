export {
  matchingInputsChanged, matchingRulesNeedLinks, matchingTupleHash, matchingTuples,
  materializeMatchingKeys, materializeMatchingRecordBatch, refreshMatchingRecords,
  removeMatchingKeys, stageMatchingBootstrapBatch, validateMatchingRule,
  type FinalMatchingRecord,
} from './keys.js'
export { findMatches, type FindMatchesOptions } from './evaluate.js'
export type { FindMatchesInput, MatchCandidateFact, MatchEvidenceFact, MatchTuple } from './types.js'
