import { explainError, type ProviderErrorTranslate } from '../../lib/providerErrors'
import type { QuickCheckFailure, QuickCheckFailureInfo } from './quickCheckStore'

/** Translation keys saying what went wrong and what to do about it. */
export const FAILURE_MESSAGES: Record<QuickCheckFailure, string> = {
  save: 'The note could not be saved, so no questions were written. Save the note and try again.',
  unverified: 'The saved note could not be verified. Try again.',
  changed: 'This note was updated elsewhere. The latest version is loaded. Choose a chapter again to write questions.',
  reload: 'This note was updated elsewhere. The latest version could not be loaded. Try again.',
  ungrounded: 'None of the questions the model wrote passed the checks against this chapter. Try again.',
  malformed: "The model's reply was not a usable set of questions. Try again.",
  unjudged: 'The model could not grade this answer. Your input is kept; try again.',
  balance: 'Insufficient balance for this model call. Top up, then try again.',
  timeout: 'The model took too long to respond. Try again.',
  settled: 'This question was already closed elsewhere; its saved result is shown.',
  missing: 'These questions or their chapter are no longer there. Reload and try again.',
  unavailable: 'The service is temporarily unavailable. Try again.',
  replaced: 'This chapter has a newer set of questions, shown here.',
  failed: 'The request failed. Check the connection and try again.',
}

/** The explanation a card or question shows for its last failed request. */
export function quickCheckFailureMessage(
  failure: QuickCheckFailureInfo,
  t: ProviderErrorTranslate,
): string {
  return failure.agent ? explainError(failure.agent, t) : t(FAILURE_MESSAGES[failure.reason])
}
