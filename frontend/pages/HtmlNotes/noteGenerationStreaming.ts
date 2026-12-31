import { apiService, StreamingNoteMessage } from '../../services/api'
import type { GenerationModelSelection, ModelCatalogBlock } from '../../services/api/types'
import { ApiError } from '../../services/api/client'
import {
  GeneratingNote,
  StageStatus,
  type NoteStreamSelection,
  type OutlineReviewResume,
} from '../../types'
import { StreamingAccumulator, STREAMING_FLUSH_INTERVAL } from './types'
import { clearCacheByPattern } from '../../services/cacheService'
import { trackNoteGenerationCompleted, trackNoteGenerationFailed } from '../../lib/analytics'
import { captureError } from '../../lib/errors'
import { applyChapterStreamMessage, chapterStreamTotalChars, isChapterStreamMessage } from './chapterStream'
import { openFinishedNote, type GenerationRegistry } from './generationRegistry'
import { isAgentSource } from '../../lib/endpointState'
import { modelBlock, type ModelCatalogSources } from '../../lib/modelCatalog'
import { getReviewOutlinePreference } from './outlineReviewPreference'
import { clearOutlineReviewDraft } from './outlineReviewDraft'
import { followNoteTask, keptCurrentNotice, renameNoteToHeading } from './followNoteTask'

/** HTTP status codes that represent expected business errors (not Sentry-worthy). */
const EXPECTED_STREAMING_STATUSES = [402, 403]

export type { NoteStreamSelection, OutlineReviewResume } from '../../types'

export interface StreamingDeps {
  setGeneratingNotes: React.Dispatch<React.SetStateAction<GeneratingNote[]>>
  setSelectedGeneratingNoteId: React.Dispatch<React.SetStateAction<string | null>>
  generationTasks: GenerationRegistry
  streamingAccumulatorsRef: React.MutableRefObject<Map<string, StreamingAccumulator>>
  flushStreamingContent: (generatingId: string) => void
  notifySuccess: (title: string, message: string) => void
  notifyError: (title: string, message: string) => void
  t: (key: string, options?: Record<string, unknown>) => string
  /** Source passed by the folder recovery helper for folders without a recorded note source. */
  provider: string
  refreshBalance: () => Promise<void>
}

function isOutlineReviewTarget(
  target: OutlineReviewResume | NoteStreamSelection | undefined,
): target is OutlineReviewResume {
  return Boolean(target && 'taskId' in target)
}

function isNoteStreamSelection(
  target: OutlineReviewResume | NoteStreamSelection | undefined,
): target is NoteStreamSelection {
  return Boolean(target && !('taskId' in target))
}

/**
 * Apply a newly chosen note model. The source decides the generation shape: an Endpoint clears
 * Agent-only mode and chapter fields; an external Agent keeps the stored mode or starts single.
 */
export function switchNoteSelection(
  current: NoteStreamSelection,
  choice: GenerationModelSelection,
): NoteStreamSelection {
  if (!isAgentSource(choice.provider)) {
    return { model: choice.model, provider: choice.provider }
  }
  const mode = current.mode ?? 'single'
  if (mode === 'single') {
    return { model: choice.model, provider: choice.provider, mode }
  }
  return {
    model: choice.model,
    provider: choice.provider,
    mode,
    ...(current.chapterModel ? { chapterModel: current.chapterModel } : {}),
    ...(current.chapterProvider ? { chapterProvider: current.chapterProvider } : {}),
  }
}

/** The note model and, for a chaptered Agent, the API chapter writer a selection needs. */
export function blockedNoteSelection(
  sources: ModelCatalogSources,
  selection: NoteStreamSelection,
): ModelCatalogBlock | null {
  const noteBlock = modelBlock(sources, 'note_generation', selection.provider, selection.model)
  if (noteBlock) return noteBlock
  if (!isAgentSource(selection.provider) || selection.mode !== 'chaptered') return null
  return modelBlock(
    sources,
    'note_generation',
    selection.chapterProvider ?? '',
    selection.chapterModel ?? '',
  )
}

/** A model chosen while reviewing an outline writes the chapters; an Agent's outline stays the Agent's. */
function reviewedNoteSelection(saved: NoteStreamSelection, choice: GenerationModelSelection): NoteStreamSelection {
  return saved.mode === 'chaptered'
    ? { ...saved, chapterModel: choice.model, chapterProvider: choice.provider }
    : switchNoteSelection(saved, choice)
}

export function retrySelectionFields(
  selection: NoteStreamSelection,
): Pick<NonNullable<GeneratingNote['retryParams']>, 'model' | 'provider' | 'noteModel' | 'mode' | 'chapterModel' | 'chapterProvider'> {
  return {
    model: selection.model,
    provider: selection.provider,
    noteModel: selection.model,
    ...(selection.mode ? { mode: selection.mode } : {}),
    ...(selection.mode === 'chaptered'
      ? {
          ...(selection.chapterModel ? { chapterModel: selection.chapterModel } : {}),
          ...(selection.chapterProvider ? { chapterProvider: selection.chapterProvider } : {}),
        }
      : {}),
  }
}

/** Replace a card's retry selection with a newly chosen model, source and Agent generation shape. */
export function withRetrySelection(
  retryParams: NonNullable<GeneratingNote['retryParams']>,
  selection: NoteStreamSelection,
): NonNullable<GeneratingNote['retryParams']> {
  return {
    files: retryParams.files,
    language: retryParams.language,
    ...retrySelectionFields(selection),
  }
}

/** The note selection a generating card carries for retries, including an Agent's generation shape. */
export function savedNoteSelection(
  retryParams: NonNullable<GeneratingNote['retryParams']>,
): NoteStreamSelection {
  const provider = retryParams.provider
  const selection: NoteStreamSelection = {
    model: retryParams.noteModel || retryParams.model,
    provider,
  }
  if (!isAgentSource(provider)) return selection
  const mode = retryParams.mode ?? 'single'
  if (mode === 'single') return { ...selection, mode }
  return {
    ...selection,
    mode,
    ...(retryParams.chapterModel ? { chapterModel: retryParams.chapterModel } : {}),
    ...(retryParams.chapterProvider ? { chapterProvider: retryParams.chapterProvider } : {}),
  }
}

/**
 * Run `flush` now when the throttle window has passed, otherwise once at the
 * end of the window (a pending timer coalesces further updates).
 */
function scheduleThrottledFlush(accumulator: StreamingAccumulator, flush: () => void): void {
  const timeSinceLastFlush = Date.now() - accumulator.lastFlush
  if (timeSinceLastFlush >= STREAMING_FLUSH_INTERVAL) {
    flush()
  } else if (!accumulator.flushTimer) {
    accumulator.flushTimer = setTimeout(() => {
      accumulator.flushTimer = null
      flush()
    }, STREAMING_FLUSH_INTERVAL - timeSinceLastFlush)
  }
}

/**
 * Run note streaming for an existing generating note entry.
 * Used for both initial generation and retry.
 *
 * @param autoRenameOnComplete - When true, renames the note file to the H1 title
 *   extracted from the generated content. Pass true only for first-time creation
 *   flows — not for regeneration or stage retries (which already have a named file).
 * @param target - A reviewed outline resumes through `submitOutlineReview`; a plain selection starts
 *   a new generation with its source, mode and chapter writer. A refused outline (422) returns the
 *   note to its review with the server message.
 */
export async function runNoteStreamingForGeneratingNote(
  generatingId: string,
  taskFolder: string,
  model: string,
  noteLanguage: string,
  fetchNotes: () => Promise<void>,
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
  deps: StreamingDeps,
  autoRenameOnComplete = false,
  target?: OutlineReviewResume | NoteStreamSelection,
): Promise<void> {
  const {
    setGeneratingNotes,
    generationTasks,
    streamingAccumulatorsRef,
    flushStreamingContent,
    notifySuccess,
    notifyError,
    t,
    refreshBalance,
  } = deps

  // Initialize streaming accumulator for this note
  streamingAccumulatorsRef.current.set(generatingId, {
    content: '',
    lastFlush: 0,
    flushTimer: null,
  })

  const resume = isOutlineReviewTarget(target) ? target : undefined
  const requested: NoteStreamSelection | undefined =
    isNoteStreamSelection(target) ? target : undefined
  const selection: GenerationModelSelection | undefined =
    resume ? resume.selection : (requested ?? { model, provider: deps.provider })
  const trackedModel = selection?.model ?? model
  // Keep subsequent retries on the model, source and generation shape used for this submission.
  setGeneratingNotes((prev) =>
    prev.map((n) => {
      if (n.id !== generatingId) return n
      const stages = n.stages?.map((s) =>
        s.name === 'note' ? { ...s, status: 'processing' as StageStatus, progress: 0, errorMessage: undefined } : s,
      )
      const retrySelection = requested ?? (
        resume?.selection && n.retryParams
          ? reviewedNoteSelection(savedNoteSelection(n.retryParams), resume.selection)
          : undefined
      )
      return {
        ...n,
        status: 'generating',
        retryParams: retrySelection && n.retryParams
          ? withRetrySelection(n.retryParams, retrySelection)
          : n.retryParams,
        content: '',
        chapterStream: undefined,
        outlineReview: undefined,
        errorMessage: undefined,
        stages,
      }
    }),
  )

  /** Copy the accumulator's chapter state into React state, with the total char count on the note stage. */
  const flushChapterStream = (accumulator: StreamingAccumulator) => {
    accumulator.lastFlush = Date.now()
    const chapterStream = accumulator.chapterStream
    if (!chapterStream) return
    const charCount = chapterStreamTotalChars(chapterStream)
    setGeneratingNotes((prev) =>
      prev.map((n) => {
        if (n.id !== generatingId) return n
        const stages = n.stages?.map((s) => (s.name === 'note' ? { ...s, charCount } : s))
        return { ...n, chapterStream, stages }
      }),
    )
  }

  let receivedChunk = false
  let restoredReview = false
  // The server task id from `start`, and whether the stream reached `done`, `error` or `outline_review`.
  let startedTaskId = ''
  let terminal = false
  let followAfterInterruption: Promise<void> | undefined

  /**
   * Return a submitted outline to the review when the server rejects the request before the
   * generation stream starts (402/409/422/503 or a network failure), keeping the user's edits.
   */
  const restoreRejectedReview = (error: unknown): boolean => {
    if (!resume || receivedChunk) return false
    if (restoredReview) return true
    restoredReview = true
    streamingAccumulatorsRef.current.delete(generatingId)
    const message = error instanceof Error ? error.message : String(error)
    setGeneratingNotes((prev) =>
      prev.map((n) =>
        n.id === generatingId
          ? {
              ...n,
              status: 'awaiting_review',
              chapterStream: undefined,
              outlineReview: {
                taskId: resume.taskId,
                outline: resume.originalOutline ?? resume.outline,
                ...(resume.draft ? { draft: resume.draft } : {}),
                fallback: resume.fallback ?? null,
                revision: resume.revision,
                selection: resume.selection,
                modelRejection: error instanceof ApiError ? error.modelRejection : undefined,
                error: message,
              },
              stages: n.stages?.map((s) =>
                s.name === 'note' ? { ...s, status: 'pending' as StageStatus, progress: 0 } : s,
              ),
            }
          : n,
      ),
    )
    return true
  }

  const handleChunk = (chunk: StreamingNoteMessage) => {
    if (generationTasks.isDeleted(generatingId)) {
      return
    }
    if (!receivedChunk) {
      receivedChunk = true
      if (resume) {
        clearOutlineReviewDraft(resume.taskId)
        if (chunk.task_id) clearOutlineReviewDraft(chunk.task_id)
      }
    }

    if (chunk.type === 'start' && chunk.task_id) {
      startedTaskId = chunk.task_id
      setGeneratingNotes((prev) => prev.map((n) => (n.id === generatingId ? { ...n, taskId: chunk.task_id! } : n)))
    } else if (isChapterStreamMessage(chunk)) {
      const accumulator = streamingAccumulatorsRef.current.get(generatingId)
      if (accumulator) {
        accumulator.chapterStream = applyChapterStreamMessage(accumulator.chapterStream, chunk)
        if (chunk.type === 'chapter_text') {
          // Snapshots arrive at token rate across chapters: throttle like content deltas.
          scheduleThrottledFlush(accumulator, () => flushChapterStream(accumulator))
        } else {
          // Outline, chapter completion and stage changes show immediately.
          if (accumulator.flushTimer) {
            clearTimeout(accumulator.flushTimer)
            accumulator.flushTimer = null
          }
          flushChapterStream(accumulator)
        }
      }
    } else if (chunk.type === 'content' && chunk.content) {
      const accumulator = streamingAccumulatorsRef.current.get(generatingId)
      if (accumulator) {
        accumulator.content += chunk.content
        scheduleThrottledFlush(accumulator, () => {
          flushStreamingContent(generatingId)
          // Update char count alongside the content flush to avoid extra re-renders
          const charCount = accumulator.content.length
          setGeneratingNotes((prev) =>
            prev.map((n) => {
              if (n.id !== generatingId) return n
              const stages = n.stages?.map((s) => (s.name === 'note' ? { ...s, charCount } : s))
              return { ...n, stages }
            }),
          )
        })
      }
    } else if (chunk.type === 'outline_review' && chunk.outline && chunk.task_id) {
      // The server paused after the outline: the stream is over and the task waits for the user.
      terminal = true
      const accumulator = streamingAccumulatorsRef.current.get(generatingId)
      if (accumulator?.flushTimer) {
        clearTimeout(accumulator.flushTimer)
      }
      streamingAccumulatorsRef.current.delete(generatingId)
      const outlineReview = { taskId: chunk.task_id, outline: chunk.outline, fallback: chunk.fallback ?? null }
      setGeneratingNotes((prev) =>
        prev.map((n) =>
          n.id === generatingId
            ? {
                ...n,
                status: 'awaiting_review',
                chapterStream: undefined,
                outlineReview,
                stages: n.stages?.map((s) =>
                  s.name === 'note' ? { ...s, status: 'pending' as StageStatus, progress: 0 } : s,
                ),
              }
            : n,
        ),
      )
    } else if (chunk.type === 'done') {
      terminal = true
      trackNoteGenerationCompleted({ model: trackedModel })

      const accumulator = streamingAccumulatorsRef.current.get(generatingId)
      if (accumulator?.flushTimer) {
        clearTimeout(accumulator.flushTimer)
      }
      streamingAccumulatorsRef.current.delete(generatingId)

      const finalContent = chunk.final_content || ''
      setGeneratingNotes((prev) =>
        prev.map((n) => {
          if (n.id !== generatingId) return n
          const stages = n.stages?.map((s) =>
            s.name === 'note' ? { ...s, status: 'completed' as StageStatus, progress: 100 } : s,
          )
          return {
            ...n,
            status: 'completed',
            content: finalContent || n.content,
            stages,
          }
        }),
      )

      const finalize = async () => {
        // Clear cached markdown for this task folder so regeneration loads the new content
        await clearCacheByPattern(`markdown_${taskFolder}`).catch(() => undefined)

        if (autoRenameOnComplete) {
          await renameNoteToHeading(taskFolder, finalContent)
        }
        await fetchNotes()
        openFinishedNote(generatingId, taskFolder, setSelectedNoteId, deps)
        setTimeout(() => {
          setGeneratingNotes((prev) => prev.filter((n) => n.id !== generatingId))
        }, 500)
      }
      void finalize()
      void refreshBalance()
      if (chunk.kept_current) {
        const { title, message } = keptCurrentNotice(t)
        notifySuccess(title, message)
      } else {
        notifySuccess(t('Success'), t('Note generated successfully'))
      }
    } else if (chunk.type === 'error') {
      terminal = true
      trackNoteGenerationFailed({ model: trackedModel })

      const accumulator = streamingAccumulatorsRef.current.get(generatingId)
      if (accumulator?.flushTimer) {
        clearTimeout(accumulator.flushTimer)
      }
      streamingAccumulatorsRef.current.delete(generatingId)
      const rawMessage = chunk.message || t('Failed to generate note')

      setGeneratingNotes((prev) =>
        prev.map((n) => {
          if (n.id !== generatingId) return n
          const stages = n.stages?.map((s) =>
            s.name === 'note' ? { ...s, status: 'error' as StageStatus, errorMessage: rawMessage } : s,
          )
          return { ...n, status: 'error', errorMessage: rawMessage, stages }
        }),
      )
      notifyError(t('Task failed'), rawMessage)
    }
  }

  // The API reports a failed stream through its callback and rejects the same request.
  let streamFailed = false

  /** The server keeps writing the note after the stream drops: follow its task instead. */
  const followTaskAfterStream = (): Promise<void> => {
    if (followAfterInterruption) return followAfterInterruption
    if (!startedTaskId || terminal || generationTasks.isStopped(generatingId)) return Promise.resolve()
    const accumulator = streamingAccumulatorsRef.current.get(generatingId)
    if (accumulator?.flushTimer) {
      clearTimeout(accumulator.flushTimer)
    }
    streamingAccumulatorsRef.current.delete(generatingId)
    setGeneratingNotes((prev) =>
      prev.map((n) => {
        if (n.id !== generatingId) return n
        const stages = n.stages?.map((s) =>
          s.name === 'note' ? { ...s, status: 'processing' as StageStatus, errorMessage: undefined } : s,
        )
        return { ...n, status: 'generating', errorMessage: undefined, stages }
      }),
    )
    followAfterInterruption = followNoteTask({
      generatingId,
      taskFolder,
      taskId: startedTaskId,
      autoRenameOnComplete,
      fetchNotes,
      setSelectedNoteId,
      deps,
    })
    return followAfterInterruption
  }

  const handleStreamError = (error: Error) => {
    if (streamFailed) return
    streamFailed = true
    if (generationTasks.isDeleted(generatingId) || restoreRejectedReview(error)) {
      return
    }
    if (!(error instanceof ApiError) && startedTaskId && !terminal) {
      void followTaskAfterStream()
      return
    }

    const accumulator = streamingAccumulatorsRef.current.get(generatingId)
    if (accumulator?.flushTimer) {
      clearTimeout(accumulator.flushTimer)
    }
    streamingAccumulatorsRef.current.delete(generatingId)

    const isExpected = error instanceof ApiError &&
      (error.modelRejection || EXPECTED_STREAMING_STATUSES.includes(error.statusCode))
    if (!isExpected) {
      captureError(error, 'note-streaming-error')
    }
    setGeneratingNotes((prev) =>
      prev.map((n) => {
        if (n.id !== generatingId) return n
        const stages = n.stages?.map((s) =>
          s.name === 'note' ? { ...s, status: 'error' as StageStatus, errorMessage: error.message } : s,
        )
        return { ...n, status: 'error', errorMessage: error.message, stages }
      }),
    )
  }

  // Stream callbacks wait for a deletion in flight so its outcome decides whether to apply them.
  const onChunk = (chunk: StreamingNoteMessage) =>
    generationTasks.afterDeletion(generatingId, () => handleChunk(chunk))
  const onStreamError = (error: Error) =>
    generationTasks.afterDeletion(generatingId, () => handleStreamError(error))

  try {
    if (resume) {
      await apiService.submitOutlineReview(
        taskFolder, resume.taskId, resume.outline, onChunk, onStreamError, resume.selection,
      )
    } else {
      await apiService.generateNoteStream(
        taskFolder,
        selection?.model ?? model,
        noteLanguage,
        selection?.provider ?? deps.provider,
        onChunk,
        onStreamError,
        {
          reviewOutline: getReviewOutlinePreference(),
          ...(requested?.mode ? { mode: requested.mode } : {}),
          ...(requested?.chapterModel ? { chapterModel: requested.chapterModel } : {}),
          ...(requested?.chapterProvider ? { chapterProvider: requested.chapterProvider } : {}),
        },
      )
    }
  } catch (error) {
    await generationTasks.settled(generatingId)
    handleStreamError(error instanceof Error ? error : new Error(String(error)))
  }
  // Queued callbacks have run by now, so the stream state below reflects a settled deletion.
  await generationTasks.settled(generatingId)
  if (!streamFailed && startedTaskId && !terminal) {
    await followTaskAfterStream()
  } else if (followAfterInterruption) {
    await followAfterInterruption
  }
}

/**
 * Retry model outline generation for a review waiting on the server.
 * Success swaps in the new outline (and remounts its editor through `revision`);
 * any failure keeps the current outline and describes why beside the notice.
 */
export async function retryOutlineReviewForGeneratingNote(
  generatingId: string,
  taskFolder: string,
  taskId: string,
  deps: StreamingDeps,
  selection?: GenerationModelSelection,
): Promise<void> {
  const { setGeneratingNotes } = deps
  let settled = false

  const failureCode = (error: unknown): string | undefined => {
    if (!error || typeof error !== 'object') return undefined
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code) return code
    if (error instanceof ApiError && (error.statusCode === 404 || error.statusCode === 409)) return 'task_closed'
    return undefined
  }

  const markFailure = (message: string, code?: string, modelRejection?: ApiError['modelRejection']) => {
    if (settled) return
    settled = true
    if (code === 'task_closed') {
      clearOutlineReviewDraft(taskId)
    }
    const text = message || 'The model did not return an outline.'
    setGeneratingNotes((prev) =>
      prev.map((n) =>
        n.id === generatingId && n.outlineReview
          ? {
              ...n,
              status: 'awaiting_review',
              outlineReview: {
                ...n.outlineReview,
                ...(code === 'task_closed' ? { draft: undefined } : {}),
                retrying: false,
                modelRejection,
                retryError: text,
                retryErrorCode: code,
              },
            }
          : n,
      ),
    )
  }

  const handleChunk = (chunk: StreamingNoteMessage) => {
    if (chunk.type === 'outline_review' && chunk.outline && chunk.task_id) {
      if (settled) return
      settled = true
      const outline = chunk.outline
      const nextTaskId = chunk.task_id
      clearOutlineReviewDraft(taskId)
      clearOutlineReviewDraft(nextTaskId)
      setGeneratingNotes((prev) =>
        prev.map((n) => {
          if (n.id !== generatingId || !n.outlineReview) return n
          return {
            ...n,
            status: 'awaiting_review',
            outlineReview: {
              ...n.outlineReview,
              taskId: nextTaskId,
              outline,
              draft: undefined,
              error: undefined,
              fallback: chunk.fallback ?? null,
              revision: (n.outlineReview.revision ?? 0) + 1,
              retrying: false,
              retryError: undefined,
              retryErrorCode: undefined,
            },
          }
        }),
      )
    } else if (chunk.type === 'error') {
      markFailure(chunk.message || '', chunk.code)
    }
  }

  setGeneratingNotes((prev) =>
    prev.map((n) =>
      n.id === generatingId && n.outlineReview
        ? {
            ...n,
            status: 'awaiting_review',
            outlineReview: {
              ...n.outlineReview,
              retrying: true,
              error: undefined,
              modelRejection: undefined,
              retryError: undefined,
              retryErrorCode: undefined,
            },
          }
        : n,
    ),
  )

  const onError = (error: Error) => {
    markFailure(error.message, failureCode(error), error instanceof ApiError ? error.modelRejection : undefined)
  }
  try {
    await apiService.retryOutlineReview(taskFolder, taskId, handleChunk, onError, selection)
    if (!settled) markFailure('')
  } catch (error) {
    onError(error instanceof Error ? error : new Error(String(error)))
  }
}
