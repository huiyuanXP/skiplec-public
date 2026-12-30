import { accountSession } from '@/lib/accountSession'
import { apiService, type NoteProgress, type PaperProgress } from '@/services/api'

/** How long a loaded card stays fresh before the next hover requests it again. */
export const STUDY_CARD_CACHE_MS = 30_000

export type StudyData = NoteProgress | PaperProgress

interface CacheEntry {
  data: StudyData
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()
const pending = new Map<string, Promise<StudyData>>()

// The same account can sign back in while a previous session's request is still running.
let session = 0
accountSession.subscribe(() => {
  session += 1
  cache.clear()
  pending.clear()
})

export const studyKey = (kind: 'note' | 'paper', id: string) =>
  JSON.stringify([accountSession.getSnapshot(), session, kind, id])

export function readStudyCache(kind: 'note' | 'paper', id: string): StudyData | undefined {
  const key = studyKey(kind, id)
  const entry = cache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key)
    return undefined
  }
  return entry.data
}

function matchesId(kind: 'note' | 'paper', id: string, data: StudyData): boolean {
  return kind === 'note'
    ? (data as NoteProgress).task_id === id
    : (data as PaperProgress).paper_id === id
}

export function invalidateStudyCache(kind: 'note' | 'paper', id: string): void {
  cache.delete(studyKey(kind, id))
}

export function loadStudyData(
  kind: 'note' | 'paper',
  id: string,
  options?: { cache?: boolean },
): Promise<StudyData> {
  const key = studyKey(kind, id)
  const existing = pending.get(key)
  if (existing) return existing
  const keep = options?.cache !== false
  const request = (kind === 'note' ? apiService.getNoteProgress(id) : apiService.getPaperProgress(id))
    .then((data) => {
      const typed = data as StudyData
      if (!matchesId(kind, id, typed)) throw new Error('Study progress belongs to another item')
      if (keep && key === studyKey(kind, id)) {
        cache.set(key, { data: typed, expiresAt: Date.now() + STUDY_CARD_CACHE_MS })
      }
      return typed
    })
    .finally(() => {
      pending.delete(key)
    })
  pending.set(key, request)
  return request
}
