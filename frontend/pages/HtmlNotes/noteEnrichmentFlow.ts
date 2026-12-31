import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { GeneratingNote, StageStatus } from '../../types'
import { captureError } from '../../lib/errors'
import { watchTaskWithStage, type TaskPollerDeps } from './noteGenerationTaskPoller'
import { openFinishedNote } from './generationRegistry'

/** Audio and video formats accepted as a lecture recording for enrichment. */
export const ENRICH_RECORDING_ACCEPT = '.m4a,.mp3,.wav,.mp4,.mov,.mkv,.webm'
export const ENRICHMENT_RETRY_STEP = 'Retry enrichment from the original note.'

export interface NoteEnrichmentRequest {
  /** Note list id (the task id), opened when enrichment completes on the watched card. */
  noteId: string
  taskFolder: string
  title: string
  recording: File
  model: string
  provider: string
}

export interface NoteEnrichmentDeps extends TaskPollerDeps {
  setSelectedGeneratingNoteId: React.Dispatch<React.SetStateAction<string | null>>
  notifySuccess: (title: string, message: string) => void
  notifyError: (title: string, message: string, autoClose: boolean, action: undefined, fallbackStep?: string) => void
  refreshBalance: () => Promise<void>
}

export interface NoteEnrichmentCallbacks {
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>
  fetchNotes: () => Promise<void>
  /** Reloads the editor content and version of the enriched note. */
  onNoteEnriched: (taskFolder: string) => void
}

type EnrichmentFail = (stageName: 'recording' | 'note', message: string, notify?: boolean) => void

/**
 * Mark the failed stage and card as errors. A failed recording keeps the hint to restart from the
 * original note; a failed note stage retries on the card itself.
 */
function enrichmentFail(generatingId: string, deps: NoteEnrichmentDeps): EnrichmentFail {
  const { setGeneratingNotes, notifyError, t } = deps
  return (stageName, message, notify = true) => {
    setGeneratingNotes((prev) =>
      prev.map((n) => {
        if (n.id !== generatingId) return n
        const stages = n.stages?.map((s) =>
          s.name === stageName ? { ...s, status: 'error' as StageStatus, errorMessage: message } : s,
        )
        return { ...n, status: 'error', errorMessage: message, stages }
      }),
    )
    if (notify) {
      notifyError(
        t('Task failed'),
        message,
        false,
        undefined,
        stageName === 'recording' ? ENRICHMENT_RETRY_STEP : undefined,
      )
    }
  }
}

interface EnrichmentTaskRun {
  generatingId: string
  taskFolder: string
  /** The note opened when the enrichment finishes. */
  openedNoteId: string
  model: string
  provider: string
  /** Transcript parsed from the recording; a retry reuses the task id of the first upload. */
  recordingTaskId?: string
  callbacks: NoteEnrichmentCallbacks
  deps: NoteEnrichmentDeps
  fail: EnrichmentFail
}

const ACTIVE_TASK_STATUSES = ['pending', 'processing', 'uploading', 'generating_grid']

/**
 * Another tab can start the enrichment first; the server keeps one task, so the second request
 * follows it. Only a task for the same recording is followed: an enrichment of another recording
 * does not include this recording's content.
 */
async function activeEnrichmentTask(
  taskFolder: string,
  recordingTaskId: string | undefined,
): Promise<string | undefined> {
  try {
    const { tasks } = await apiService.getActiveTasks()
    return tasks.find(
      (task) =>
        task.type === 'note_enrichment' &&
        task.short_id === taskFolder &&
        ACTIVE_TASK_STATUSES.includes(task.status) &&
        (task.result?.workflow?.recording_task_id ?? undefined) === recordingTaskId,
    )?.task_id
  } catch (error) {
    captureError(error, 'note-enrichment-active-tasks')
    return undefined
  }
}

/** Start the enrichment task and watch it to completion; shared by the first run and a retry. */
async function runEnrichmentTask({
  generatingId,
  taskFolder,
  openedNoteId,
  model,
  provider,
  recordingTaskId,
  callbacks,
  deps,
  fail,
}: EnrichmentTaskRun): Promise<void> {
  const { setGeneratingNotes, generationTasks, notifySuccess, refreshBalance, t } = deps
  const cancelled = (): boolean => generationTasks.isStopped(generatingId)

  let enrichTaskId = ''
  try {
    const enrich = await apiService.enrichNote(taskFolder, {
      model,
      provider,
      ...(recordingTaskId ? { recordingTaskId } : {}),
    })
    enrichTaskId = enrich.task_id
  } catch (error) {
    await generationTasks.settled(generatingId)
    if (generationTasks.isDeleted(generatingId)) return
    const followed = error instanceof ApiError && error.statusCode === 409
      ? await activeEnrichmentTask(taskFolder, recordingTaskId)
      : undefined
    if (!followed) {
      fail('note', captureError(error, 'note-enrichment-start'))
      return
    }
    enrichTaskId = followed
  }
  await generationTasks.settled(generatingId)
  if (cancelled()) return

  const enriched = await watchTaskWithStage(enrichTaskId, 'note', generatingId, deps)
  if (cancelled()) return
  if (!enriched.success) {
    fail('note', enriched.errorMessage || t('Task failed'))
    return
  }

  void refreshBalance()
  await callbacks.fetchNotes()
  openFinishedNote(generatingId, openedNoteId, callbacks.setSelectedNoteId, deps)
  setGeneratingNotes((prev) => prev.filter((n) => n.id !== generatingId))
  callbacks.onNoteEnriched(taskFolder)
  notifySuccess(t('Note enriched'), t('The previous version is backed up in the note history.'))
}

/**
 * Enrich an existing note with its lecture recording.
 *
 * Uploads the recording into the note's dedicated staging prefix for transcript-only parsing,
 * starts the `note_enrichment` task with that parse task id, and watches both on one generating
 * card. The backend records the current note as a checkpoint before rewriting it.
 */
export async function runNoteEnrichmentFlow(
  request: NoteEnrichmentRequest,
  callbacks: NoteEnrichmentCallbacks,
  deps: NoteEnrichmentDeps,
): Promise<void> {
  const { setGeneratingNotes, setSelectedGeneratingNoteId, generationTasks, t } = deps
  const { taskFolder, model, provider } = request
  const generatingId = `generating-enrich-${Date.now()}`

  const generatingNote: GeneratingNote = {
    id: generatingId,
    taskId: '',
    taskFolder,
    title: request.title,
    content: '',
    status: 'generating',
    enrichment: true,
    createdAt: new Date(),
    stages: [
      { name: 'recording', label: t('Recording'), status: 'uploading', progress: 0 },
      { name: 'note', label: t('Enrich note'), status: 'pending', progress: 0 },
    ],
    retryParams: { files: [{ type: 'recording', name: request.recording.name }], language: '', model, provider },
  }
  setGeneratingNotes((prev) => [...prev, generatingNote])
  setSelectedGeneratingNoteId(generatingId)
  callbacks.setSelectedNoteId(null)

  const fail = enrichmentFail(generatingId, deps)
  const cancelled = (): boolean => generationTasks.isStopped(generatingId)

  let recordingTaskId: string
  try {
    const response = await apiService.addRecording(
      request.recording,
      {
        model,
        provider,
        task_folder: taskFolder,
        selected_sources: 'transcript',
        similarity_threshold: '5',
      },
      taskFolder,
      (percent) =>
        setGeneratingNotes((prev) =>
          prev.map((n) => {
            if (n.id !== generatingId) return n
            const stages = n.stages?.map((s) => (s.name === 'recording' ? { ...s, progress: percent } : s))
            return { ...n, stages }
          }),
        ),
      generationTasks.deletionSignalFor(generatingId),
    )
    recordingTaskId = response.task_id
  } catch (error) {
    await generationTasks.settled(generatingId)
    if (generationTasks.isDeleted(generatingId)) {
      fail('recording', t('cancelled'), false)
    } else {
      fail('recording', captureError(error, 'note-enrichment-upload'))
    }
    return
  }

  await generationTasks.settled(generatingId)
  if (generationTasks.isDeleted(generatingId)) {
    // The folder is the existing note, so only the parse task created for this card is removed.
    try {
      await apiService.cancelTask(recordingTaskId)
    } catch (error) {
      captureError(error, 'note-enrichment-cancel-delete')
    }
    return
  }

  const recording = await watchTaskWithStage(recordingTaskId, 'recording', generatingId, deps)
  if (cancelled()) return
  if (!recording.success) {
    fail('recording', recording.errorMessage || t('Task failed'))
    return
  }
  void deps.refreshBalance()

  await runEnrichmentTask({
    generatingId,
    taskFolder,
    openedNoteId: request.noteId,
    model,
    provider,
    recordingTaskId,
    callbacks,
    deps,
    fail,
  })
}

/**
 * Retry the note stage of a failed enrichment on the card, reusing the transcript already parsed
 * from the uploaded recording.
 */
export async function retryNoteEnrichmentFlow(
  card: GeneratingNote,
  selection: { model: string; provider: string },
  callbacks: NoteEnrichmentCallbacks,
  deps: NoteEnrichmentDeps,
): Promise<void> {
  const { setGeneratingNotes } = deps
  const { model, provider } = selection
  const generatingId = card.id

  setGeneratingNotes((prev) =>
    prev.map((n) => {
      if (n.id !== generatingId) return n
      const stages = n.stages?.map((s) =>
        s.name === 'note'
          ? {
              ...s,
              status: 'processing' as StageStatus,
              progress: 0,
              errorMessage: undefined,
              currentStep: undefined,
            }
          : s,
      )
      return {
        ...n,
        status: 'generating',
        errorMessage: undefined,
        stages,
        retryParams: {
          ...n.retryParams,
          files: n.retryParams?.files ?? [],
          language: n.retryParams?.language ?? '',
          model,
          noteModel: model,
          provider,
        },
      }
    }),
  )

  await runEnrichmentTask({
    generatingId,
    taskFolder: card.taskFolder,
    openedNoteId: card.taskFolder,
    model,
    provider,
    recordingTaskId: card.stages?.find((s) => s.name === 'recording')?.taskId,
    callbacks,
    deps,
    fail: enrichmentFail(generatingId, deps),
  })
}

/**
 * The hint for a failed stage of an enrichment card: a failed note stage retries on the card, so
 * every other enrichment state points the user back to the original note.
 */
export function enrichmentRetryStep(note: GeneratingNote): string | undefined {
  if (!note.enrichment) return undefined
  const noteStage = note.stages?.find((stage) => stage.name === 'note')
  return noteStage?.status === 'error' ? undefined : ENRICHMENT_RETRY_STEP
}
