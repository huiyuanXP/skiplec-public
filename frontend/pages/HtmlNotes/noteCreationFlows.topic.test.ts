/**
 * The topic a note starts from travels with every parsing upload, checked on the multipart body the
 * real request functions build from the uploaded keys.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteCreationOptions, NoteFile } from '../../types'
import { GenerationRegistry } from './generationRegistry'
import { handleCreateNoteFlow, type CreationFlowDeps } from './noteCreationFlows'
import { uploadSlidesFiles, waitForFileSettlement } from './multiFileUpload'
import { watchTaskWithStage } from './noteGenerationTaskPoller'

const client = vi.hoisted(() => ({ postForm: vi.fn() }))

vi.mock('../../services/api/presignedUpload', () => ({
  uploadFilePresigned: vi.fn().mockResolvedValue({ s3Key: 'key', filename: 'file' }),
}))
vi.mock('../../services/api', async () => {
  const { registerDocumentParsingApi } = await import('../../services/api/documentParsingApi')
  return { apiService: registerDocumentParsingApi(client as never) }
})
vi.mock('./multiFileUpload', () => ({
  uploadSlidesFiles: vi.fn(),
  waitForFileSettlement: vi.fn(),
  buildMultiUploadResult: (states: { fileName: string }[]) => ({
    successKeys: states.map((state) => state.fileName),
    successFilenames: states.map((state) => state.fileName),
  }),
}))
vi.mock('./noteGenerationTaskPoller', () => ({ watchTaskWithStage: vi.fn() }))
vi.mock('./noteGenerationStreaming', () => ({ runNoteStreamingForGeneratingNote: vi.fn() }))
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
const uploaded = (status: 'completed' | 'error') => (files: File[]) =>
  Promise.resolve(files.map((file) => ({ fileName: file.name, status, progress: 100 })))

const deps: CreationFlowDeps = {
  generatingNotes: [],
  setGeneratingNotes: vi.fn(),
  setSelectedGeneratingNoteId: vi.fn(),
  clearRetrySelection: vi.fn(),
  generationTasks: new GenerationRegistry(),
  streamingAccumulatorsRef: { current: new Map() },
  flushStreamingContent: vi.fn(),
  provider: 'apiproxy',
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  t: (key) => key,
  refreshBalance: vi.fn().mockResolvedValue(undefined),
}

/** Every parsing request the flow sent, as `[path, body]`. */
async function createNote(
  files: NoteCreationOptions['files'],
  topic?: string,
  noteProvider?: string,
  destination: { folderId?: string; courseId?: string } = {},
): Promise<[string, FormData][]> {
  await handleCreateNoteFlow(
    { files, language: 'en', noteModel: 'note-model', topic, noteProvider, ...destination },
    'chat-model',
    'default-model',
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
  vi.mocked(uploadSlidesFiles).mockImplementation(uploaded('completed'))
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

  it('sends the note provider beside the note model with every parsing request', async () => {
    const sent = await createNote(files, undefined, 'note-endpoint')
    expect(sent.map(([path]) => path).sort()).toEqual(paths)
    expect(sent.map(([, body]) => body.getAll('note_provider'))).toEqual(paths.map(() => ['note-endpoint']))
  })

  it('uses the current provider as the note provider when none was chosen', async () => {
    const sent = await createNote(files)
    expect(sent.map(([, body]) => body.getAll('note_provider'))).toEqual(paths.map(() => ['apiproxy']))
  })
})

it('keeps the topic when a failed slide upload is retried before parsing starts', async () => {
  vi.mocked(uploadSlidesFiles).mockImplementation(uploaded('error'))
  vi.mocked(waitForFileSettlement).mockResolvedValue([
    { fileName: 'a.pdf', status: 'completed', progress: 100 },
    { fileName: 'b.pdf', status: 'completed', progress: 100 },
  ])
  const sent = await createNote([slides('a.pdf'), slides('b.pdf')], 'Eigenvalue')
  expect(waitForFileSettlement).toHaveBeenCalled()
  expect(sent.map(([, body]) => body.get('topic'))).toEqual(['Eigenvalue'])
})
