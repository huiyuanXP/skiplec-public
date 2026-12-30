import { API_BASE_URL, ApiError, authFetch } from './api'
import type { OutlineFallback, ScreenshotFailure } from './api/types'

export interface NoteContent {
  task_id: string
  format: string
  content: string
  version: number
  updated_at: string | null
  /** True when the note came from the chaptered pipeline (it has an outline), so chapters can be regenerated. */
  chaptered?: boolean
  /** Present when the note's outline was split deterministically instead of by the model. */
  outline_fallback?: OutlineFallback | null
  /** Readers need the failure reason until the missing recording screenshots are restored. */
  screenshot_failure?: ScreenshotFailure | null
  /** Seconds that timestamp jumps can be off by when the recording's transcript has no sentence timings. */
  transcript_coarse_seconds?: number | null
}

/**
 * Fetch note content with version info for the editor.
 * Used to initialize TiptapEditor with content and version for optimistic locking.
 * Returns null for 404 (deleted/missing note) — callers should show a "not found" state.
 */
export async function fetchNoteContent(taskId: string, options: RequestInit = {}): Promise<NoteContent | null> {
  try {
    const response = await authFetch(`${API_BASE_URL}/html_notes/task/${taskId}/content`, { signal: options.signal })
    return await response.json()
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) return null
    throw error
  }
}

export interface NoteVersionSummary {
  id: string
  created_at: string
  source: string
  size: number
  note_file: string
}

export interface NoteVersionDetail extends NoteVersionSummary {
  content: string
}

export interface NoteRestoreResult {
  success: boolean
  version: number
  content: string
  saved_at: string
}

export interface NoteHistoryPage {
  versions: NoteVersionSummary[]
  has_more: boolean
  next_offset: number | null
}

/** One page of saved versions of a note, newest first. */
export async function fetchNoteHistory(
  taskId: string,
  offset = 0,
  limit = 50,
): Promise<NoteHistoryPage> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) })
  const response = await authFetch(
    `${API_BASE_URL}/html_notes/task/${encodeURIComponent(taskId)}/history?${params.toString()}`,
  )
  const data: { versions?: NoteVersionSummary[]; has_more?: boolean; next_offset?: number | null } =
    await response.json()
  return {
    versions: data.versions ?? [],
    has_more: data.has_more === true,
    next_offset: data.next_offset ?? null,
  }
}

/** One snapshot with its full Markdown/HTML content. */
export async function fetchNoteVersion(taskId: string, versionId: string): Promise<NoteVersionDetail> {
  const response = await authFetch(
    `${API_BASE_URL}/html_notes/task/${encodeURIComponent(taskId)}/history/${encodeURIComponent(versionId)}`,
  )
  return await response.json()
}

/** Restore a snapshot; the server snapshots the current text first and advances the note version. */
export async function restoreNoteVersion(
  taskId: string,
  versionId: string,
  version: number,
): Promise<NoteRestoreResult> {
  const response = await authFetch(
    `${API_BASE_URL}/html_notes/task/${encodeURIComponent(taskId)}/history/${encodeURIComponent(versionId)}/restore`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version }),
    },
  )
  return await response.json()
}
