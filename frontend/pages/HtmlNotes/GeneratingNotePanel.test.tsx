import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationContainer, NotificationProvider, useTaskNotifications } from '@/components/NotificationSystem'
import { apiService } from '../../services/api'
import { GenerationRegistry } from './generationRegistry'
import { runNoteEnrichmentFlow } from './noteEnrichmentFlow'
import { setTestLanguage, testLocale } from '@/test/localeI18n'
import { GeneratingNotePanel } from './GeneratingNotePanel'
import type { GeneratingNote } from '../../types'

const selectorProps = vi.hoisted(() => ({
  current: null as null | {
    selectedModel: string
    selectedProvider?: string
    onModelSelect: (model: string, provider: string) => void
  },
}))
const navigateState = vi.hoisted(() => ({ navigate: vi.fn() }))

vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
    i18n: { language: 'en' },
  }),
}))
vi.mock('../../services/api', () => ({
  API_BASE_URL: '/api',
  apiService: {
    addRecording: vi.fn(),
    enrichNote: vi.fn(),
    getTaskStatus: vi.fn(),
    retryFailedImages: vi.fn(),
  },
}))
vi.mock('../../components/UserModelSelector', () => ({
  UserModelSelector: (props: {
    selectedModel: string
    selectedProvider?: string
    onModelSelect: (model: string, provider: string) => void
  }) => {
    selectorProps.current = props
    return <span>{props.selectedModel}</span>
  },
}))
vi.mock('../../components/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }))
vi.mock('../../contexts/WorkspaceExitContext', () => ({
  useWorkspaceNavigation: () => ({
    navigate: navigateState.navigate,
    leave: (action: () => void) => action(),
  }),
}))
const catalogState = vi.hoisted(() => ({
  status: 'ready' as const,
  error: null,
  refresh: async () => undefined,
  sources: ['apiproxy', 'note-api', 'parse-api', 'recording-api', 'slides-api', 'new-api', 'mine', 'owned', 'studio']
    .map((source) => ({
      source,
      provider_id: 'pi',
      endpoint_id: source,
      label: source,
      kind: 'endpoint' as 'endpoint' | 'agent',
      driver: 'openai_chat',
      is_default: source === 'apiproxy',
      usable: true,
      code: '',
      reason: '',
      models: ['parse-model', 'note-model', 'chosen-model', 'frames', 'model', 'default', 'm'].map((id) => ({
        id,
        label: id,
        thinking_options: [],
        blocked: {},
      })),
    })),
}))
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState,
  useOptionalModelCatalog: () => catalogState,
}))

beforeEach(() => {
  vi.clearAllMocks()
  selectorProps.current = null
})
const noteRetryParams = {
  files: [],
  language: '',
  model: 'parse-model',
  noteModel: 'note-model',
  provider: 'apiproxy',
}
const note: GeneratingNote = {
  id: 'unfinished',
  taskId: '',
  taskFolder: 'folder',
  title: 'Lecture',
  content: '',
  status: 'pending',
  createdAt: new Date(),
  canGenerateNote: true,
  stages: [{ name: 'note', label: 'Note Generation', status: 'pending', progress: 0 }],
  retryParams: noteRetryParams,
}
const props = {
  retrySelection: null,
  onRetryModelSelect: vi.fn(),
  onRetryStage: vi.fn(),
  onFailedImagesUpdate: vi.fn(),
  onSkipFailedAndGenerate: vi.fn(),
}
it('shows a shared file and stage failure once and preserves distinct file errors', () => {
  setTestLanguage('zh')
  const errorMessage = "Agent Provider 'codex' rejected its local login: not logged in"
  const failed: GeneratingNote = {
    ...note,
    status: 'error',
    stages: [{
      name: 'slides', label: 'Slides', status: 'error', progress: 0, errorMessage,
      fileUploads: [
        { fileName: 'first.pdf', status: 'error', progress: 0, errorMessage },
        { fileName: 'second.pdf', status: 'error', progress: 0, errorMessage: 'Failed to fetch' },
      ],
    }],
  }
  render(<GeneratingNotePanel {...props} generatingNote={failed} />)
  expect(screen.getByText('Agent Provider“codex”本地登录失败：not logged in。请重新登录。')).toBeVisible()
  expect(screen.getByText('网络请求失败。请检查网络连接后重试。')).toBeVisible()
  expect(screen.getAllByRole('button', { name: '跳过' })).toHaveLength(2)
})

it('offers only Retry for a single failed recording file and reports its stage and index', () => {
  setTestLanguage('en')
  const onRetryFile = vi.fn()
  const failed: GeneratingNote = {
    ...note,
    status: 'generating',
    stages: [{
      name: 'recording', label: 'Recording', status: 'uploading', progress: 0,
      fileUploads: [{ fileName: 'lecture.mp3', status: 'error', progress: 0, errorMessage: 'Network error during S3 upload' }],
    }],
  }
  render(<GeneratingNotePanel {...props} generatingNote={failed} onRetryFile={onRetryFile} />)
  expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Force Continue/ })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(onRetryFile).toHaveBeenCalledWith('unfinished', 'recording', 0)
})

it('keeps the single-file progress bar while its only file uploads', () => {
  setTestLanguage('en')
  const uploading: GeneratingNote = {
    ...note,
    status: 'generating',
    stages: [{
      name: 'recording', label: 'Recording', status: 'uploading', progress: 38,
      fileUploads: [{ fileName: 'lecture.mp3', status: 'uploading', progress: 40 }],
    }],
  }
  render(<GeneratingNotePanel {...props} generatingNote={uploading} />)
  expect(screen.getByText('Uploading 38%')).toBeVisible()
  expect(screen.queryByText('lecture.mp3')).not.toBeInTheDocument()
})

it('explains the screenshot failure once recording processing finishes', () => {
  setTestLanguage('zh')
  const screenshotFailure = { reason: 'incomplete', readable_seconds: 8.9, expected_seconds: 12.1 } as const
  const generating: GeneratingNote = {
    ...note,
    status: 'generating',
    stages: [
      { name: 'recording', label: 'Recording', status: 'completed', progress: 100, screenshotFailure },
      { name: 'note', label: 'Note Generation', status: 'processing', progress: 10 },
    ],
  }
  render(<GeneratingNotePanel {...props} generatingNote={generating} />)
  expect(screen.getByRole('status')).toHaveTextContent(
    '录屏不完整，13 秒中只能读取 8 秒，因此笔记没有录屏截图。笔记会继续生成，完成后笔记页会说明如何补上截图。',
  )
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('offers note generation with the saved note model for a completed parse', () => {
  render(<GeneratingNotePanel {...props} generatingNote={note} />)
  expect(screen.getByText('note-model')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Generate Note' }))
  expect(props.onRetryStage).toHaveBeenCalledWith('unfinished', 'note')
})
it('keeps an orphan folder visible without offering generation from missing parsed content', () => {
  render(<GeneratingNotePanel {...props} generatingNote={{ ...note, canGenerateNote: false }} />)
  expect(
    screen.getByText(
      'This folder has no completed parsing result. Delete the folder to remove this task, or upload the files again.',
    ),
  ).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Generate Note' })).not.toBeInTheDocument()
})
it('shows the chapter outline and cards instead of streamed markdown for a chaptered stream', () => {
  render(
    <GeneratingNotePanel
      {...props}
      generatingNote={{
        ...note,
        status: 'generating',
        content: '',
        chapterStream: {
          lectureTitle: 'Linear Algebra',
          stage: null,
          chapters: [
            {
              id: 1,
              title: 'Vectors',
              summary: '',
              maxChars: 3000,
              text: 'Vectors have size',
              chars: 17,
              status: 'generating',
              rewriteRounds: 0,
            },
          ],
        },
      }}
    />,
  )
  expect(screen.getByRole('list', { name: 'Outline' })).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Vectors' })).toHaveTextContent('Vectors have size')
})
it('labels enrichment steps and retries a failed enrichment note on the card', () => {
  const enrichment: GeneratingNote = {
    ...note,
    status: 'generating',
    enrichment: true,
    stages: [{ name: 'note', label: 'Enrich note', status: 'processing', progress: 40, currentStep: 'aligning' }],
  }
  const { rerender } = render(<GeneratingNotePanel {...props} generatingNote={enrichment} />)
  expect(screen.getByText(/step_aligning/)).toBeInTheDocument()
  rerender(
    <GeneratingNotePanel
      {...props}
      generatingNote={{
        ...enrichment,
        status: 'error',
        stages: [{ name: 'note', label: 'Enrich note', status: 'error', progress: 0, errorMessage: 'already running' }],
      }}
    />,
  )
  expect(screen.getByRole('alert').textContent).toBe('already running')
  expect(screen.queryByRole('button', { name: 'Generate Note' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(props.onRetryStage).toHaveBeenCalledWith('unfinished', 'note')
})

it('offers continuing a transcribed recording on a pending enrichment card', () => {
  setTestLanguage('en')
  const pending: GeneratingNote = {
    ...note,
    enrichment: true,
    status: 'pending',
    canGenerateNote: false,
    stages: [
      { name: 'recording', label: 'Recording', status: 'completed', progress: 100, taskId: 'recording-1' },
      { name: 'note', label: 'Enrich note', status: 'pending', progress: 0 },
    ],
  }
  render(<GeneratingNotePanel {...props} generatingNote={pending} />)
  expect(screen.getByText('Recording transcribed. Ready to enrich the note.')).toBeInTheDocument()
  expect(screen.getByText('note-model')).toBeInTheDocument()
  expect(
    screen.queryByText(
      'This folder has no completed parsing result. Delete the folder to remove this task, or upload the files again.',
    ),
  ).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Continue enrichment' }))
  expect(props.onRetryStage).toHaveBeenCalledWith('unfinished', 'note')
})

it('keeps the retry button and plain timeout reason for normal generation', () => {
  setTestLanguage('en')
  const failed: GeneratingNote = {
    ...note,
    status: 'error',
    stages: [{ name: 'recording', label: 'Recording', status: 'error', progress: 0, errorMessage: 'Service timed out' }],
  }
  render(<GeneratingNotePanel {...props} generatingNote={failed} />)
  expect(screen.getByRole('alert').textContent).toBe('Service timed out')
  expect(screen.getByRole('button', { name: /Retry/ })).toBeVisible()
})

describe.each(['recording', 'note'] as const)('enrichment failure during %s', (stage) => {
  it.each([
    ['zh', 'timed_out', 'Task timed out', '服务超时停止', '服务超时停止。请回到原笔记，在工具栏中选择“更多操作” → “补充录音丰富笔记”重试。'],
    ['en', 'timed_out', 'Task timed out', 'Service timed out', 'Service timed out. Return to the original note and choose More actions → Enrich with recording on the toolbar to try again.'],
    ['zh', 'failed', 'Invalid or expired token', '登录凭证无效或已过期。请重新登录。', '登录凭证无效或已过期。请重新登录。'],
    ['en', 'failed', 'Invalid or expired token', 'Invalid or expired token. Sign in again.', 'Invalid or expired token. Sign in again.'],
  ] as const)('shows the recovery step in %s for %s', async (language, status, message, plain, withStep) => {
    setTestLanguage(language)
    vi.mocked(apiService.addRecording).mockResolvedValue({ task_id: 'recording', status: 'pending', message: '' })
    vi.mocked(apiService.enrichNote).mockResolvedValue({ task_id: 'note', task_folder: 'folder', status: 'pending', message: '' })
    vi.mocked(apiService.getTaskStatus).mockImplementation(async (id) => ({
      task_id: id, type: id === 'note' ? 'note_enrichment' : 'recording', progress: 0,
      created_at: '', updated_at: '', original_filename: 'audio.mp3', model: 'model',
      status: id === stage ? status : 'completed', error_message: id === stage ? message : undefined,
    }))
    const { result } = renderHook(useTaskNotifications, {
      wrapper: ({ children }) => <NotificationProvider>{children}<NotificationContainer /></NotificationProvider>,
    })
    let cards: GeneratingNote[] = []
    await act(() => runNoteEnrichmentFlow(
      {
        title: 'Lecture', noteId: 'original', taskFolder: 'folder', recording: new File([], 'audio.mp3'),
        model: 'model', provider: 'owned',
      },
      { setSelectedNoteId: vi.fn(), fetchNotes: vi.fn(), onNoteEnriched: vi.fn() },
      {
        ...result.current, t: testLocale!.t, generationTasks: new GenerationRegistry(),
        setGeneratingNotes: (update) => { cards = typeof update === 'function' ? update(cards) : update },
        setSelectedGeneratingNoteId: vi.fn(), refreshBalance: vi.fn(),
      },
    ))
    const expected = stage === 'recording' ? withStep : plain
    expect(screen.getByText(expected)).toBeVisible()
    render(<GeneratingNotePanel {...props} generatingNote={cards[0]} />)
    expect(screen.getByRole('alert').textContent).toBe(expected)
    expect(screen.getAllByText(expected)).toHaveLength(2)
    if (stage === 'note') {
      expect(screen.getByRole('alert').textContent).not.toMatch(/回到原笔记|Return to the original note/)
      fireEvent.click(screen.getByRole('button', { name: language === 'zh' ? '重试' : 'Retry' }))
      expect(props.onRetryStage).toHaveBeenCalledWith(cards[0].id, 'note')
    } else {
      expect(screen.queryByRole('button', { name: /Retry|重试/ })).toBeNull()
    }
  })
})

it('shows the editable outline of a paused generation and starts it with the edited outline', () => {
  const onSubmitOutlineReview = vi.fn()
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
  render(
    <GeneratingNotePanel
      {...props}
      onSubmitOutlineReview={onSubmitOutlineReview}
      generatingNote={{
        ...note,
        status: 'awaiting_review',
        outlineReview: { taskId: 'task-1', outline, error: 'Chapter 1 needs a title' },
      }}
    />,
  )

  expect(screen.getByRole('alert')).toHaveTextContent('Chapter 1 needs a title')
  fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'Vectors and norms' } })
  fireEvent.click(screen.getByRole('button', { name: 'Start generating' }))
  expect(onSubmitOutlineReview).toHaveBeenCalledWith('unfinished', {
    ...outline,
    chapters: [{ ...outline.chapters[0], title: 'Vectors and norms' }],
  })
})

it('retries failed recording frames using the recording choice and keeps the note provider for skip', () => {
  const recording: GeneratingNote = {
    ...note,
    status: 'partial_failure',
    failedImagesTaskId: 'audio',
    failedImages: [{ page_key: 'f1', filename: 'frame.png', error: '429' }],
    stages: [{ name: 'recording', taskId: 'audio', label: 'Recording', status: 'completed', progress: 100,
      selection: { model: 'frames', provider: 'mine' } }],
  }
  const onFailedImagesRetry = vi.fn()
  render(<GeneratingNotePanel {...props} onFailedImagesRetry={onFailedImagesRetry} generatingNote={recording} />)
  expect(screen.getAllByText('frames')).toHaveLength(2)
  expect(screen.getByText('note-model')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Skip failed and generate notes' }))
  expect(props.onSkipFailedAndGenerate).toHaveBeenCalledWith(note.id, 'note-model', 'apiproxy')
  fireEvent.click(screen.getByRole('button', { name: 'Retry All' }))
  expect(onFailedImagesRetry).toHaveBeenCalledWith(note.id)
})

it('shows the fallback notice on review, retries, keeps edits on failure and swaps on success', () => {
  const onRetryOutlineReview = vi.fn()
  const baseOutline = {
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
  const review = (overrides: Record<string, unknown> = {}) => ({
    ...note,
    status: 'awaiting_review' as const,
    outlineReview: {
      taskId: 'task-1',
      outline: baseOutline,
      fallback: { reason: 'invalid_reply' as const, split_by: 'pages' as const },
      revision: 0,
      ...overrides,
    },
  })
  const propsWithRetry = { ...props, onRetryOutlineReview }
  const { rerender } = render(<GeneratingNotePanel {...propsWithRetry} generatingNote={review()} />)

  expect(screen.getByRole('region', { name: 'Outline split without the model' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Retry with the model' }))
  expect(onRetryOutlineReview).toHaveBeenCalledWith('unfinished', 'task-1')

  fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'My title' } })
  rerender(
    <GeneratingNotePanel
      {...propsWithRetry}
      generatingNote={review({ retrying: true })}
    />,
  )
  expect(screen.getByLabelText('Chapter title')).toHaveValue('My title')
  expect(screen.getByLabelText('Chapter title')).toBeDisabled()

  rerender(
    <GeneratingNotePanel
      {...propsWithRetry}
      generatingNote={review({
        retrying: false,
        retryError: 'The model still could not produce a usable outline; the current outline is kept.',
        retryErrorCode: 'outline_fallback',
      })}
    />,
  )
  expect(screen.getByLabelText('Chapter title')).toHaveValue('My title')
  const alert = screen.getByRole('alert')
  expect(alert).toHaveTextContent('The model still could not produce a usable outline.')
  expect(alert).toHaveTextContent('The current outline and your changes are kept.')

  rerender(
    <GeneratingNotePanel
      {...propsWithRetry}
      generatingNote={{
        ...review({ fallback: null, revision: 1 }),
        outlineReview: {
          taskId: 'task-1',
          outline: { ...baseOutline, chapters: [{ ...baseOutline.chapters[0], title: 'Fresh outline' }] },
          fallback: null,
          revision: 1,
          retrying: false,
        },
      }}
    />,
  )
  expect(screen.getByLabelText('Chapter title')).toHaveValue('Fresh outline')
  expect(screen.queryByRole('region', { name: 'Outline split without the model' })).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('stores outline edits on the generating note so switching back restores them', () => {
  const onOutlineReviewDraftChange = vi.fn()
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
  const reviewNote = {
    ...note,
    status: 'awaiting_review' as const,
    outlineReview: { taskId: 'task-1', outline, fallback: null, revision: 0 },
  }
  const { unmount } = render(
    <GeneratingNotePanel
      {...props}
      generatingNote={reviewNote}
      onOutlineReviewDraftChange={onOutlineReviewDraftChange}
    />,
  )
  fireEvent.change(screen.getByLabelText('Chapter title'), { target: { value: 'Vectors and norms' } })
  const edited = {
    ...outline,
    chapters: [{ ...outline.chapters[0], title: 'Vectors and norms' }],
  }
  expect(onOutlineReviewDraftChange).toHaveBeenCalledWith('unfinished', edited)
  unmount()

  render(
    <GeneratingNotePanel
      {...props}
      generatingNote={{
        ...reviewNote,
        outlineReview: { ...reviewNote.outlineReview, draft: edited },
      }}
    />,
  )
  expect(screen.getByLabelText('Chapter title')).toHaveValue('Vectors and norms')
})

it('uses the saved note provider on the Generate selector until the user reselects', () => {
  const savedNote = {
    ...note,
    retryParams: { ...noteRetryParams, provider: 'note-api' },
  }
  const { rerender } = render(<GeneratingNotePanel {...props} generatingNote={savedNote} />)
  expect(selectorProps.current?.selectedProvider).toBe('note-api')
  fireEvent.click(screen.getByRole('button', { name: 'Generate Note' }))
  expect(props.onRetryStage).toHaveBeenCalledWith('unfinished', 'note')

  rerender(
    <GeneratingNotePanel
      {...props}
      retrySelection={{ generatingId: 'unfinished', stage: 'note', model: 'chosen-model', provider: 'new-api' }}
      generatingNote={savedNote}
    />,
  )
  expect(selectorProps.current?.selectedProvider).toBe('new-api')
  fireEvent.click(screen.getByRole('button', { name: 'Generate Note' }))
  expect(props.onRetryStage).toHaveBeenLastCalledWith('unfinished', 'note')
})

it('requires a valid chapter writer before retrying a chaptered Agent note', () => {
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
    const failed: GeneratingNote = {
      ...note,
      status: 'error',
      stages: [{ name: 'note', label: 'Note Generation', status: 'error', progress: 0, errorMessage: 'Failed' }],
      retryParams: {
        files: [],
        language: '',
        model: 'gpt-5-codex',
        noteModel: 'gpt-5-codex',
        provider: 'agent:codex',
        mode: 'chaptered',
        chapterModel: 'removed-model',
        chapterProvider: 'removed',
      },
    }
    const { rerender } = render(<GeneratingNotePanel {...props} generatingNote={failed} />)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
    expect(screen.getByText('Source removed · Choose another model.')).toBeVisible()

    rerender(
      <GeneratingNotePanel
        {...props}
        retrySelection={{ generatingId: 'unfinished', stage: 'note', model: 'note-model', provider: 'note-api' }}
        generatingNote={failed}
      />,
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByText('Source removed · Choose another model.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(props.onRetryStage).toHaveBeenCalledWith('unfinished', 'note')
  } finally {
    catalogState.sources = previous
  }
})

it('retries a transcript-only recording stage without asking for a parsing model', () => {
  const failed: GeneratingNote = {
    ...note,
    status: 'error',
    stages: [
      { name: 'recording', label: 'Recording', status: 'error', progress: 0, taskId: 'recording-task' },
      { name: 'note', label: 'Note Generation', status: 'pending', progress: 0 },
    ],
  }
  render(<GeneratingNotePanel {...props} generatingNote={failed} />)

  expect(selectorProps.current).toBeNull()
  const retry = screen.getByRole('button', { name: 'Retry' })
  expect(retry).toBeEnabled()
  fireEvent.click(retry)
  expect(props.onRetryStage).toHaveBeenCalledWith('unfinished', 'recording')
})

it('retries a failed parsing stage with its own model and provider', () => {
  const failedParse: GeneratingNote = {
    ...note,
    status: 'error',
    retryParams: { ...noteRetryParams, provider: 'note-api' },
    stages: [
      {
        name: 'slides',
        label: 'Slides',
        status: 'error',
        progress: 0,
        selection: { model: 'parse-model', provider: 'parse-api' },
      },
      { name: 'note', label: 'Note Generation', status: 'pending', progress: 0 },
    ],
  }
  render(<GeneratingNotePanel {...props} generatingNote={failedParse} />)

  expect(selectorProps.current?.selectedModel).toBe('parse-model')
  expect(selectorProps.current?.selectedProvider).toBe('parse-api')
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  const retries = screen.getAllByRole('button', { name: 'Retry' })
  fireEvent.click(retries[retries.length - 1])
  expect(props.onRetryStage).toHaveBeenCalledWith('unfinished', 'slides')
})

it('offers only the regenerate page link for a failed stepwise regeneration', () => {
  const regenerateNote: GeneratingNote = {
    ...note,
    taskFolder: 'folder 1',
    regenerate: true,
    status: 'error',
    stages: [
      { name: 'slides', label: 'Slides', status: 'error', progress: 0, errorMessage: 'Source failed' },
      {
        name: 'note',
        label: 'Note Generation',
        status: 'error',
        progress: 0,
        errorMessage: 'Chapter failed',
      },
    ],
  }
  render(<GeneratingNotePanel {...props} generatingNote={regenerateNote} />)

  expect(selectorProps.current).toBeNull()
  expect(screen.queryByRole('button', { name: /Retry/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Generate Note' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Continue regeneration' }))
  expect(navigateState.navigate).toHaveBeenCalledWith('/notes/folder%201/regenerate')
})

function twoFailedParsingStages(
  slidesProvider: string,
  recordingProvider: string,
): GeneratingNote {
  return {
    ...note,
    status: 'error',
    stages: [
      {
        name: 'slides',
        label: 'Slides',
        status: 'error',
        progress: 0,
        selection: { model: 'parse-model', provider: slidesProvider },
      },
      {
        name: 'recording',
        label: 'Recording',
        status: 'error',
        progress: 0,
        selection: { model: 'parse-model', provider: recordingProvider },
      },
      { name: 'note', label: 'Note Generation', status: 'pending', progress: 0 },
    ],
  }
}

it.each([
  ['outline', 20, '生成大纲 20%'],
  ['chapters', 45, '撰写章节 45%'],
])('labels the recovered %s step with its percent', (currentStep, progress, expected) => {
  setTestLanguage('zh')
  render(
    <GeneratingNotePanel
      {...props}
      generatingNote={{
        ...note,
        status: 'generating',
        stages: [{
          name: 'note', label: 'Note Generation', status: 'processing', progress, currentStep,
        }],
      }}
    />,
  )
  expect(screen.getByText(expected)).toBeInTheDocument()
})

it.each(['slides', 'recording', 'note'] as const)(
  'shows the reconnect step with the kept percent while %s waits for the network',
  (name) => {
    setTestLanguage('zh')
    render(
      <GeneratingNotePanel
        {...props}
        generatingNote={{
          ...note,
          status: 'generating',
          stages: [{ name, label: name, status: 'processing', progress: 42, currentStep: 'reconnecting' }],
        }}
      />,
    )
    expect(screen.getByText('连接中断，正在重连 42%')).toBeInTheDocument()
  },
)

it('shows the reconnect step in English', () => {
  setTestLanguage('en')
  render(
    <GeneratingNotePanel
      {...props}
      generatingNote={{
        ...note,
        status: 'generating',
        stages: [{ name: 'note', label: 'Note Generation', status: 'processing', progress: 42, currentStep: 'reconnecting' }],
      }}
    />,
  )
  expect(screen.getByText('Connection lost, reconnecting 42%')).toBeInTheDocument()
})

it('applies a reselected model only to the failed stage that owns the selector', async () => {
  render(
    <GeneratingNotePanel
      {...props}
      retrySelection={{ generatingId: 'unfinished', stage: 'slides', model: 'chosen-model', provider: 'slides-api' }}
      generatingNote={twoFailedParsingStages('slides-api', 'recording-api')}
    />,
  )

  const retries = screen.getAllByRole('button', { name: 'Retry' })
  await waitFor(() => expect(retries[1]).toBeEnabled())
  fireEvent.click(retries[0])
  expect(props.onRetryStage).toHaveBeenLastCalledWith('unfinished', 'slides')
  fireEvent.click(retries[1])
  expect(props.onRetryStage).toHaveBeenLastCalledWith('unfinished', 'recording')
})
