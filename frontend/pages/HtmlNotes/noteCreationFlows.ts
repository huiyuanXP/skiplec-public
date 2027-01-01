import { apiService, type TaskResponse } from '../../services/api'
import type { ResolveModelRejection } from '../../services/api/documentParsingApi'
import type { GenerationModelSelection } from '../../services/api/types'
import { ApiError } from '../../services/api/client'
import {
  type NoteCreationOptions as DialogOptions,
  NoteFile,
  GeneratingNote,
  StageStatus,
  FileUploadState,
  type NoteStreamSelection,
} from '../../types'
import { imageRetryGroups, StreamingAccumulator, type RetryStageName } from './types'
import { watchTaskWithStage, TaskPollerDeps, type WatchTaskResult } from './noteGenerationTaskPoller'
import {
  retrySelectionFields,
  runNoteStreamingForGeneratingNote,
  savedNoteSelection,
  switchNoteSelection,
  withRetrySelection,
  type StreamingDeps,
} from './noteGenerationStreaming'
import { trackNoteCreationStarted } from '../../lib/analytics'
import { isAgentSource } from '../../lib/endpointState'
import { captureError } from '../../lib/errors'
import {
  startUploadBatch,
  buildMultiUploadResult,
  type UploadStage,
} from './multiFileUpload'
import { getActiveGenerationFiles, normalizeNoteFile, recordingUsesScreenshots, recordingUsesTranscript } from '../../lib/noteFiles'
import type { GenerationRegistry } from './generationRegistry'

export interface NoteCreationOptions extends DialogOptions {
  folderId?: string | null
  courseId?: string | null
}

/**
 * Update the fileUploads array on a source stage of a generating note.
 * Used by upload batches to report per-file progress.
 */
function updateFileUploads(
  generatingId: string,
  stage: UploadStage,
  states: FileUploadState[],
  setGeneratingNotes: React.Dispatch<React.SetStateAction<GeneratingNote[]>>,
): void {
  const aggregate = states.reduce((sum, s) => sum + s.progress, 0) / (states.length || 1)
  setGeneratingNotes((prev) =>
    prev.map((n) => {
      if (n.id !== generatingId) return n
      const stages = n.stages?.map((s) =>
        s.name === stage ? { ...s, fileUploads: states, progress: Math.round(aggregate * 0.95) } : s,
      )
      return { ...n, stages }
    }),
  )
}

export interface CreationFlowDeps {
  generatingNotes: GeneratingNote[]
  setGeneratingNotes: React.Dispatch<React.SetStateAction<GeneratingNote[]>>
  setSelectedGeneratingNoteId: React.Dispatch<React.SetStateAction<string | null>>
  clearRetrySelection: (generatingId: string, stage: RetryStageName) => void
  generationTasks: GenerationRegistry
  streamingAccumulatorsRef: React.MutableRefObject<Map<string, StreamingAccumulator>>
  flushStreamingContent: (generatingId: string) => void
  notifySuccess: (title: string, message: string) => void
  notifyError: (title: string, message: string) => void
  t: (key: string, options?: Record<string, unknown>) => string
  refreshBalance: () => Promise<void>
}

/**
 * Build TaskPollerDeps from CreationFlowDeps
 */
function buildPollerDeps(deps: CreationFlowDeps): TaskPollerDeps {
  return {
    setGeneratingNotes: deps.setGeneratingNotes,
    generationTasks: deps.generationTasks,
    t: deps.t,
  }
}

/**
 * Build StreamingDeps from CreationFlowDeps
 */
function buildStreamingDeps(deps: CreationFlowDeps, provider: string): StreamingDeps {
  return {
    setGeneratingNotes: deps.setGeneratingNotes,
    setSelectedGeneratingNoteId: deps.setSelectedGeneratingNoteId,
    generationTasks: deps.generationTasks,
    streamingAccumulatorsRef: deps.streamingAccumulatorsRef,
    flushStreamingContent: deps.flushStreamingContent,
    notifySuccess: deps.notifySuccess,
    notifyError: deps.notifyError,
    t: deps.t,
    provider,
    refreshBalance: deps.refreshBalance,
  }
}

function markUploadFailed(
  setGeneratingNotes: CreationFlowDeps['setGeneratingNotes'],
  generatingId: string,
  errorMsg: string,
): void {
  setGeneratingNotes((prev) =>
    prev.map((n) => {
      if (n.id !== generatingId) return n
      const stages = n.stages?.map((s) =>
        s.name !== 'note' ? { ...s, status: 'error' as StageStatus, errorMessage: errorMsg } : s,
      )
      return { ...n, status: 'error', errorMessage: errorMsg, stages }
    }),
  )
}

/**
 * A deleted card's create POST may have already produced a task on the server. Remove it instead
 * of letting parsing start and bill for a note the user no longer has.
 */
async function removeCreatedTask(taskFolder: string, context: string): Promise<void> {
  try {
    await apiService.deleteHtmlNote(taskFolder)
  } catch (error) {
    captureError(error, context)
  }
}

/**
 * Handle creating a note from the creation dialog.
 * Supports combined (slides+recording), slides-only, and recording-only flows.
 */
export async function handleCreateNoteFlow(
  options: NoteCreationOptions,
  setIsDialogOpen: React.Dispatch<React.SetStateAction<boolean>>,
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
  fetchNotes: () => Promise<void>,
  deps: CreationFlowDeps,
): Promise<void> {
  const { notifyError, t } = deps
  const normalizedFiles = options.files.map(normalizeNoteFile)
  const activeFiles = getActiveGenerationFiles(normalizedFiles)
  const { slidesModel, recordingModel, noteModel } = options
  const recordingFiles = activeFiles.filter((f) => f.type === 'recording')
  const recording = recordingFiles[0]
  const slidesFiles = activeFiles.filter((f) => f.type === 'slides')
  const subtitle = recording && recordingUsesTranscript(recording) ? normalizedFiles.find((f) => f.type === 'subtitle') : undefined

  if (recordingFiles.length > 1) {
    notifyError(t('Task failed'), t('Multiple recordings in one note are not supported yet.'))
    return
  }

  if (!recording && slidesFiles.length === 0) {
    notifyError(t('Task failed'), t('Please select at least one source before generating a note.'))
    return
  }

  const agentNote = isAgentSource(options.noteProvider)
  const missingModel = !noteModel || !options.noteProvider
    || (slidesFiles.length > 0 && (!slidesModel || !options.slidesProvider))
    || (!!recording && recordingUsesScreenshots(recording) && (!recordingModel || !options.recordingProvider))
    || (agentNote && options.mode === 'chaptered' && (!options.chapterModel || !options.chapterProvider))
  if (missingModel) {
    notifyError(t('Task failed'), t('Please select a model before generating a note.'))
    return
  }

  // Close dialog immediately
  setIsDialogOpen(false)

  try {
    trackNoteCreationStarted({
      has_slides: slidesFiles.length > 0,
      has_recording: !!recording,
      model: noteModel!,
    })

    await runCreationFlow(
      recording, slidesFiles, subtitle, options, fetchNotes, setSelectedNoteId, deps,
    )

    await fetchNotes()
  } catch (error) {
    captureError(error, 'note-creation-flow')
    notifyError(t('Task failed'), t('Failed to start note creation. Please try again.'))
  }
}

/**
 * Generate a unique task folder identifier.
 * Format: YY-MM-DD-HH-MM-RANDOM (e.g. 26-02-14-15-30-a3b7f2)
 * Matches backend create_task_identifier() format.
 */
function createTaskFolder(): string {
  const now = new Date()
  const yy = String(now.getFullYear()).slice(2)
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  const hh = String(now.getHours()).padStart(2, '0')
  const min = String(now.getMinutes()).padStart(2, '0')
  const random = Math.random().toString(16).substring(2, 8).padEnd(6, '0')
  return `${yy}-${mm}-${dd}-${hh}-${min}-${random}`
}

const noopSetSelectedNoteId = (): void => undefined
const noopFetchNotes = async (): Promise<void> => undefined

type ParsingSource = {
  name: Exclude<RetryStageName, 'note'>
  source: NoteFile
  selection?: GenerationModelSelection
}

type ModelWait = {
  selection: Promise<GenerationModelSelection>
  resume: (selection: GenerationModelSelection) => void
  cancel: () => void
}

// Each mounted card has its own signal. Both uploads can wait on the same note selection.
const creationWaits = new WeakMap<AbortSignal, Map<RetryStageName, ModelWait>>()

// A retry can start before its sibling has a task ID or the reader has finished choosing the note model.
type NoteHandoff = {
  taskIds: Partial<Record<RetryStageName, string>>
  selection?: NoteStreamSelection
  claimed: boolean
  active: boolean
}
const retryNoteHandoffs = new WeakMap<AbortSignal, NoteHandoff>()

function noteHandoff(signal: AbortSignal): NoteHandoff {
  let handoff = retryNoteHandoffs.get(signal)
  if (!handoff) {
    handoff = { taskIds: {}, claimed: false, active: false }
    retryNoteHandoffs.set(signal, handoff)
  }
  return handoff
}

function noteSelectionFromOptions(
  options: NoteCreationOptions,
  model: string,
  provider: string,
): NoteStreamSelection {
  if (!isAgentSource(provider)) return { model, provider }
  const mode = options.mode ?? 'single'
  if (mode === 'single') return { model, provider, mode }
  return {
    model,
    provider,
    mode,
    ...(options.chapterModel ? { chapterModel: options.chapterModel } : {}),
    ...(options.chapterProvider ? { chapterProvider: options.chapterProvider } : {}),
  }
}

type ParsingResult = WatchTaskResult & { active?: boolean }

async function readParsingResult(taskId: string, signal: AbortSignal): Promise<ParsingResult> {
  const { status, result, short_id } = await apiService.getTaskStatus(taskId, signal)
  return {
    taskId,
    success: status === 'completed',
    active: ['pending', 'processing', 'uploading', 'generating_grid'].includes(status),
    shortId: short_id || result?.workflow?.task_folder,
    failedImages: result?.failed_images,
  }
}

function waitForModel(waits: Map<RetryStageName, ModelWait>, stage: RetryStageName): Promise<GenerationModelSelection> {
  const waiting = waits.get(stage)
  if (waiting) return waiting.selection

  let resume!: ModelWait['resume']
  let cancel!: ModelWait['cancel']
  const selection = new Promise<GenerationModelSelection>((resolve, reject) => {
    resume = resolve
    cancel = () => reject(new Error('cancelled'))
  })
  waits.set(stage, { selection, resume, cancel })
  return selection
}

function resumeCreation(
  generatingId: string,
  stage: RetryStageName,
  choice: NoteStreamSelection,
  deps: CreationFlowDeps,
): boolean {
  const waits = creationWaits.get(deps.generationTasks.signalFor(generatingId))
  if (!waits) return false
  const waiting = waits.get(stage)
  // Another click during the creation POST must wait for parsing before it can stream a note.
  if (!waiting) return stage === 'note'

  waits.delete(stage)
  deps.setGeneratingNotes((prev) => prev.map((note) => {
    if (note.id !== generatingId) return note
    const stages = note.stages?.map((s) => s.name === stage ? {
      ...s,
      status: 'pending' as const,
      ...(stage === 'note' || s.selection
        ? { selection: stage === 'note' ? s.selection : { model: choice.model, provider: choice.provider } }
        : {}),
      errorMessage: undefined,
    } : s)
    const failed = stages?.find((s) => s.status === 'error')
    const retryParams = stage === 'note' && note.retryParams
      ? withRetrySelection(note.retryParams, choice)
      : note.retryParams
    return {
      ...note, stages,
      status: failed ? 'error' : 'generating',
      errorMessage: failed?.errorMessage,
      retryParams,
    }
  }))
  deps.clearRetrySelection(generatingId, stage)
  waiting.resume(choice)
  return true
}

async function runCreationFlow(
  recording: NoteFile | undefined,
  slidesFiles: NoteFile[],
  subtitle: NoteFile | undefined,
  options: NoteCreationOptions,
  fetchNotes: () => Promise<void>,
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
  deps: CreationFlowDeps,
): Promise<void> {
  const { setGeneratingNotes, setSelectedGeneratingNoteId, generationTasks, t } = deps
  const { language, slidesModel, recordingModel, noteModel, noteProvider } = options
  const combined = !!recording && slidesFiles.length > 0
  const kind = combined ? 'combined' : recording ? 'recording' : 'slides'
  const taskFolder = createTaskFolder()
  const generatingId = `generating-${kind}-${taskFolder}`
  const slidesTitle = slidesFiles.length > 1
    ? `${slidesFiles[0].name} (+${slidesFiles.length - 1} more)`
    : slidesFiles[0]?.name
  const title = [recording?.name, slidesTitle].filter(Boolean).join(' + ')
  const sources: ParsingSource[] = []
  if (slidesFiles.length) sources.push({
    name: 'slides', source: slidesFiles[0],
    selection: { model: slidesModel!, provider: options.slidesProvider! },
  })
  if (recording) sources.push({
    name: 'recording', source: recording,
    ...(recordingUsesScreenshots(recording)
      ? { selection: { model: recordingModel!, provider: options.recordingProvider! } }
      : {}),
  })
  let noteSelection: NoteStreamSelection = noteSelectionFromOptions(options, noteModel!, noteProvider!)

  const retryParams: NonNullable<GeneratingNote['retryParams']> = {
    files: options.files.map(({ type, name, selectedSources }) => ({ type, name, selectedSources })),
    language,
    ...retrySelectionFields(noteSelection),
  }

  const generatingNote: GeneratingNote = {
    id: generatingId, taskId: '', taskFolder, title, content: '', status: 'generating', createdAt: new Date(),
    stages: [
      ...sources.map(({ name, selection }) => ({
        name, ...(selection ? { selection } : {}), label: name === 'slides' ? t('Slides') : t('Recording'),
        status: 'uploading' as const, progress: 0,
      })),
      { name: 'note', label: t('Note Generation'), status: 'pending', progress: 0 },
    ],
    retryParams,
  }
  setGeneratingNotes((prev) => [...prev, generatingNote])
  setSelectedGeneratingNoteId(generatingId)
  setSelectedNoteId(null)

  const deletionSignal = generationTasks.deletionSignalFor(generatingId)
  const signal = generationTasks.signalFor(generatingId)
  const handoff = noteHandoff(signal)
  const waits = new Map<RetryStageName, ModelWait>()
  creationWaits.set(signal, waits)
  const closeWaits = () => {
    creationWaits.delete(signal)
    for (const wait of waits.values()) wait.cancel()
    waits.clear()
  }
  signal.addEventListener('abort', closeWaits, { once: true })

  const upload = async ({ name, source, selection }: ParsingSource): Promise<TaskResponse> => {
    const needsParsingModel = name === 'slides' || recordingUsesScreenshots(source)
    const fields = () => ({
      ...(needsParsingModel && selection ? selection : {}),
      task_name: title,
      similarity_threshold: '5',
      selected_sources: source.selectedSources?.join(',') || '',
      task_folder: taskFolder,
      // A slow upload can finish after its sibling has already changed the shared note choice.
      get note_model() { return noteSelection.model },
      get note_provider() { return noteSelection.provider },
      get mode() { return noteSelection.mode },
      get chapter_model() { return noteSelection.chapterModel },
      get chapter_provider() { return noteSelection.chapterProvider },
      ...(options.topic && { topic: options.topic }),
      ...(options.explainPoints === false && { suggest_points: 'false' }),
      ...(options.folderId && { folder_id: options.folderId }),
      ...(options.courseId && { course_id: options.courseId }),
    })

    const failAndWait = async (
      stage: RetryStageName,
      resetStage: UploadStage,
      message: string,
    ): Promise<GenerationModelSelection> => {
      if (signal.aborted || !creationWaits.has(signal)) throw new Error('cancelled')
      const pending = waitForModel(waits, stage)
      setGeneratingNotes((prev) => prev.map((note) => {
        if (note.id !== generatingId) return note
        const stages = note.stages?.map((s) => {
          if (s.name === stage) {
            return { ...s, status: 'error' as const, progress: 0, errorMessage: message, fileUploads: undefined }
          }
          if (s.name === resetStage) return { ...s, status: 'pending' as const, progress: 0, fileUploads: undefined }
          return s
        })
        return { ...note, stages, status: 'error', errorMessage: message }
      }))
      const choice = await pending
      if (signal.aborted) throw new Error('cancelled')
      return choice
    }

    const resolveRejection: ResolveModelRejection = async (rejection, message, submitted) => {
      if (signal.aborted || !creationWaits.has(signal)) throw new Error('cancelled')
      // Transcript-only recordings dispatch just the note model, even when both pairs coincide.
      const parsing = needsParsingModel
        && rejection.endpointId === submitted.provider && rejection.model === submitted.model
      const stage = parsing ? name : 'note'
      const sameNoteSelection = submitted.note_model === noteSelection.model
        && submitted.note_provider === noteSelection.provider
        && (submitted.mode ?? '') === (noteSelection.mode ?? '')
        && (submitted.chapter_model ?? '') === (noteSelection.chapterModel ?? '')
        && (submitted.chapter_provider ?? '') === (noteSelection.chapterProvider ?? '')
      // A sibling can receive the response to its old request after the user has already changed the note.
      if (!parsing && !sameNoteSelection) {
        return fields()
      }
      const choice = await failAndWait(stage, name, message)
      if (parsing) selection = choice
      else {
        const nextSelection = switchNoteSelection(noteSelection, choice)
        noteSelection = nextSelection
        handoff.selection = nextSelection
        setGeneratingNotes((prev) => prev.map((note) =>
          note.id === generatingId && note.retryParams
            ? { ...note, retryParams: withRetrySelection(note.retryParams, nextSelection) }
            : note))
      }
      return fields()
    }

    const files = name === 'slides' ? slidesFiles.map((f) => f.file) : [source.file]
    const states = await startUploadBatch(generatingId, name, {
      files,
      taskFolder,
      onChange: (next) => updateFileUploads(generatingId, name, next, setGeneratingNotes),
      deletionSignal,
      cardSignal: signal,
    })
    const { successKeys, successFilenames } = buildMultiUploadResult(states)
    if (!successKeys.length) throw new Error(t('All slides files were skipped'))

    const create = (): Promise<TaskResponse> => {
      if (name === 'recording') {
        return apiService.parseRecordingFromPresignedKey(
          successKeys[0], successFilenames[0], fields(), subtitle?.file, deletionSignal, resolveRejection,
        )
      }
      return apiService.parseSlidesFromPresignedKeys(
        successKeys, successFilenames, fields(), deletionSignal, resolveRejection,
      )
    }

    const findCreatedTask = async (): Promise<TaskResponse | undefined> => {
      const { folders } = await apiService.getUnfinishedTaskFolders()
      const folder = folders.find((item) => item.task_folder === taskFolder)
      const task = folder?.tasks.find((item) =>
        item.type === name && ['pending', 'processing', 'uploading', 'generating_grid', 'completed'].includes(item.status),
      )
      return task ? { task_id: task.task_id, status: task.status, message: '' } : undefined
    }

    let checkServer = false
    for (;;) {
      let response: TaskResponse | undefined
      try {
        if (checkServer) {
          response = await findCreatedTask()
          checkServer = false
        }
        if (!response) response = await create()
      } catch (error) {
        if (signal.aborted || !creationWaits.has(signal)) throw new Error('cancelled')
        const message = captureError(error, 'note-creation-upload')
        selection = await failAndWait(name, name, message)
        checkServer = true
        continue
      }
      setGeneratingNotes((prev) => prev.map((note) => note.id === generatingId ? {
        ...note, stages: note.stages?.map((s) => s.name === name ? { ...s, progress: 100 } : s),
      } : note))
      return response
    }
  }

  const uploads = sources.map(upload)
  const pollerDeps = buildPollerDeps(deps)
  let createdAfterDeletion = false
  const parsing = uploads.map(async (request, index): Promise<WatchTaskResult> => {
    const response = await request
    await generationTasks.settled(generatingId)
    if (generationTasks.isDeleted(generatingId)) {
      createdAfterDeletion = true
      return { success: false }
    }
    const name = sources[index].name
    handoff.taskIds[name] = response.task_id
    return watchTaskWithStage(response.task_id, name, generatingId, pollerDeps)
  })
  let results: WatchTaskResult[]
  try {
    results = await Promise.all(parsing)
  } catch (error) {
    await generationTasks.settled(generatingId)
    if (generationTasks.isDeleted(generatingId)) {
      markUploadFailed(setGeneratingNotes, generatingId, t('cancelled'))
      // A sibling POST can finish after deletion. Clean the shared folder once both requests settle.
      const outcomes = await Promise.allSettled(uploads)
      if (outcomes.some((outcome) => outcome.status === 'fulfilled')) {
        await removeCreatedTask(taskFolder, 'note-creation-cancel-delete')
      }
    } else if (!signal.aborted) {
      markUploadFailed(setGeneratingNotes, generatingId, captureError(error, 'note-creation-upload'))
    }
    return
  } finally {
    signal.removeEventListener('abort', closeWaits)
    closeWaits()
  }

  if (createdAfterDeletion) {
    await removeCreatedTask(taskFolder, 'note-creation-cancel-delete')
    return
  }
  if (signal.aborted) return
  // The original poll may have failed before a sibling's upload resumed and a retry completed.
  const current = await Promise.all(results.map(async (result, index): Promise<ParsingResult> => {
    const taskId = handoff.taskIds[sources[index].name]
    if (result.success || !taskId) return result
    try {
      const latest = await readParsingResult(taskId, signal)
      return latest.success || latest.active ? latest : result
    } catch (error) {
      if (!signal.aborted) captureError(error, 'note-creation-status')
      return result
    }
  }))
  await generationTasks.settled(generatingId)
  if (signal.aborted || handoff.claimed) return
  const failure = current.find((result) => !result.success && !result.active)
  if (failure) {
    setGeneratingNotes((prev) => prev.map((note) => note.id === generatingId
      ? { ...note, status: 'error', errorMessage: failure.errorMessage || t('Parsing failed') }
      : note))
    return
  }

  if (current.some((result) => result.active)) return

  const folder = combined ? taskFolder : current[0].shortId || taskFolder
  await startNote(generatingId, folder, noteSelection, language, deps, current, setSelectedNoteId, fetchNotes)
}

async function startNote(
  generatingId: string,
  taskFolder: string,
  selection: NoteStreamSelection,
  language: string,
  deps: CreationFlowDeps,
  results: WatchTaskResult[] | 'manual',
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>> = noopSetSelectedNoteId,
  fetchNotes: () => Promise<void> = noopFetchNotes,
): Promise<void> {
  const { generationTasks, setGeneratingNotes } = deps
  const signal = generationTasks.signalFor(generatingId)
  const handoff = noteHandoff(signal)
  await generationTasks.settled(generatingId)
  if (signal.aborted || handoff.active || (results !== 'manual' && handoff.claimed)) return
  // Claim synchronously because React can defer or replay the card update.
  handoff.claimed = true
  if (results !== 'manual') {
    void deps.refreshBalance()
    const retries = imageRetryGroups(results)
    setGeneratingNotes((prev) => prev.map((note) => {
      if (note.id !== generatingId) return note
      const stages = note.stages?.map((stage) => stage.name === 'note' ? stage : {
        ...stage, status: 'completed' as const, progress: 100, errorMessage: undefined, currentStep: undefined,
      })
      return {
        ...note, taskFolder, stages, errorMessage: undefined,
        ...(retries && { status: 'partial_failure' as const, ...retries }),
      }
    }))
    if (retries) return
  }
  handoff.active = true
  try {
    await runNoteStreamingForGeneratingNote(
      generatingId, taskFolder, selection.model, language, fetchNotes, setSelectedNoteId,
      buildStreamingDeps(deps, selection.provider), true, selection,
    )
  } finally {
    handoff.active = false
  }
}

/**
 * Retry a failed stage for a generating note.
 */
export async function handleRetryStageFlow(
  generatingId: string,
  stageName: 'slides' | 'recording' | 'note',
  deps: CreationFlowDeps,
  overrideSelection?: GenerationModelSelection,
  setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
  fetchNotes?: () => Promise<void>,
): Promise<void> {
  const { generatingNotes, setGeneratingNotes, clearRetrySelection, notifyError, t } = deps

  const generatingNote = generatingNotes.find((n) => n.id === generatingId)
  if (!generatingNote || !generatingNote.retryParams) return

  const retryParams = generatingNote.retryParams
  const { language } = retryParams
  const savedNote = savedNoteSelection(retryParams)
  const noteSelection = overrideSelection
    ? switchNoteSelection(savedNote, overrideSelection)
    : savedNote
  const stage = generatingNote.stages?.find((s) => s.name === stageName)
  const stageFallback: GenerationModelSelection = stageName === 'recording'
    || !retryParams.model || !retryParams.provider
    ? { model: noteSelection.model, provider: noteSelection.provider }
    : { model: retryParams.model, provider: retryParams.provider }
  const stageChoice: GenerationModelSelection = overrideSelection
    ? { model: overrideSelection.model, provider: overrideSelection.provider }
    : stageName === 'note'
      ? { model: noteSelection.model, provider: noteSelection.provider }
      : stage?.selection ?? stageFallback
  const stageHasParsingModel = stageName === 'slides' || Boolean(stage?.selection) || Boolean(overrideSelection)

  if (resumeCreation(generatingId, stageName, stageName === 'note' ? noteSelection : stageChoice, deps)) return

  const signal = deps.generationTasks.signalFor(generatingId)
  const handoff = noteHandoff(signal)

  if (stageName === 'note') {
    await startNote(
      generatingId, generatingNote.taskFolder, noteSelection,
      language, deps, 'manual', setSelectedNoteId, fetchNotes,
    )
    clearRetrySelection(generatingId, stageName)
  } else if (stageName === 'slides' || stageName === 'recording') {
    if (!stage?.taskId) {
      notifyError(t('Retry failed'), t('Cannot retry: Task ID not found', { nsSeparator: false }))
      return
    }

    try {
      setGeneratingNotes((prev) =>
        prev.map((n) =>
          n.id === generatingId
            ? {
                ...n,
                status: 'generating',
                errorMessage: undefined,
                stages: n.stages?.map((s) =>
                  s.name === stageName
                    ? {
                        ...s,
                        ...(stageHasParsingModel ? { selection: stageChoice } : {}),
                        status: 'processing' as const,
                        progress: 0,
                        errorMessage: undefined,
                      }
                    : s,
                ),
              }
            : n,
        ),
      )

      const retryResponse = await apiService.retryTask(stage.taskId, stageChoice.model, stageChoice.provider)
      await deps.generationTasks.settled(generatingId)
      if (signal.aborted) return
      clearRetrySelection(generatingId, stageName)

      // Resume polling with the retried task ID
      const retriedTaskId = retryResponse.task_id || stage.taskId
      handoff.taskIds[stageName] = retriedTaskId
      const pollerDeps = buildPollerDeps(deps)
      const result = await watchTaskWithStage(retriedTaskId, stageName, generatingId, pollerDeps)

      if (signal.aborted || handoff.claimed) return
      if (!result.success) {
        setGeneratingNotes((prev) =>
          prev.map((n) => (n.id === generatingId ? { ...n, status: 'error', errorMessage: result.errorMessage } : n)),
        )
        return
      }

      // Poll completion is authoritative for this stage. Refresh siblings from
      // the server because React state may still precede either retry's updates.
      const siblings = generatingNote.stages?.filter((s) => s.name !== 'note' && s.name !== stageName) || []
      const siblingResults = await Promise.all(
        siblings.map((s) => {
          const taskId = handoff.taskIds[s.name] || s.taskId
          return taskId ? readParsingResult(taskId, signal) : { success: s.status === 'completed' }
        }),
      )
      await deps.generationTasks.settled(generatingId)
      const allParsingDone = siblingResults.every((s) => s.success)
      const taskFolder = result.shortId || generatingNote.taskFolder
      const noteStage = generatingNote.stages?.find((s) => s.name === 'note')
      const noteStageReady = !noteStage || noteStage.status === 'pending' || noteStage.status === 'error'
      if (signal.aborted || handoff.claimed) return
      if (allParsingDone && taskFolder && noteStageReady) {
        const selection = handoff.selection || savedNote
        await startNote(generatingId, taskFolder, selection, language, deps, [result, ...siblingResults], setSelectedNoteId, fetchNotes)
      } else if (!allParsingDone) {
        // This stage succeeded but other parsing stages still have errors.
        // Restore error status so the retry UI shows for remaining failed stages.
        setGeneratingNotes((prev) =>
          prev.map((n) => {
            if (n.id !== generatingId) return n
            const errorStage = n.stages?.find((s) => s.status === 'error')
            if (errorStage) {
              return { ...n, status: 'error', errorMessage: errorStage.errorMessage }
            }
            return n
          }),
        )
      }
    } catch (error) {
      await deps.generationTasks.settled(generatingId)
      if (signal.aborted) return
      if (handoff.claimed) {
        captureError(error, 'note-retry-stage')
        return
      }
      // 400 = expected business error (e.g. "Completed tasks cannot be retried")
      const isExpectedError = error instanceof ApiError && (error.statusCode === 400 || error.modelRejection)
      const errorMsg = isExpectedError ? error.message : captureError(error, 'note-retry-stage')
      notifyError(t('Retry failed'), errorMsg)
      setGeneratingNotes((prev) =>
        prev.map((n) =>
          n.id === generatingId
            ? {
                ...n,
                status: 'error',
                stages: n.stages?.map((s) =>
                  s.name === stageName ? { ...s, status: 'error' as const, errorMessage: errorMsg } : s,
                ),
              }
            : n,
        ),
      )
    }
  }
}
