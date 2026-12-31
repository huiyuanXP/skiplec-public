import { createLocaleI18n } from '@/test/localeI18n'
import { GenerationRegistry } from './generationRegistry'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { GeneratingNote, StageStatus } from '../../types'
import { watchTaskWithStage } from './noteGenerationTaskPoller'
import {
  ENRICHMENT_RETRY_STEP,
  enrichmentRetryStep,
  retryNoteEnrichmentFlow,
  runNoteEnrichmentFlow,
  type NoteEnrichmentCallbacks,
  type NoteEnrichmentDeps,
} from './noteEnrichmentFlow'

vi.mock('../../services/api', () => ({
  apiService: { addRecording: vi.fn(), enrichNote: vi.fn(), cancelTask: vi.fn(), getActiveTasks: vi.fn() },
}))
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage: vi.fn() }))
vi.mock('../../lib/errors', () => ({ captureError: (error: Error) => error.message }))

const flushTasks = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const recording = new File(['audio'], 'lecture.m4a', { type: 'audio/mp4' })
const request = { noteId: 'folder-1-Lecture.md', taskFolder: 'folder-1', title: 'Lecture', recording, model: 'gpt-5', provider: 'owned' }

describe('runNoteEnrichmentFlow', () => {
  let state: GeneratingNote[]
  let deps: NoteEnrichmentDeps
  let callbacks: NoteEnrichmentCallbacks

  beforeEach(() => {
    vi.clearAllMocks()
    state = []
    deps = {
      setGeneratingNotes: (update) => {
        state = typeof update === 'function' ? update(state) : update
      },
      // Selecting the card puts the reader on it, as the page does.
      setSelectedGeneratingNoteId: vi.fn((id) => {
        if (typeof id === 'string') deps.generationTasks.watch(id)
      }),
      generationTasks: new GenerationRegistry(),
      notifySuccess: vi.fn(),
      notifyError: vi.fn(),
      t: (key, options) => (options?.path ? `${key}:${String(options.path)}` : key),
      refreshBalance: vi.fn().mockResolvedValue(undefined),
    }
    callbacks = {
      setSelectedNoteId: vi.fn(),
      fetchNotes: vi.fn().mockResolvedValue(undefined),
      onNoteEnriched: vi.fn(),
    }
    vi.mocked(apiService.addRecording).mockResolvedValue({
      task_id: 'rec-1',
      status: 'pending',
      message: '',
    })
    vi.mocked(apiService.enrichNote).mockResolvedValue({
      task_id: 'enrich-1',
      task_folder: 'folder-1',
      status: 'pending',
      message: '',
    })
    vi.mocked(apiService.cancelTask).mockResolvedValue({ message: 'cancelled' })
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({ tasks: [] })
  })

  it('uploads a transcript-only recording into the note folder, enriches with its task id, then reloads the note', async () => {
    vi.mocked(watchTaskWithStage)
      .mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
      .mockResolvedValueOnce({
        success: true,
        taskId: 'enrich-1',
        result: {},
      })

    await runNoteEnrichmentFlow(request, callbacks, deps)

    expect(apiService.addRecording).toHaveBeenCalledWith(
      recording,
      {
        model: 'gpt-5',
        provider: 'owned',
        task_folder: 'folder-1',
        selected_sources: 'transcript',
        similarity_threshold: '5',
      },
      'folder-1',
      expect.any(Function),
      expect.any(AbortSignal),
    )
    const generatingId = vi.mocked(watchTaskWithStage).mock.calls[0][2]
    expect(generatingId).toMatch(/^generating-enrich-\d+$/)
    expect(watchTaskWithStage).toHaveBeenNthCalledWith(1, 'rec-1', 'recording', generatingId, deps)
    expect(apiService.enrichNote).toHaveBeenCalledWith('folder-1', {
      model: 'gpt-5',
      provider: 'owned',
      recordingTaskId: 'rec-1',
    })
    expect(watchTaskWithStage).toHaveBeenNthCalledWith(2, 'enrich-1', 'note', generatingId, deps)
    expect(callbacks.fetchNotes).toHaveBeenCalledWith()
    expect(state).toHaveLength(0)
    expect(callbacks.setSelectedNoteId).toHaveBeenLastCalledWith('folder-1-Lecture.md')
    expect(callbacks.onNoteEnriched).toHaveBeenCalledWith('folder-1')
    expect(deps.notifySuccess).toHaveBeenCalledWith(
      'Note enriched',
      'The previous version is backed up in the note history.',
    )
  })

  it('leaves the selection to a reader who moved on while the note was enriched', async () => {
    vi.mocked(watchTaskWithStage)
      .mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
      .mockImplementationOnce(async () => {
        deps.generationTasks.watch(null)
        return { success: true, taskId: 'enrich-1' }
      })

    await runNoteEnrichmentFlow(request, callbacks, deps)

    expect(callbacks.setSelectedNoteId).not.toHaveBeenCalledWith('folder-1-Lecture.md')
    expect(callbacks.onNoteEnriched).toHaveBeenCalledWith('folder-1')
  })

  it('shows the 409 detail from the enrich route as the note stage error and keeps the note untouched', async () => {
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
    vi.mocked(apiService.enrichNote).mockRejectedValue(
      new ApiError('An enrichment of this note is already running', 409, 'Conflict'),
    )

    await runNoteEnrichmentFlow(request, callbacks, deps)

    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({
      enrichment: true,
      status: 'error',
      errorMessage: 'An enrichment of this note is already running',
    })
    expect(state[0].stages?.find((s) => s.name === 'note')).toMatchObject({
      status: 'error',
      errorMessage: 'An enrichment of this note is already running',
    })
    expect(deps.notifyError).toHaveBeenCalledWith(
      'Task failed', 'An enrichment of this note is already running', false, undefined, undefined,
    )
    expect(watchTaskWithStage).toHaveBeenCalledTimes(1)
    expect(callbacks.fetchNotes).not.toHaveBeenCalled()
    expect(callbacks.onNoteEnriched).not.toHaveBeenCalled()
  })

  it('follows the enrichment already running for the note when the server answers 409', async () => {
    vi.mocked(watchTaskWithStage)
      .mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
      .mockResolvedValueOnce({ success: true, taskId: 'enrich-running', result: {} })
    vi.mocked(apiService.enrichNote).mockRejectedValue(
      new ApiError('An enrichment of this note is already running', 409, 'Conflict'),
    )
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({
      tasks: [{
        task_id: 'enrich-running',
        short_id: 'folder-1',
        type: 'note_enrichment',
        status: 'processing',
        result: { workflow: { recording_task_id: 'rec-1' } },
      }],
    } as never)

    await runNoteEnrichmentFlow(request, callbacks, deps)

    expect(watchTaskWithStage).toHaveBeenNthCalledWith(2, 'enrich-running', 'note', expect.any(String), deps)
    expect(apiService.enrichNote).toHaveBeenCalledTimes(1)
    expect(deps.notifyError).not.toHaveBeenCalled()
    expect(callbacks.onNoteEnriched).toHaveBeenCalledWith('folder-1')
    expect(deps.notifySuccess).toHaveBeenCalledWith(
      'Note enriched',
      'The previous version is backed up in the note history.',
    )
    expect(state).toHaveLength(0)
  })

  it('keeps the card retryable when the running enrichment belongs to another recording', async () => {
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
    vi.mocked(apiService.enrichNote).mockRejectedValue(
      new ApiError('An enrichment of this note is already running', 409, 'Conflict'),
    )
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({
      tasks: [{
        task_id: 'enrich-other',
        short_id: 'folder-1',
        type: 'note_enrichment',
        status: 'processing',
        result: { workflow: { recording_task_id: 'rec-other' } },
      }],
    } as never)

    await runNoteEnrichmentFlow(request, callbacks, deps)

    expect(state).toHaveLength(1)
    expect(state[0].stages?.find((s) => s.name === 'note')).toMatchObject({
      status: 'error',
      errorMessage: 'An enrichment of this note is already running',
    })
    expect(state[0].status).toBe('error')
    expect(watchTaskWithStage).toHaveBeenCalledTimes(1)
    expect(callbacks.onNoteEnriched).not.toHaveBeenCalled()
    expect(deps.notifySuccess).not.toHaveBeenCalled()
  })

  it('passes the raw enrichment failure to the notification and the stage', async () => {
    deps.t = createLocaleI18n('zh').t
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
    vi.mocked(apiService.enrichNote).mockRejectedValueOnce(new Error('Not authenticated'))
    await runNoteEnrichmentFlow(request, callbacks, deps)
    expect(deps.notifyError).toHaveBeenCalledOnce()
    expect(deps.notifyError).toHaveBeenCalledWith(
      '任务失败', 'Not authenticated', false, undefined, undefined,
    )
    expect(state[0].stages?.find((s) => s.name === 'note')?.errorMessage).toBe('Not authenticated')
  })

  it('cancels the parse task created during a successful deletion without polling', async () => {
    let resolveUpload!: (response: { task_id: string; status: string; message: string }) => void
    vi.mocked(apiService.addRecording).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveUpload = resolve
      }),
    )
    let resolveDeletion!: () => void
    const deletionResponse = new Promise<void>((resolve) => {
      resolveDeletion = resolve
    })
    const flow = runNoteEnrichmentFlow(request, callbacks, deps)
    const generatingId = state[0].id
    const deletion = deps.generationTasks.runDeletion(generatingId, () => deletionResponse)

    resolveUpload({ task_id: 'rec-1', status: 'pending', message: '' })
    await flushTasks()
    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(apiService.cancelTask).not.toHaveBeenCalled()

    resolveDeletion()
    await deletion
    await flow

    expect(apiService.cancelTask).toHaveBeenCalledWith('rec-1')
    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(apiService.enrichNote).not.toHaveBeenCalled()
  })

  it('continues enrichment when the deletion in flight fails while the upload returns', async () => {
    let resolveUpload!: (response: { task_id: string; status: string; message: string }) => void
    vi.mocked(apiService.addRecording).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveUpload = resolve
      }),
    )
    vi.mocked(watchTaskWithStage)
      .mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
      .mockResolvedValueOnce({ success: true, taskId: 'enrich-1', result: {} })
    let rejectDeletion!: (error: Error) => void
    const deletionResponse = new Promise<void>((_resolve, reject) => {
      rejectDeletion = reject
    })
    const flow = runNoteEnrichmentFlow(request, callbacks, deps)
    const generatingId = state[0].id
    const deletion = deps.generationTasks.runDeletion(generatingId, () => deletionResponse)

    resolveUpload({ task_id: 'rec-1', status: 'pending', message: '' })
    await flushTasks()
    expect(watchTaskWithStage).not.toHaveBeenCalled()

    rejectDeletion(new Error('Storage unavailable'))
    await expect(deletion).rejects.toThrow('Storage unavailable')
    await flow

    expect(apiService.cancelTask).not.toHaveBeenCalled()
    expect(watchTaskWithStage).toHaveBeenCalledTimes(2)
    expect(callbacks.onNoteEnriched).toHaveBeenCalledWith('folder-1')
    expect(state).toHaveLength(0)
  })

  it('ends quietly when the enrichment request fails during a successful deletion', async () => {
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, taskId: 'rec-1' })
    let rejectEnrich!: (error: Error) => void
    vi.mocked(apiService.enrichNote).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectEnrich = reject
      }),
    )
    let resolveDeletion!: () => void
    const deletionResponse = new Promise<void>((resolve) => {
      resolveDeletion = resolve
    })
    const flow = runNoteEnrichmentFlow(request, callbacks, deps)
    const generatingId = state[0].id
    await vi.waitFor(() => expect(apiService.enrichNote).toHaveBeenCalled())
    const deletion = deps.generationTasks.runDeletion(generatingId, () => deletionResponse)

    rejectEnrich(new Error('Not authenticated'))
    await flushTasks()
    expect(deps.notifyError).not.toHaveBeenCalled()

    resolveDeletion()
    await deletion
    await flow

    expect(deps.notifyError).not.toHaveBeenCalled()
    expect(apiService.enrichNote).toHaveBeenCalledTimes(1)
  })

  it('stops before enrichment when the recording parse fails', async () => {
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: false, errorMessage: 'Transcription failed' })

    await runNoteEnrichmentFlow(request, callbacks, deps)

    expect(apiService.enrichNote).not.toHaveBeenCalled()
    expect(state[0].stages?.find((s) => s.name === 'recording')).toMatchObject({
      status: 'error',
      errorMessage: 'Transcription failed',
    })
    expect(deps.notifyError).toHaveBeenCalledWith(
      'Task failed', 'Transcription failed', false, undefined, 'Retry enrichment from the original note.',
    )
  })

  /** The real poller stores the task id on the stage while it watches; mimic that for the recording. */
  const watchRecording = () => {
    vi.mocked(watchTaskWithStage).mockImplementationOnce(async (taskId, stageName, generatingId) => {
      deps.setGeneratingNotes((prev) =>
        prev.map((n) => {
          if (n.id !== generatingId) return n
          const stages = n.stages?.map((stage) =>
            stage.name === stageName
              ? { ...stage, taskId, status: 'completed' as const, progress: 100 }
              : stage,
          )
          return { ...n, stages }
        }),
      )
      return { success: true, taskId }
    })
  }

  it('retries the note stage from the parsed recording and the selected model after a failure', async () => {
    watchRecording()
    vi.mocked(apiService.enrichNote).mockRejectedValueOnce(new Error('Model unavailable'))
    await runNoteEnrichmentFlow(request, callbacks, deps)
    expect(state).toHaveLength(1)
    expect(enrichmentRetryStep(state[0])).toBeUndefined()

    vi.mocked(apiService.enrichNote).mockResolvedValueOnce({
      task_id: 'enrich-2',
      task_folder: 'folder-1',
      status: 'pending',
      message: '',
    })
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, taskId: 'enrich-2', result: {} })

    const retry = retryNoteEnrichmentFlow(state[0], { model: 'claude', provider: 'new-api' }, callbacks, deps)
    expect(state[0]).toMatchObject({
      status: 'generating',
      retryParams: { model: 'claude', noteModel: 'claude', provider: 'new-api' },
    })
    expect(state[0].errorMessage).toBeUndefined()
    expect(state[0].stages?.find((s) => s.name === 'note')).toMatchObject({
      status: 'processing',
      progress: 0,
      errorMessage: undefined,
      currentStep: undefined,
    })
    await retry

    expect(apiService.addRecording).toHaveBeenCalledTimes(1)
    expect(apiService.enrichNote).toHaveBeenCalledTimes(2)
    expect(vi.mocked(apiService.enrichNote).mock.calls[1]).toEqual([
      'folder-1',
      { model: 'claude', provider: 'new-api', recordingTaskId: 'rec-1' },
    ])
    expect(callbacks.onNoteEnriched).toHaveBeenCalledWith('folder-1')
    expect(callbacks.setSelectedNoteId).toHaveBeenLastCalledWith('folder-1')
    expect(state).toHaveLength(0)
    expect(deps.notifySuccess).toHaveBeenCalledWith(
      'Note enriched',
      'The previous version is backed up in the note history.',
    )
  })

  it('keeps the card retryable when the retry fails again', async () => {
    watchRecording()
    vi.mocked(apiService.enrichNote).mockRejectedValueOnce(new Error('Model unavailable'))
    await runNoteEnrichmentFlow(request, callbacks, deps)

    vi.mocked(apiService.enrichNote).mockRejectedValueOnce(new Error('Still unavailable'))
    await retryNoteEnrichmentFlow(state[0], { model: 'claude', provider: 'new-api' }, callbacks, deps)

    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({ enrichment: true, status: 'error', errorMessage: 'Still unavailable' })
    expect(state[0].stages?.find((s) => s.name === 'note')).toMatchObject({
      status: 'error',
      errorMessage: 'Still unavailable',
    })
    expect(enrichmentRetryStep(state[0])).toBeUndefined()

    vi.mocked(apiService.enrichNote).mockResolvedValueOnce({
      task_id: 'enrich-3',
      task_folder: 'folder-1',
      status: 'pending',
      message: '',
    })
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, taskId: 'enrich-3', result: {} })
    await retryNoteEnrichmentFlow(state[0], { model: 'gpt-5', provider: 'owned' }, callbacks, deps)

    expect(apiService.addRecording).toHaveBeenCalledTimes(1)
    expect(vi.mocked(apiService.enrichNote).mock.calls[2]).toEqual([
      'folder-1',
      { model: 'gpt-5', provider: 'owned', recordingTaskId: 'rec-1' },
    ])
    expect(state).toHaveLength(0)
  })

  it('starts the enrichment without a recording task id when the card has no parsed recording', async () => {
    const card: GeneratingNote = {
      id: 'generating-enrich-1',
      taskId: '',
      taskFolder: 'folder-1',
      title: 'Lecture',
      content: '',
      status: 'error',
      enrichment: true,
      createdAt: new Date(),
      stages: [
        { name: 'recording', label: 'Recording', status: 'completed', progress: 100 },
        { name: 'note', label: 'Enrich note', status: 'error', progress: 0, errorMessage: 'Failed' },
      ],
      retryParams: { files: [], language: '', model: 'gpt-5', provider: 'owned' },
    }
    state = [card]
    vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, taskId: 'enrich-1', result: {} })

    await retryNoteEnrichmentFlow(card, { model: 'claude', provider: 'new-api' }, callbacks, deps)

    expect(vi.mocked(apiService.enrichNote).mock.calls[0]).toEqual([
      'folder-1',
      { model: 'claude', provider: 'new-api' },
    ])
    expect(state).toHaveLength(0)
  })
})

describe('enrichmentRetryStep', () => {
  const card = (enrichment: boolean | undefined, noteStatus: StageStatus): GeneratingNote => ({
    id: 'card',
    taskId: '',
    taskFolder: 'folder-1',
    title: 'Lecture',
    content: '',
    status: 'error',
    enrichment,
    createdAt: new Date(),
    stages: [{ name: 'note', label: 'Enrich note', status: noteStatus, progress: 0 }],
  })

  it('points to the original note only when the card cannot retry its note stage', () => {
    expect(enrichmentRetryStep(card(undefined, 'error'))).toBeUndefined()
    expect(enrichmentRetryStep(card(true, 'error'))).toBeUndefined()
    expect(enrichmentRetryStep(card(true, 'pending'))).toBe(ENRICHMENT_RETRY_STEP)
    expect(enrichmentRetryStep(card(true, 'processing'))).toBe(ENRICHMENT_RETRY_STEP)
  })
})
