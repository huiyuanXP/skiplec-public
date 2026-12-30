import { apiService } from './api'

export const COMPOSITE_NOTE_ID = /\.(?:md|html)$/i
export type LegacyNoteIds = Readonly<Record<string, string | null>>

export function paperChatKey(taskId: string): string {
  return `paper/${taskId}`
}

const CONFLICT_PREFIX = 'swl_chat_note_conflict:'

export function hasLegacyNoteConflict(noteId: string): boolean {
  return localStorage.getItem(CONFLICT_PREFIX + noteId) !== null
}

/** A collision stays ambiguous after a neighbor is purged, even on another page load. */
export function resolveLegacyNoteId(noteId: string, ids: LegacyNoteIds, stable = false): string | null {
  if (!COMPOSITE_NOTE_ID.test(noteId)) return noteId
  if (hasLegacyNoteConflict(noteId)) return null
  const owner = ids[noteId]
  if (owner === null) localStorage.setItem(CONFLICT_PREFIX + noteId, '1')
  // v2 drafts represented a literal task id or a paper, never a filename alias for a different task.
  if (stable && owner && owner !== noteId) {
    const suffix = '-note.md'
    if (!noteId.endsWith(suffix) || owner !== paperChatKey(noteId.slice(0, -suffix.length))) return null
  }
  return owner ?? null
}

let loading: Promise<LegacyNoteIds> | null = null

/** Share one authenticated scan between draft and session import. A later retry gets fresh evidence. */
export function loadLegacyNoteIds(): Promise<LegacyNoteIds> {
  if (loading) return loading
  const request = apiService.listChatNoteIds()
  loading = request
  const clear = () => {
    if (loading === request) loading = null
  }
  void request.then(clear, clear)
  return request
}
