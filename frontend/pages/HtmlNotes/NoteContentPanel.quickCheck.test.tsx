import { createRef } from 'react'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import type { QuizQuestion, QuizSet } from '@/services/api'
import { NotificationProvider } from '../../components/NotificationSystem'
import { NoteContentPanel } from './NoteContentPanel'
import { renderSlotTree, settleLazyContent } from '../../test/slotHarness'

vi.mock('@panzoom/panzoom', () => ({ default: vi.fn(() => ({ destroy: vi.fn(), zoomWithWheel: vi.fn() })) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      key.replace(/{{(\w+)}}/g, (_, name: string) => String(values?.[name] ?? '')),
  }),
}))

const { api } = vi.hoisted(() => ({
  api: {
    getQuiz: vi.fn(),
    getNoteProgress: vi.fn(),
    createQuizSet: vi.fn(),
    listNoteHighlights: vi.fn(),
    createNoteHighlight: vi.fn(),
    matchKnowledgeText: vi.fn(),
  },
}))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: api,
  }
})
vi.mock('./GeneratingNotePanel', () => ({ GeneratingNotePanel: () => null }))

const NOTE = ['# Lecture', '', 'Entropy counts microstates.', '', 'Last paragraph.'].join('\n')
const NOTE_TWO = ['# Lecture', '', 'Second note body.'].join('\n')

function question(id: string): QuizQuestion {
  return {
    id,
    position: 0,
    stage: 'variation',
    question_type: 'open',
    stem: `Stem of ${id}`,
    options: [],
    multiple: false,
    decimals: null,
    unit: null,
    status: 'open',
    result: null,
  }
}

function quizSet(questions: QuizQuestion[], patch: Partial<QuizSet> = {}): QuizSet {
  return {
    id: 'set-1',
    chapter_index: 0,
    chapter_title: 'Lecture',
    stale: false,
    created_at: '2026-12-23T00:00:00Z',
    model: 'model',
    dropped: 0,
    example: null,
    questions,
    ...patch,
  }
}

const noteFor = (taskId: string) => ({
  id: `${taskId}-note.md`,
  title: 'Test',
  htmlContent: '',
  chats: [],
  createdAt: new Date(),
  hasRecording: false,
  hasSlides: false,
  hasSubtitle: false,
  isExpanded: true,
  taskId,
  fileName: 'note.md',
  noteType: 'markdown' as const,
})

const contentFor = (taskId: string, content: string, version: number) => ({
  task_id: taskId,
  format: 'markdown' as const,
  content,
  version,
  updated_at: null,
})

async function renderNote(
  options: { taskId?: string; content?: string; version?: number; quizSets?: QuizSet[]; loading?: boolean } = {},
) {
  const user = userEvent.setup()
  const editorRef = createRef<TiptapEditorRef>()
  const toolbarHost = document.body.appendChild(document.createElement('div'))
  let state = {
    taskId: options.taskId ?? 'task-1',
    content: options.content ?? NOTE,
    version: options.version ?? 7,
    loading: options.loading ?? false,
  }
  if (options.quizSets) {
    api.getQuiz.mockResolvedValue({ task_id: state.taskId, chapters: options.quizSets })
  }
  let renderSlot: React.ComponentProps<typeof NoteContentPanel>['renderSlot']
  const props = {
    toolbarHost,
    selectedNoteId: `${state.taskId}-note.md`,
    selectedGeneratingNote: undefined,
    selectedGeneratingNoteId: null,
    loadingNoteContent: state.loading,
    noteContentError: null,
    isNoteEditEnabled: true,
    imageDescriptions: { slides: null, frames: null },
    retrySelection: null,
    defaultModel: '',
    provider: 'openai',
    iframeRef: { current: null },
    tiptapEditorRef: editorRef,
    onRetryModelSelect: vi.fn(),
    onRetryStage: vi.fn(),
    onFailedImagesUpdate: vi.fn(),
    onSkipFailedAndGenerate: vi.fn(),
    onEditorTextSelect: vi.fn(),
    onNoteContentDataChange: vi.fn(),
    onClearMarkdownCache: vi.fn(),
    onAddToChat: vi.fn(),
    onRetryLoadNoteContent: vi.fn(),
    pdfEntries: [],
    mineruBlocks: [],
    onMineruBlockHover: vi.fn(),
    onMineruBlockClick: vi.fn(),
    openPanel: vi.fn(),
    isPanelVisible: () => false,
    setUrlNode: vi.fn(),
    mobilePanel: null,
  }
  const panel = () => (
    <NotificationProvider>
      <NoteContentPanel
        {...props}
        loadingNoteContent={state.loading}
        selectedNote={noteFor(state.taskId)}
        selectedNoteId={`${state.taskId}-note.md`}
        noteContentData={state.loading ? null : contentFor(state.taskId, state.content, state.version)}
        renderSlot={renderSlot}
      />
    </NotificationProvider>
  )
  const view = renderSlotTree((slotProps) => {
    renderSlot = slotProps.renderSlot
    return panel()
  })
  await settleLazyContent()
  const trigger = state.loading
    ? null
    : await screen.findByRole('button', { name: 'Show outline, chapter progress and quizzes' })
  const update = async (patch: Partial<typeof state>) => {
    state = { ...state, ...patch }
    view.rerender(panel())
    await settleLazyContent()
  }
  const saveAs = (next: number) => update({ version: next })
  const openTask = async (taskId: string, content: string, version = 1) => {
    await update({ taskId, content, version })
  }
  return { ...view, trigger, update, saveAs, openTask, toolbarHost, user }
}

async function openQuizPanel(user: ReturnType<typeof userEvent.setup>, chapter = 1) {
  const trigger = screen.getByRole('button', { name: 'Show outline, chapter progress and quizzes' })
  if (trigger.getAttribute('aria-expanded') !== 'true') await user.click(trigger)
  const status = await screen.findByRole('button', { name: new RegExp(`^Chapter ${chapter} quiz:`) })
  await user.click(status)
  return screen.findByRole('region', { name: `Chapter ${chapter} quiz` })
}

beforeEach(() => {
  vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
  vi.stubGlobal('CSS', { highlights: new Map() })
  vi.stubGlobal(
    'Highlight',
    class {
      priority = 0
    },
  )
  Range.prototype.getClientRects = () => [new DOMRect(10, 10, 120, 20)] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => new DOMRect(10, 10, 120, 20)
  // ProseMirror asks which element a press landed on.
  document.elementFromPoint = () => null
  api.getQuiz.mockReset().mockResolvedValue({ task_id: 'task-1', chapters: [] })
  api.getNoteProgress.mockReset().mockResolvedValue({ opened: true, chapters: [] })
  api.createQuizSet.mockReset()
  api.listNoteHighlights.mockReset().mockResolvedValue({ highlights: [] })
  api.createNoteHighlight.mockReset().mockResolvedValue({ highlight: null, highlights: [], replaced_ids: [] })
  api.matchKnowledgeText.mockReset().mockResolvedValue({ point_count: 0, matches: [] })
})

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Quick Check in the note content panel', () => {
  it('reads the sets again when the open note has a new saved version', async () => {
    const { saveAs } = await renderNote()
    await waitFor(() => expect(api.getQuiz).toHaveBeenCalledTimes(1))

    await saveAs(8)

    await waitFor(() => expect(api.getQuiz).toHaveBeenCalledTimes(2))
  })

  it('opens the chapter quiz from the outline and leaves the chapter end empty after closing', async () => {
    const { user } = await renderNote({ quizSets: [quizSet([question('q1')])] })
    const panel = await openQuizPanel(user)
    expect(within(panel).getByText('Stem of q1')).toBeInTheDocument()
    await waitFor(() => expect(panel).toHaveFocus())

    await user.click(within(panel).getByRole('button', { name: 'Collapse quiz' }))

    expect(screen.queryByRole('region', { name: 'Chapter 1 quiz' })).not.toBeInTheDocument()
    const ends = document.querySelectorAll('note-chapter-end')
    expect(ends.length).toBeGreaterThan(0)
    for (const end of ends) expect(end.childNodes).toHaveLength(0)
  })

  it('connects the outline quiz status after the note body loads later', async () => {
    const { user, update } = await renderNote({ loading: true, quizSets: [quizSet([question('q1')])] })
    expect(screen.getByRole('status')).toHaveTextContent('Loading…')

    await update({ loading: false })

    const panel = await openQuizPanel(user)
    expect(within(panel).getByText('Stem of q1')).toBeInTheDocument()
  })

  it('ignores the quiz reply of the previous note after switching notes', async () => {
    const previous = Promise.withResolvers<{ task_id: string; chapters: QuizSet[] }>()
    api.getQuiz.mockImplementation((taskId: string) =>
      taskId === 'task-1'
        ? previous.promise
        : Promise.resolve({ task_id: 'task-2', chapters: [quizSet([question('q2')], { id: 'set-2' })] }),
    )
    const { openTask, user } = await renderNote()
    await waitFor(() => expect(api.getQuiz).toHaveBeenCalledWith('task-1', expect.anything()))

    await openTask('task-2', NOTE_TWO)
    await waitFor(() => expect(api.getQuiz).toHaveBeenCalledWith('task-2', expect.anything()))
    await act(async () => previous.resolve({ task_id: 'task-1', chapters: [quizSet([question('q1')])] }))

    const panel = await openQuizPanel(user)
    expect(within(panel).getByText('Stem of q2')).toBeInTheDocument()
    expect(screen.queryByText('Stem of q1')).not.toBeInTheDocument()
  })

  it('highlights the note part of a drag that ends on a card', async () => {
    const { user, toolbarHost } = await renderNote({ quizSets: [quizSet([question('q1')])] })
    const panel = await openQuizPanel(user)
    const tools = await within(toolbarHost).findByRole('toolbar', { name: 'Note tools' })
    await user.click(within(tools).getByRole('button', { name: 'Highlight' }))
    const paragraph = screen.getByText('Last paragraph.')
    const title = within(panel).getByText('Quick Check')

    await user.pointer({ keys: '[MouseLeft>]', target: paragraph })
    // jsdom leaves the selection to the test: from the paragraph into the card's title.
    act(() => window.getSelection()?.setBaseAndExtent(paragraph.firstChild as Text, 0, title.firstChild as Text, 5))
    await user.pointer({ keys: '[/MouseLeft]', target: title })

    await waitFor(() =>
      expect(api.createNoteHighlight).toHaveBeenCalledWith(
        'task-1',
        expect.objectContaining({ quote: 'Last paragraph.' }),
      ),
    )
  })
})
