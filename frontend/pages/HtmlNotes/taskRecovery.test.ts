import { GenerationRegistry } from './generationRegistry'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { enrichmentDismissalKey, recoverActiveTasks, type TaskRecoveryDeps } from './taskRecovery'
import { explainError } from '../../lib/providerErrors'
import { createLocaleI18n } from '../../test/localeI18n'
import { apiService } from '../../services/api'
import { watchTaskWithStage } from './noteGenerationTaskPoller'
import { runNoteStreamingForGeneratingNote } from './noteGenerationStreaming'
import { saveOutlineReviewDraft } from './outlineReviewDraft'
import { clearCacheByPattern } from '../../services/cacheService'
import { rememberDismissal } from '../../lib/dismissals'
import type { GeneratingNote } from '../../types'

vi.mock('../../services/api', () => ({
  apiService: {
    getActiveTasks: vi.fn(),
    getTaskStatus: vi.fn(),
    getUnfinishedTaskFolders: vi.fn(),
    getOutlineReview: vi.fn(),
    getMarkdownContent: vi.fn(),
    renameNote: vi.fn(),
    generateNoteStream: vi.fn(),
    addRecording: vi.fn(),
    enrichNote: vi.fn(),
  },
}))
vi.mock('../../services/cacheService', () => ({ clearCacheByPattern: vi.fn().mockResolvedValue(undefined) }))
vi.mock('./noteGenerationTaskPoller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./noteGenerationTaskPoller')>()),
  watchTaskWithStage: vi.fn(),
}))
vi.mock('./noteGenerationStreaming', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./noteGenerationStreaming')>()),
  runNoteStreamingForGeneratingNote: vi.fn(),
}))

const slides = {
  task_id: 'parse-1',
  type: 'slides',
  status: 'completed',
  progress: 100,
  model: 'parse-model',
  original_filename: 'lecture.pdf',
  short_id: 'folder-1',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:01:00Z',
}
const folder = {
  task_folder: 'folder-1',
  title: 'lecture.pdf',
  created_at: slides.created_at,
  tasks: [slides],
  can_generate: true,
  model: 'parse-model',
  provider: 'apiproxy',
  note_model: 'note-model',
  note_provider: 'note-api',
  note_mode: '',
  chapter_model: '',
  chapter_provider: '',
}

describe('folder-based task recovery', () => {
  let state: GeneratingNote[]
  let deps: TaskRecoveryDeps
  const fetchNotes = vi.fn().mockResolvedValue(undefined)
  const selectNote = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    sessionStorage.clear()
    state = []
    deps = {
      setGeneratingNotes: (update) => {
        state = typeof update === 'function' ? update(state) : update
      },
      setSelectedGeneratingNoteId: vi.fn(),
      generationTasks: new GenerationRegistry(),
      streamingAccumulatorsRef: { current: new Map() },
      flushStreamingContent: vi.fn(),
      recoveryPollingRef: { current: new Set() },
      provider: 'lab',
      notifySuccess: vi.fn(),
      notifyError: vi.fn(),
      t: (key) => key,
      refreshBalance: vi.fn().mockResolvedValue(undefined),
    }
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({ tasks: [] })
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [folder] } as never)
    vi.mocked(watchTaskWithStage).mockImplementation(() => new Promise(() => {}))
  })

  it('restores old completed parsing with a pending note, without silently starting generation', async () => {
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({
      taskFolder: 'folder-1',
      status: 'pending',
      canGenerateNote: true,
      retryParams: { noteModel: 'note-model', provider: 'note-api' },
    })
    expect(state[0].stages).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'note', status: 'pending' })]),
    )
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('restores the screenshot warning while the note is still generating', async () => {
    const screenshotFailure = { reason: 'unreadable', readable_seconds: null, expected_seconds: null } as const
    const recording = {
      ...slides, type: 'recording', original_filename: 'lecture.mp4', result: { screenshot_failure: screenshotFailure },
    }
    const note = { ...slides, task_id: 'note-1', type: 'note_generation', status: 'processing' }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [{ ...folder, tasks: [recording, note] }] })

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state[0]).toMatchObject({
      status: 'generating',
      stages: [{ name: 'recording', status: 'completed', screenshotFailure }, { name: 'note', status: 'processing' }],
    })
  })

  it('retries a parsing stage without a recorded provider through the folder parsing provider', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides] }],
    } as never)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state[0].stages?.find((stage) => stage.name === 'slides')?.selection).toEqual({
      model: 'parse-model',
      provider: 'apiproxy',
    })
  })

  it('recovers a transcript-only recording without a parsing model', async () => {
    const recording = {
      ...slides,
      task_id: 'recording-1',
      type: 'recording',
      status: 'failed',
      model: '',
      original_filename: 'lecture.mp3',
      result: { workflow: { provider: 'note-api', recording: { sources: ['transcript'] } } },
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, model: '', note_provider: 'note-api', tasks: [recording] }],
    } as never)

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    const stage = state[0].stages?.find((item) => item.name === 'recording')
    expect(stage?.selection).toBeUndefined()
    expect(state[0].status).toBe('error')
    expect(state[0].retryParams).toMatchObject({
      model: '',
      noteModel: 'note-model',
      provider: 'note-api',
    })
  })

  it('starts the note after parsing finishes with the saved note model and note provider', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [{ ...slides, status: 'processing' }] }],
    } as never)
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(runNoteStreamingForGeneratingNote).toHaveBeenCalled())
    const call = vi.mocked(runNoteStreamingForGeneratingNote).mock.calls[0]
    expect(call.slice(0, 4)).toEqual(['recovered-folder-1', 'folder-1', 'note-model', ''])
    expect(call[6].provider).toBe('note-api')
  })

  it('stops before generation when the page unmounts during polling', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [{ ...slides, status: 'processing' }] }],
    })
    vi.mocked(watchTaskWithStage).mockImplementationOnce(async () => {
      deps.generationTasks.stopAll()
      return { success: true }
    })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(deps.recoveryPollingRef.current.size).toBe(0))
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it.each(['note_selection', 'regenerate'] as const)(
    'recovers note model and provider from an active task %s',
    async (field) => {
      vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
      const selection = { model: 'selected-model', provider: 'note-endpoint' }
      vi.mocked(apiService.getActiveTasks).mockResolvedValue({
        tasks: [
          {
            ...slides,
            task_id: 'note-1',
            type: 'note_generation',
            status: 'processing',
            result: { [field]: selection, workflow: { provider: 'parse-endpoint' } },
          },
        ],
      } as never)
      await recoverActiveTasks(selectNote, fetchNotes, deps)
      expect(state[0]).toMatchObject({
        retryParams: { noteModel: 'selected-model', provider: 'note-endpoint' },
      })
      expect(state[0].regenerate).toBe(field === 'regenerate' ? true : undefined)
      expect(state[0].stages?.find((stage) => stage.name === 'note')?.selection).toBeUndefined()
    },
  )

  it.each([
    ['cancelled', '笔记生成已取消'],
    ['failed', 'Chapter failed'],
  ])('keeps a recovered stepwise regeneration retryable after polling returns %s', async (status, errorMessage) => {
    deps.t = createLocaleI18n('zh').t
    const poller = await vi.importActual<typeof import('./noteGenerationTaskPoller')>('./noteGenerationTaskPoller')
    vi.mocked(watchTaskWithStage).mockImplementationOnce(poller.watchTaskWithStage)
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({
      tasks: [
        {
          ...slides,
          task_id: 'note-1',
          type: 'note_generation',
          status: 'processing',
          short_id: 'folder-1',
          result: {
            regenerate: { model: 'selected-model', provider: 'note-endpoint', language: 'English' },
            workflow: { provider: 'parse-endpoint', task_folder: 'folder-1' },
          },
        },
      ],
    } as never)
    vi.mocked(apiService.getTaskStatus).mockResolvedValueOnce({
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status,
      error_message: 'Chapter failed',
    })

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    await vi.waitFor(() =>
      expect(state[0]).toMatchObject({
        taskFolder: 'folder-1',
        status: 'error',
        regenerate: true,
        errorMessage,
        stages: [{ name: 'note', status: 'error', errorMessage }],
      }),
    )
    expect(state[0].retryParams).toMatchObject({ noteModel: 'selected-model', provider: 'note-endpoint' })
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    expect(apiService.generateNoteStream).not.toHaveBeenCalled()
  })

  it('recovers the Agent writing shape and chapter Endpoint from an active task result', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({
      tasks: [
        {
          ...slides,
          task_id: 'note-1',
          type: 'note_generation',
          status: 'processing',
          result: {
            note_selection: { model: 'gpt-5-codex', provider: 'agent:codex', mode: 'chaptered' },
            chapter_selection: { model: 'gpt-4', provider: 'studio' },
            workflow: { provider: 'parse-endpoint' },
          },
        },
      ],
    } as never)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state[0].retryParams).toMatchObject({
      noteModel: 'gpt-5-codex',
      provider: 'agent:codex',
      mode: 'chaptered',
      chapterModel: 'gpt-4',
      chapterProvider: 'studio',
    })
  })

  it.each([
    ['note_generation', 'cancelled', 'Old error', '笔记生成已取消'],
    ['note_enrichment', 'cancelled', undefined, '丰富笔记已取消'],
    ['note_generation', 'failed', 'Chapter failed', 'Chapter failed'],
    ['note_generation', 'failed', undefined, '任务尚未完成'],
  ])('restores a %s task marked %s with server message %s', async (type, status, reason, errorMessage) => {
    deps.t = createLocaleI18n('zh').t
    const task = { ...slides, type, status, error_message: reason }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [{ ...folder, tasks: [task] }] })

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state[0]).toMatchObject({
      status: 'error',
      errorMessage,
      stages: [{ name: 'note', status: 'error', errorMessage }],
    })
    expect(watchTaskWithStage).not.toHaveBeenCalled()
  })

  it('keeps folders with no task record visible across refreshes and removes deleted folders', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [], can_generate: false }],
    } as never)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({ taskFolder: 'folder-1', canGenerateNote: false })
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state).toHaveLength(0)
  })

  it('polls an existing note generation instead of duplicating it after refresh', async () => {
    const noteTask = {
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status: 'processing',
      model: 'note-model',
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [noteTask, slides], can_generate: false }],
    } as never)
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(fetchNotes).toHaveBeenCalledWith())
    expect(watchTaskWithStage).toHaveBeenCalledWith('note-1', 'note', expect.any(String), expect.anything())
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    expect(state).toHaveLength(0)
  })

  it('shows the running note step and percent, then opens the note renamed by its H1 after polling completes', async () => {
    const noteTask = {
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status: 'processing',
      progress: 45,
      current_step: 'chapters',
      model: 'note-model',
      created_at: '2026-01-01T00:02:00Z',
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides, noteTask], can_generate: false }],
    } as never)
    vi.mocked(apiService.getMarkdownContent).mockResolvedValue('# Linear Algebra\n\n## Vectors')
    let finish: (value: Awaited<ReturnType<typeof watchTaskWithStage>>) => void = () => undefined
    vi.mocked(watchTaskWithStage).mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    deps.generationTasks.watch('recovered-folder-1')

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state[0]).toMatchObject({
      status: 'generating',
      stages: [
        { name: 'slides', status: 'completed' },
        { name: 'note', status: 'processing', progress: 45, currentStep: 'chapters' },
      ],
    })
    expect(watchTaskWithStage).toHaveBeenCalledWith('note-1', 'note', 'recovered-folder-1', expect.anything())

    finish({ success: true })
    await vi.waitFor(() => expect(state).toHaveLength(0))
    expect(clearCacheByPattern).toHaveBeenCalledWith('markdown_folder-1')
    expect(apiService.getMarkdownContent).toHaveBeenCalledWith('folder-1', 'note.md')
    expect(apiService.renameNote).toHaveBeenCalledWith('folder-1', 'Linear Algebra')
    expect(fetchNotes).toHaveBeenCalledWith()
    expect(selectNote).toHaveBeenCalledWith('folder-1')
  })

  it('keeps the original name when a recovered regeneration completes', async () => {
    const noteTask = {
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status: 'processing',
      result: { regenerate: { model: 'note-model', provider: 'note-api' } },
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides, noteTask] }],
    } as never)
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })

    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(state).toHaveLength(0))
    expect(apiService.getMarkdownContent).not.toHaveBeenCalled()
    expect(apiService.renameNote).not.toHaveBeenCalled()
  })

  it('turns the polling card into the outline review when the task pauses after the outline', async () => {
    const outline = {
      lecture_title: 'Linear Algebra',
      summary: '',
      glossary: [],
      chapters: [{
        id: 1, title: 'Vectors', summary: '', slide_keys: ['a_001'], context_keys: [],
        time_range: null, max_chars: 3000, refers_to: [],
      }],
      skipped_keys: [],
    }
    const noteTask = {
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status: 'processing',
      progress: 10,
      model: 'note-model',
      created_at: '2026-01-01T00:02:00Z',
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides, noteTask], can_generate: false }],
    } as never)
    const poller = await vi.importActual<typeof import('./noteGenerationTaskPoller')>('./noteGenerationTaskPoller')
    vi.mocked(watchTaskWithStage).mockImplementationOnce(poller.watchTaskWithStage)
    vi.mocked(apiService.getTaskStatus).mockResolvedValueOnce({
      ...noteTask,
      status: 'awaiting_outline_review',
      progress: 20,
    } as never)
    vi.mocked(apiService.getOutlineReview).mockResolvedValue({
      task_id: 'note-1',
      task_folder: 'folder-1',
      outline,
      fallback: { reason: 'no_usable_chapters', split_by: 'duration' },
    })

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    await vi.waitFor(() => expect(state[0]).toMatchObject({
      taskFolder: 'folder-1',
      status: 'awaiting_review',
      outlineReview: {
        taskId: 'note-1',
        outline,
        fallback: { reason: 'no_usable_chapters', split_by: 'duration' },
      },
    }))
    expect(state[0].chapterStream).toBeUndefined()
    expect(state[0].stages).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'note', status: 'pending' })]),
    )
    expect(apiService.getOutlineReview).toHaveBeenCalledWith('folder-1')
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('notifies that the edits were kept when a polled note generation finished with kept_current', async () => {
    const noteTask = {
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status: 'processing',
      progress: 45,
      model: 'note-model',
      created_at: '2026-01-01T00:02:00Z',
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides, noteTask], can_generate: false }],
    } as never)
    vi.mocked(apiService.getMarkdownContent).mockResolvedValue('# Note')
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true, result: { kept_current: true } as never })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(deps.notifySuccess).toHaveBeenCalledOnce())
    expect(deps.notifySuccess).toHaveBeenCalledWith(
      'Your edits were kept',
      'You edited this note while it was being generated, so your text stays. Open version history to view or use the generated version.',
    )
    await vi.waitFor(() => expect(state).toHaveLength(0))
    expect(fetchNotes).toHaveBeenCalledWith()
  })

  it('keeps the quiet completion of a polled note generation without kept_current', async () => {
    const noteTask = {
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status: 'processing',
      progress: 45,
      model: 'note-model',
      created_at: '2026-01-01T00:02:00Z',
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides, noteTask], can_generate: false }],
    } as never)
    vi.mocked(apiService.getMarkdownContent).mockResolvedValue('# Note')
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(state).toHaveLength(0))
    expect(fetchNotes).toHaveBeenCalledWith()
    expect(deps.notifySuccess).not.toHaveBeenCalled()
  })

  it.each([
    { watching: true, selected: [['folder-1']] },
    { watching: false, selected: [] },
  ])('opens a finished recovered note only for a reader of its card (watching: $watching)', async ({ watching, selected }) => {
    const noteTask = { ...slides, task_id: 'note-1', type: 'note_generation', status: 'processing' }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [noteTask, slides], can_generate: false }],
    } as never)
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })
    if (watching) deps.generationTasks.watch('recovered-folder-1')
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(state).toHaveLength(0))
    expect(selectNote.mock.calls).toEqual(selected)
  })

  it.each([
    ['failed', 'Transcription failed'],
    ['cancelled', 'Recording cancelled'],
  ])('keeps the %s recording message when slide polling completes', async (status, errorMessage) => {
    deps.t = createLocaleI18n('en').t
    const failed = {
      ...slides,
      task_id: 'record-1',
      type: 'recording',
      status,
      error_message: 'Transcription failed',
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [{ ...slides, status: 'processing' }, failed], can_generate: false }],
    } as never)
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() => expect(state[0]).toMatchObject({ status: 'error', errorMessage }))
    expect(state[0].stages?.find((stage) => stage.name === 'recording')?.errorMessage).toBe(errorMessage)
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it.each([
    ['slides', 'error'],
    ['note_generation', 'error'],
    ['slides', 'partial_failure'],
  ])('keeps a recovered %s visible after %s and a list refresh', async (type, status) => {
    const failedImages = [{ filename: 'page.png', page_key: 'page', error: 'Timeout' }]
    const task = { ...slides, type, status: 'processing' }
    const failure = status === 'error'
      ? { ...task, status: 'failed', error_message: 'Task timed out' }
      : { ...task, status: 'completed', result: { failed_images: failedImages } }
    const inventory = vi.mocked(apiService.getUnfinishedTaskFolders)
    inventory.mockResolvedValueOnce({ folders: [{ ...folder, tasks: [task] }] })
    let finish!: (result: Awaited<ReturnType<typeof watchTaskWithStage>>) => void
    vi.mocked(watchTaskWithStage).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    const id = state[0].id
    expect(state[0].status).toBe('generating')
    finish(status === 'error'
      ? { success: false, errorMessage: 'Task timed out' }
      : { success: true, failedImages, taskId: slides.task_id })
    await vi.waitFor(() => expect(deps.recoveryPollingRef.current.size).toBe(0))
    expect(state[0]).toMatchObject({ id, status, recovery: 'session' })

    inventory.mockResolvedValue({ folders: [{ ...folder, title: 'Updated', tasks: [failure] }] })
    await recoverActiveTasks(selectNote, fetchNotes, { ...deps, existingNotes: state })
    expect(state).toMatchObject([{ id, status, recovery: 'session', title: 'Updated' }])
    state = []
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state).toMatchObject([{ id, status, recovery: 'history' }])
  })

  it('does not start duplicate recovery polling when React defers updater callbacks', async () => {
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state[0]).toMatchObject({ status: 'pending', recovery: 'history' })
    const apply = deps.setGeneratingNotes
    const deferred: Array<() => void> = []
    deps.setGeneratingNotes = (update) => deferred.push(() => apply(update))
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [{ ...slides, status: 'processing' }], can_generate: false }],
    })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    deferred.forEach((update) => update())
    expect(state).toMatchObject([{ status: 'generating', recovery: 'session' }])
    expect(watchTaskWithStage).toHaveBeenCalledTimes(1)
  })
  it('keeps failed slide and frame retries scoped to their own tasks and providers', async () => {
    const slide = { filename: 'page.png', page_key: 'page', error: 'Timeout' }
    const frame = { filename: 'frame.png', page_key: 'frame', error: 'Timeout' }
    const tasks = [
      { ...slides, result: { workflow: { provider: 'deck' }, failed_images: [slide] } },
      { ...slides, type: 'recording', task_id: 'audio', result: { workflow: { provider: 'audio' }, failed_images: [frame] } },
    ]
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [{ ...folder, tasks }] } as never)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state[0]).toMatchObject({
      failedImages: [slide], failedImagesTaskId: 'parse-1',
      pendingImageRetries: [{ failedImagesTaskId: 'audio', failedImages: [frame] }],
    })
    expect(state[0].stages?.map((stage) => stage.selection?.provider)).toEqual(['deck', 'audio', undefined])
  })

  it('restores partial image failures without bypassing the retry or skip choice', async () => {
    const failedImages = [{ filename: 'page_2.png', page_key: 'page_2', error: 'Timeout' }]
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [{ ...slides, result: { failed_images: failedImages } }] }],
    } as never)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state[0]).toMatchObject({ status: 'partial_failure', failedImages, failedImagesTaskId: 'parse-1' })
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('stops automatic continuation if recovered parsing finishes with failed images', async () => {
    const failedImages = [{ filename: 'page_2.png', page_key: 'page_2', error: 'Timeout' }]
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [{ ...slides, status: 'processing' }], can_generate: false }],
    } as never)
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true, failedImages, taskId: 'parse-1' })
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    await vi.waitFor(() =>
      expect(state[0]).toMatchObject({ status: 'partial_failure', failedImages, failedImagesTaskId: 'parse-1' }),
    )
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('shows an active enrichment of a finished note and polls it to completion after refresh', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({
      tasks: [
        {
          ...slides,
          task_id: 'enrich-1',
          type: 'note_enrichment',
          status: 'processing',
          current_step: 'aligning',
          result: { workflow: { provider: 'agent:codex' } },
        },
      ],
    } as never)
    let finish: (value: { success: boolean }) => void = () => undefined
    vi.mocked(watchTaskWithStage).mockImplementation(() => new Promise((resolve) => (finish = resolve)))

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({
      taskFolder: 'folder-1',
      status: 'generating',
      enrichment: true,
      retryParams: { provider: 'agent:codex' },
    })
    expect(state[0].stages).toEqual([
      expect.objectContaining({ name: 'note', label: 'Enrich note', taskId: 'enrich-1', currentStep: 'aligning' }),
    ])
    expect(watchTaskWithStage).toHaveBeenCalledWith('enrich-1', 'note', 'recovered-folder-1', expect.anything())
    finish({ success: true })
    await vi.waitFor(() => expect(fetchNotes).toHaveBeenCalledWith())
    expect(state).toHaveLength(0)
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('keeps the enrichment workflow provider on a recovered failed enrichment card', async () => {
    const task = {
      ...slides,
      type: 'note_enrichment',
      status: 'failed',
      error_message: 'Task timed out',
      result: { workflow: { provider: 'agent:codex' } },
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [task] }],
    } as never)

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state[0]).toMatchObject({
      status: 'error',
      enrichment: true,
      retryParams: { provider: 'agent:codex' },
    })
  })

  it('restores a failed enrichment as a retryable card unless the reader removed it', async () => {
    const task = {
      ...slides,
      task_id: 'enrich-1',
      type: 'note_enrichment',
      status: 'failed',
      model: 'enrich-model',
      error_message: 'Task timed out',
      result: { workflow: { provider: 'agent:codex' } },
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides, task], can_generate: false }],
    } as never)

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({
      taskFolder: 'folder-1',
      status: 'error',
      enrichment: true,
      errorMessage: 'Task timed out',
      retryParams: { noteModel: 'enrich-model', provider: 'agent:codex' },
    })
    expect(state[0].stages).toEqual([
      expect.objectContaining({ name: 'slides', status: 'completed' }),
      expect.objectContaining({ name: 'note', status: 'error', taskId: 'enrich-1', errorMessage: 'Task timed out' }),
    ])

    rememberDismissal('skiplec.enrichment.dismissed:enrich-1')
    state = []
    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state).toEqual([])
  })

  const pendingEnrichment = {
    recording_task_id: 'recording-2',
    model: 'enrich-model',
    provider: 'agent:codex',
  }
  const pendingRecording = (status: string) => ({
    ...slides,
    task_id: pendingEnrichment.recording_task_id,
    type: 'recording',
    status,
    original_filename: 'lecture-2.mp3',
  })
  const pendingFolder = (recordingStatus: string, extraTasks = []) => ({
    ...folder,
    tasks: [slides, ...extraTasks, pendingRecording(recordingStatus)],
    can_generate: false,
    pending_enrichment: pendingEnrichment,
  })

  it('continues enrichment automatically after the pending recording finishes transcribing', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [pendingFolder('processing')],
    } as never)
    vi.mocked(apiService.enrichNote).mockResolvedValue({
      task_id: 'enrich-1',
      task_folder: 'folder-1',
      status: 'pending',
      message: '',
    })
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })
    deps.onNoteEnriched = vi.fn()

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    await vi.waitFor(() => expect(deps.onNoteEnriched).toHaveBeenCalledWith('folder-1'))
    expect(apiService.enrichNote).toHaveBeenCalledTimes(1)
    expect(apiService.enrichNote).toHaveBeenCalledWith('folder-1', {
      model: pendingEnrichment.model,
      provider: pendingEnrichment.provider,
      recordingTaskId: pendingEnrichment.recording_task_id,
    })
    expect(apiService.addRecording).not.toHaveBeenCalled()
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    expect(state).toEqual([])
  })

  it('restores a transcribed recording as a pending enrichment card the reader can continue', async () => {
    const failedEnrichment = {
      ...slides,
      task_id: 'enrich-old',
      type: 'note_enrichment',
      status: 'failed',
      model: 'old-model',
      error_message: 'Task timed out',
      result: { workflow: { provider: 'old-api' } },
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [pendingFolder('completed', [failedEnrichment])],
    } as never)

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state).toHaveLength(1)
    expect(state[0]).toMatchObject({
      taskFolder: 'folder-1',
      status: 'pending',
      recovery: 'session',
      enrichment: true,
      canGenerateNote: false,
      retryParams: { noteModel: pendingEnrichment.model, provider: pendingEnrichment.provider },
    })
    expect(state[0].stages).toEqual([
      expect.objectContaining({ name: 'recording', status: 'completed', taskId: pendingEnrichment.recording_task_id }),
      expect.objectContaining({ name: 'note', label: 'Enrich note', status: 'pending' }),
    ])
    expect(state[0].stages?.[1].taskId).toBeUndefined()
    expect(apiService.enrichNote).not.toHaveBeenCalled()
    expect(watchTaskWithStage).not.toHaveBeenCalled()
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
  })

  it('stays removed after the reader removes a pending enrichment card', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [pendingFolder('completed')],
    } as never)
    rememberDismissal(enrichmentDismissalKey(pendingEnrichment.recording_task_id))

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(state).toEqual([])
  })

  it('waits for the newly added recording and leaves the failed enrichment retry to the reader', async () => {
    const enrichment = {
      ...slides,
      task_id: 'enrich-1',
      type: 'note_enrichment',
      status: 'failed',
      model: 'enrich-model',
      error_message: 'Task timed out',
      result: { workflow: { provider: 'agent:codex' } },
    }
    const recording = {
      ...slides,
      task_id: 'recording-2',
      type: 'recording',
      status: 'processing',
      original_filename: 'lecture-2.mp3',
    }
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
      folders: [{ ...folder, tasks: [slides, enrichment, recording], can_generate: false }],
    } as never)
    vi.mocked(watchTaskWithStage).mockResolvedValue({ success: true })

    await recoverActiveTasks(selectNote, fetchNotes, deps)

    expect(watchTaskWithStage).toHaveBeenCalledWith('recording-2', 'recording', 'recovered-folder-1', expect.anything())
    await vi.waitFor(() => expect(state[0]).toMatchObject({ status: 'error', enrichment: true }))
    expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    expect(state[0].stages?.find((stage) => stage.name === 'recording')?.taskId).toBe('recording-2')
  })

  it('does not resurrect failed generation for a folder that already has its note', async () => {
    vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({
      tasks: [{ ...slides, type: 'note_generation', status: 'failed' }],
    } as never)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state).toHaveLength(0)
  })

  it.each(['en', 'zh'] as const)(
    'preserves restored cards when the storage inventory cannot be loaded (%s)',
    async (language) => {
      const i18n = createLocaleI18n(language)
      deps.t = i18n.t
      await recoverActiveTasks(selectNote, fetchNotes, deps)
      vi.mocked(apiService.getUnfinishedTaskFolders).mockRejectedValue(new Error('Storage unavailable'))
      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(state).toHaveLength(1)
      const title = i18n.getResource(language, 'translation', 'Unfinished task list not loaded')
      const message = i18n.getResource(
        language,
        'translation',
        'This only affects the list, not the tasks. Click Refresh above the note list to load it again.',
      )
      expect(title).toMatch(/\S/)
      expect(message).toMatch(/\S/)
      expect(deps.notifyError).toHaveBeenCalledWith(title, message)
      expect(explainError(message, i18n.t)).toBe(message)
    },
  )

  it('builds cards from the unfinished folders only, leaving paper parsing to PaperReader', async () => {
    const paperParse = { ...slides, type: 'paper_parse', status: 'processing', task_id: 'paper-1', short_id: 'paper' }
    vi.mocked(apiService.getActiveTasks).mockResolvedValue({
      tasks: [paperParse, { ...paperParse, status: 'failed', task_id: 'paper-2', short_id: 'failed-paper' }],
    } as never)
    await recoverActiveTasks(selectNote, fetchNotes, deps)
    expect(state.map((note) => note.taskFolder)).toEqual(['folder-1'])
    expect(watchTaskWithStage).not.toHaveBeenCalled()
  })

  describe('generation paused for outline review', () => {
    const outline = {
      lecture_title: 'Linear Algebra',
      summary: '',
      glossary: [],
      chapters: [
        {
          id: 1,
          title: 'Vectors',
          summary: '',
          slide_keys: ['a_001'],
          context_keys: [],
          time_range: null,
          max_chars: 3000,
          refers_to: [],
        },
      ],
      skipped_keys: [],
    }
    const waiting = {
      ...slides,
      task_id: 'note-1',
      type: 'note_generation',
      status: 'awaiting_outline_review',
      progress: 20,
      model: 'note-model',
      created_at: '2026-01-01T00:02:00Z',
    }

    beforeEach(() => {
      vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({
        folders: [{ ...folder, tasks: [waiting, slides], can_generate: false }],
      } as never)
      vi.mocked(apiService.getOutlineReview).mockResolvedValue({
        task_id: 'note-1',
        task_folder: 'folder-1',
        outline,
      })
    })

    it('restores the outline to edit after a refresh without polling or starting a second generation', async () => {
      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(apiService.getOutlineReview).toHaveBeenCalledWith('folder-1')
      expect(state).toHaveLength(1)
      expect(state[0]).toMatchObject({
        taskFolder: 'folder-1',
        status: 'awaiting_review',
        outlineReview: { taskId: 'note-1', outline },
      })
      expect(state[0].stages).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'note', status: 'pending' })]),
      )
      expect(watchTaskWithStage).not.toHaveBeenCalled()
      expect(runNoteStreamingForGeneratingNote).not.toHaveBeenCalled()
    })

    it('restores a paused regeneration of an existing note, whose folder has no unfinished inventory', async () => {
      vi.mocked(apiService.getUnfinishedTaskFolders).mockResolvedValue({ folders: [] })
      vi.mocked(apiService.getActiveTasks).mockResolvedValue({ tasks: [waiting] } as never)

      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(state[0]).toMatchObject({ taskFolder: 'folder-1', status: 'awaiting_review' })
    })

    it('restores the fallback metadata of the waiting outline', async () => {
      vi.mocked(apiService.getOutlineReview).mockResolvedValue({
        task_id: 'note-1',
        task_folder: 'folder-1',
        outline,
        fallback: { reason: 'no_usable_chapters', split_by: 'duration' },
      })

      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(state[0].outlineReview).toMatchObject({
        taskId: 'note-1',
        fallback: { reason: 'no_usable_chapters', split_by: 'duration' },
      })
    })

    it('restores a matching session draft after the page is unmounted and mounted again', async () => {
      const edited = { ...outline, lecture_title: 'Edited' }
      saveOutlineReviewDraft('note-1', outline, edited)

      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(state[0].outlineReview).toMatchObject({ taskId: 'note-1', outline, draft: edited })
    })

    it('ignores a session draft whose original outline differs from the server outline', async () => {
      const edited = { ...outline, lecture_title: 'Edited' }
      const fresh = { ...outline, lecture_title: 'Fresh outline' }
      saveOutlineReviewDraft('note-1', outline, edited)
      vi.mocked(apiService.getOutlineReview).mockResolvedValue({
        task_id: 'note-1',
        task_folder: 'folder-1',
        outline: fresh,
      })

      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(state[0].outlineReview).toMatchObject({ taskId: 'note-1', outline: fresh })
      expect(state[0].outlineReview?.draft).toBeUndefined()
    })

    it('keeps the card as an error when the waiting outline cannot be loaded', async () => {
      vi.mocked(apiService.getOutlineReview).mockRejectedValue(new Error('No note generation is waiting'))

      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(state[0]).toMatchObject({ status: 'error', errorMessage: 'No note generation is waiting' })
      expect(watchTaskWithStage).not.toHaveBeenCalled()
    })

    it('leaves a review the user already has open in this session untouched and does not fetch it again', async () => {
      await recoverActiveTasks(selectNote, fetchNotes, deps)
      const mine = state[0]
      expect(mine.outlineReview?.taskId).toBe('note-1')
      deps.existingNotes = state

      await recoverActiveTasks(selectNote, fetchNotes, deps)

      expect(state).toEqual([mine])
      expect(apiService.getOutlineReview).toHaveBeenCalledTimes(1)
    })
  })
})
