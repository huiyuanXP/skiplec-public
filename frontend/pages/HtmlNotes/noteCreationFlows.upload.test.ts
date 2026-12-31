import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import type { GeneratingNote, NoteCreationOptions, NoteFile } from '../../types'
import { GenerationRegistry } from './generationRegistry'
import { handleCreateNoteFlow, handleRetryStageFlow, type CreationFlowDeps } from './noteCreationFlows'
import { findUploadBatch } from './multiFileUpload'

const presigned = vi.hoisted(() => ({ uploadFilePresigned: vi.fn() }))
const watchTaskWithStage = vi.hoisted(() => vi.fn())
const runNoteStreamingForGeneratingNote = vi.hoisted(() => vi.fn())
const captureError = vi.hoisted(() =>
  vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
)

vi.mock('../../services/api/presignedUpload', () => ({
  uploadFilePresigned: presigned.uploadFilePresigned,
}))
vi.mock('../../services/api', () => ({
  apiService: {
    parseSlidesFromPresignedKeys: vi.fn(),
    parseRecordingFromPresignedKey: vi.fn(),
    getUnfinishedTaskFolders: vi.fn(),
    getTaskStatus: vi.fn(),
    deletePresignedKey: vi.fn(),
    deleteHtmlNote: vi.fn(),
    retryTask: vi.fn(),
  },
}))
vi.mock('../../lib/errors', () => ({ captureError }))
vi.mock('../../lib/analytics', () => ({ trackNoteCreationStarted: vi.fn() }))
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage }))
vi.mock('./noteGenerationStreaming', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./noteGenerationStreaming')>()),
  runNoteStreamingForGeneratingNote,
}))

const pdf = (name: string): NoteFile => ({
  type: 'slides',
  name,
  file: new File(['pdf'], name, { type: 'application/pdf' }),
  selectedSources: ['screenshot'],
})

const recording: NoteFile = {
  type: 'recording',
  name: 'lecture.mp3',
  file: new File(['audio'], 'lecture.mp3', { type: 'audio/mpeg' }),
  selectedSources: ['transcript'],
}

function setup() {
  let generatingNotes: GeneratingNote[] = []
  const generationTasks = new GenerationRegistry()
  const deps: CreationFlowDeps = {
    generatingNotes,
    setGeneratingNotes: (update) => {
      generatingNotes = typeof update === 'function' ? update(generatingNotes) : update
      deps.generatingNotes = generatingNotes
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
  return { deps, notes: () => generatingNotes }
}

function startCreate(deps: CreationFlowDeps, files: NoteFile[]) {
  const options: NoteCreationOptions = {
    files,
    language: 'en',
    noteModel: 'note-model',
    noteProvider: 'note-endpoint',
    slidesModel: 'slide-model',
    slidesProvider: 'slides-endpoint',
    recordingModel: 'recording-model',
    recordingProvider: 'recording-endpoint',
  }
  return handleCreateNoteFlow(
    options,
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
}

function uploadsOf(fileName: string): number {
  return vi.mocked(presigned.uploadFilePresigned).mock.calls
    .filter(([file]) => (file as File).name === fileName).length
}

beforeEach(() => {
  vi.clearAllMocks()
  presigned.uploadFilePresigned.mockImplementation(async (file: File) => ({
    s3Key: `key/${file.name}`, filename: file.name,
  }))
  vi.mocked(apiService.parseSlidesFromPresignedKeys).mockResolvedValue({
    task_id: 'slides-task', status: 'pending', message: '',
  })
  vi.mocked(apiService.parseRecordingFromPresignedKey).mockResolvedValue({
    task_id: 'recording-task', status: 'pending', message: '',
  })
  vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
  vi.mocked(apiService.deleteHtmlNote).mockResolvedValue({ success: true, message: '', task_id: '' })
  watchTaskWithStage.mockResolvedValue({ success: true })
  runNoteStreamingForGeneratingNote.mockResolvedValue(undefined)
  captureError.mockImplementation((error: unknown) => (error instanceof Error ? error.message : String(error)))
})

describe('retrying a failed upload from the card', () => {
  it('retries only the failed PDF file and creates the parsing task once after it uploads', async () => {
    let attempts = 0
    presigned.uploadFilePresigned.mockImplementation(async (file: File) => {
      if (file.name === 'a.pdf' && attempts++ === 0) throw new Error('Network error during S3 upload')
      return { s3Key: `key/${file.name}`, filename: file.name }
    })
    const { deps, notes } = setup()
    const pending = startCreate(deps, [pdf('a.pdf')])

    await vi.waitFor(() => {
      expect(notes()[0]?.stages?.find((stage) => stage.name === 'slides')?.fileUploads?.[0]?.status).toBe('error')
    })
    const generatingId = notes()[0].id
    expect(apiService.parseSlidesFromPresignedKeys).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()

    const batch = findUploadBatch(generatingId, 'slides')
    expect(batch).toBeDefined()
    await batch?.retry(0)
    await pending

    expect(uploadsOf('a.pdf')).toBe(2)
    expect(apiService.parseSlidesFromPresignedKeys).toHaveBeenCalledTimes(1)
    expect(vi.mocked(apiService.parseSlidesFromPresignedKeys).mock.calls[0].slice(0, 2))
      .toEqual([['key/a.pdf'], ['a.pdf']])
  })

  it('retries only the failed recording upload and creates its parsing task', async () => {
    let attempts = 0
    presigned.uploadFilePresigned.mockImplementation(async (file: File) => {
      if (attempts++ === 0) throw new Error('Network error during S3 upload')
      return { s3Key: `key/${file.name}`, filename: file.name }
    })
    const { deps, notes } = setup()
    const pending = startCreate(deps, [recording])

    await vi.waitFor(() => {
      expect(notes()[0]?.stages?.find((stage) => stage.name === 'recording')?.fileUploads?.[0]?.status).toBe('error')
    })
    const generatingId = notes()[0].id
    expect(apiService.parseRecordingFromPresignedKey).not.toHaveBeenCalled()

    await findUploadBatch(generatingId, 'recording')?.retry(0)
    await pending

    expect(uploadsOf('lecture.mp3')).toBe(2)
    expect(apiService.parseRecordingFromPresignedKey).toHaveBeenCalledTimes(1)
    expect(vi.mocked(apiService.parseRecordingFromPresignedKey).mock.calls[0].slice(0, 2))
      .toEqual(['key/lecture.mp3', 'lecture.mp3'])
  })

  it('keeps the recording task and retries only the failed slides file before generating the note', async () => {
    let slideAttempts = 0
    presigned.uploadFilePresigned.mockImplementation(async (file: File) => {
      if (file.name === 'deck.pdf' && slideAttempts++ === 0) throw new Error('Network error during S3 upload')
      return { s3Key: `key/${file.name}`, filename: file.name }
    })
    const { deps, notes } = setup()
    const pending = startCreate(deps, [recording, pdf('deck.pdf')])

    await vi.waitFor(() => {
      expect(notes()[0]?.stages?.find((stage) => stage.name === 'slides')?.fileUploads?.[0]?.status).toBe('error')
    })
    const generatingId = notes()[0].id
    await vi.waitFor(() => {
      expect(watchTaskWithStage).toHaveBeenCalledWith('recording-task', 'recording', generatingId, expect.anything())
    })
    expect(apiService.parseRecordingFromPresignedKey).toHaveBeenCalledTimes(1)
    expect(apiService.parseSlidesFromPresignedKeys).not.toHaveBeenCalled()
    expect(uploadsOf('lecture.mp3')).toBe(1)
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()

    await findUploadBatch(generatingId, 'slides')?.retry(0)
    await pending

    expect(uploadsOf('lecture.mp3')).toBe(1)
    expect(uploadsOf('deck.pdf')).toBe(2)
    expect(apiService.parseRecordingFromPresignedKey).toHaveBeenCalledTimes(1)
    expect(apiService.parseSlidesFromPresignedKeys).toHaveBeenCalledTimes(1)
    expect(watchTaskWithStage).toHaveBeenCalledTimes(2)
    expect(runNoteStreamingForGeneratingNote).toHaveBeenCalledTimes(1)
  })

  it('reuses the task the server created when the create request fails and the user retries', async () => {
    vi.mocked(apiService.parseSlidesFromPresignedKeys).mockRejectedValueOnce(new Error('Failed to fetch'))
    const { deps, notes } = setup()
    const pending = startCreate(deps, [pdf('a.pdf')])

    await vi.waitFor(() => {
      expect(notes()[0]?.stages?.find((stage) => stage.name === 'slides'))
        .toMatchObject({ status: 'error', errorMessage: 'Failed to fetch' })
    })
    const generatingId = notes()[0].id
    const taskFolder = notes()[0].taskFolder
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{
        task_folder: taskFolder,
        title: 'a.pdf',
        created_at: null,
        can_generate: false,
        model: 'parse-model',
        provider: 'apiproxy',
        note_model: 'note-model',
        note_provider: 'apiproxy',
        tasks: [{
          task_id: 'existing-task',
          type: 'slides',
          status: 'processing',
          progress: 0,
          created_at: '',
          updated_at: '',
          model: 'parse-model',
          original_filename: 'a.pdf',
        }],
      }],
    })

    await handleRetryStageFlow(generatingId, 'slides', deps)
    await pending

    expect(apiService.getUnfinishedTaskFolders).toHaveBeenCalledTimes(1)
    expect(apiService.parseSlidesFromPresignedKeys).toHaveBeenCalledTimes(1)
    expect(uploadsOf('a.pdf')).toBe(1)
    expect(watchTaskWithStage).toHaveBeenCalledWith('existing-task', 'slides', generatingId, expect.anything())
  })

  it('creates the task with the same upload keys when the server has no task after a failed create', async () => {
    vi.mocked(apiService.parseSlidesFromPresignedKeys)
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({ task_id: 'slides-task', status: 'pending', message: '' })
    const { deps, notes } = setup()
    const pending = startCreate(deps, [pdf('a.pdf')])

    await vi.waitFor(() => {
      expect(notes()[0]?.stages?.find((stage) => stage.name === 'slides'))
        .toMatchObject({ status: 'error', errorMessage: 'Failed to fetch' })
    })
    const generatingId = notes()[0].id

    await handleRetryStageFlow(generatingId, 'slides', deps)
    await pending

    expect(apiService.getUnfinishedTaskFolders).toHaveBeenCalledTimes(1)
    expect(uploadsOf('a.pdf')).toBe(1)
    expect(apiService.parseSlidesFromPresignedKeys).toHaveBeenCalledTimes(2)
    expect(vi.mocked(apiService.parseSlidesFromPresignedKeys).mock.calls[1].slice(0, 2))
      .toEqual([['key/a.pdf'], ['a.pdf']])
    expect(watchTaskWithStage).toHaveBeenCalledWith('slides-task', 'slides', generatingId, expect.anything())
  })
})
