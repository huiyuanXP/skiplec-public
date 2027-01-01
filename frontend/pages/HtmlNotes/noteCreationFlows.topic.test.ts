/**
 * The topic a note starts from travels with every parsing upload, checked on the multipart body the
 * real request functions build from the uploaded keys.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GeneratingNote, NoteCreationOptions, NoteFile } from '../../types'
import { GenerationRegistry } from './generationRegistry'
import { handleCreateNoteFlow, type CreationFlowDeps } from './noteCreationFlows'
import { findUploadBatch } from './multiFileUpload'
import { watchTaskWithStage } from './noteGenerationTaskPoller'

const client = vi.hoisted(() => ({ postForm: vi.fn() }))
const presigned = vi.hoisted(() => ({ uploadFilePresigned: vi.fn() }))

vi.mock('../../services/api/presignedUpload', () => ({
  uploadFilePresigned: presigned.uploadFilePresigned,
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
const slides = (name: string): NoteFile => ({
  type: 'slides',
  name,
  file: new File(['pdf'], name, { type: 'application/pdf' }),
  selectedSources: ['screenshot'],
})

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

/** Every parsing request the flow sent, as `[path, body]`. */
async function createNote(
  files: NoteCreationOptions['files'],
  topic?: string,
  noteProvider = 'note-endpoint',
  destination: { folderId?: string; courseId?: string } = {},
  explainPoints?: boolean,
): Promise<[string, FormData][]> {
  await handleCreateNoteFlow(
    {
      files,
      language: 'en',
      noteModel: 'note-model',
      noteProvider,
      slidesModel: 'slide-model',
      slidesProvider: 'slide-endpoint',
      recordingModel: 'recording-model',
      recordingProvider: 'recording-endpoint',
      topic,
      explainPoints,
      ...destination,
    },
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    deps,
  )
  return client.postForm.mock.calls as [string, FormData][]
}

const uploads = [
  { name: 'one slide deck', files: [slides('a.pdf')], paths: ['/file_parser/slides'] },
  { name: 'several slide decks', files: [slides('a.pdf'), slides('b.pdf')], paths: ['/file_parser/slides'] },
  { name: 'a recording', files: [recording], paths: ['/file_parser/recording'] },
  {
    name: 'a recording with subtitles',
    files: [recording, { type: 'subtitle' as const, file: new File(['subtitle'], 'a.srt'), name: 'a.srt' }],
    paths: ['/file_parser/recording'],
  },
  {
    name: 'slides and a recording',
    files: [recording, slides('a.pdf')],
    paths: ['/file_parser/recording', '/file_parser/slides'],
  },
  {
    name: 'several slide decks and a presigned recording',
    files: [recording, slides('a.pdf'), slides('b.pdf')],
    paths: ['/file_parser/recording', '/file_parser/slides'],
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  client.postForm.mockResolvedValue({ task_id: 'task', status: 'pending' })
  presigned.uploadFilePresigned.mockImplementation(async (file: File) => ({
    s3Key: `key/${file.name}`, filename: file.name,
  }))
  vi.mocked(watchTaskWithStage).mockResolvedValue({ success: false })
})

describe.each(uploads)('uploading $name', ({ files, paths }) => {
  it('sends one destination per source on the same task', async () => {
    const sent = await createNote(files, 'Waves', undefined, { folderId: 'f1', courseId: 'c1' })
    expect(sent.map(([path]) => path).sort()).toEqual(paths)
    expect(new Set(sent.map(([, body]) => body.get('task_folder'))).size).toBe(1)
    for (const [, body] of sent) {
      expect(body.getAll('folder_id')).toEqual(['f1'])
      expect(body.getAll('course_id')).toEqual(['c1'])
    }
  })

  it('sends the topic with every parsing request', async () => {
    const sent = await createNote(files, 'Eigenvalue')
    expect(sent.map(([path]) => path).sort()).toEqual(paths)
    expect(sent.map(([, body]) => body.getAll('topic'))).toEqual(paths.map(() => ['Eigenvalue']))
    const subtitle = files.find((file) => file.type === 'subtitle')
    if (subtitle) expect(sent[0][1].get('subtitle_file')).toBe(subtitle.file)
  })

  it('sends no topic field for a note without one', async () => {
    const sent = await createNote(files)
    expect(sent.map(([path]) => path).sort()).toEqual(paths)
    expect(sent.some(([, body]) => body.has('topic') || body.has('course_id') || body.has('folder_id'))).toBe(false)
  })

  it('sends suggest_points false with every parsing request when knowledge points are off', async () => {
    const defaults = await createNote(files)
    expect(defaults.map(([path]) => path).sort()).toEqual(paths)
    expect(defaults.some(([, body]) => body.has('suggest_points'))).toBe(false)

    client.postForm.mockClear()
    const off = await createNote(files, undefined, undefined, {}, false)
    expect(off.map(([path]) => path).sort()).toEqual(paths)
    expect(off.map(([, body]) => body.getAll('suggest_points'))).toEqual(paths.map(() => ['false']))
  })

  it('sends the note provider beside the note model with every parsing request', async () => {
    const sent = await createNote(files, undefined, 'note-endpoint')
    expect(sent.map(([path]) => path).sort()).toEqual(paths)
    expect(sent.map(([, body]) => body.getAll('note_provider'))).toEqual(paths.map(() => ['note-endpoint']))
  })

  it('refuses to upload when the note provider is missing', async () => {
    await handleCreateNoteFlow(
      {
        files,
        language: 'en',
        noteModel: 'note-model',
        slidesModel: 'slide-model',
        slidesProvider: 'slide-endpoint',
        recordingModel: 'recording-model',
        recordingProvider: 'recording-endpoint',
      },
      vi.fn(),
      vi.fn(),
      vi.fn().mockResolvedValue(undefined),
      deps,
    )
    expect(client.postForm).not.toHaveBeenCalled()
    expect(deps.notifyError).toHaveBeenCalledWith('Task failed', 'Please select a model before generating a note.')
  })
})

it('keeps the topic when a failed slide upload is retried before parsing starts', async () => {
  let failedOnce = false
  presigned.uploadFilePresigned.mockImplementation(async (file: File) => {
    if (file.name === 'b.pdf' && !failedOnce) {
      failedOnce = true
      throw new Error('Network error during S3 upload')
    }
    return { s3Key: `key/${file.name}`, filename: file.name }
  })
  let notes: GeneratingNote[] = []
  const localDeps: CreationFlowDeps = {
    ...deps,
    generatingNotes: notes,
    setGeneratingNotes: (update) => {
      notes = typeof update === 'function' ? update(notes) : update
      localDeps.generatingNotes = notes
    },
  }
  const pending = handleCreateNoteFlow(
    {
      files: [slides('a.pdf'), slides('b.pdf')],
      language: 'en',
      noteModel: 'note-model',
      noteProvider: 'note-endpoint',
      slidesModel: 'slide-model',
      slidesProvider: 'slide-endpoint',
      recordingModel: 'recording-model',
      recordingProvider: 'recording-endpoint',
      topic: 'Eigenvalue',
    },
    vi.fn(),
    vi.fn(),
    vi.fn().mockResolvedValue(undefined),
    localDeps,
  )
  await vi.waitFor(() => {
    const uploads = notes[0]?.stages?.find((stage) => stage.name === 'slides')?.fileUploads
    expect(uploads?.some((file) => file.status === 'error')).toBe(true)
  })
  const batch = findUploadBatch(notes[0].id, 'slides')
  expect(batch).toBeDefined()
  await batch?.retry(1)
  await pending
  const sent = client.postForm.mock.calls as [string, FormData][]
  expect(sent.map(([, body]) => body.get('topic'))).toEqual(['Eigenvalue'])
})
