import { ApiError } from '../services/api/client'
import { undoConflictReason, type UndoConflictReason } from '../services/api/knowledgeApi'
import { describeApiError } from './describeApiError'
import { explainError } from './providerErrors'

export type UndoTranslate = (key: string, options?: Record<string, unknown>) => string

/** Locale key for each reason undoing a knowledge change can be refused. */
export const UNDO_CONFLICT_MESSAGES: Record<UndoConflictReason, string> = {
  term_taken: 'Another knowledge point now uses the original term. Rename it first.',
  target_missing: 'The point it was merged into no longer exists.',
  merged_again: 'These points were merged again later. Undo the later merge first.',
  relation_cycle: 'Undoing this would create a cycle of relations. Remove the newer relation first.',
}

const CHANGE_GONE_MESSAGE = 'This change was already undone or is older than 7 days.'

/** The message shown when undoing or restoring a knowledge change fails. */
export function undoFailureMessage(error: unknown, t: UndoTranslate): string {
  if (error instanceof ApiError && error.statusCode === 404) return t(CHANGE_GONE_MESSAGE)
  const reason = undoConflictReason(error)
  if (reason) return t(UNDO_CONFLICT_MESSAGES[reason])
  return explainError(describeApiError(error, 'knowledge-undo'), t)
}
