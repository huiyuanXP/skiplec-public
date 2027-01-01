/**
 * Upload forms carry an external Agent's writing shape: the multipart bodies are built by the
 * real request functions from the getters the creation flow supplies.
 */
import { beforeEach, expect, it, vi } from 'vitest'
import type { GeneratingNote, NoteCreationOptions, NoteFile } from '../../types'
import { ApiError } from '../../services/api/client'
import { GenerationRegistry } from './generationRegistry'
import { handleCreateNoteFlow, handleRetryStageFlow, type CreationFlowDeps } from './noteCreationFlows'
import { watchTaskWithStage } from './noteGenerationTaskPoller'

const client = vi.hoisted(() => ({ postForm: vi.fn() }))

vi.mock('../../services/api/presignedUpload', () => ({
  uploadFilePresigned: vi.fn().mockResolvedValue({ s3Key: 'key', filename: 'file' }),
}))
vi.mock('../../services/api', async () => {
  const { registerDocumentParsingApi } = await import('../../services/api/documentParsingApi')
  return { apiService: registerDocumentParsingApi(client as never) }
})
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage: vi.fn() }))
vi.mock('./noteGenerationStreaming', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./noteGenerationStreaming')>()),
  runNoteStreamingForGeneratingNote: vi.fn(),
}))
vi.mock('../../lib/analytics', () => ({ trackNoteCreationStarted: vi.fn() }))

const recording: NoteFile = {
  type: 'recording',
  name: 'lecture.mp3',
  file: new File(['audio'], 'lecture.mp3', { type: 'audio/mpeg' }),
  selectedSources: ['transcript'],
}
const slides: NoteFile = {
  type: 'slides',
  name: 'a.pdf',
  file: new File(['pdf'], 'a.pdf', { type: 'application/pdf' }),
  selectedSources: ['screenshot'],
}

function setup() {
  let notes: GeneratingNote[] = []
  const deps: CreationFlowDeps = {
    get generatingNotes() { return notes },
    setGeneratingNotes: (update) => {
      notes = typeof update === 'function' ? update(notes) : update
    },
    setSelectedGeneratingNoteId: vi.fn(),
    clearRetrySelection: vi.fn(),
    generationTasks: new GenerationRegistry(),
    streamingAccumulatorsRef: { current: new Map() },
    flushStreamingContent: vi.fn(),
    notifySuccess: vi.fn(),
    notifyError: vi.fn(),
    t: (key) => key,
    refreshBalance: vi.fn().mockResolvedValue(undefined),
  }
  return { deps, notes: () => notes }
}

function form(call: number): FormData {
  return client.postForm.mock.calls[call][1] as FormData
}

function create(deps: CreationFlowDeps, options: Omit<NoteCreationOptions, 'language'>): Promise<void> {
  return handleCreateNoteFlow(
    {
      language: 'en',
      slidesModel: 'slide-model',
      slidesProvider: 'slide-endpoint',
      recordingModel: 'recording-model',
      recordingProvider: 'recording-endpoint',
      ...options,
    },
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  client.postForm.mockResolvedValue({ task_id: 'task', status: 'pending' })
  vi.mocked(watchTaskWithStage).mockResolvedValue({ success: false })
})

it('sends single mode with every upload of an external Agent whole-note generation', async () => {
  const { deps } = setup()
  await create(deps, {
    files: [recording, slides],
    noteModel: 'gpt-5-codex',
    noteProvider: 'agent:codex',
    mode: 'single',
  })
  expect(client.postForm).toHaveBeenCalledTimes(2)
  for (let call = 0; call < 2; call++) {
    const body = form(call)
    expect(body.get('mode')).toBe('single')
    expect(body.get('note_model')).toBe('gpt-5-codex')
    expect(body.get('note_provider')).toBe('agent:codex')
    expect(body.has('chapter_model')).toBe(false)
    expect(body.has('chapter_provider')).toBe(false)
  }
})

it('keeps suggest_points false when a rejected Agent model is replaced', async () => {
  const rejection = new ApiError('Rejected', 422, 'Unprocessable', {
    code: 'model_unavailable',
    endpoint_id: 'agent:codex',
    model: 'gpt-5-codex',
  })
  client.postForm.mockRejectedValueOnce(rejection)
  const { deps, notes } = setup()
  const flow = create(deps, {
    files: [recording],
    noteModel: 'gpt-5-codex',
    noteProvider: 'agent:codex',
    mode: 'single',
    explainPoints: false,
  })
  await vi.waitFor(() => expect(notes()[0]?.stages?.find((stage) => stage.name === 'note')?.status).toBe('error'))
  expect(form(0).get('suggest_points')).toBe('false')

  await handleRetryStageFlow(notes()[0].id, 'note', deps, { model: 'other', provider: 'B' })
  await flow

  expect(client.postForm).toHaveBeenCalledTimes(2)
  expect(form(1).get('note_model')).toBe('other')
  expect(form(1).get('suggest_points')).toBe('false')
})

it('sends the chapter source for a chaptered Agent and drops the Agent fields when choosing an Endpoint', async () => {
  const rejection = new ApiError('Rejected', 422, 'Unprocessable', {
    code: 'model_unavailable',
    endpoint_id: 'agent:codex',
    model: 'gpt-5-codex',
  })
  client.postForm.mockRejectedValueOnce(rejection)
  const { deps, notes } = setup()
  const flow = create(deps, {
    files: [recording],
    noteModel: 'gpt-5-codex',
    noteProvider: 'agent:codex',
    mode: 'chaptered',
    chapterModel: 'gpt-3.5-turbo',
    chapterProvider: 'studio',
  })
  await vi.waitFor(() => expect(notes()[0]?.stages?.find((stage) => stage.name === 'note')?.status).toBe('error'))

  const first = form(0)
  expect(first.get('mode')).toBe('chaptered')
  expect(first.get('note_model')).toBe('gpt-5-codex')
  expect(first.get('note_provider')).toBe('agent:codex')
  expect(first.get('chapter_model')).toBe('gpt-3.5-turbo')
  expect(first.get('chapter_provider')).toBe('studio')

  await handleRetryStageFlow(notes()[0].id, 'note', deps, { model: 'other', provider: 'B' })
  await flow

  expect(client.postForm).toHaveBeenCalledTimes(2)
  const second = form(1)
  expect(second.get('note_model')).toBe('other')
  expect(second.get('note_provider')).toBe('B')
  expect(second.has('mode')).toBe(false)
  expect(second.has('chapter_model')).toBe(false)
  expect(second.has('chapter_provider')).toBe(false)
})
