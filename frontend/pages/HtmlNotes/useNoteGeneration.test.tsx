import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService, type StreamingNoteMessage, type TaskStatus, type UnfinishedTaskFolder } from '../../services/api'
import type { GeneratingNote, NoteFile } from '../../types'
import type { UseNoteGenerationReturn } from './useNoteGeneration'
import { useNoteGeneration } from './useNoteGeneration'
import { GeneratingNotePanel } from './GeneratingNotePanel'
import { ApiError } from '../../services/api/client'
import { registerNoteGenerationApi } from '../../services/api/noteGenerationApi'
import { captureError } from '../../lib/errors'
import { trackNoteGenerationFailed } from '../../lib/analytics'

const navigationState = vi.hoisted(() => ({ navigate: vi.fn() }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
    i18n: { language: 'en' },
  }),
}))
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }),
}))
vi.mock('../../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => undefined,
  useEndpointConfig: () => ({ endpointId: 'slides-a' }),
}))
vi.mock('../../contexts/TokenContext', () => ({ useToken: () => ({ refreshBalance: vi.fn() }) }))
const catalogState = vi.hoisted(() => ({
  status: 'ready' as const,
  error: null,
  refresh: async () => undefined,
  sources: ['A', 'B', 'parse-endpoint', 'note-endpoint', 'slides-a'].map((source) => ({
    source,
    provider_id: 'pi',
    endpoint_id: source,
    label: source,
    kind: 'endpoint' as 'endpoint' | 'agent',
    driver: 'openai_chat',
    is_default: source === 'A',
    usable: true,
    code: '',
    reason: '',
    models: ['shared', 'other', 'parse-model', 'note-model', 'm'].map((id) => ({
      id,
      label: id,
      thinking_options: [],
      blocked: {},
    })),
  })),
}))
const agentCodexSource = {
  source: 'agent:codex',
  provider_id: 'codex',
  endpoint_id: '',
  label: 'Codex',
  kind: 'agent' as const,
  driver: '',
  is_default: false,
  usable: true,
  code: '',
  reason: '',
  models: ['gpt-5-codex'].map((id) => ({
    id,
    label: id,
    thinking_options: [],
    blocked: {},
  })),
}
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState,
  useOptionalModelCatalog: () => catalogState,
}))
vi.mock('../../contexts/WorkspaceExitContext', () => ({
  useWorkspaceNavigation: () => ({
    navigate: navigationState.navigate,
    leave: (action: () => void) => action(),
  }),
}))
vi.mock('../../services/cacheService', () => ({ clearCacheByPattern: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))
vi.mock('../../lib/analytics', () => ({
  trackNoteCreationStarted: vi.fn(), trackNoteGenerationCompleted: vi.fn(), trackNoteGenerationFailed: vi.fn(),
}))
const creation = vi.hoisted(() => ({
  upload: vi.fn(async (file: File) => ({ s3Key: 'key/' + file.name, filename: file.name })),
  postForm: vi.fn<[string, FormData], Promise<{ task_id: string }>>(),
}))
vi.mock('../../services/api/presignedUpload', () => ({
  uploadFilePresigned: creation.upload,
  uploadMaterialAdditionPresigned: creation.upload,
}))
vi.mock('../../services/api', async () => ({
  API_BASE_URL: '/api',
  apiService: {
    ...(await import('../../services/api/documentParsingApi')).registerDocumentParsingApi(creation as never),
    deleteHtmlNote: vi.fn(),
    getUnfinishedTaskFolders: vi.fn(),
    getActiveTasks: vi.fn(),
    generateNoteStream: vi.fn(),
    renameNote: vi.fn(),
    retryTask: vi.fn(),
    retryFailedImages: vi.fn(),
    submitOutlineReview: vi.fn(),
    retryOutlineReview: vi.fn(),
    getTaskStatus: vi.fn(),
  },
}))
vi.mock('../../components/UserModelSelector', () => ({
  UserModelSelector: (props: {
    purpose: string
    selectedModel: string
    selectedProvider?: string
    onModelSelect: (model: string, provider: string) => void
  }) => (
    <button type="button" aria-label={props.purpose} onClick={() => props.onModelSelect('other', 'B')}>
      {props.selectedModel} · {props.selectedProvider}
    </button>
  ),
}))
vi.mock('../../components/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }))

const slides = {
  task_id: 'parse-1',
  type: 'slides',
  status: 'completed',
  progress: 100,
  model: 'm',
  original_filename: 'lecture.pdf',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:01:00Z',
  result: { failed_images: [{ path: 'a.png' }] },
}

describe('retrying the last failed images of a note', () => {
  it('generates and opens the finished note for the reader of its card', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [
        { task_folder: 'folder', title: 'lecture.pdf', created_at: '', tasks: [slides], can_generate: true, model: 'm' },
      ],
    } as never)
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({ tasks: [] })
    vi.mocked(apiService.generateNoteStream).mockImplementation(async (...args) => {
      const onChunk = args[4] as (chunk: StreamingNoteMessage) => void
      onChunk({ type: 'done', final_content: 'Notes' } as StreamingNoteMessage)
      return { taskId: 't', taskFolder: 'folder' }
    })
    const selectNote = vi.fn()
    const fetchNotes = vi.fn().mockResolvedValue(undefined)
    const { result } = renderHook(() => useNoteGeneration())
    await act(() => result.current.recoverActiveTasks(selectNote, fetchNotes))
    act(() => result.current.handleSelectGeneratingNote('recovered-folder', selectNote))
    selectNote.mockClear()

    act(() => result.current.handleFailedImagesUpdate('recovered-folder', [], selectNote, fetchNotes))

    await waitFor(() => expect(selectNote).toHaveBeenCalledWith('folder'))
    expect(fetchNotes).toHaveBeenCalled()
    expect(result.current.selectedGeneratingNoteId).toBeNull()
  })

  it('keeps the card editable when the last failed images finish but the Agent chapter writer is unavailable', () => {
    vi.clearAllMocks()
    const previous = catalogState.sources
    catalogState.sources = [
      ...previous,
      {
        source: 'agent:codex',
        provider_id: 'codex',
        endpoint_id: '',
        label: 'Codex',
        kind: 'agent',
        driver: '',
        is_default: false,
        usable: true,
        code: '',
        reason: '',
        models: ['gpt-5-codex'].map((id) => ({
          id,
          label: id,
          thinking_options: [],
          blocked: {},
        })),
      },
    ]
    try {
      const { result } = renderHook(() => useNoteGeneration())
      act(() => {
        result.current.setGeneratingNotes([{
          id: 'card',
          taskId: '',
          taskFolder: 'folder',
          title: 'Lecture',
          content: '',
          createdAt: new Date(),
          status: 'partial_failure',
          stages: [{ name: 'note', label: 'Note Generation', status: 'pending', progress: 0 }],
          retryParams: {
            files: [],
            language: 'en',
            model: 'parse-model',
            noteModel: 'gpt-5-codex',
            provider: 'agent:codex',
            mode: 'chaptered',
            chapterModel: 'removed-model',
            chapterProvider: 'removed',
          },
        }])
      })
      act(() => result.current.handleFailedImagesUpdate('card', [], vi.fn(), vi.fn()))
      expect(apiService.generateNoteStream).not.toHaveBeenCalled()
      expect(result.current.generatingNotes[0].status).toBe('error')
      expect(result.current.generatingNotes[0].stages?.[0]).toMatchObject({
        name: 'note',
        status: 'error',
        errorMessage: 'Source removed · Choose another model.',
      })
    } finally {
      catalogState.sources = previous
    }
  })
})

let currentHook: UseNoteGenerationReturn | null = null

function InteractionHarness({ note }: { note?: GeneratingNote }) {
  const generation = useNoteGeneration()
  currentHook = generation
  const { setGeneratingNotes } = generation
  useEffect(() => {
    if (note) setGeneratingNotes([note])
  }, [note, setGeneratingNotes])
  const generatingNote = generation.generatingNotes[0]
  if (!generatingNote) return null
  return (
    <GeneratingNotePanel
      generatingNote={generatingNote}
      retrySelection={generation.retrySelection}
      onRetryModelSelect={generation.handleRetryModelSelect}
      onRetryStage={(generatingId, stageName) => {
        void generation.handleRetryStage(generatingId, stageName)
      }}
      onFailedImagesUpdate={generation.handleFailedImagesUpdate}
      onSkipFailedAndGenerate={generation.handleSkipFailedAndGenerate}
      onSubmitOutlineReview={generation.handleSubmitOutlineReview}
      onRetryOutlineReview={generation.handleRetryOutlineReview}
      onOutlineReviewDraftChange={generation.handleOutlineReviewDraftChange}
    />
  )
}

const parseTask = { ...slides, model: 'parse-model', result: undefined }
const rejection = (model: string | null = 'note-model') =>
  new ApiError('Rejected', 422, 'Unprocessable', { code: 'endpoint_disabled', endpoint_id: 'A', model })
const explanation = 'Endpoint A is disabled. Please choose another model.'

describe('changing models before a parsing task exists', () => {
  const pdf = (name: string): NoteFile => ({ type: 'slides', name, file: new File(['pdf'], name) })
  const deck = pdf('a.pdf')
  const recording: NoteFile = { type: 'recording', name: 'a.mp4', file: new File(['video'], 'a.mp4') }
  const parseError = new ApiError('Rejected', 422, 'Unprocessable', {
    code: 'model_unavailable', endpoint_id: 'parse-endpoint', model: 'shared',
  })
  const noteError = rejection('shared')
  const created = async (path: string) => ({ task_id: path.split('/').pop()! })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
    creation.postForm.mockImplementation(created)
    vi.mocked(apiService.getTaskStatus).mockResolvedValue({ ...parseTask, short_id: 'folder' })
    vi.mocked(apiService.generateNoteStream).mockResolvedValue({ taskId: 'note', taskFolder: 'folder' })
  })
  afterEach(() => vi.unstubAllGlobals())

  function start(files: NoteFile[], noteProvider = 'A') {
    const view = render(<InteractionHarness />)
    let pending!: Promise<void>
    act(() => {
      pending = currentHook!.handleCreateNote({
        files, language: 'en', topic: 'Waves',
        slidesProvider: 'parse-endpoint', slidesModel: 'shared',
        recordingProvider: 'parse-endpoint', recordingModel: 'shared',
        noteProvider, noteModel: 'shared',
      }, vi.fn(), vi.fn(), vi.fn())
    })
    return { pending, unmount: view.unmount }
  }

  async function retry(error: ApiError, purpose: string) {
    expect(await screen.findByText(error.message)).toBeVisible()
    expect(apiService.generateNoteStream).not.toHaveBeenCalled()
    const selector = screen.getByRole('button', { name: purpose })
    expect(selector).toHaveTextContent(purpose === 'note_generation' ? 'shared · A' : 'shared · parse-endpoint')
    fireEvent.click(selector)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  }

  function checkNote(changed: boolean) {
    expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
    expect(vi.mocked(apiService.generateNoteStream).mock.calls[0].slice(1, 4))
      .toEqual(changed ? ['other', 'en', 'B'] : ['shared', 'en', 'A'])
    expect(apiService.retryTask).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()
  }

  it.each([
    { files: [deck], stage: 'slides', purpose: 'slide_parsing' },
    { files: [deck], stage: 'slides', purpose: 'note_generation' },
    { files: [recording], stage: 'recording', purpose: 'lecture_parsing' },
    { files: [recording], stage: 'recording', purpose: 'note_generation' },
    { files: [deck, pdf('b.pdf')], stage: 'slides', purpose: 'slide_parsing' },
  ])('resubmits the uploaded $stage keys after a $purpose rejection', async ({ files, stage, purpose }) => {
    const note = purpose === 'note_generation'
    const error = note ? noteError : parseError
    creation.postForm.mockRejectedValueOnce(error)
    const { pending } = start(files)
    await screen.findByText(error.message)
    expect(currentHook!.generatingNotes[0].stages).toMatchObject([
      { name: stage, status: note ? 'pending' : 'error' },
      { name: 'note', status: note ? 'error' : 'pending' },
    ])
    expect(creation.postForm).toHaveBeenCalledTimes(1)
    expect(apiService.getTaskStatus).not.toHaveBeenCalled()
    await retry(error, purpose)
    await act(() => pending)
    expect(creation.upload).toHaveBeenCalledTimes(files.length)
    expect(creation.postForm).toHaveBeenCalledTimes(2)
    const [[path, first], [retryPath, second]] = creation.postForm.mock.calls
    expect(path).toBe('/file_parser/' + stage)
    expect(retryPath).toBe(path)
    for (const body of [first, second]) {
      expect(body.getAll(stage === 'recording' ? 'uploaded_s3_key' : 'uploaded_s3_keys'))
        .toEqual(files.map((file) => 'key/' + file.name))
      expect(body.get('task_folder')).toBe(first.get('task_folder'))
      expect(body.get('topic')).toBe('Waves')
      expect(body.has('file')).toBe(false)
    }
    const original = { model: 'shared', provider: 'parse-endpoint', note_model: 'shared', note_provider: 'A' }
    expect(Object.fromEntries(first)).toMatchObject(original)
    expect(Object.fromEntries(second)).toMatchObject(note
      ? { ...original, note_model: 'other', note_provider: 'B' }
      : { ...original, model: 'other', provider: 'B' })
    expect(currentHook!.generatingNotes[0].stages?.[0].selection).toEqual(note
      ? { model: 'shared', provider: 'parse-endpoint' } : { model: 'other', provider: 'B' })
    checkNote(note)
  })

  it('attributes a shared pair to the note for a transcript-only recording', async () => {
    creation.postForm.mockRejectedValueOnce(parseError)
    const { pending } = start([{ ...recording, selectedSources: ['transcript'] }], 'parse-endpoint')
    expect(await screen.findByText(parseError.message)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'note_generation' }))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await act(() => pending)
    for (const [, body] of creation.postForm.mock.calls.slice(0, 2)) {
      expect(body.has('model')).toBe(false)
      expect(body.has('provider')).toBe(false)
    }
    expect(Object.fromEntries(creation.postForm.mock.calls[1][1])).toMatchObject({
      note_model: 'other', note_provider: 'B',
    })
    checkNote(true)
  })

  it('keeps the note prompt active while retrying an independent parsing rejection', async () => {
    creation.postForm.mockImplementation(async (path) => {
      throw path.endsWith('/slides') ? parseError : noteError
    })
    const { pending } = start([deck, recording])
    expect(await screen.findByText(parseError.message)).toBeVisible()
    expect(await screen.findByText(noteError.message)).toBeVisible()
    creation.postForm.mockImplementation(created)
    fireEvent.click(screen.getByRole('button', { name: 'slide_parsing' }))
    const slidesRow = within(screen.getByText('Slides').parentElement!)
    fireEvent.click(slidesRow.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(apiService.getTaskStatus).toHaveBeenCalledTimes(1))
    expect(creation.postForm).toHaveBeenCalledTimes(3)
    expect(Object.fromEntries(creation.postForm.mock.calls[2][1])).toMatchObject({
      model: 'other', provider: 'B', note_model: 'shared', note_provider: 'A',
    })
    await retry(noteError, 'note_generation')
    await act(() => pending)
    expect(creation.upload).toHaveBeenCalledTimes(2)
    expect(creation.postForm).toHaveBeenCalledTimes(4)
    expect(Object.fromEntries(creation.postForm.mock.calls[3][1])).toMatchObject({
      model: 'shared', provider: 'parse-endpoint', note_model: 'other', note_provider: 'B',
    })
    checkNote(true)
  })

  it('waits again when the note pair is rejected after a parsing change', async () => {
    creation.postForm.mockRejectedValueOnce(parseError).mockRejectedValueOnce(noteError)
    const { pending } = start([deck])
    await retry(parseError, 'slide_parsing')
    await retry(noteError, 'note_generation')
    await act(() => pending)
    expect(creation.upload).toHaveBeenCalledTimes(1)
    expect(creation.postForm).toHaveBeenCalledTimes(3)
    expect(Object.fromEntries(creation.postForm.mock.calls[2][1])).toMatchObject({
      model: 'other', provider: 'B', note_model: 'other', note_provider: 'B',
    })
    checkNote(true)
  })

  it('resumes both uploads with one note retry', async () => {
    creation.postForm.mockRejectedValueOnce(noteError).mockRejectedValueOnce(noteError)
    const { pending } = start([deck, recording])
    await retry(noteError, 'note_generation')
    await act(() => pending)
    expect(creation.upload).toHaveBeenCalledTimes(2)
    expect(creation.postForm.mock.calls.slice(2).map(([path]) => path).sort())
      .toEqual(['/file_parser/recording', '/file_parser/slides'])
    for (const [, body] of creation.postForm.mock.calls.slice(2)) {
      expect(Object.fromEntries(body)).toMatchObject({
        model: 'shared', provider: 'parse-endpoint', note_model: 'other', note_provider: 'B',
      })
    }
    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(2)
    checkNote(true)
  })

  it.each(['slide_parsing', 'note_generation'])('polls the recording while slides wait for %s', async (purpose) => {
    const note = purpose === 'note_generation'
    const error = note ? noteError : parseError
    creation.postForm.mockImplementation(async (path) => {
      if (path.endsWith('/slides')) throw error
      return created(path)
    })
    const { pending } = start([deck, recording])
    await screen.findByText(error.message)
    expect(currentHook!.generatingNotes[0].stages?.[1]).toMatchObject({ taskId: 'recording', status: 'completed' })
    creation.postForm.mockImplementation(created)
    await retry(error, purpose)
    await act(() => pending)
    expect(creation.upload).toHaveBeenCalledTimes(2)
    expect(creation.postForm).toHaveBeenCalledTimes(3)
    expect(creation.postForm.mock.calls[2][0]).toBe('/file_parser/slides')
    expect(apiService.getTaskStatus).toHaveBeenCalledTimes(2)
    checkNote(note)
  })

  describe('a failed recording while slides wait for a model', () => {
    const failed = { ...parseTask, task_id: 'recording', type: 'recording', status: 'failed', error_message: 'Audio failed' }
    const completed = { ...parseTask, task_id: 'recording', type: 'recording' }

    async function startFailedPair(error = parseError) {
      creation.postForm.mockImplementation((path) => path.endsWith('/slides') ? Promise.reject(error) : created(path))
      vi.mocked(apiService.getTaskStatus).mockResolvedValueOnce(failed)
      vi.mocked(apiService.retryTask).mockResolvedValue({ task_id: 'recording', status: 'pending', message: '' })
      const { pending } = start([deck, recording])
      await screen.findByText('Audio failed')
      await screen.findByText(error.message)
      creation.postForm.mockImplementation(created)
      return { pending }
    }

    function retryRow(label: 'Slides' | 'Recording') {
      const row = within(screen.getByText(label).parentElement!)
      if (label === 'Slides') fireEvent.click(row.getByRole('button', { name: 'slide_parsing' }))
      fireEvent.click(row.getByRole('button', { name: 'Retry' }))
    }

    it('starts the note after the recording retry finishes before slides are resubmitted', async () => {
      const { pending } = await startFailedPair()
      retryRow('Recording')
      await waitFor(() => expect(currentHook!.generatingNotes[0].stages?.[1].status).toBe('completed'))
      expect(apiService.generateNoteStream).not.toHaveBeenCalled()
      retryRow('Slides')
      await act(() => pending)
      expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
      expect(vi.mocked(apiService.generateNoteStream).mock.calls[0].slice(0, 4))
        .toEqual([currentHook!.generatingNotes[0].taskFolder, 'shared', 'en', 'A'])
    })

    it.each(['slide_parsing', 'note_generation'])('leaves the note to the recording retry after changing %s', async (purpose) => {
      const changeNote = purpose === 'note_generation'
      const error = changeNote ? noteError : parseError
      const { pending } = await startFailedPair(error)
      let finish!: () => void
      vi.mocked(apiService.getTaskStatus)
        .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(completed) }))
        .mockImplementation(async (id) => id === 'recording' ? { ...completed, status: 'processing' } : parseTask)
      retryRow('Recording')
      await waitFor(() => expect(finish).toBeDefined())
      await retry(error, purpose)
      if (changeNote) {
        await waitFor(() => expect(currentHook!.generatingNotes[0].retryParams)
          .toMatchObject({ noteModel: 'other', provider: 'B' }))
      }
      await act(() => pending)
      expect(currentHook!.generatingNotes[0].status).toBe('generating')
      expect(apiService.generateNoteStream).not.toHaveBeenCalled()
      await act(async () => finish())
      expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
      expect(vi.mocked(apiService.generateNoteStream).mock.calls[0].slice(1, 4))
        .toEqual(changeNote ? ['other', 'en', 'B'] : ['shared', 'en', 'A'])
    })

    it('starts once when both pollers finish together', async () => {
      const { pending } = await startFailedPair()
      let finish!: () => void
      const ready = new Promise<void>((resolve) => { finish = resolve })
      vi.mocked(apiService.getTaskStatus).mockImplementation(async (id) => {
        await ready
        return id === 'recording' ? completed : parseTask
      })
      retryRow('Slides')
      await waitFor(() => expect(currentHook!.generatingNotes[0].stages?.[0].taskId).toBe('slides'))
      retryRow('Recording')
      await waitFor(() => expect(apiService.getTaskStatus).toHaveBeenCalledTimes(3))
      await act(async () => {
        finish()
        await pending
      })
      expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
      expect(currentHook!.generatingNotes[0].status).toBe('generating')
    })

    it.each(['failed', 'unreachable'])('keeps Retry when the recording is %s', async (status) => {
      const { pending } = await startFailedPair()
      vi.mocked(apiService.getTaskStatus).mockImplementation(async (id) => {
        if (id === 'slides') return parseTask
        if (status === 'unreachable') throw new Error('Unavailable')
        return failed
      })
      retryRow('Slides')
      await act(() => pending)
      expect(vi.mocked(apiService.getTaskStatus).mock.calls.map(([id]) => id)).toEqual(['recording', 'slides', 'recording'])
      expect(currentHook!.generatingNotes[0]).toMatchObject({ status: 'error', errorMessage: 'Audio failed' })
      expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
      expect(apiService.generateNoteStream).not.toHaveBeenCalled()
    })

    it('clears the failed stage when the server reports that the recording has finished', async () => {
      const { pending } = await startFailedPair()
      retryRow('Slides')
      await act(() => pending)
      expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1)
      expect(currentHook!.generatingNotes[0].stages?.[1]).toMatchObject({ status: 'completed', progress: 100 })
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    })

    it('retains failed images from the completed recording retry', async () => {
      const { pending } = await startFailedPair()
      const failed_images = [{ filename: 'frame.png', page_key: '1', error: 'Timeout' }]
      vi.mocked(apiService.getTaskStatus).mockImplementation(async (id) =>
        id === 'recording' ? { ...completed, result: { failed_images } } : parseTask)
      retryRow('Recording')
      await waitFor(() => expect(currentHook!.generatingNotes[0].stages?.[1].status).toBe('completed'))
      retryRow('Slides')
      await act(() => pending)
      expect(currentHook!.generatingNotes[0]).toMatchObject({
        status: 'partial_failure', failedImages: failed_images, failedImagesTaskId: 'recording',
      })
      expect(apiService.generateNoteStream).not.toHaveBeenCalled()
    })
  })

  it('applies one note change to an older rejection that arrives later', async () => {
    let rejectRecording!: (reason: ApiError) => void
    const recordingPost = new Promise<never>((_, reject) => { rejectRecording = reject })
    creation.postForm.mockImplementation((path) => path.endsWith('/slides') ? Promise.reject(noteError) : recordingPost)
    const { pending } = start([deck, recording])
    await screen.findByText(noteError.message)
    creation.postForm.mockImplementation(created)
    await retry(noteError, 'note_generation')
    await waitFor(() => expect(apiService.getTaskStatus).toHaveBeenCalledTimes(1))
    expect(apiService.generateNoteStream).not.toHaveBeenCalled()
    await act(async () => {
      rejectRecording(noteError)
      await pending
    })
    expect(creation.postForm).toHaveBeenCalledTimes(4)
    expect(creation.upload).toHaveBeenCalledTimes(2)
    expect(Object.fromEntries(creation.postForm.mock.calls[3][1])).toMatchObject({ note_model: 'other', note_provider: 'B' })
    checkNote(true)
  })

  it('cleans up the created task when deleting a card waiting on the other upload', async () => {
    creation.postForm.mockImplementation(async (path) => {
      if (path.endsWith('/recording')) throw parseError
      return created(path)
    })
    const { pending } = start([deck, recording])
    await screen.findByText(parseError.message)
    const card = currentHook!.generatingNotes[0]
    expect(card.stages?.[0]).toMatchObject({ status: 'completed', taskId: 'slides' })
    currentHook!.generationTasks.cancel(card.id)
    await act(() => pending)
    expect(apiService.deleteHtmlNote).toHaveBeenCalledTimes(1)
    expect(apiService.deleteHtmlNote).toHaveBeenCalledWith(card.taskFolder)
    expect(creation.postForm).toHaveBeenCalledTimes(2)
    expect(apiService.generateNoteStream).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()
  })

  it.each(['delete', 'unmount'])('ends a paused creation on %s', async (action) => {
    creation.postForm.mockRejectedValueOnce(noteError)
    const { pending, unmount } = start([deck])
    await screen.findByText(noteError.message)
    if (action === 'delete') currentHook!.generationTasks.cancel(currentHook!.generatingNotes[0].id)
    else unmount()
    await act(() => pending)
    expect(creation.postForm).toHaveBeenCalledTimes(1)
    expect(apiService.getTaskStatus).not.toHaveBeenCalled()
    expect(apiService.generateNoteStream).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()
  })
})

describe('dispatching from a recovered generation card', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({ tasks: [] })
    vi.mocked(apiService.retryTask).mockResolvedValue({ task_id: 'parse-1', status: 'pending', message: '' })
    vi.mocked(apiService.getTaskStatus).mockResolvedValue(parseTask)
    vi.mocked(apiService.generateNoteStream).mockResolvedValue({ taskId: 'note', taskFolder: 'folder' })
  })

  async function recover(tasks: TaskStatus[], folderOverrides: Partial<UnfinishedTaskFolder> = {}) {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{
        task_folder: 'folder', title: 'Lecture', created_at: '', can_generate: true,
        model: 'parse-model', provider: 'B', note_model: 'note-model', note_provider: 'A',
        note_mode: '', chapter_model: '', chapter_provider: '', tasks, ...folderOverrides,
      }],
    })
    render(<InteractionHarness />)
    await act(() => currentHook!.recoverActiveTasks(vi.fn(), vi.fn()))
  }

  it.each(['generate', 'note retry', 'slides retry', 'polling', 'image retry', 'image skip'])(
    'keeps the completed parse and retries with a new pair after %s',
    async (entry) => {
      vi.mocked(apiService.generateNoteStream).mockRejectedValueOnce(rejection())
      vi.mocked(apiService.retryFailedImages).mockResolvedValue({ failed_images: [], retried_count: 1, message: '' })
      const failed_images = [{ filename: 'page.png', page_key: 'page', error: 'Timeout' }]
      await recover([
        {
          ...parseTask,
          status: entry === 'slides retry' ? 'failed' : entry === 'polling' ? 'processing' : 'completed',
          result: entry.startsWith('image') ? { failed_images } : undefined,
        },
        ...(entry === 'note retry' ? [{ ...parseTask, task_id: 'note', type: 'note_generation', status: 'failed' }] : []),
      ])
      if (entry !== 'polling') {
        const action = entry === 'generate' ? 'Generate Note'
          : entry === 'image retry' ? 'Retry All'
          : entry === 'image skip' ? 'Skip failed and generate notes' : 'Retry'
        expect(apiService.generateNoteStream).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole('button', { name: action }))
      }

      expect(await screen.findByText(explanation)).toBeVisible()
      expect(currentHook!.generatingNotes[0]).toMatchObject({
        status: 'error',
        stages: [
          { name: 'slides', status: 'completed', progress: 100 },
          { name: 'note', status: 'error', errorMessage: explanation },
        ],
      })
      expect(currentHook!.generatingNotes[0].failedImages).toBeUndefined()
      expect(captureError).not.toHaveBeenCalled()
      if (entry === 'slides retry') expect(apiService.retryTask).toHaveBeenCalledWith('parse-1', 'parse-model', 'B')
      const selector = screen.getByRole('button', { name: 'note_generation' })
      expect(selector).toHaveTextContent('note-model · A')
      fireEvent.click(selector)
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(apiService.generateNoteStream).toHaveBeenCalledTimes(2))
      expect(vi.mocked(apiService.generateNoteStream).mock.calls.map((args) => args.slice(0, 4))).toEqual([
        ['folder', 'note-model', '', 'A'],
        ['folder', 'other', '', 'B'],
      ])
    },
  )

  it.each(['failed', 'processing'])('generates once on the saved note endpoint after recovering %s slides', async (status) => {
    await recover([{ ...parseTask, status }])
    if (status === 'failed') fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1))
    expect(vi.mocked(apiService.generateNoteStream).mock.calls[0].slice(0, 4)).toEqual(['folder', 'note-model', '', 'A'])
  })

  it('leaves the note source unselected when a recovered folder has no recorded note provider', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{
        task_folder: 'folder', title: 'Lecture', created_at: '', can_generate: true,
        model: 'parse-model', provider: 'B', note_model: 'note-model', note_provider: '',
        note_mode: '', chapter_model: '', chapter_provider: '', tasks: [],
      }],
    })
    render(<InteractionHarness />)
    await act(() => currentHook!.recoverActiveTasks(vi.fn(), vi.fn()))
    expect(currentHook!.generatingNotes[0].retryParams).toMatchObject({
      noteModel: 'note-model',
      provider: '',
    })
  })

  it('retries a recovered chaptered Agent note with the Agent outline and its saved chapter Endpoint', async () => {
    const previous = catalogState.sources
    catalogState.sources = [...previous, agentCodexSource]
    try {
      await recover(
        [
          { ...parseTask, status: 'completed' },
          { ...parseTask, task_id: 'note', type: 'note_generation', status: 'failed' },
        ],
        {
          note_model: 'gpt-5-codex',
          note_provider: 'agent:codex',
          note_mode: 'chaptered',
          chapter_model: 'm',
          chapter_provider: 'A',
        },
      )
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1))
      const call = vi.mocked(apiService.generateNoteStream).mock.calls[0]
      expect(call.slice(0, 4)).toEqual(['folder', 'gpt-5-codex', '', 'agent:codex'])
      expect(call[6]).toMatchObject({ mode: 'chaptered', chapterModel: 'm', chapterProvider: 'A' })
    } finally {
      catalogState.sources = previous
    }
  })

  it('sends single mode when a recovered Agent note continues generation after parsing completes', async () => {
    const previous = catalogState.sources
    catalogState.sources = [...previous, agentCodexSource]
    try {
      await recover(
        [{ ...parseTask, status: 'processing' }],
        {
          note_model: 'gpt-5-codex',
          note_provider: 'agent:codex',
          note_mode: 'single',
        },
      )
      await waitFor(() => expect(apiService.generateNoteStream).toHaveBeenCalledTimes(1))
      const call = vi.mocked(apiService.generateNoteStream).mock.calls[0]
      expect(call.slice(0, 4)).toEqual(['folder', 'gpt-5-codex', '', 'agent:codex'])
      expect(call[6]).toMatchObject({ mode: 'single' })
      expect(call[6]).not.toHaveProperty('chapterModel')
      expect(call[6]).not.toHaveProperty('chapterProvider')
    } finally {
      catalogState.sources = previous
    }
  })

  it.each([
    ['slides', 'Slides', 'slide_parsing'],
    ['recording', 'Recording', 'lecture_parsing'],
  ])('keeps a rejected %s retry and its replacement on that stage', async (type, label, purpose) => {
    vi.mocked(apiService.retryTask).mockRejectedValueOnce(rejection(type === 'recording' ? null : 'parse-model'))
    await recover([
      { ...parseTask, type, status: 'failed', result: { workflow: { provider: 'A' } } },
      { ...parseTask, task_id: 'sibling', type: type === 'slides' ? 'recording' : 'slides', status: 'failed' },
    ])
    const row = within(screen.getByText(label).parentElement!.parentElement!)
    fireEvent.click(row.getByRole('button', { name: 'Retry' }))
    expect(await row.findByText(explanation)).toBeVisible()
    expect(captureError).not.toHaveBeenCalled()
    fireEvent.click(row.getByRole('button', { name: purpose }))
    expect(row.getByRole('button', { name: purpose })).toHaveTextContent('other · B')
    vi.mocked(apiService.retryTask).mockImplementationOnce(() => new Promise(() => {}))
    fireEvent.click(row.getByRole('button', { name: 'Retry' }))
    expect(vi.mocked(apiService.retryTask).mock.calls).toEqual([
      ['parse-1', 'parse-model', 'A'],
      ['parse-1', 'other', 'B'],
    ])
    expect(screen.getByText('parse-model · B')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(apiService.generateNoteStream).not.toHaveBeenCalled()
  })
})

describe('reselecting a model on a paused outline review', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each(['Start generating', 'Retry with the model'])('keeps edits when %s is refused', async (action) => {
    vi.clearAllMocks()
    const api = registerNoteGenerationApi({} as never)
    vi.mocked(apiService.submitOutlineReview).mockImplementation(api.submitOutlineReview)
    vi.mocked(apiService.retryOutlineReview).mockImplementation(api.retryOutlineReview)
    const outline = {
      lecture_title: 'Lecture', summary: '', glossary: [], skipped_keys: [],
      chapters: [{
        id: 1, title: 'Vectors', summary: '', slide_keys: ['p1'], context_keys: [],
        time_range: null, max_chars: 3000, refers_to: [],
      }],
    }
    const forms: FormData[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (!(init?.body instanceof FormData)) return new Response('{}')
      forms.push(init.body)
      if (forms.length === 1) return new Response(JSON.stringify({ detail: rejection().detail }), { status: 422 })
      const events = url.endsWith('/retry')
        ? [{ type: 'outline_review', task_id: 'review', outline }]
        : [{ type: 'start', task_id: 'review' }, { type: 'error', message: 'Chapter failed' }]
      return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
    }))
    render(<InteractionHarness note={{
      id: 'card', taskId: 'review', taskFolder: 'folder', title: 'Lecture', content: '',
      createdAt: new Date(), status: 'awaiting_review',
      stages: [{ name: 'note', label: 'Note', status: 'pending', progress: 0 }],
      retryParams: { files: [], model: 'parse-model', noteModel: 'note-model', provider: 'A', language: 'en' },
      outlineReview: { taskId: 'review', outline, fallback: { reason: 'invalid_reply', split_by: 'pages' } },
    }} />)

    expect(screen.queryByRole('button', { name: 'note_generation' })).toBeNull()
    fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'My edits' } })
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(await screen.findByRole('alert')).toHaveTextContent(explanation)
    expect(captureError).not.toHaveBeenCalled()
    expect(currentHook!.generatingNotes[0].status).toBe('awaiting_review')
    expect(screen.getByLabelText('Chapter title')).toHaveValue('My edits')
    expect(forms[0].has('model')).toBe(false)
    expect(forms[0].has('provider')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'note_generation' }))
    if (action === 'Retry with the model') {
      fireEvent.click(screen.getByRole('button', { name: action }))
      await waitFor(() => expect(screen.getByLabelText('Chapter title')).toHaveValue('Vectors'))
    }
    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
    expect(await screen.findByText('Chapter failed')).toBeVisible()
    expect(forms).toHaveLength(action === 'Start generating' ? 2 : 3)
    for (const form of forms.slice(1)) {
      expect(form.get('model')).toBe('other')
      expect(form.get('provider')).toBe('B')
    }
    if (action === 'Start generating') {
      expect(JSON.parse(String(forms[1].get('outline'))).chapters[0].title).toBe('My edits')
    }
    expect(currentHook!.generatingNotes[0].retryParams).toMatchObject({ noteModel: 'other', provider: 'B' })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(apiService.generateNoteStream).toHaveBeenCalledOnce())
    expect(vi.mocked(apiService.generateNoteStream).mock.calls[0].slice(0, 4)).toEqual(['folder', 'other', 'en', 'B'])
  })
})

describe('continuing after failed images with an Agent note shape', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    vi.mocked(apiService.generateNoteStream).mockResolvedValue({ taskId: 'note', taskFolder: 'folder' })
  })

  it.each([
    {
      name: 'a chaptered Agent',
      savedProvider: 'agent:codex',
      savedModel: 'gpt-5-codex',
      shape: { mode: 'chaptered' as const, chapterModel: 'gpt-4', chapterProvider: 'studio' },
      next: { model: 'gpt-5-codex', provider: 'agent:codex' },
      expected: { mode: 'chaptered', chapterModel: 'gpt-4', chapterProvider: 'studio' },
    },
    {
      name: 'a single Agent',
      savedProvider: 'agent:codex',
      savedModel: 'gpt-5-codex',
      shape: { mode: 'single' as const },
      next: { model: 'gpt-5-codex', provider: 'agent:codex' },
      expected: { mode: 'single' },
    },
    {
      name: 'an Endpoint replacing a chaptered Agent',
      savedProvider: 'agent:codex',
      savedModel: 'gpt-5-codex',
      shape: { mode: 'chaptered' as const, chapterModel: 'gpt-4', chapterProvider: 'studio' },
      next: { model: 'note-model', provider: 'note-api' },
      expected: {},
    },
    {
      name: 'an Endpoint replacing a single Agent',
      savedProvider: 'agent:codex',
      savedModel: 'gpt-5-codex',
      shape: { mode: 'single' as const },
      next: { model: 'note-model', provider: 'note-api' },
      expected: {},
    },
  ])('keeps the generation shape for $name', async ({ savedProvider, savedModel, shape, next, expected }) => {
    const { result } = renderHook(() => useNoteGeneration())
    act(() => {
      result.current.setGeneratingNotes([{
        id: 'card',
        taskId: '',
        taskFolder: 'folder',
        title: 'Lecture',
        content: '',
        createdAt: new Date(),
        status: 'partial_failure',
        stages: [{ name: 'note', label: 'Note Generation', status: 'pending', progress: 0 }],
        retryParams: {
          files: [],
          language: 'en',
          model: 'parse-model',
          noteModel: savedModel,
          provider: savedProvider,
          ...shape,
        },
      }])
    })
    await act(async () => {
      await result.current.handleSkipFailedAndGenerate('card', next.model, next.provider)
    })
    const call = vi.mocked(apiService.generateNoteStream).mock.calls[0]
    expect(call.slice(1, 4)).toEqual([next.model, 'en', next.provider])
    expect(call[6]).toMatchObject(expected)
    if (expected.mode === undefined) {
      expect(call[6]).not.toHaveProperty('mode')
      expect(call[6]).not.toHaveProperty('chapterModel')
      expect(call[6]).not.toHaveProperty('chapterProvider')
    }
  })
})

describe('outline review analytics', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    {
      name: 'the saved Endpoint note model',
      retryParams: { files: [], model: 'parse-model', noteModel: 'note-model', provider: 'A', language: 'en' },
      expected: 'note-model',
    },
    {
      name: 'the saved chapter writer for a chaptered Agent',
      retryParams: {
        files: [],
        model: 'gpt-5-codex',
        noteModel: 'gpt-5-codex',
        provider: 'agent:codex',
        mode: 'chaptered' as const,
        chapterModel: 'chapter-writer',
        chapterProvider: 'studio',
        language: 'en',
      },
      expected: 'chapter-writer',
    },
  ])('reports $name when an outline resumes without a new choice', async ({ retryParams, expected }) => {
    vi.clearAllMocks()
    const api = registerNoteGenerationApi({} as never)
    vi.mocked(apiService.submitOutlineReview).mockImplementation(api.submitOutlineReview)
    const outline = {
      lecture_title: 'Lecture',
      summary: '',
      glossary: [],
      skipped_keys: [],
      chapters: [{
        id: 1,
        title: 'Vectors',
        summary: '',
        slide_keys: ['p1'],
        context_keys: [],
        time_range: null,
        max_chars: 3000,
        refers_to: [],
      }],
    }
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(
        [{ type: 'start', task_id: 'review' }, { type: 'error', message: 'Chapter failed' }]
          .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
          .join(''),
      ),
    ))
    render(<InteractionHarness note={{
      id: 'card',
      taskId: 'review',
      taskFolder: 'folder',
      title: 'Lecture',
      content: '',
      createdAt: new Date(),
      status: 'awaiting_review',
      stages: [{ name: 'note', label: 'Note', status: 'pending', progress: 0 }],
      retryParams,
      outlineReview: { taskId: 'review', outline },
    }} />)

    fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
    expect(await screen.findByText('Chapter failed')).toBeVisible()
    expect(trackNoteGenerationFailed).toHaveBeenCalledWith({ model: expected })
  })
})
