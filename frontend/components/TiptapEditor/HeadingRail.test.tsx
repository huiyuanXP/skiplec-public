import type { ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import type { TableOfContentData } from '@tiptap/extension-table-of-contents'
import { ApiError } from '@/services/api/client'
import type { NoteProgress, QuizQuestion, QuizResult, QuizSet } from '@/services/api'
import '../../test/pointerEvent'
import { getDefaultExtensions } from './extensions'
import { EditorHeadingRail, HeadingRail, createHeadingStore, type RailHeading } from './HeadingRail'
import { QuickCheckContext, type QuickCheckContextValue } from '../QuickCheck/quickCheckContext'
import { createReadingProgressStore } from '../../pages/HtmlNotes/readingProgressStore'
import { createQuickCheckStore, type QuickCheckStore } from '../QuickCheck/quickCheckStore'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      key.replace(/{{(\w+)}}/g, (_, name: string) => String(values?.[name] ?? '')),
  }),
}))

const { api } = vi.hoisted(() => ({
  api: {
    getQuiz: vi.fn(),
    createQuizSet: vi.fn(),
    answerQuizQuestion: vi.fn(),
    revealQuizQuestion: vi.fn(),
    getNoteProgress: vi.fn(),
  },
}))
vi.mock('@/services/api', async () => {
  const client = await vi.importActual<typeof import('@/services/api/client')>('@/services/api/client')
  return { API_BASE_URL: '/api', ApiError: client.ApiError, apiService: api }
})

function question(id: string, patch: Partial<QuizQuestion> = {}): QuizQuestion {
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
    ...patch,
  }
}

function result(patch: Partial<QuizResult> = {}): QuizResult {
  return {
    user_answer: 'mine',
    correct: true,
    reason: null,
    error_cause: null,
    feedback: '',
    expected_answer: 'the expected answer',
    explanation: 'why it holds',
    key_points: [],
    source_sentence: 'sentence',
    source_start: 0,
    source_end: 8,
    answered_at: '2026-12-23T00:00:00Z',
    revealed_at: null,
    ...patch,
  }
}

function quizSet(questions: QuizQuestion[], patch: Partial<QuizSet> = {}): QuizSet {
  return {
    id: 'set-1',
    chapter_index: 0,
    chapter_title: 'One',
    stale: false,
    created_at: '2026-12-23T00:00:00Z',
    model: 'model',
    dropped: 0,
    example: null,
    questions,
    ...patch,
  }
}

const progress: Partial<NoteProgress> = { opened: true, note_digest: 'saved', chapters: [] }

const heading = (id: string, textContent: string, level: number, isActive = false, pos = 0) =>
  ({
    id,
    textContent,
    level,
    isActive,
    pos,
    dom: document.createElement('h1'),
  }) as unknown as TableOfContentData[number]

function railHeading(
  id: string,
  text: string,
  level: number,
  chapterIndex: number | null,
  current = false,
  element: HTMLElement | null = null,
): RailHeading {
  return { id, text, level, chapterIndex, current, element }
}

function readSource(snapshot: { taskId: string | null; reads: number[] }) {
  const listeners = new Set<() => void>()
  return {
    source: {
      get: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    publish(next: { taskId: string | null; reads: number[] }) {
      snapshot = next
      listeners.forEach((listener) => listener())
    },
  }
}

const stores: QuickCheckStore[] = []
function track(store: QuickCheckStore) {
  stores.push(store)
  return store
}

async function readyStore(
  chapters: Array<{ key: string; index: number }>,
  sets: QuizSet[] = [],
): Promise<QuickCheckStore> {
  api.getQuiz.mockResolvedValue({ task_id: 't1', chapters: sets })
  const store = track(createQuickCheckStore('t1'))
  store.place(chapters)
  const source = createReadingProgressStore()
  source.reset('t1')
  source.measure('t1', { position: 0, furthest: 0, titles: chapters.map(({ key }) => key), chapters: [] }, 'saved')
  store.start(source)
  await waitFor(() => expect(store.getState().load).toBe('ready'))
  return store
}

function renderRail(
  headings: RailHeading[],
  options: { store?: QuickCheckStore; reads?: number[]; openChapter?: (key: string) => void } = {},
) {
  const openChapter = options.openChapter ?? vi.fn()
  const value: QuickCheckContextValue | undefined = options.store
    ? { store: options.store, save: async () => true, openChapter, focusNote: vi.fn() }
    : undefined
  const { source } = readSource({ taskId: 't1', reads: options.reads ?? [] })
  const tree: ReactNode = (
    <QuickCheckContext.Provider value={value}>
      <HeadingRail headings={headings} progress={{ source, taskId: 't1' }} />
    </QuickCheckContext.Provider>
  )
  return { ...render(tree), openChapter }
}

const pulse = () => screen.getByRole('button', { name: 'Show outline, chapter progress and quizzes' })
const expand = () => fireEvent.click(pulse())
const quizButton = (chapter: number, status: string) =>
  screen.getByRole('button', { name: `Chapter ${chapter} quiz: ${status}` })

beforeEach(() => {
  vi.resetAllMocks()
  api.getQuiz.mockResolvedValue({ task_id: 't1', chapters: [] })
  api.getNoteProgress.mockResolvedValue(progress)
})

afterEach(() => {
  for (const store of stores.splice(0)) store.stop()
  document.body.replaceChildren()
})

describe('HeadingRail outline', () => {
  it('shows one short line per heading and expands the outline on hover without moving the text', () => {
    const store = track(createQuickCheckStore('t1'))
    store.place([{ key: 'Paging#1', index: 0 }])
    const headings = [
      railHeading('a', 'Lecture', 1, null, false),
      railHeading('b', 'Paging', 2, 0, true),
      railHeading('c', 'Sub topic', 3, null),
    ]
    renderRail(headings, { store })

    const trigger = pulse()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger.querySelectorAll(':scope > span')).toHaveLength(3)
    expect(screen.getByRole('navigation', { name: 'Chapter outline' })).toBeInTheDocument()
    const overview = document.querySelector('[data-rail-list]') as HTMLElement
    expect(overview).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByRole('button', { name: /Paging/, hidden: true })).toHaveAttribute('tabindex', '-1')

    fireEvent.pointerEnter(screen.getByRole('navigation', { name: 'Chapter outline' }), { pointerType: 'mouse' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(overview).not.toHaveAttribute('aria-hidden')
    expect(screen.getByRole('button', { name: /Paging/ })).not.toHaveAttribute('tabindex')

    fireEvent.pointerLeave(screen.getByRole('navigation', { name: 'Chapter outline' }), { pointerType: 'mouse' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('waits for a touch tap on the trigger and closes on a tap outside', async () => {
    const user = userEvent.setup()
    renderRail([railHeading('a', 'Lecture', 1, 0, true)])

    fireEvent.pointerEnter(screen.getByRole('navigation', { name: 'Chapter outline' }), { pointerType: 'touch' })
    expect(pulse()).toHaveAttribute('aria-expanded', 'false')
    await user.click(pulse())
    expect(pulse()).toHaveAttribute('aria-expanded', 'true')

    fireEvent.pointerDown(document.body)
    expect(pulse()).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens on keyboard focus, keeps Esc/Esc focus on the trigger and closes when focus leaves', async () => {
    const user = userEvent.setup()
    render(
      <>
        <HeadingRail
          headings={[railHeading('a', 'Lecture', 1, 0), railHeading('b', 'Paging', 2, null)]}
          progress={{ source: readSource({ taskId: 't1', reads: [] }).source, taskId: 't1' }}
        />
        <button type="button">After</button>
      </>,
    )

    await user.tab()
    expect(pulse()).toHaveFocus()
    expect(pulse()).toHaveAttribute('aria-expanded', 'true')

    await user.tab()
    expect(screen.getByRole('button', { name: /Lecture/ })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(pulse()).toHaveAttribute('aria-expanded', 'false')
    expect(pulse()).toHaveFocus()

    await user.keyboard('{Enter}')
    expect(pulse()).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard('{Escape}')
    expect(pulse()).toHaveFocus()
    expect(pulse()).toHaveAttribute('aria-expanded', 'false')

    await user.keyboard('{Enter}')
    await user.tab()
    expect(screen.getByRole('button', { name: /Lecture/ })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: /Paging/ })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
    expect(pulse()).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes when a pointer press lands outside the outline', () => {
    render(
      <>
        <HeadingRail
          headings={[railHeading('a', 'Lecture', 1, 0)]}
          progress={{ source: readSource({ taskId: 't1', reads: [] }).source, taskId: 't1' }}
        />
        <button type="button">Outside</button>
      </>,
    )
    fireEvent.click(pulse())
    expect(pulse()).toHaveAttribute('aria-expanded', 'true')
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }))
    expect(pulse()).toHaveAttribute('aria-expanded', 'false')
  })

  it('shows the read amount, quiz state and summary for each chapter and leaves H1/H3 without them', async () => {
    const store = await readyStore(
      [
        { key: 'Paging#1', index: 0 },
        { key: 'Replacement#1', index: 1 },
        { key: 'Scheduling#1', index: 2 },
      ],
      [quizSet([question('q1', { status: 'answered', result: result({ correct: true }) })], { chapter_index: 0 })],
    )
    const headings = [
      railHeading('a', 'Lecture', 1, null),
      railHeading('b', 'Paging', 2, 0, true),
      railHeading('c', 'Sub topic', 3, null),
      railHeading('d', 'Replacement', 2, 1),
      railHeading('e', 'Scheduling', 2, 2),
    ]
    renderRail(headings, { store, reads: [1, 0.4, 0] })
    expand()

    const paging = screen.getByRole('button', { name: /Paging/ })
    expect(paging.querySelector('[data-chapter-status]')).toHaveAttribute('data-chapter-status', 'done')
    expect(paging).toHaveTextContent('Read')
    const replacement = screen.getByRole('button', { name: /Replacement/ })
    expect(replacement.querySelector('[data-chapter-status]')).toHaveAttribute('data-chapter-status', 'in_progress')
    expect(replacement).toHaveTextContent('40%')
    expect(screen.getByRole('button', { name: /Scheduling/ })).toHaveTextContent('Unread')
    expect(screen.getByRole('button', { name: /Lecture/ }).querySelector('[data-chapter-status]')).toBeNull()
    expect(screen.getByRole('button', { name: /Lecture/ })).not.toHaveTextContent('Unread')
    expect(screen.getByRole('button', { name: /Sub topic/ }).querySelector('[data-chapter-status]')).toBeNull()

    expect(screen.getByText('Read 1/3 chapters')).toBeInTheDocument()
    expect(screen.getByText('Quizzes 1/3')).toBeInTheDocument()
    expect(quizButton(1, 'Score 1/1')).toHaveAccessibleDescription('Open to review')
    expect(quizButton(2, 'Not done')).toHaveAccessibleDescription(
      'Click to have the selected model write 3 questions; this counts toward usage.',
    )
    expect(quizButton(3, 'Not done')).toHaveAccessibleDescription(
      'Click to have the selected model write 3 questions; this counts toward usage.',
    )
  })

  it('keeps a line, its chapter status and quiz entry for a single heading and for a note without headings', async () => {
    const store = await readyStore([{ key: 'note', index: 0 }])
    const view = renderRail([railHeading('a', '红队评估方法', 1, 0, true)], { store })
    expand()
    const trigger = pulse()
    expect(trigger.querySelectorAll(':scope > span')).toHaveLength(1)
    expect(
      screen.getByRole('button', { name: /红队评估方法/ }).querySelector('[data-chapter-status]'),
    ).toBeInTheDocument()
    expect(screen.getByText('Read 0/1 chapters')).toBeInTheDocument()
    expect(quizButton(1, 'Not done')).toBeInTheDocument()
    view.unmount()

    renderRail([], { store })
    expand()
    expect(pulse().querySelectorAll(':scope > span')).toHaveLength(1)
    const full = screen.getByRole('button', { name: /Full text/ })
    expect(full.querySelector('[data-chapter-status]')).toBeInTheDocument()
    expect(quizButton(1, 'Not done')).toBeInTheDocument()
  })

  it('tells the chapter status for quoted and listed H2 headings as plain headings', () => {
    const source = readSource({ taskId: 't1', reads: [0.4, 0.95, 0] }).source
    render(
      <QuickCheckContext.Provider value={undefined}>
        <HeadingRail
          headings={[
            railHeading('x', 'X', 2, 0),
            railHeading('quoted', 'Quoted', 2, null),
            railHeading('listed', 'Listed', 2, null),
            railHeading('a', 'A chapter', 2, 1),
            railHeading('b', 'B chapter', 2, 2),
          ]}
          progress={{ source, taskId: 't1' }}
        />
      </QuickCheckContext.Provider>,
    )
    expand()
    expect(screen.getByRole('button', { name: /Quoted/ }).querySelector('[data-chapter-status]')).toBeNull()
    expect(screen.getByRole('button', { name: /Listed/ }).querySelector('[data-chapter-status]')).toBeNull()
    expect(screen.getByRole('button', { name: /A chapter/ }).querySelector('[data-chapter-status]')).toHaveAttribute(
      'data-chapter-status',
      'done',
    )
    expect(screen.getByRole('button', { name: /B chapter/ }).querySelector('[data-chapter-status]')).toHaveAttribute(
      'data-chapter-status',
      'unread',
    )
  })
})

describe('HeadingRail quiz states', () => {
  async function renderOne(set?: QuizSet[]) {
    const store = await readyStore([{ key: 'One#1', index: 0 }], set)
    const view = renderRail([railHeading('h', 'One', 2, 0, true)], { store })
    fireEvent.click(pulse())
    return { store, ...view }
  }

  it('shows Not done for a chapter without questions and a set ready to open', async () => {
    const first = await renderOne()
    expect(quizButton(1, 'Not done')).toHaveAccessibleDescription(
      'Click to have the selected model write 3 questions; this counts toward usage.',
    )
    first.unmount()

    await renderOne([quizSet([question('q1'), question('q2')])])
    expect(quizButton(1, 'Not done')).toHaveAccessibleDescription('2 questions are ready')
  })

  it('shows Writing questions with a spinner while a request is in flight', async () => {
    const store = await readyStore([{ key: 'One#1', index: 0 }])
    api.createQuizSet.mockReturnValue(new Promise(() => {}))
    void store.generate('One#1', async () => true)
    await waitFor(() => expect(store.getState().cards['One#1']?.working).toBe('writing'))
    renderRail([railHeading('h', 'One', 2, 0, true)], { store })
    expand()

    const button = quizButton(1, 'Writing questions')
    expect(button).toHaveAccessibleDescription('When ready this will show “Not done”')
    expect(button.querySelector('svg')).toHaveClass('animate-spin')
  })

  it('shows the score once every question is closed, counting both answers and revealed answers', async () => {
    const store = await readyStore(
      [{ key: 'One#1', index: 0 }],
      [
        quizSet([
          question('q1', { status: 'answered', result: result({ correct: true }) }),
          question('q2', { status: 'answered', result: result({ correct: false }) }),
          question('q3', { status: 'revealed', result: result({ correct: null }) }),
        ]),
      ],
    )
    renderRail([railHeading('h', 'One', 2, 0, true)], { store, reads: [1] })
    expand()
    expect(quizButton(1, 'Score 1/3')).toHaveAccessibleDescription('Open to review')
    expect(screen.getByText('Quizzes 1/1')).toBeInTheDocument()
  })

  it('counts answered and revealed questions as done before the set is complete', async () => {
    const store = await readyStore(
      [{ key: 'One#1', index: 0 }],
      [
        quizSet([
          question('q1', { status: 'answered', result: result({ correct: true }) }),
          question('q2', { status: 'revealed', result: result({ correct: null }) }),
          question('q3'),
        ]),
      ],
    )
    renderRail([railHeading('h', 'One', 2, 0, true)], { store })
    expand()
    expect(quizButton(1, 'Done 2/3')).toHaveAccessibleDescription('Continue where you left off')
  })

  it('shows Text changed for stale questions', async () => {
    const store = await readyStore([{ key: 'One#1', index: 0 }], [quizSet([question('q1')], { stale: true })])
    renderRail([railHeading('h', 'One', 2, 0, true)], { store })
    expand()
    expect(quizButton(1, 'Text changed')).toHaveAccessibleDescription(
      'This chapter changed after you answered; open it to write questions for the new text',
    )
    expect(screen.getByText('Quizzes 0/1')).toBeInTheDocument()
  })

  it('names the specific failure reason when writing questions failed', async () => {
    const store = await readyStore([{ key: 'One#1', index: 0 }])
    api.createQuizSet.mockRejectedValueOnce(new ApiError('slow', 504, 'Gateway Timeout'))
    await store.generate('One#1', async () => true)
    await waitFor(() => expect(store.getState().cards['One#1']?.failure?.reason).toBe('timeout'))
    renderRail([railHeading('h', 'One', 2, 0, true)], { store })
    expand()
    expect(quizButton(1, 'Not generated')).toHaveAccessibleDescription('The model took too long to respond. Try again.')
  })

  it('hides quiz status while the quiz is loading and retries reading after a load failure', async () => {
    const pending = Promise.withResolvers<{ task_id: string; chapters: QuizSet[] }>()
    api.getQuiz.mockReturnValueOnce(pending.promise)
    const store = track(createQuickCheckStore('t1'))
    store.place([{ key: 'One#1', index: 0 }])
    store.start()
    const view = renderRail([railHeading('h', 'One', 2, 0, true)], { store })
    expand()
    expect(screen.queryByRole('button', { name: /Chapter 1 quiz/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /One/ })).toHaveTextContent('Unread')
    await act(async () => pending.resolve({ task_id: 't1', chapters: [] }))
    expect(await quizButton(1, 'Not done')).toBeInTheDocument()
    view.unmount()

    api.getQuiz.mockRejectedValueOnce(new ApiError('down', 503, 'Service Unavailable'))
    const failed = track(createQuickCheckStore('t1'))
    failed.place([{ key: 'One#1', index: 0 }])
    failed.start()
    await waitFor(() => expect(failed.getState().load).toBe('failed'))
    renderRail([railHeading('h', 'One', 2, 0, true)], { store: failed })
    expand()
    const retry = quizButton(1, 'Could not read the quiz')
    expect(retry).toHaveAccessibleDescription('Click to read the quiz again')
    await userEvent.setup().click(retry)
    expect(await quizButton(1, 'Not done')).toBeInTheDocument()
    expect(api.getQuiz).toHaveBeenCalledTimes(3)
  })

  it('collapses the outline and opens the chapter quiz when its status is pressed', async () => {
    const store = await readyStore([
      { key: 'One#1', index: 0 },
      { key: 'Two#1', index: 1 },
    ])
    const { openChapter } = renderRail([railHeading('a', 'One', 2, 0, true), railHeading('b', 'Two', 2, 1)], { store })
    await userEvent.setup().click(pulse())
    expect(pulse()).toHaveAttribute('aria-expanded', 'true')
    await userEvent.setup().click(quizButton(2, 'Not done'))
    expect(openChapter).toHaveBeenCalledWith('Two#1')
    expect(pulse()).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('EditorHeadingRail', () => {
  let editor: Editor
  afterEach(() => editor?.destroy())

  async function outline(
    content = '<h1>Lecture</h1><h2>Paging</h2><h3>Sub topic</h3><h2>Replacement</h2><h2>Scheduling</h2>',
  ) {
    const store = createHeadingStore()
    editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: getDefaultExtensions({ onHeadingsUpdate: store.set }),
      content,
    })
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    return store
  }

  it('lists headings with chapter indentation and follows the active heading', async () => {
    const store = createHeadingStore()
    store.set([heading('a', 'Lecture', 1), heading('b', 'Chapter 1', 2, true), heading('c', 'Chapter 2', 2)])
    const { source } = readSource({ taskId: 't1', reads: [0, 0, 0] })
    render(
      <QuickCheckContext.Provider value={undefined}>
        <EditorHeadingRail store={store} progress={{ source, taskId: 't1' }} />
      </QuickCheckContext.Provider>,
    )
    expand()

    expect(screen.getByRole('button', { name: /Chapter 1/ })).toHaveAttribute('aria-current', 'location')
    expect(screen.getByRole('button', { name: /Chapter 1/ })).toHaveAttribute('data-level', '2')

    act(() => store.set([heading('a', 'Lecture', 1), heading('b', 'Chapter 1', 2), heading('c', 'Chapter 2', 2, true)]))
    expect(screen.getByRole('button', { name: /Chapter 2/ })).toHaveAttribute('aria-current', 'location')
    expect(screen.getByRole('button', { name: /Chapter 1/ })).not.toHaveAttribute('aria-current')
  })

  it('marks the first heading active above the first anchor and scrolls a clicked heading to its place', async () => {
    const store = createHeadingStore()
    const items = [heading('a', 'Lecture', 1), heading('b', 'Chapter 1', 2)]
    const scroller = document.body.appendChild(document.createElement('div'))
    scroller.style.overflowY = 'auto'
    scroller.scrollTo = vi.fn()
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    scroller.appendChild(items[1].dom)
    items[1].dom.getBoundingClientRect = () => ({ top: 640 }) as DOMRect
    store.set(items)
    render(
      <QuickCheckContext.Provider value={undefined}>
        <EditorHeadingRail store={store} />
      </QuickCheckContext.Provider>,
    )
    expand()

    expect(screen.getByRole('button', { name: /Lecture/ })).toHaveAttribute('aria-current', 'location')
    fireEvent.click(screen.getByRole('button', { name: /Chapter 1/ }))
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 640, behavior: 'smooth' })
  })

  it('publishes note headings with their outline levels', async () => {
    const store = createHeadingStore()
    editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: getDefaultExtensions({ onHeadingsUpdate: store.set }),
      content: '<h1>Lecture</h1><p>Intro</p><h2>Chapter 1</h2><h2>Chapter 2</h2>',
    })
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))

    expect(store.get().map(({ textContent, level }) => [textContent, level])).toEqual([
      ['Lecture', 1],
      ['Chapter 1', 2],
      ['Chapter 2', 2],
    ])
  })

  it('gives the first heading the single chapter when the note has no H2', async () => {
    const store = await outline('<h1>Lecture</h1><h3>Sub</h3>')
    const { source } = readSource({ taskId: 't1', reads: [0.5] })
    render(
      <QuickCheckContext.Provider value={undefined}>
        <EditorHeadingRail store={store} progress={{ source, taskId: 't1' }} />
      </QuickCheckContext.Provider>,
    )
    expand()
    expect(screen.getByRole('button', { name: /Lecture/ }).querySelector('[data-chapter-status]')).toHaveAttribute(
      'data-chapter-status',
      'in_progress',
    )
    expect(screen.getByRole('button', { name: /Sub/ }).querySelector('[data-chapter-status]')).toBeNull()
  })
})

it('keeps a distant chapter in view when its quiz button receives focus', async () => {
  const chapters = Array.from({ length: 40 }, (_, index) => ({ key: 'Chapter ' + index, index }))
  const store = await readyStore(chapters)
  renderRail(chapters.map(({ key, index }) => railHeading(key, key, 2, index, index === 0)), { store })
  expand()
  const last = quizButton(40, 'Not done')
  const list = last.closest<HTMLElement>('[data-rail-list]')!
  list.scrollTop = 920
  fireEvent.pointerDown(last, { pointerType: 'mouse' })
  act(() => last.focus())
  expect(list.scrollTop).toBe(920)
})
