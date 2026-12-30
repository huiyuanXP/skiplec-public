/** Pure helpers behind the global search and the note the page opens: fuzzy title matching and recent lists. */

import type { HtmlNoteView } from './types'

export const RECENT_NOTES_STORAGE_KEY = 'skiplec.notes.recent'
export const RECENT_SEARCHES_STORAGE_KEY = 'skiplec.notes.recentSearches'
export const LAST_NOTE_BY_COURSE_STORAGE_KEY = 'skiplec.notes.lastByCourse'
export const MAX_RECENT_NOTES = 10
export const MAX_RECENT_SEARCHES = 8

interface RecentNoteRef {
  taskId: string
  fileName: string
}

function readList(key: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeList(key: string, values: unknown[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(values))
  } catch {
    // Recents then last for this session only.
  }
}

const isRecentNoteRef = (value: unknown): value is RecentNoteRef =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as RecentNoteRef).taskId === 'string' &&
  typeof (value as RecentNoteRef).fileName === 'string'

/** Records the note as the most recently opened one, keeping at most `MAX_RECENT_NOTES`. */
export function recordRecentNote(note: RecentNoteRef): void {
  const rest = readList(RECENT_NOTES_STORAGE_KEY)
    .filter(isRecentNoteRef)
    .filter((item) => item.taskId !== note.taskId || item.fileName !== note.fileName)
  writeList(
    RECENT_NOTES_STORAGE_KEY,
    [{ taskId: note.taskId, fileName: note.fileName }, ...rest].slice(0, MAX_RECENT_NOTES),
  )
}

/** Most recently opened first; notes that no longer exist are skipped. */
export function loadRecentNotes(notes: HtmlNoteView[]): HtmlNoteView[] {
  const byKey = new Map(notes.map((note) => [`${note.taskId}/${note.fileName}`, note]))
  return readList(RECENT_NOTES_STORAGE_KEY)
    .filter(isRecentNoteRef)
    .map((item) => byKey.get(`${item.taskId}/${item.fileName}`))
    .filter((note): note is HtmlNoteView => note !== undefined)
}

type LastNoteByCourse = Record<string, string>

function writeLastNoteByCourse(map: LastNoteByCourse): void {
  try {
    localStorage.setItem(LAST_NOTE_BY_COURSE_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // The last note then lasts for this session only.
  }
}

function readLastNoteByCourse(notes: HtmlNoteView[]): LastNoteByCourse {
  let raw: string | null
  try {
    raw = localStorage.getItem(LAST_NOTE_BY_COURSE_STORAGE_KEY)
  } catch {
    return {}
  }
  if (raw === null) {
    const migrated: LastNoteByCourse = {}
    for (const note of loadRecentNotes(notes)) {
      const key = note.courseId ?? ''
      if (!(key in migrated)) migrated[key] = note.taskId
    }
    writeLastNoteByCourse(migrated)
    return migrated
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const result: LastNoteByCourse = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

/** The note last opened in a course, while it is still listed in that course. */
export function lastNoteOfCourse(notes: HtmlNoteView[], courseId: string | null): HtmlNoteView | undefined {
  const taskId = readLastNoteByCourse(notes)[courseId ?? '']
  if (!taskId) return undefined
  return notes.find((note) => note.taskId === taskId && (note.courseId ?? null) === courseId)
}

/** Records the note as the one last opened in its course. */
export function recordLastNoteOfCourse(notes: HtmlNoteView[], courseId: string | null, taskId: string): void {
  const map = readLastNoteByCourse(notes)
  map[courseId ?? ''] = taskId
  writeLastNoteByCourse(map)
}

function recentSearchKey(account: string) {
  return `${RECENT_SEARCHES_STORAGE_KEY}:${encodeURIComponent(account)}`
}

export function recordRecentSearch(account: string, query: string): void {
  const value = query.trim()
  if (!value) return
  const rest = loadRecentSearches(account).filter((item) => item !== value)
  writeList(recentSearchKey(account), [value, ...rest].slice(0, MAX_RECENT_SEARCHES))
}

export function loadRecentSearches(account: string): string[] {
  const key = recentSearchKey(account)
  try {
    const legacy = localStorage.getItem(RECENT_SEARCHES_STORAGE_KEY)
    if (legacy !== null) {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, legacy)
      localStorage.removeItem(RECENT_SEARCHES_STORAGE_KEY)
    }
  } catch {
    // Keep the original history available for migration when storage becomes writable.
  }
  return readList(key)
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .slice(0, MAX_RECENT_SEARCHES)
}

/**
 * Scores how well `query` matches `text` (higher is better), or `null` when it does not match.
 * A substring match always outranks a scattered subsequence match; earlier and word-start matches rank higher.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return null
  const haystack = text.toLocaleLowerCase()
  const at = haystack.indexOf(needle)
  if (at >= 0) {
    const wordStart = at === 0 || /[\s\-_./]/.test(haystack[at - 1])
    return 10_000 - at + (at === 0 ? 500 : wordStart ? 200 : 0)
  }
  let position = 0
  let gaps = 0
  let previous = -1
  for (const char of needle) {
    if (/\s/.test(char)) continue
    const found = haystack.indexOf(char, position)
    if (found < 0) return null
    if (previous >= 0) gaps += found - previous - 1
    previous = found
    position = found + 1
  }
  return Math.max(1, 1_000 - gaps)
}

/** Notes whose title matches `query`, best match first; equal scores keep the given order. */
export function fuzzyMatchNotes(notes: HtmlNoteView[], query: string, limit = 8): HtmlNoteView[] {
  return notes
    .map((note, order) => ({ note, order, score: fuzzyScore(query, note.title) }))
    .filter((entry): entry is { note: HtmlNoteView; order: number; score: number } => entry.score !== null)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((entry) => entry.note)
}
