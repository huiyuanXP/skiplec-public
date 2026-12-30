import type { ChatRequestScope, ChatResourceScope, ChatSourceScope } from './types'

/** The current-document scope the pi agent reads through its document tools. */
export function isDocumentScope(scope: ChatRequestScope | undefined | null): scope is ChatResourceScope {
  return !!scope && 'kind' in scope
}

/** The multi-note/course scope the server answers from. */
export function isSourceScope(scope: ChatRequestScope | undefined | null): scope is ChatSourceScope {
  return !!scope && ('note_ids' in scope || 'course_ids' in scope)
}

/** Empty source selections carry no scope. */
export function normalizeSourceScope(scope: ChatSourceScope | null | undefined): ChatSourceScope | null {
  if (!scope) return null
  const noteIds = scope.note_ids.filter(Boolean)
  const courseIds = scope.course_ids.filter(Boolean)
  if (noteIds.length === 0 && courseIds.length === 0) return null
  return { note_ids: noteIds, course_ids: courseIds }
}
