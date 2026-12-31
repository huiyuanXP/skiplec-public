import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import type { GeneratingNote, NoteCreationOptions } from '../../types'
import { handleCreateNoteFlow, type CreationFlowDeps } from './noteCreationFlows'
import { GenerationRegistry } from './generationRegistry'
import { watchTaskWithStage } from './noteGenerationTaskPoller'
import { runNoteStreamingForGeneratingNote } from './noteGenerationStreaming'

const upload = vi.hoisted(() => ({ uploadFilePresigned: vi.fn() }))
vi.mock('../../services/api', () => ({
  apiService: {
    parseRecordingFromPresignedKey: vi.fn(),
    parseSlidesFromPresignedKeys: vi.fn(),
    deletePresignedKey: vi.fn(),
  },
}))
vi.mock('../../services/api/presignedUpload', () => ({ uploadFilePresigned: upload.uploadFilePresigned }))
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage: vi.fn() }))
vi.mock('./noteGenerationStreaming', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./noteGenerationStreaming')>()),
  runNoteStreamingForGeneratingNote: vi.fn(),
}))
vi.mock('../../lib/analytics', () => ({ trackNoteCreationStarted: vi.fn() }))

const deps: CreationFlowDeps = {
  generatingNotes: [],
  setGeneratingNotes: vi.fn(),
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

function file(name: string, type: string): File {
  return new File(['x'], name, { type })
}

async function createNote(files: NoteCreationOptions['files']) {
  await handleCreateNoteFlow(
    {
      files,
      language: 'en',
      noteModel: 'note-model',
      noteProvider: 'note-endpoint',
      recordingProvider: 'owned',
      slidesProvider: 'slides',
      slidesModel: 'parse-model',
      recordingModel: 'parse-model',
    },
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
}

function recordingFormFields(): Record<string, string | undefined> {
  return vi.mocked(apiService.parseRecordingFromPresignedKey).mock.calls[0][2]
}

beforeEach(() => {
  vi.clearAllMocks()
  upload.uploadFilePresigned.mockImplementation(async (file: File) => ({ s3Key: `key/${file.name}`, filename: file.name }))
  vi.mocked(apiService.parseRecordingFromPresignedKey).mockResolvedValue({ task_id: 'recording-task', status: 'pending', message: '' })
  vi.mocked(apiService.parseSlidesFromPresignedKeys).mockResolvedValue({ task_id: 'slides-task', status: 'pending', message: '' })
  vi.mocked(watchTaskWithStage).mockResolvedValue({ success: false })
})

describe('recording form fields', () => {
  it('sends selected_sources and no screenshot tuning fields for a recording-only note', async () => {
    await createNote([
      { type: 'recording', file: file('lecture.mp4', 'video/mp4'), name: 'lecture.mp4', selectedSources: ['transcript', 'screenshot'] },
    ])

    const fields = recordingFormFields()
    expect(fields.provider).toBe('owned')
    expect(fields.selected_sources).toBe('transcript,screenshot')
    for (const field of ['video_grid_enabled', 'frame_interval', 'grid_cols', 'grid_rows']) {
      expect(fields).not.toHaveProperty(field)
    }
  })

  it('sends the same fields for the recording of a slides + recording note', async () => {
    await createNote([
      { type: 'recording', file: file('lecture.mp4', 'video/mp4'), name: 'lecture.mp4', selectedSources: ['screenshot'] },
      { type: 'slides', file: file('slides.pdf', 'application/pdf'), name: 'slides.pdf', selectedSources: ['screenshot'] },
    ])

    const fields = recordingFormFields()
    expect(fields.provider).toBe('owned')
    expect(fields.selected_sources).toBe('screenshot')
    for (const field of ['video_grid_enabled', 'frame_interval', 'grid_cols', 'grid_rows']) {
      expect(fields).not.toHaveProperty(field)
    }
    expect(vi.mocked(apiService.parseSlidesFromPresignedKeys).mock.calls[0][2].provider).toBe('slides')
    expect(vi.mocked(apiService.parseSlidesFromPresignedKeys).mock.calls[0][2]).not.toHaveProperty('enable_grid')
  })

  it('sends only the transcript source when screenshots are deselected', async () => {
    await createNote([
      { type: 'recording', file: file('lecture.mp3', 'audio/mpeg'), name: 'lecture.mp3', selectedSources: ['transcript'] },
    ])

    expect(recordingFormFields().selected_sources).toBe('transcript')
  })

  it('submits a transcript-only recording without a recording parsing model', async () => {
    await handleCreateNoteFlow(
      {
        files: [{ type: 'recording', file: file('lecture.mp3', 'audio/mpeg'), name: 'lecture.mp3', selectedSources: ['transcript'] }],
        language: 'en',
        noteModel: 'note-model',
        noteProvider: 'note-endpoint',
      },
      vi.fn(),
      vi.fn(),
      vi.fn().mockResolvedValue(undefined),
      deps,
    )

    const fields = recordingFormFields()
    expect(fields.selected_sources).toBe('transcript')
    expect(fields).not.toHaveProperty('model')
    expect(fields).not.toHaveProperty('provider')
    expect(fields.note_model).toBe('note-model')
    expect(fields.note_provider).toBe('note-endpoint')
  })
})

it('keeps the selected provider when a recording model contains a slash', async () => {
  await handleCreateNoteFlow(
    {
      files: [{ type: 'recording', file: file('lecture.mp3', 'audio/mpeg'), name: 'lecture.mp3', selectedSources: ['screenshot'] }],
      language: 'en',
      noteModel: 'note-model',
      noteProvider: 'note-endpoint',
      recordingProvider: 'owned',
      recordingModel: 'org/model',
    },
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
  expect(recordingFormFields().provider).toBe('owned')
  expect(recordingFormFields().model).toBe('org/model')
})

it('refuses when the recording provider is missing', async () => {
  await handleCreateNoteFlow(
    {
      files: [{ type: 'recording', file: file('lecture.mp3', 'audio/mpeg'), name: 'lecture.mp3', selectedSources: ['screenshot'] }],
      language: 'en',
      noteModel: 'note-model',
      noteProvider: 'note-endpoint',
      recordingModel: 'org/model',
    },
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
  expect(apiService.parseRecordingFromPresignedKey).not.toHaveBeenCalled()
  expect(deps.notifyError).toHaveBeenCalledWith('Task failed', 'Please select a model before generating a note.')
})

async function createAgentNote(options: Omit<NoteCreationOptions, 'files'>): Promise<{ notes: GeneratingNote[]; call: unknown[] }> {
  let notes: GeneratingNote[] = []
  const flowDeps: CreationFlowDeps = {
    ...deps,
    generatingNotes: notes,
    setGeneratingNotes: (update) => {
      notes = typeof update === 'function' ? update(notes) : update
    },
  }
  const files: NoteCreationOptions['files'] = [
    {
      type: 'recording',
      file: file('lecture.mp3', 'audio/mpeg'),
      name: 'lecture.mp3',
      selectedSources: ['transcript'],
    },
  ]
  await handleCreateNoteFlow(
    { ...options, files },
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    flowDeps,
  )
  return { notes, call: vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0] }
}

it('stores single mode and the Agent source on the card and sends them to streaming', async () => {
  vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, shortId: 'folder' })
  const { notes, call } = await createAgentNote({
    language: 'en',
    noteModel: 'gpt-5-codex',
    noteProvider: 'agent:codex',
    mode: 'single',
  })
  expect(call.slice(0, 4)).toEqual([expect.stringContaining('generating-recording-'), 'folder', 'gpt-5-codex', 'en'])
  expect(call[6]).toMatchObject({ provider: 'agent:codex' })
  expect(call[8]).toEqual({ model: 'gpt-5-codex', provider: 'agent:codex', mode: 'single' })
  expect(notes[0].retryParams).toMatchObject({
    model: 'gpt-5-codex',
    provider: 'agent:codex',
    noteModel: 'gpt-5-codex',
    mode: 'single',
  })
})

it('stores chaptered mode and the API chapter source on the card and sends them to streaming', async () => {
  vi.mocked(watchTaskWithStage).mockResolvedValueOnce({ success: true, shortId: 'folder' })
  const { notes, call } = await createAgentNote({
    language: 'en',
    noteModel: 'gpt-5-codex',
    noteProvider: 'agent:codex',
    mode: 'chaptered',
    chapterModel: 'gpt-3.5-turbo',
    chapterProvider: 'studio',
  })
  expect(call[8]).toEqual({
    model: 'gpt-5-codex',
    provider: 'agent:codex',
    mode: 'chaptered',
    chapterModel: 'gpt-3.5-turbo',
    chapterProvider: 'studio',
  })
  expect(notes[0].retryParams).toMatchObject({
    mode: 'chaptered',
    chapterModel: 'gpt-3.5-turbo',
    chapterProvider: 'studio',
  })
})
