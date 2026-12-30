import { apiService } from '../../services/api'
import { clearCacheByPattern } from '../../services/cacheService'
import type { OutlineDoc, OutlineFallback } from '../../services/api/types'
import type { GeneratingNote, GeneratingStage, StageStatus } from '../../types'
import { openFinishedNote } from './generationRegistry'
import { watchTaskWithStage } from './noteGenerationTaskPoller'
import { loadOutlineReviewDraft } from './outlineReviewDraft'
import type { StreamingDeps } from './noteGenerationStreaming'

export interface FollowNoteTaskOptions {
  generatingId: string
  taskFolder: string
  taskId: string
  /** The note has no display name yet: rename it to its first H1 when the task finishes. */
  autoRenameOnComplete: boolean
  fetchNotes: () => Promise<void>
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>
  deps: StreamingDeps
}

export interface OutlineReviewState {
  outline?: OutlineDoc
  fallback?: OutlineFallback | null
  draft?: OutlineDoc
  error?: string
}

/** The notice shown when generation finishes but the user's edits stay the current note. */
export function keptCurrentNotice(t: StreamingDeps['t']): { title: string; message: string } {
  return {
    title: t('Your edits were kept'),
    message: t('You edited this note while it was being generated, so your text stays. Open version history to view or use the generated version.'),
  }
}

/** Extract the first H1 heading from markdown content. */
export function extractMarkdownTitle(content: string): string | null {
  const match = content.match(/^#\s+(.+)/m)
  return match ? match[1].trim() : null
}

/** Rename the note to its first H1 heading; a missing heading or rejected rename keeps the current name. */
export async function renameNoteToHeading(taskFolder: string, content: string): Promise<void> {
  const title = extractMarkdownTitle(content)
  if (!title) return
  try {
    await apiService.renameNote(taskFolder, title)
  } catch {
    // Non-critical: the note stays accessible as note.md
  }
}

/** The outline a paused generation waits on, or the reason it cannot be shown. */
export async function loadOutlineReview(taskFolder: string): Promise<OutlineReviewState> {
  try {
    const review = await apiService.getOutlineReview(taskFolder)
    return {
      outline: review.outline,
      fallback: review.fallback ?? null,
      draft: loadOutlineReviewDraft(review.task_id, review.outline),
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Follow a note task that runs on the server, whether recovered after a refresh or after the live
 * stream dropped. Completion opens the finished note, a pause shows the outline review, and a
 * failure keeps the task message on the card.
 */
export async function followNoteTask({
  generatingId,
  taskFolder,
  taskId,
  autoRenameOnComplete,
  fetchNotes,
  setSelectedNoteId,
  deps,
}: FollowNoteTaskOptions): Promise<void> {
  const { setGeneratingNotes, generationTasks } = deps
  const result = await watchTaskWithStage(taskId, 'note', generatingId, deps)
  if (generationTasks.isStopped(generatingId)) return

  const noteStage = (note: GeneratingNote, updates: Partial<GeneratingStage>): GeneratingNote => ({
    ...note,
    stages: note.stages?.map((stage) => (stage.name === 'note' ? { ...stage, ...updates } : stage)),
  })

  if (result.awaitingReview) {
    const review = await loadOutlineReview(taskFolder)
    if (generationTasks.isStopped(generatingId)) return
    const reviewTaskId = result.taskId || taskId
    const outline = review.outline
    setGeneratingNotes((prev) =>
      prev.map((note) => {
        if (note.id !== generatingId) return note
        if (!outline) {
          return {
            ...noteStage(note, { status: 'pending' as StageStatus, errorMessage: undefined, currentStep: undefined }),
            status: 'error',
            errorMessage: review.error,
          }
        }
        return {
          ...noteStage(note, {
            status: 'pending' as StageStatus,
            errorMessage: undefined,
            currentStep: undefined,
          }),
          taskId: reviewTaskId,
          status: 'awaiting_review',
          chapterStream: undefined,
          errorMessage: undefined,
          outlineReview: {
            taskId: reviewTaskId,
            outline,
            fallback: review.fallback ?? null,
            ...(review.draft ? { draft: review.draft } : {}),
          },
        }
      }),
    )
    return
  }

  if (!result.success) {
    setGeneratingNotes((prev) =>
      prev.map((note) =>
        note.id === generatingId
          ? { ...note, status: 'error', canGenerateNote: true, errorMessage: result.errorMessage }
          : note,
      ),
    )
    return
  }

  await clearCacheByPattern(`markdown_${taskFolder}`).catch(() => undefined)
  if (autoRenameOnComplete) {
    try {
      await renameNoteToHeading(taskFolder, await apiService.getMarkdownContent(taskFolder, 'note.md'))
    } catch {
      // Non-critical: the note stays accessible as note.md
    }
  }
  await fetchNotes()
  openFinishedNote(generatingId, taskFolder, setSelectedNoteId, deps)
  setGeneratingNotes((prev) => prev.filter((note) => note.id !== generatingId))
  if (result.result?.kept_current) {
    const { title, message } = keptCurrentNotice(deps.t)
    deps.notifySuccess(title, message)
  }
}
