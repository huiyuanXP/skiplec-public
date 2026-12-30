import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService, type TaskResponse } from '../../services/api'
import type { GeneratingNote, NoteCreationOptions, NoteFile } from '../../types'
import { GenerationRegistry } from './generationRegistry'
import { handleCreateNoteFlow, type CreationFlowDeps } from './noteCreationFlows'
import { watchTaskWithStage } from './noteGenerationTaskPoller'
import { runNoteStreamingForGeneratingNote } from './noteGenerationStreaming'

const presigned = vi.hoisted(() => ({
  uploadFilePresigned: vi.fn().mockResolvedValue({ s3Key: 's3-key', filename: 'slides.pdf' }),
}))
const captureError = vi.hoisted(() =>
  vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
)
const multiUpload = vi.hoisted(() => ({
  uploadSlidesFiles: vi.fn(),
  waitForFileSettlement: vi.fn(),
}))

vi.mock('../../services/api/presignedUpload', () => ({
  uploadFilePresigned: presigned.uploadFilePresigned,
  shouldUsePresignedUpload: () => false,
}))
vi.mock('../../lib/errors', () => ({ captureError }))
vi.mock('../../lib/analytics', () => ({ trackNoteCreationStarted: vi.fn() }))
vi.mock('./multiFileUpload', () => ({
  uploadSlidesFiles: multiUpload.uploadSlidesFiles,
  waitForFileSettlement: multiUpload.waitForFileSettlement,
  resolveFileSettlement: vi.fn(),
  buildMultiUploadResult: (states: { fileName: string; status: string }[]) => ({
    successKeys: states.filter((state) => state.status === 'completed').map((state) => state.fileName),
    successFilenames: states.filter((state) => state.status === 'completed').map((state) => state.fileName),
  }),
}))
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage: vi.fn() }))
vi.mock('./noteGenerationStreaming', () => ({ runNoteStreamingForGeneratingNote: vi.fn() }))

const slides: NoteFile = {
  type: 'slides',
  name: 'slides.pdf',
  file: new File(['pdf'], 'slides.pdf', { type: 'application/pdf' }),
  selectedSources: ['screenshot'],
}

const recording: NoteFile = {
  type: 'recording',
  name: 'lecture.mp3',
  file: new File(['audio'], 'lecture.mp3', { type: 'audio/mpeg' }),
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

function resumingResponse(): Response {
  return jsonResponse({ detail: 'Database is resuming' }, 503, { 'Retry-After': '2' })
}

function setup() {
  let generatingNotes: GeneratingNote[] = []
  const generationTasks = new GenerationRegistry()
  const deps: CreationFlowDeps = {
    generatingNotes: [],
    setGeneratingNotes: (update) => {
      generatingNotes = typeof update === 'function' ? update(generatingNotes) : update
    },
    setSelectedGeneratingNoteId: vi.fn(),
    clearRetrySelection: vi.fn(),
    generationTasks,
    streamingAccumulatorsRef: { current: new Map() },
    flushStreamingContent: vi.fn(),
    provider: 'apiproxy',
    notifySuccess: vi.fn(),
    notifyError: vi.fn(),
    t: (key) => key,
    refreshBalance: vi.fn().mockResolvedValue(undefined),
  }
  return { deps, generationTasks, notes: () => generatingNotes }
}

function startCreate(deps: CreationFlowDeps, files: NoteFile[] = [slides]) {
  const options: NoteCreationOptions = {
    files,
    language: 'en',
    noteModel: 'note-model',
  }
  return handleCreateNoteFlow(
    options,
    'chat-model',
    'default-model',
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  window.localStorage.clear()
  presigned.uploadFilePresigned.mockResolvedValue({ s3Key: 's3-key', filename: 'slides.pdf' })
  captureError.mockImplementation((error: unknown) => (error instanceof Error ? error.message : String(error)))
  vi.mocked(watchTaskWithStage).mockResolvedValue({ success: false })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('deleting a generating card during note creation', () => {
  it('stops retrying a create POST that is waiting for the database to resume', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => resumingResponse())
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const generatingId = notes()[0].id

    generationTasks.cancel(generatingId)
    await vi.advanceTimersByTimeAsync(60_000)
    await pending

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(captureError).not.toHaveBeenCalled()
    expect(deps.notifyError).not.toHaveBeenCalled()
    expect(notes()[0]).toMatchObject({ status: 'error', errorMessage: 'cancelled' })
  })

  it('deletes the task when an in-flight create POST succeeds after the card was deleted', async () => {
    let resolveCreate!: (response: Response) => void
    const createResponse = new Promise<Response>((resolve) => {
      resolveCreate = resolve
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (init?.method === 'DELETE') return jsonResponse({ success: true, restorable: false })
      if (url.endsWith('/file_parser/slides')) return createResponse
      throw new Error(`unexpected fetch ${init?.method} ${url}`)
    })
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps)

    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const generatingId = notes()[0].id
    const taskFolder = notes()[0].taskFolder

    generationTasks.cancel(generatingId)
    resolveCreate(jsonResponse({ task_id: 'slides-task', status: 'pending' }))
    await pending

    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(String(deletes[0][0])).toContain(`/html_notes/task/${taskFolder}`)
    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()
  })

  it.each([
    { deleted: true, deletes: 1 },
    { deleted: false, deletes: 0 },
  ])(
    'removes the slides task beside a failed recording only when the card was deleted ($deleted)',
    async ({ deleted, deletes }) => {
      let rejectRecording!: (error: Error) => void
      vi.spyOn(apiService, 'parseRecordingPresigned').mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectRecording = reject
        }),
      )
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (_input, init) =>
          init?.method === 'DELETE'
            ? jsonResponse({ success: true, restorable: false })
            : jsonResponse({ task_id: 'slides-task', status: 'pending' }),
        )
      const { deps, generationTasks, notes } = setup()
      const pending = startCreate(deps, [slides, recording])
      await vi.advanceTimersByTimeAsync(1)

      if (deleted) generationTasks.cancel(notes()[0].id)
      rejectRecording(new Error('recording failed'))
      await pending

      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(deletes)
      expect(watchTaskWithStage).toHaveBeenCalledTimes(1)
      expect(watchTaskWithStage).toHaveBeenCalledWith('slides-task', 'slides', notes()[0].id, expect.anything())
      expect(notes()[0]).toMatchObject({
        status: 'error',
        errorMessage: deleted ? 'cancelled' : 'recording failed',
      })
      if (deleted) {
        expect(captureError).not.toHaveBeenCalled()
      } else {
        expect(captureError).toHaveBeenCalledTimes(1)
      }
    },
  )

  it('deletes the task once and does not poll when both POSTs succeed after the card was deleted', async () => {
    let resolveSlides!: (response: Response) => void
    let resolveRecording!: (response: TaskResponse) => void
    const slidesResponse = new Promise<Response>((resolve) => {
      resolveSlides = resolve
    })
    const recordingResponse = new Promise<TaskResponse>((resolve) => {
      resolveRecording = resolve
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'DELETE') return jsonResponse({ success: true, restorable: false })
      return slidesResponse
    })
    vi.spyOn(apiService, 'parseRecordingPresigned').mockReturnValue(recordingResponse)
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps, [slides, recording])

    await vi.advanceTimersByTimeAsync(1)
    const generatingId = notes()[0].id
    const taskFolder = notes()[0].taskFolder

    generationTasks.cancel(generatingId)
    resolveSlides(jsonResponse({ task_id: 'slides-task', status: 'pending' }))
    resolveRecording({ task_id: 'recording-task', status: 'pending', message: 'queued' })
    await pending

    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(String(deletes[0][0])).toContain(`/html_notes/task/${taskFolder}`)
    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()
  })

  it('stops waiting for slide file settlement when the card is deleted and removes the recording task', async () => {
    multiUpload.uploadSlidesFiles.mockResolvedValue([
      { fileName: 'slides.pdf', status: 'error', progress: 0, errorMessage: 'upload failed' },
    ])
    multiUpload.waitForFileSettlement.mockReturnValue(new Promise(() => undefined))
    vi.spyOn(apiService, 'parseRecordingPresigned').mockResolvedValue({
      task_id: 'recording-task',
      status: 'pending',
      message: 'queued',
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'DELETE') return jsonResponse({ success: true, restorable: false })
      throw new Error(`unexpected fetch ${init?.method}`)
    })
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps, [slides, recording, { ...slides, name: 'second.pdf' }])
    await vi.advanceTimersByTimeAsync(1)
    const generatingId = notes()[0].id
    const taskFolder = notes()[0].taskFolder
    expect(multiUpload.waitForFileSettlement).toHaveBeenCalled()

    generationTasks.cancel(generatingId)
    await pending

    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(String(deletes[0][0])).toContain(`/html_notes/task/${taskFolder}`)
    expect(watchTaskWithStage).toHaveBeenCalledTimes(1)
    expect(watchTaskWithStage).toHaveBeenCalledWith('recording-task', 'recording', generatingId, expect.anything())
    expect(captureError).not.toHaveBeenCalled()
    expect(notes()[0]).toMatchObject({ status: 'error', errorMessage: 'cancelled' })
  })

  it('removes a task whose upload returned while a successful deletion was in flight', async () => {
    let resolveCreate!: (response: Response) => void
    const createResponse = new Promise<Response>((resolve) => {
      resolveCreate = resolve
    })
    let resolveDeletion!: () => void
    const deletionResponse = new Promise<void>((resolve) => {
      resolveDeletion = resolve
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'DELETE') return jsonResponse({ success: true, restorable: false })
      return createResponse
    })
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps)

    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const generatingId = notes()[0].id
    const taskFolder = notes()[0].taskFolder

    const deletion = generationTasks.runDeletion(generatingId, () => deletionResponse)
    resolveCreate(jsonResponse({ task_id: 'slides-task', status: 'pending' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(watchTaskWithStage).not.toHaveBeenCalled()

    resolveDeletion()
    await deletion
    await pending

    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')
    expect(deletes).toHaveLength(1)
    expect(String(deletes[0][0])).toContain(`/html_notes/task/${taskFolder}`)
    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()
  })

  it('polls and starts note generation when the deletion fails while the upload returns', async () => {
    let resolveCreate!: (response: Response) => void
    const createResponse = new Promise<Response>((resolve) => {
      resolveCreate = resolve
    })
    let rejectDeletion!: (error: Error) => void
    const deletionResponse = new Promise<void>((_resolve, reject) => {
      rejectDeletion = reject
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'DELETE') throw new Error('unexpected delete')
      return createResponse
    })
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true, shortId: 'slides-task' })
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps)

    await vi.advanceTimersByTimeAsync(1)
    const generatingId = notes()[0].id

    const deletion = generationTasks.runDeletion(generatingId, () => deletionResponse)
    resolveCreate(jsonResponse({ task_id: 'slides-task', status: 'pending' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(watchTaskWithStage).not.toHaveBeenCalled()

    rejectDeletion(new Error('Storage unavailable'))
    await expect(deletion).rejects.toThrow('Storage unavailable')
    await pending

    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0)
    expect(watchTaskWithStage).toHaveBeenCalledWith('slides-task', 'slides', generatingId, expect.anything())
    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1)
    expect(captureError).not.toHaveBeenCalled()
  })

  it('shows the upload failure and allows retry when the deletion also fails', async () => {
    let rejectCreate!: (error: Error) => void
    const createResponse = new Promise<Response>((_resolve, reject) => {
      rejectCreate = reject
    })
    let rejectDeletion!: (error: Error) => void
    const deletionResponse = new Promise<void>((_resolve, reject) => {
      rejectDeletion = reject
    })
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => createResponse)
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps)

    await vi.advanceTimersByTimeAsync(1)
    const generatingId = notes()[0].id

    const deletion = generationTasks.runDeletion(generatingId, () => deletionResponse)
    rejectCreate(new TypeError('Failed to fetch'))
    await vi.advanceTimersByTimeAsync(0)
    expect(notes()[0].status).toBe('generating')

    rejectDeletion(new Error('Storage unavailable'))
    await expect(deletion).rejects.toThrow('Storage unavailable')
    await pending

    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(0)
    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(notes()[0]).toMatchObject({ status: 'error', errorMessage: 'Failed to fetch' })
    expect(notes()[0].stages?.find((s) => s.name === 'slides')).toMatchObject({
      status: 'error',
      errorMessage: 'Failed to fetch',
    })
    expect(notes()[0].retryParams).toBeDefined()
    expect(deps.notifyError).not.toHaveBeenCalled()
  })

  it('keeps retrying a create POST after the page unmounts and starts the created task', async () => {
    let calls = 0
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1
      return calls === 1 ? resumingResponse() : jsonResponse({ task_id: 'slides-task', status: 'pending' })
    })
    const { deps, generationTasks, notes } = setup()
    const pending = startCreate(deps)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const generatingId = notes()[0].id

    generationTasks.stopAll()
    await vi.advanceTimersByTimeAsync(2_000)
    await pending

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(watchTaskWithStage).toHaveBeenCalledWith('slides-task', 'slides', generatingId, expect.anything())
    expect(captureError).not.toHaveBeenCalled()
  })
})
