import { apiService } from '../../services/api'
import { imageRetryGroups } from './types'
import { captureError } from '../../lib/errors'
import type { TaskStatus, UnfinishedTaskFolder } from '../../services/api/types'
import type { GeneratingNote, GeneratingStage, StageStatus } from '../../types'
import { taskStageText, watchTaskWithStage, type WatchTaskResult } from './noteGenerationTaskPoller'
import {
  retrySelectionFields,
  runNoteStreamingForGeneratingNote,
  type StreamingDeps,
} from './noteGenerationStreaming'
import { followNoteTask, loadOutlineReview } from './followNoteTask'
import { retryNoteEnrichmentFlow } from './noteEnrichmentFlow'
import { isAgentSource } from '../../lib/endpointState'
import { isDismissed } from '../../lib/dismissals'
import type { NoteStreamSelection } from '../../types'

export interface TaskRecoveryDeps extends StreamingDeps {
  existingNotes?: GeneratingNote[]
  /** Claims polling synchronously, independently of React's deferred state updates. */
  recoveryPollingRef: React.MutableRefObject<Set<string>>
  /** Reloads the note an enrichment writes when it finishes. */
  onNoteEnriched?: (taskFolder: string) => void
}

const isActive = (task: TaskStatus) => ['pending', 'processing', 'uploading', 'generating_grid'].includes(task.status)
/** A chaptered generation paused after its outline, waiting for the user's review. */
const isAwaitingReview = (task: TaskStatus) => task.status === 'awaiting_outline_review'
const isParsing = (task: TaskStatus) => task.type === 'slides' || task.type === 'recording'
/** Note generation and recording enrichment both write the folder's note. */
const isNoteTask = (task: TaskStatus) => task.type === 'note_generation' || task.type === 'note_enrichment'
const isFailed = (task: TaskStatus) => ['failed', 'cancelled', 'timed_out', 'error'].includes(task.status)

/** The failure card a reader removed stays gone across refreshes until a newer note task writes. */
export function enrichmentDismissalKey(taskId: string): string {
  return `skiplec.enrichment.dismissed:${taskId}`
}

function latestTasks(tasks: TaskStatus[]): TaskStatus[] {
  const latest = new Map<string, TaskStatus>()
  for (const task of [...tasks].sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    if (!latest.has(task.type)) latest.set(task.type, task)
  }
  return [...latest.values()]
}

/** Transcript-only recordings run no LLM work, so their stage carries no parsing model. */
function recordingUsesScreenshots(task: TaskStatus): boolean {
  const result = task.result as {
    workflow?: { recording?: { sources?: unknown }; selected_sources?: unknown }
    inputs?: { selected_sources?: unknown }
  } | undefined
  const sources = result?.workflow?.recording?.sources
    ?? result?.workflow?.selected_sources
    ?? result?.inputs?.selected_sources
  if (Array.isArray(sources)) return sources.includes('screenshot')
  if (typeof sources === 'string') {
    return sources.split(',').some((source) => source.trim().toLowerCase() === 'screenshot')
  }
  return true
}

/** Note choice recorded with a folder, including an external Agent's writing shape and chapter writer. */
function folderNoteSelection(folder: UnfinishedTaskFolder, fallbackProvider: string): NoteStreamSelection {
  const provider = folder.note_provider || fallbackProvider
  const model = folder.note_model || folder.model
  if (!isAgentSource(provider)) return { model, provider }
  if (folder.note_mode !== 'chaptered') return { model, provider, mode: 'single' }
  return {
    model,
    provider,
    mode: 'chaptered',
    ...(folder.chapter_model ? { chapterModel: folder.chapter_model } : {}),
    ...(folder.chapter_provider ? { chapterProvider: folder.chapter_provider } : {}),
  }
}

function toStage(task: TaskStatus, t: StreamingDeps['t']): GeneratingStage {
  const name = isNoteTask(task) ? 'note' : (task.type as 'slides' | 'recording')
  const { label, errorMessage } = taskStageText(name, task, t)
  const status: StageStatus =
    task.status === 'completed'
      ? 'completed'
      : isFailed(task)
        ? 'error'
        : task.status === 'uploading'
          ? 'uploading'
          : isAwaitingReview(task)
            ? 'pending'
            : 'processing'
  return {
    name,
    selection: isParsing(task) && task.model && task.result?.workflow?.provider
      && (task.type !== 'recording' || recordingUsesScreenshots(task))
      ? { model: task.model, provider: task.result.workflow.provider }
      : undefined,
    label,
    status,
    progress: task.progress,
    taskId: task.task_id,
    errorMessage: status === 'error' ? errorMessage || t('Task incomplete') : undefined,
    screenshotFailure: task.result?.screenshot_failure ?? undefined,
    currentStep: task.current_step || undefined,
  }
}

/** Rebuild cards from folders, including completed parses and folders without task rows. */
export async function recoverActiveTasks(
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
  fetchNotes: () => Promise<void>,
  deps: TaskRecoveryDeps,
): Promise<void> {
  try {
    const [{ folders }, { tasks: activeTasks }] = await Promise.all([
      apiService.getUnfinishedTaskFolders(),
      apiService.getActiveTasks(),
    ])
    const inventory = new Map(folders.map((folder) => [folder.task_folder, folder]))
    const unfinishedFolders = new Set(folders.map((folder) => folder.task_folder))
    // Existing notes can also have an active regeneration or enrichment. Keep those visible.
    for (const task of activeTasks) {
      if (
        !isNoteTask(task) ||
        !(isActive(task) || isAwaitingReview(task)) ||
        !task.short_id ||
        inventory.has(task.short_id)
      )
        continue
      const noteSelection = task.result?.note_selection ?? task.result?.regenerate
      inventory.set(task.short_id, {
        task_folder: task.short_id,
        title: task.display_name || task.short_id,
        created_at: task.created_at,
        tasks: activeTasks.filter((item) => item.short_id === task.short_id),
        can_generate: true,
        model: task.model,
        note_model: noteSelection?.model || task.model,
        note_provider: noteSelection?.provider || '',
        note_mode: noteSelection?.mode || '',
        chapter_model: task.result?.chapter_selection?.model || '',
        chapter_provider: task.result?.chapter_selection?.provider || '',
        provider: task.result?.workflow?.provider || deps.provider,
      })
    }
    for (const [folderKey, folder] of inventory) {
      const pendingEnrichment = folder.pending_enrichment ?? undefined
      if (pendingEnrichment) {
        if (isDismissed(enrichmentDismissalKey(pendingEnrichment.recording_task_id))) {
          inventory.delete(folderKey)
        }
        continue
      }
      const noteTask = latestTasks(folder.tasks).find(isNoteTask)
      if (
        noteTask?.type === 'note_enrichment' &&
        isFailed(noteTask) &&
        isDismissed(enrichmentDismissalKey(noteTask.task_id))
      ) {
        inventory.delete(folderKey)
      }
    }
    deps.setGeneratingNotes((prev) =>
      prev.filter(
        (note) =>
          !note.recovery || inventory.has(note.taskFolder) || deps.streamingAccumulatorsRef.current.has(note.id),
      ),
    )

    for (const folder of inventory.values()) {
      if (deps.existingNotes?.some((note) => note.taskFolder === folder.task_folder && !note.recovery)) continue
      const id = `recovered-${folder.task_folder}`
      if (deps.generationTasks.isDeleted(id)) continue
      const pendingEnrichment = folder.pending_enrichment ?? undefined
      const tasks = latestTasks(folder.tasks)
      const parsing = pendingEnrichment
        ? folder.tasks.filter((task) => task.task_id === pendingEnrichment.recording_task_id)
        : tasks.filter(isParsing)
      const noteTask = pendingEnrichment ? undefined : tasks.find(isNoteTask)
      const activeNote = noteTask && isActive(noteTask) ? noteTask : undefined
      const reviewNote = noteTask && isAwaitingReview(noteTask) ? noteTask : undefined
      const running = !!activeNote || parsing.some(isActive)
      const partial = imageRetryGroups(
        parsing.map((task) => ({ taskId: task.task_id, failedImages: task.result?.failed_images })),
      )
      // A review the user already has open in this session stays as it is (their edits live in its editor).
      if (
        reviewNote &&
        deps.existingNotes?.some(
          (note) =>
            note.taskFolder === folder.task_folder &&
            note.status === 'awaiting_review' &&
            note.outlineReview?.taskId === reviewNote.task_id,
        )
      )
        continue
      const review = reviewNote ? await loadOutlineReview(folder.task_folder) : undefined
      const stages = parsing.map((task) => {
        const stage = toStage(task, deps.t)
        if (stage.selection || (task.type === 'recording' && !recordingUsesScreenshots(task))) return stage
        return { ...stage, selection: { model: task.model, provider: folder.provider || deps.provider } }
      })
      if (pendingEnrichment) {
        if (stages.length === 0) {
          stages.push({
            name: 'recording',
            label: deps.t('Recording'),
            status: 'completed',
            progress: 100,
            taskId: pendingEnrichment.recording_task_id,
          })
        }
        stages.push({ name: 'note', label: deps.t('Enrich note'), status: 'pending', progress: 0 })
      } else {
        stages.push(
          noteTask && noteTask.status !== 'completed'
            ? toStage(noteTask, deps.t)
            : { name: 'note', label: deps.t('Note Generation'), status: 'pending', progress: 0 },
        )
      }
      const failed = stages.find((stage) => stage.status === 'error')
      const savedSelection = folderNoteSelection(folder, deps.provider)
      const noteSelection: NoteStreamSelection = pendingEnrichment
        ? { model: pendingEnrichment.model, provider: pendingEnrichment.provider }
        : noteTask?.type === 'note_enrichment'
          ? {
              model: noteTask.model,
              provider: noteTask.result?.workflow?.provider || savedSelection.provider,
            }
          : savedSelection
      const note: GeneratingNote = {
        id,
        taskId: activeNote?.task_id || parsing[0]?.task_id || pendingEnrichment?.recording_task_id || '',
        taskFolder: folder.task_folder,
        title: folder.title,
        content: '',
        createdAt: new Date(folder.created_at || Date.now()),
        recovery: pendingEnrichment || running || reviewNote ? 'session' : 'history',
        canGenerateNote: pendingEnrichment ? false : folder.can_generate,
        enrichment: pendingEnrichment ? true : noteTask?.type === 'note_enrichment' || undefined,
        regenerate: noteTask?.result?.regenerate ? true : undefined,
        status: pendingEnrichment
          ? running
            ? 'generating'
            : failed
              ? 'error'
              : 'pending'
          : running
            ? 'generating'
            : review?.error
              ? 'error'
              : review
                ? 'awaiting_review'
                : failed
                  ? 'error'
                  : partial
                    ? 'partial_failure'
                    : 'pending',
        outlineReview:
          review?.outline && reviewNote
            ? {
                taskId: reviewNote.task_id,
                outline: review.outline,
                fallback: review.fallback ?? null,
                ...(review.draft ? { draft: review.draft } : {}),
              }
            : undefined,
        ...partial,
        errorMessage: review?.error || failed?.errorMessage,
        stages,
        retryParams: {
          files: parsing.map((task) => ({ type: task.type as 'slides' | 'recording', name: task.original_filename })),
          language: '',
          ...retrySelectionFields(noteSelection),
          model: folder.model,
        },
      }
      // React may run the updater after this call has claimed the poll.
      const polling = deps.recoveryPollingRef.current.has(folder.task_folder)
      deps.setGeneratingNotes((prev) =>
        prev.some((item) => item.taskFolder === folder.task_folder)
          ? prev.map((item) =>
              item.taskFolder === folder.task_folder &&
              item.recovery &&
              !polling &&
              !deps.streamingAccumulatorsRef.current.has(item.id)
                ? { ...note, recovery: item.recovery === 'session' ? 'session' : note.recovery }
                : item,
            )
          : [...prev, note],
      )
      // Existing local streams already own their task, and refresh must never start a second stream.
      if (!running || polling) continue
      deps.recoveryPollingRef.current.add(folder.task_folder)
      const autoRenameOnComplete =
        unfinishedFolders.has(folder.task_folder) &&
        activeNote?.type !== 'note_enrichment' &&
        !activeNote?.result?.regenerate
      void resumePolling(id, note, folder, parsing, activeNote, autoRenameOnComplete, setSelectedNoteId, fetchNotes, deps)
        .catch((error: unknown) => {
          const message = captureError(error, 'task-recovery-polling')
          deps.setGeneratingNotes((prev) =>
            prev.map((item) => (item.id === id ? { ...item, status: 'error', errorMessage: message } : item)),
          )
        })
        .finally(() => deps.recoveryPollingRef.current.delete(folder.task_folder))
    }
  } catch (error) {
    captureError(error, 'task-recovery')
    deps.notifyError(
      deps.t('Unfinished task list not loaded'),
      deps.t('This only affects the list, not the tasks. Click Refresh above the note list to load it again.'),
    )
  }
}

async function resumePolling(
  id: string,
  card: GeneratingNote,
  folder: UnfinishedTaskFolder,
  parsing: TaskStatus[],
  activeNote: TaskStatus | undefined,
  autoRenameOnComplete: boolean,
  selectNote: React.Dispatch<React.SetStateAction<string | null>>,
  fetchNotes: () => Promise<void>,
  deps: TaskRecoveryDeps,
): Promise<void> {
  if (activeNote) {
    await followNoteTask({
      generatingId: id,
      taskFolder: folder.task_folder,
      taskId: activeNote.task_id,
      autoRenameOnComplete,
      fetchNotes,
      setSelectedNoteId: selectNote,
      deps,
    })
    return
  }
  const results = await Promise.all(
    parsing.map((task) =>
      isActive(task)
        ? watchTaskWithStage(task.task_id, task.type as 'slides' | 'recording', id, deps)
        : Promise.resolve<WatchTaskResult>({
            success: task.status === 'completed',
            errorMessage: toStage(task, deps.t).errorMessage,
            failedImages: task.result?.failed_images,
            taskId: task.task_id,
          }),
    ),
  )
  if (deps.generationTasks.isStopped(id)) return
  const failed = results.find((result) => !result.success)
  if (failed) {
    deps.setGeneratingNotes((prev) =>
      prev.map((item) => (item.id === id ? { ...item, status: 'error', errorMessage: failed.errorMessage } : item)),
    )
    return
  }
  if (folder.pending_enrichment) {
    const { model, provider } = folder.pending_enrichment
    await retryNoteEnrichmentFlow(
      card,
      { model, provider },
      {
        setSelectedNoteId: selectNote,
        fetchNotes,
        onNoteEnriched: deps.onNoteEnriched ?? (() => undefined),
      },
      deps,
    )
    return
  }
  const partial = imageRetryGroups(results)
  if (partial) {
    deps.setGeneratingNotes((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              status: 'partial_failure',
              ...partial,
            }
          : item,
      ),
    )
    return
  }
  // The folder already has its note; the unfinished work is an enrichment the reader retries
  // from the card, so the newly transcribed recording continues it.
  if (latestTasks(folder.tasks).find(isNoteTask)?.type === 'note_enrichment') {
    deps.setGeneratingNotes((prev) =>
      prev.map((item) => (item.id === id ? { ...item, status: 'error' } : item)),
    )
    return
  }
  const selection = folderNoteSelection(folder, deps.provider)
  await runNoteStreamingForGeneratingNote(
    id,
    folder.task_folder,
    selection.model,
    '',
    fetchNotes,
    selectNote,
    { ...deps, provider: selection.provider },
    true,
    selection,
  )
}
