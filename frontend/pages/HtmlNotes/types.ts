import { ChapterStreamState, Note } from '../../types'
import type { FailedImage } from '../../services/api/types'

/** Each retry endpoint accepts only the image keys belonging to that parsing task. */
export function imageRetryGroups(results: { taskId?: string; failedImages?: FailedImage[] }[]) {
  const [first, ...pendingImageRetries] = results.flatMap(({ taskId, failedImages }) =>
    taskId && failedImages?.length ? [{ failedImagesTaskId: taskId, failedImages }] : [],
  )
  return first ? { ...first, pendingImageRetries } : undefined
}

/** Which stage of a generating card a reselected model applies to. */
export type RetryStageName = 'slides' | 'recording' | 'note'

/** A model reselected for one stage of one generating card. */
export interface RetrySelection {
  generatingId: string
  stage: RetryStageName
  model: string
  provider: string
}

/** Streaming content accumulator for throttled updates */
export interface StreamingAccumulator {
  content: string
  /** Chaptered-mode state, flushed to `GeneratingNote.chapterStream` on the same throttle. */
  chapterStream?: ChapterStreamState
  lastFlush: number
  flushTimer: ReturnType<typeof setTimeout> | null
}

/** Throttle interval for streaming content updates (ms) */
export const STREAMING_FLUSH_INTERVAL = 200

export type NoteType = 'html' | 'markdown'
export type HtmlNoteView = Note & {
  taskId: string
  fileName: string
  noteType: NoteType
  folderId?: string | null
  sharedSourceTaskId?: string | null
}

/**
 * Get progress bar fill color class based on stage status
 */
export function getProgressBarColor(status: string): string {
  switch (status) {
    case 'error':
      return 'bg-destructive'
    case 'completed':
      return 'bg-foreground'
    case 'uploading':
      return 'bg-foreground/50'
    default:
      return 'bg-foreground/50'
  }
}

/**
 * Calculate progress bar width percentage based on status
 */
export function getProgressWidth(status: string, progress: number): number {
  if (status === 'completed' || status === 'error') {
    return 100
  }
  return progress
}
