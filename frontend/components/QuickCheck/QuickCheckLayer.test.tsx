import { createElement, useCallback, useMemo, useRef } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, toApiError } from '@/services/api/client'
import { setTestLanguage, testLocale } from '@/test/localeI18n'
import type { NoteProgress, QuizQuestion, QuizResult, QuizSet } from '@/services/api'
import { HeadingRail } from '../TiptapEditor/HeadingRail'
import { createReadingProgressStore, ReadingProgressContext } from '../../pages/HtmlNotes/readingProgressStore'
import { QuickCheckContext } from './quickCheckContext'
import { QuickCheckLayer } from './QuickCheckLayer'
import { useNoteQuickCheck } from './useNoteQuickCheck'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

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
    key_points: ['a key point'],
    source_sentence: 'the source sentence',
    source_start: 0,
    source_end: 10,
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

const progress = (completion: number): Partial<NoteProgress> => ({
  opened: true,
  note_digest: 'saved',
  chapters: [{ index: 0, completion, to_verify: true } as NoteProgress['chapters'][number]],
})

const stored = (...sets: QuizSet[]) => api.getQuiz.mockResolvedValue({ task_id: 't1', chapters: sets })

function answered(item: QuizQuestion, patch: Partial<QuizResult> = {}): QuizQuestion {
  return { ...item, status: 'answered', result: result(patch) }
}

interface SurfaceProps {
  taskId: string
  save: () => Promise<boolean>
  reload?: (signal: AbortSignal) => Promise<boolean>
  reading?: ReturnType<typeof createReadingProgressStore>
  /** Chapter keys in page order. */
  chapters: string[]
  version?: number
  onMouseUp?: () => void
  /** Content language of the note body. */
  lang?: string
  focusNote?: () => void
}

function Surface({ taskId, save, reload, reading, chapters, version, onMouseUp, lang, focusNote }: SurfaceProps) {
  const ref = useRef<HTMLDivElement>(null)
  const source = useMemo(() => {
    const store = createReadingProgressStore()
    store.reset(taskId)
    store.measure(taskId, { position: 0, furthest: 0, titles: ['One'], chapters: [] }, 'saved')
    return store
  }, [taskId])
  const readingStore = reading ?? source
  const focusBody = useCallback(() => {
    focusNote?.()
    ref.current?.focus({ preventScroll: true })
  }, [focusNote])
  const reloadNote = useCallback(
    (signal: AbortSignal) => (reload ? reload(signal) : Promise.resolve(false)),
    [reload],
  )
  const quickCheck = useNoteQuickCheck({
    taskId,
    active: true,
    scrollerRef: ref,
    readingStore,
    noteVersion: version,
    saveNote: save,
    reloadNote,
    focusNote: focusBody,
  })
  const headings = useMemo(
    () =>
      chapters.map((key, index) => ({
        id: `heading-${key}`,
        level: 2,
        text: key.split('#')[0],
        current: index === 0,
        element: null,
        chapterIndex: index,
      })),
    [chapters],
  )
  return (
    <div ref={ref} tabIndex={-1} lang={lang} onMouseUp={onMouseUp}>
      <p>Chapter text</p>
      {chapters.map((key, index) =>
        createElement('note-chapter-end', {
          key,
          'data-note-overlay': '',
          'data-quiz-chapter': String(index),
          'data-quiz-key': key,
        }),
      )}
      <ReadingProgressContext.Provider value={readingStore}>
        <QuickCheckContext.Provider value={quickCheck.value}>
          <HeadingRail headings={headings} progress={{ source: readingStore, taskId }} />
          <QuickCheckLayer key={taskId} taskId={taskId} scrollerRef={ref} />
        </QuickCheckContext.Provider>
      </ReadingProgressContext.Provider>
    </div>
  )
}

function renderQuiz(save: () => Promise<boolean> = async () => true, initial: Partial<SurfaceProps> = {}) {
  const focusNote = vi.fn()
  let props: SurfaceProps = { taskId: 't1', save, chapters: ['One#1'], version: 1, focusNote, ...initial }
  const view = render(<Surface {...props} />)
  const update = (patch: Partial<SurfaceProps>) => {
    props = { ...props, ...patch }
    view.rerender(<Surface {...props} />)
  }
  return { ...view, update, open: (taskId: string) => update({ taskId }), focusNote }
}

const outlineTrigger = () =>
  screen.getByRole('button', {
    name: testLocale?.t('Show outline, chapter progress and quizzes') ?? 'Show outline, chapter progress and quizzes',
  })

/** Opens the outline and returns the chapter's quiz status button. */
async function railStatus(user: UserEvent, chapter = 1) {
  const trigger = outlineTrigger()
  if (trigger.getAttribute('aria-expanded') !== 'true') await user.click(trigger)
  const prefix = testLocale?.t('Chapter {{number}} quiz: {{status}}', { number: chapter, status: '' }) ?? `Chapter ${chapter} quiz:`
  return screen.findByRole('button', { name: (name) => name.startsWith(prefix) })
}

async function openQuiz(user: UserEvent, chapter = 1) {
  await user.click(await railStatus(user, chapter))
}

const panelOf = (chapter = 1) => screen.getByRole('region', { name: `Chapter ${chapter} quiz` })
const queryPanels = () => screen.queryAllByRole('region', { name: /^Chapter \d+ quiz$/ })

async function openStoredSet(user: UserEvent, chapter = 1) {
  await openQuiz(user, chapter)
}

/** Reaches a control with the Tab key alone. */
async function tabTo(user: UserEvent, target: Element) {
  for (let i = 0; i < 40 && document.activeElement !== target; i++) await user.tab()
  expect(target).toHaveFocus()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

beforeEach(() => {
  vi.resetAllMocks()
  stored()
  api.getNoteProgress.mockResolvedValue(progress(0.4))
})

describe('loading', () => {
  it('reports a failed load quietly and reads again from the outline status', async () => {
    const user = userEvent.setup()
    api.getQuiz.mockRejectedValueOnce(new ApiError('down', 503, 'Service Unavailable'))
    renderQuiz()

    const retry = await railStatus(user)
    expect(retry).toHaveAccessibleName('Chapter 1 quiz: Could not read the quiz')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(queryPanels()).toHaveLength(0)

    await user.click(retry)

    expect(await screen.findByRole('button', { name: 'Chapter 1 quiz: Not done' })).toBeInTheDocument()
    expect(api.getQuiz).toHaveBeenCalledTimes(2)
  })

  it('hides completion for another body and never shows the old completion or verify text', async () => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    api.answerQuizQuestion.mockResolvedValue({ question: answered(item), mastery: null, restated: false })
    api.getNoteProgress.mockResolvedValue({ ...progress(1), note_digest: 'older' })
    renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'mine')
    await user.click(screen.getByRole('button', { name: 'Submit' }))
    await screen.findByText('Answered correctly')

    expect(screen.queryByText('Chapter 100% complete')).not.toBeInTheDocument()
    expect(screen.queryByText('To verify')).not.toBeInTheDocument()
  })

  it('keeps the panel header to the title, answered count and close button', async () => {
    const user = userEvent.setup()
    stored(quizSet([answered(question('q1')), question('q2')]))
    renderQuiz()
    await openStoredSet(user)

    const panel = panelOf()
    expect(within(panel).getByText('Quick Check')).toBeInTheDocument()
    expect(within(panel).getByText('Answered 1/2')).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Collapse quiz' })).toBeInTheDocument()
    expect(within(panel).queryByText('Chapter 40% complete')).not.toBeInTheDocument()
    expect(within(panel).queryByText('To verify')).not.toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: 'Start quiz' })).not.toBeInTheDocument()
  })
})

describe('writing a set', () => {
  it('saves the note before asking for questions and focuses the opened panel', async () => {
    const user = userEvent.setup()
    const saving = deferred<boolean>()
    const reading = createReadingProgressStore()
    reading.reset('t1')
    const page = { position: 0, furthest: 0, titles: ['One'], chapters: [] }
    reading.measure('t1', page, 'older')
    api.createQuizSet.mockResolvedValue(quizSet([question('q1')]))
    const view = renderQuiz(() => saving.promise, { reading })

    await openQuiz(user)

    expect(screen.getByText('Saving the note…')).toHaveAttribute('role', 'status')
    expect(api.createQuizSet).not.toHaveBeenCalled()
    expect(panelOf()).toHaveFocus()

    view.update({ chapters: ['Intro#1', 'One#1'] })
    await screen.findByRole('region', { name: 'Chapter 2 quiz' })
    await act(async () => {
      reading.measure('t1', { ...page, titles: ['Intro', 'One'] }, 'just-saved')
      saving.resolve(true)
    })

    expect(api.createQuizSet).toHaveBeenCalledWith(
      't1',
      1,
      { replaces: null, note_digest: 'just-saved', chapter_count: 2 },
      expect.anything(),
    )
    expect(await screen.findByRole('group', { name: 'Quiz questions' })).toBeInTheDocument()
    expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
  })

  it('offers a retry when the saved body is still unavailable', async () => {
    const user = userEvent.setup()
    const reading = createReadingProgressStore()
    reading.reset('t1')
    renderQuiz(undefined, { reading })
    await openStoredSet(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be verified')
    expect(api.createQuizSet).not.toHaveBeenCalled()
    api.createQuizSet.mockResolvedValue(quizSet([question('q1')]))
    act(() => reading.measure('t1', { position: 0, furthest: 0, titles: ['One'], chapters: [] }, 'confirmed'))
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
  })

  it('keeps the 409 notice when the latest note already has a quiz for the chapter', async () => {
    const user = userEvent.setup()
    const reload = vi.fn(async () => true)
    const view = renderQuiz(undefined, { reload })
    api.createQuizSet.mockRejectedValueOnce(new ApiError('changed', 409, 'Conflict'))
    await openStoredSet(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('This note was updated elsewhere')
    stored(quizSet([question('from-elsewhere')]))
    view.update({ version: 2 })
    await waitFor(() => expect(api.getQuiz).toHaveBeenCalledTimes(2))
    await openStoredSet(user)
    expect(await screen.findByText('Stem of from-elsewhere')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a chapter again')
  })

  it('reloads the changed note and keeps the draft with the renumbered quiz after a 409', async () => {
    const user = userEvent.setup()
    const set = quizSet([question('q1')], { stale: true })
    stored(set)
    const reload = vi.fn(async () => {
      stored({ ...set, chapter_index: 1 })
      view.update({ chapters: ['Intro#1', 'One#1'], version: 2 })
      return true
    })
    const view = renderQuiz(undefined, { reload })
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'my draft')
    api.createQuizSet.mockRejectedValueOnce(new ApiError('changed', 409, 'Conflict'))
    await user.click(screen.getByRole('button', { name: 'Write questions from the current text' }))

    expect(reload).toHaveBeenCalledTimes(1)
    const moved = await screen.findByRole('region', { name: 'Chapter 2 quiz' })
    expect(within(moved).getByRole('alert')).toHaveTextContent('This note was updated elsewhere')
    expect(within(moved).getByRole('textbox')).toHaveValue('my draft')
    expect(api.createQuizSet).toHaveBeenCalledTimes(1)
  })

  it('keeps the draft and offers a retry when the 409 refresh fails', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')], { stale: true }))
    renderQuiz(undefined, { reload: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')) })
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'my draft')
    api.createQuizSet.mockRejectedValueOnce(new ApiError('changed', 409, 'Conflict'))
    await user.click(screen.getByRole('button', { name: 'Write questions from the current text' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('The latest version could not be loaded')
    expect(screen.getByRole('textbox')).toHaveValue('my draft')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
  })

  it('stops and says so when the note cannot be saved', async () => {
    const user = userEvent.setup()
    const save = vi.fn().mockResolvedValue(false)
    renderQuiz(save)

    await openQuiz(user)

    expect(await screen.findByRole('alert')).toHaveTextContent('The note could not be saved')
    expect(api.createQuizSet).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(api.createQuizSet).not.toHaveBeenCalled()
  })

  it.each([
    [502, { code: 'quiz_ungrounded' }, 'passed the checks against this chapter'],
    [502, { code: 'quiz_malformed' }, 'not a usable set of questions'],
    [402, undefined, 'Insufficient balance'],
    [504, undefined, 'took too long'],
    [503, undefined, 'temporarily unavailable'],
    [404, undefined, 'no longer there'],
  ])('explains a %i %o failure and offers another try', async (status, detail, message) => {
    const user = userEvent.setup()
    api.createQuizSet.mockRejectedValueOnce(new ApiError('failed', status, '', detail))
    api.createQuizSet.mockResolvedValue(quizSet([question('q1')]))
    renderQuiz()

    await openStoredSet(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    if (status !== 404) expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('retries a failed generation from the panel', async () => {
    const user = userEvent.setup()
    api.createQuizSet.mockRejectedValueOnce(new ApiError('slow', 504, 'Gateway Timeout'))
    api.createQuizSet.mockResolvedValue(quizSet([question('q1')]))
    renderQuiz()

    await openStoredSet(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('took too long')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
    expect(api.createQuizSet).toHaveBeenCalledTimes(2)
  })

  it('retries a failed generation from the outline status', async () => {
    const user = userEvent.setup()
    api.createQuizSet.mockRejectedValueOnce(new ApiError('slow', 504, 'Gateway Timeout'))
    api.createQuizSet.mockResolvedValue(quizSet([question('q1')]))
    renderQuiz()

    await openStoredSet(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('took too long')
    await user.click(screen.getByRole('button', { name: 'Collapse quiz' }))
    expect(queryPanels()).toHaveLength(0)

    await openQuiz(user)
    expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.createQuizSet).toHaveBeenCalledTimes(2)
  })

  it('sends one request for a double click and reopens without a second request', async () => {
    const user = userEvent.setup()
    api.createQuizSet.mockReturnValue(new Promise(() => {}))
    renderQuiz()
    const button = await railStatus(user)

    await user.dblClick(button)

    await waitFor(() => expect(api.createQuizSet).toHaveBeenCalledTimes(1))
    await screen.findByText('Writing questions for this chapter…')

    fireEvent.blur(panelOf())
    await openQuiz(user)
    expect(panelOf()).toHaveFocus()
    expect(api.createQuizSet).toHaveBeenCalledTimes(1)
  })

  it('aborts and ignores the reply for a note the reader has left', async () => {
    const user = userEvent.setup()
    const writing = deferred<QuizSet>()
    api.createQuizSet.mockReturnValue(writing.promise)
    const view = renderQuiz()
    await openStoredSet(user)
    await waitFor(() => expect(api.createQuizSet).toHaveBeenCalled())

    view.open('t2')
    await act(async () => writing.resolve(quizSet([question('q1')])))

    expect((api.createQuizSet.mock.calls[0][3] as RequestInit).signal?.aborted).toBe(true)
    expect(api.getQuiz).toHaveBeenLastCalledWith('t2', expect.anything())
    expect(screen.queryByText('Stem of q1')).not.toBeInTheDocument()
    expect(queryPanels()).toHaveLength(0)
  })

  it('replaces the set on screen and shows the one the server holds', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')], { stale: true, dropped: 2 }))
    api.createQuizSet.mockResolvedValue(quizSet([question('q9')], { id: 'set-9' }))
    renderQuiz()
    await openStoredSet(user)

    expect(
      screen.getByText('This chapter changed after you answered; these are the old questions.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Questions left out because they did not pass the checks: 2')).toBeInTheDocument()
    const newSet = screen.getByRole('button', { name: 'Write questions from the current text' })
    expect(newSet).toHaveAccessibleDescription('Writes a new set of questions; unanswered ones are replaced')

    await user.click(newSet)

    expect(await screen.findByText('Stem of q9')).toBeInTheDocument()
    expect(api.createQuizSet).toHaveBeenCalledWith(
      't1',
      0,
      { replaces: 'set-1', note_digest: 'saved', chapter_count: 1 },
      expect.anything(),
    )
    expect(screen.queryByText('Stem of q1')).not.toBeInTheDocument()
  })
})

describe('answering by keyboard', () => {
  it('answers a single-choice question and moves focus to the verdict', async () => {
    const user = userEvent.setup()
    const item = question('q1', {
      question_type: 'choice',
      options: [
        { label: 'A', text: 'first' },
        { label: 'B', text: 'second' },
      ],
    })
    stored(quizSet([item]))
    api.answerQuizQuestion.mockResolvedValue({
      question: answered(item, { user_answer: 'A', expected_answer: 'B', correct: false }),
      mastery: { point_id: 'p', term: 'TLB', before: 50, after: 40 },
      restated: false,
    })
    api.getNoteProgress.mockResolvedValueOnce(progress(0.4)).mockResolvedValue(progress(0.6))
    renderQuiz()
    await openStoredSet(user)

    await tabTo(user, screen.getByRole('radio', { name: /first/ }))
    await user.keyboard(' ')
    await tabTo(user, screen.getByRole('button', { name: 'Submit' }))
    await user.keyboard('{Enter}')

    expect(api.answerQuizQuestion).toHaveBeenCalledWith('q1', 'A', expect.anything())
    const verdict = (await screen.findByText('Answered incorrectly')).closest('[role="status"]')
    expect(verdict).toHaveFocus()
    expect(verdict).toHaveTextContent('Mastery of TLB: 50 → 40')
    expect(screen.getByText('B. second')).toBeInTheDocument()
    expect(screen.getByText('why it holds')).toBeInTheDocument()
    expect(screen.getByText('Answered 1/1')).toBeInTheDocument()
    const completion = await screen.findByText('Chapter 60% complete')
    expect(completion.closest('[role="status"]')).toHaveClass('sr-only')
  })

  it('sends the checked labels of a multiple-choice question in option order', async () => {
    const user = userEvent.setup()
    const item = question('q1', {
      question_type: 'choice',
      multiple: true,
      options: [
        { label: 'A', text: 'first' },
        { label: 'B', text: 'second' },
        { label: 'C', text: 'third' },
      ],
    })
    stored(quizSet([item]))
    api.answerQuizQuestion.mockResolvedValue({ question: answered(item), mastery: null, restated: true })
    renderQuiz()
    await openStoredSet(user)

    await tabTo(user, screen.getByRole('checkbox', { name: /third/ }))
    await user.keyboard(' ')
    await user.tab({ shift: true })
    await user.tab({ shift: true })
    expect(screen.getByRole('checkbox', { name: /first/ })).toHaveFocus()
    await user.keyboard(' ')
    await tabTo(user, screen.getByRole('button', { name: 'Submit' }))
    await user.keyboard('{Enter}')

    expect(api.answerQuizQuestion).toHaveBeenCalledWith('q1', 'A,C', expect.anything())
    expect(
      await screen.findByText('You answered this one correctly before, so it is not counted again'),
    ).toBeInTheDocument()
  })

  it('submits a numeric answer with Enter and names its unit in the field description', async () => {
    const user = userEvent.setup()
    const item = question('q1', { question_type: 'numeric', unit: 'ns', decimals: 1, stem: 'EAT = ____' })
    stored(quizSet([item]))
    api.answerQuizQuestion.mockResolvedValue({
      question: answered(item, { user_answer: '6 ms', correct: false, reason: 'unit_mismatch', expected_answer: '6' }),
      mastery: null,
      restated: false,
    })
    renderQuiz()
    await openStoredSet(user)

    expect(screen.getByText('EAT = ____')).toBeInTheDocument()
    const field = screen.getByRole('textbox', { name: 'Your answer' })
    expect(field).toHaveAccessibleDescription(/EAT = ____ Unit ns Round to 1 decimal places/)
    await tabTo(user, field)
    await user.keyboard('6 ms{Enter}')

    expect(api.answerQuizQuestion).toHaveBeenCalledWith('q1', '6 ms', expect.anything())
    expect(await screen.findByText('The unit does not match the expected one')).toBeInTheDocument()
    expect(screen.getByText('6 ns')).toBeInTheDocument()
  })

  it('submits an open answer from the keyboard', async () => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    api.answerQuizQuestion.mockResolvedValue({ question: answered(item), mastery: null, restated: false })
    renderQuiz()
    await openStoredSet(user)

    await tabTo(user, screen.getByRole('textbox', { name: 'Your answer' }))
    await user.keyboard('because')
    await tabTo(user, screen.getByRole('button', { name: 'Submit' }))
    await user.keyboard('{Enter}')

    expect(api.answerQuizQuestion).toHaveBeenCalledWith('q1', 'because', expect.anything())
    expect(await screen.findByText('Answered correctly')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('asks for an answer before sending anything', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    renderQuiz()
    await openStoredSet(user)

    await user.click(screen.getByRole('button', { name: 'Submit' }))

    expect(screen.getByRole('alert')).toHaveTextContent('Answer the question first')
    expect(screen.getByRole('textbox')).toHaveFocus()
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-invalid', 'true')
    expect(api.answerQuizQuestion).not.toHaveBeenCalled()
  })

  it('holds the chosen options while the answer is on its way', async () => {
    const user = userEvent.setup()
    const options = [
      { label: 'A', text: 'first' },
      { label: 'B', text: 'second' },
    ]
    stored(quizSet([question('q1', { question_type: 'choice', options })]))
    api.answerQuizQuestion.mockReturnValue(new Promise(() => {}))
    renderQuiz()
    await openStoredSet(user)
    await user.click(screen.getByRole('radio', { name: /first/ }))
    await user.click(screen.getByRole('button', { name: 'Submit' }))

    await user.click(screen.getByRole('radio', { name: /second/ }))

    expect(screen.getByRole('radio', { name: /first/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: /second/ })).not.toBeChecked()
  })

  it('sends a double submit once', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    api.answerQuizQuestion.mockReturnValue(new Promise(() => {}))
    renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'mine')

    await user.dblClick(screen.getByRole('button', { name: 'Submit' }))
    await user.click(screen.getByRole('button', { name: 'Show answer' }))

    expect(api.answerQuizQuestion).toHaveBeenCalledTimes(1)
    expect(api.revealQuizQuestion).not.toHaveBeenCalled()
    expect(screen.getByText('Grading…')).toBeInTheDocument()
  })

  it.each([
    [502, { code: 'judgement_unusable' }, 'could not grade'],
    [402, undefined, 'Insufficient balance'],
    [504, undefined, 'took too long'],
    [404, undefined, 'no longer there'],
  ])('keeps the input after a %i %o answer failure', async (status, detail, message) => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    api.answerQuizQuestion.mockRejectedValueOnce(new ApiError('failed', status, '', detail))
    api.answerQuizQuestion.mockResolvedValue({ question: answered(item), mastery: null, restated: false })
    renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'my long answer')

    await user.click(screen.getByRole('button', { name: 'Submit' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('textbox')).toHaveValue('my long answer')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    if (status !== 404) expect(await screen.findByText('Answered correctly')).toBeInTheDocument()
  })

  it('reads the set again after a 409 and shows the result already saved', async () => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    api.answerQuizQuestion.mockRejectedValue(new ApiError('closed', 409, 'Conflict'))
    renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'mine')
    stored(quizSet([answered(item, { user_answer: 'answered in another tab' })]))

    await user.click(screen.getByRole('button', { name: 'Submit' }))

    expect(await screen.findByText('answered in another tab')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('already closed elsewhere')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })
})

describe('revealed and reopened questions', () => {
  it('shows the answer without a score', async () => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    api.revealQuizQuestion.mockResolvedValue({
      question: {
        ...item,
        status: 'revealed',
        result: result({ user_answer: null, correct: null, answered_at: null }),
      },
    })
    renderQuiz()
    await openStoredSet(user)

    await tabTo(user, screen.getByRole('button', { name: 'Show answer' }))
    await user.keyboard('{Enter}')

    const verdict = await screen.findByText('Not answered; still to verify')
    expect(verdict.closest('[role="status"]')).toHaveFocus()
    expect(screen.getByText('the expected answer')).toBeInTheDocument()
    expect(screen.queryByText(/Answered (in)?correctly/)).not.toBeInTheDocument()
    expect(screen.queryByText('Your answer')).not.toBeInTheDocument()
    expect(screen.getByText('Answered 0/1')).toBeInTheDocument()
  })

  it('shows stored results when a note is opened again', async () => {
    const user = userEvent.setup()
    stored(quizSet([answered(question('q1'), { user_answer: 'my stored answer' }), question('q2')]))
    renderQuiz()

    await openStoredSet(user)

    expect(screen.getByText('my stored answer')).toBeInTheDocument()
    expect(screen.getByText('Answered 1/2')).toBeInTheDocument()
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
    expect(api.createQuizSet).not.toHaveBeenCalled()
  })
})

const STALE_LABEL = 'This chapter changed after you answered; these are the old questions.'

describe('after the open note is saved', () => {
  it('reads the sets once per version and marks the panel stale, keeping what the reader has', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    api.getNoteProgress.mockResolvedValueOnce(progress(0.4)).mockResolvedValue(progress(0.2))
    const view = renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'half an answer')
    expect(api.getQuiz).toHaveBeenCalledTimes(1)
    stored(quizSet([question('q1')], { stale: true }))

    view.update({ version: 2 })

    expect(await screen.findByText(STALE_LABEL)).toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('half an answer')
    expect(screen.getByRole('button', { name: 'Write questions from the current text' })).toBeInTheDocument()
    view.update({ version: 2 })
    expect(api.getQuiz).toHaveBeenCalledTimes(2)
  })

  it('takes the version that arrives with the content as the one already read', async () => {
    const user = userEvent.setup()
    const view = renderQuiz(undefined, { version: undefined })
    await railStatus(user)

    view.update({ version: 4 })

    expect(api.getQuiz).toHaveBeenCalledTimes(1)
  })

  it('takes only the latest read', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    const view = renderQuiz()
    await openStoredSet(user)
    const older = deferred<unknown>()
    api.getQuiz.mockReturnValueOnce(older.promise)
    view.update({ version: 2 })
    stored(quizSet([question('q1')], { stale: true }))
    view.update({ version: 3 })
    expect(await screen.findByText(STALE_LABEL)).toBeInTheDocument()

    await act(async () => older.resolve({ task_id: 't1', chapters: [quizSet([question('q1')])] }))

    expect(screen.getByText(STALE_LABEL)).toBeInTheDocument()
  })

  it('keeps what is on screen when the read fails', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    const view = renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'mine')
    api.getQuiz.mockRejectedValue(new ApiError('down', 503, 'Service Unavailable'))

    view.update({ version: 2 })
    await waitFor(() => expect(api.getQuiz).toHaveBeenCalledTimes(2))

    expect(screen.getByRole('textbox')).toHaveValue('mine')
    expect(screen.queryByText('The quiz could not be loaded')).not.toBeInTheDocument()
  })

  it('keeps a result the reply is too old to know', async () => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    const view = renderQuiz()
    await openStoredSet(user)
    const older = deferred<unknown>()
    api.getQuiz.mockReturnValueOnce(older.promise)
    view.update({ version: 2 })
    api.answerQuizQuestion.mockResolvedValue({ question: answered(item), mastery: null, restated: false })
    await user.type(screen.getByRole('textbox'), 'mine')
    await user.click(screen.getByRole('button', { name: 'Submit' }))
    await screen.findByText('Answered correctly')

    await act(async () => older.resolve({ task_id: 't1', chapters: [quizSet([item], { stale: true })] }))

    expect(screen.getByText(STALE_LABEL)).toBeInTheDocument()
    expect(screen.getByText('Answered correctly')).toBeInTheDocument()
  })

  it('shows the set that replaced the one on screen with nothing typed into it', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    const view = renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'mine')
    stored(quizSet([question('q9')], { id: 'set-9' }))

    view.update({ version: 2 })

    expect(await screen.findByText('Stem of q9')).toBeInTheDocument()
    expect(screen.queryByText('Stem of q1')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox')).toHaveValue('')
  })

  it('moves a whole card to the chapter the server found its set under', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    const view = renderQuiz(undefined, { chapters: ['A#1', 'B#1'] })
    await openStoredSet(user, 1)
    await user.type(screen.getByRole('textbox'), 'mine')
    stored(quizSet([question('q1')], { chapter_index: 1, stale: true }))

    view.update({ version: 2 })

    await waitFor(() => expect(within(panelOf(2)).getByRole('textbox')).toHaveValue('mine'))
    expect(within(panelOf(2)).getByText('Stem of q1')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Chapter 1 quiz' })).not.toBeInTheDocument()
  })
})

describe('when chapter headings change', () => {
  it('keeps a running request with the card that moves to a new chapter key', async () => {
    const user = userEvent.setup()
    const writing = deferred<QuizSet>()
    api.createQuizSet.mockReturnValue(writing.promise)
    const view = renderQuiz(undefined, { chapters: ['note'] })
    await openStoredSet(user)
    await waitFor(() => expect(api.createQuizSet).toHaveBeenCalled())

    view.update({ chapters: ['First#1'] })
    expect(await screen.findByText('Writing questions for this chapter…')).toBeInTheDocument()
    await act(async () => writing.resolve(quizSet([question('q1')])))

    expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
    expect(screen.queryByText('Writing questions for this chapter…')).not.toBeInTheDocument()
  })

  it('keeps an answer in flight with the card a read moves', async () => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    const grading = deferred<unknown>()
    api.answerQuizQuestion.mockReturnValue(grading.promise)
    const view = renderQuiz(undefined, { chapters: ['A#1', 'B#1'] })
    await openStoredSet(user, 1)
    await user.type(screen.getByRole('textbox'), 'mine')
    await user.click(screen.getByRole('button', { name: 'Submit' }))
    stored(quizSet([item], { chapter_index: 1 }))
    view.update({ version: 2 })
    await waitFor(() => expect(within(panelOf(2)).getByText('Grading…')).toBeInTheDocument())

    await act(async () => grading.resolve({ question: answered(item), mastery: null, restated: false }))

    expect(within(panelOf(2)).getByText('Answered correctly')).toBeInTheDocument()
  })

  it('leaves a chapter that was already on the page without the former card', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    const view = renderQuiz(undefined, { chapters: ['A#1', 'B#1'] })
    await openStoredSet(user, 1)

    // A's heading becomes an H3: B is now the first chapter.
    view.update({ chapters: ['B#1'] })
    await waitFor(() => expect(queryPanels()).toHaveLength(0))

    await user.click(outlineTrigger())
    expect(await screen.findByRole('button', { name: 'Chapter 1 quiz: Not done' })).toBeInTheDocument()

    view.update({ chapters: ['A#1', 'B#1'] })
    expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Chapter 2 quiz' })).not.toBeInTheDocument()
  })

  it('keeps the card state and open panel when a chapter is renamed', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    const view = renderQuiz(undefined, { chapters: ['A#1'] })
    await openStoredSet(user, 1)
    await user.type(screen.getByRole('textbox'), 'half')

    view.update({ chapters: ['Renamed#1'] })

    await waitFor(() => expect(within(panelOf(1)).getByRole('textbox')).toHaveValue('half'))
    expect(api.getQuiz).toHaveBeenCalledTimes(1)
  })
})

describe('one quiz panel at a time', () => {
  it('closes the chapter that was open when another chapter quiz opens', async () => {
    const user = userEvent.setup()
    stored(
      quizSet([question('q1')], { chapter_index: 0 }),
      quizSet([question('q2')], { id: 'set-2', chapter_index: 1 }),
    )
    renderQuiz(undefined, { chapters: ['A#1', 'B#1'] })
    await openStoredSet(user, 1)
    expect(panelOf(1)).toBeInTheDocument()

    await openStoredSet(user, 2)

    await waitFor(() => expect(screen.queryByRole('region', { name: 'Chapter 1 quiz' })).not.toBeInTheDocument())
    expect(within(panelOf(2)).getByText('Stem of q2')).toBeInTheDocument()
  })
})

describe('closing and reopening a panel', () => {
  it('leaves the chapter end empty, returns focus to the body and keeps typed answers', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    const { focusNote } = renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'draft answer')

    await user.click(within(panelOf()).getByRole('button', { name: 'Collapse quiz' }))

    expect(queryPanels()).toHaveLength(0)
    expect(focusNote).toHaveBeenCalledTimes(1)
    expect(document.querySelector('note-chapter-end')?.childNodes).toHaveLength(0)

    await openStoredSet(user)
    expect(within(panelOf()).getByRole('textbox')).toHaveValue('draft answer')
  })

  it('closes from the completed panel footer and reopens with the results', async () => {
    const user = userEvent.setup()
    stored(
      quizSet([
        answered(question('q1'), { user_answer: 'kept answer' }),
        answered(question('q2')),
        answered(question('q3')),
      ]),
    )
    const { focusNote } = renderQuiz()
    await openStoredSet(user)
    expect(within(panelOf()).getByText('Score 3/3')).toBeInTheDocument()

    await user.click(within(panelOf()).getByRole('button', { name: 'Collapse' }))

    expect(queryPanels()).toHaveLength(0)
    expect(focusNote).toHaveBeenCalledTimes(1)
    expect(document.querySelector('note-chapter-end')?.childNodes).toHaveLength(0)

    await openStoredSet(user)
    expect(within(panelOf()).getByText('kept answer')).toBeInTheDocument()
  })
})

describe('keyboard path into the quiz', () => {
  it('reaches the outline and quiz status with Tab, opens with Enter and focuses the panel', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    renderQuiz()

    await user.tab()
    expect(outlineTrigger()).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: /One/ })).toHaveFocus()
    await user.tab()
    const status = screen.getByRole('button', { name: 'Chapter 1 quiz: Not done' })
    expect(status).toHaveFocus()

    await user.keyboard('{Enter}')

    expect(panelOf()).toHaveFocus()
    expect(outlineTrigger()).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('pointer gestures over a card', () => {
  async function surface() {
    const user = userEvent.setup()
    const onMouseUp = vi.fn()
    renderQuiz(undefined, { onMouseUp })
    await openStoredSet(user)
    onMouseUp.mockClear()
    return { user, onMouseUp, text: screen.getByText('Chapter text'), card: screen.getByText('Quick Check') }
  }

  it('keeps a click inside the card from the note surface', async () => {
    const { user, onMouseUp, card } = await surface()

    await user.click(card)

    expect(onMouseUp).not.toHaveBeenCalled()
  })

  it('lets a drag from the note text end on the card', async () => {
    const { user, onMouseUp, text, card } = await surface()

    await user.pointer([{ keys: '[MouseLeft>]', target: text }, { target: card }, { keys: '[/MouseLeft]' }])

    expect(onMouseUp).toHaveBeenCalledTimes(1)
  })

  it('forgets a press that began in the card and ended outside it', async () => {
    const { user, onMouseUp, text, card } = await surface()
    await user.pointer([{ keys: '[MouseLeft>]', target: card }, { target: text }, { keys: '[/MouseLeft]' }])
    onMouseUp.mockClear()

    await user.pointer([{ keys: '[MouseLeft>]', target: text }, { target: card }, { keys: '[/MouseLeft]' }])

    expect(onMouseUp).toHaveBeenCalledTimes(1)
  })
})

describe('a retry that fails again', () => {
  it('moves focus to the new Retry button', async () => {
    const user = userEvent.setup()
    stored(quizSet([question('q1')]))
    api.answerQuizQuestion.mockRejectedValue(new ApiError('slow', 504, 'Gateway Timeout'))
    renderQuiz()
    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'mine')
    await user.click(screen.getByRole('button', { name: 'Submit' }))
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(api.answerQuizQuestion).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus())
  })
})

describe('language inside a Japanese note', () => {
  it('tags the card as interface text and the question as its own language', async () => {
    const user = userEvent.setup()
    const stem = '主記憶の役割は何ですか'
    stored(quizSet([question('q1', { stem, question_type: 'numeric', unit: '回' })]))
    renderQuiz(undefined, { lang: 'ja' })
    await openStoredSet(user)

    const nearest = (element: Element) => element.closest('[lang]')?.getAttribute('lang')
    const panel = panelOf()
    expect(nearest(within(panel).getByText('Quick Check'))).toBe('en')
    expect(nearest(within(panel).getByRole('button', { name: 'Submit' }))).toBe('en')
    expect(nearest(await within(panel).findByText(stem))).toBe('ja')
    expect(nearest(within(panel).getByText('回'))).toBe('ja')
    expect(nearest(within(panel).getByRole('textbox'))).toBe('ja')
  })
})

describe('external Agent failures', () => {
  const daemonOffline =
    "The Skiplec daemon is not running at http://host.docker.internal:8788 (ConnectError: [Errno 111] Connection refused). Start it on the host with 'npm run -s skiplec -- daemon start'."
  const quotaExhausted = "Agent Provider 'Claude Code' exhausted its quota: usage limit reached."
  const agentCases = [
    [
      'daemon offline',
      503,
      'provider_unavailable',
      daemonOffline,
      'Skiplec daemon 未在 http://host.docker.internal:8788 运行',
      '请在宿主机运行 npm run -s skiplec -- daemon start 启动它',
    ],
    [
      'quota exhausted',
      429,
      'provider_quota_exhausted',
      quotaExhausted,
      'Agent Provider“Claude Code”额度已用完',
      '请等待额度重置，或选择其他模型',
    ],
  ] as const

  const gatewayFailure = (status: number, code: string, message: string) =>
    toApiError(
      new Response(JSON.stringify({ error: { code, message }, detail: message }), {
        status,
        statusText: 'Error',
        headers: { 'Content-Type': 'application/json' },
      }),
    )

  it.each(agentCases)(
    'shows the %s reason and next step when generating questions',
    async (_name, status, code, message, reason, step) => {
      setTestLanguage('zh')
      const user = userEvent.setup()
      api.createQuizSet.mockRejectedValueOnce(await gatewayFailure(status, code, message))
      api.createQuizSet.mockResolvedValueOnce(quizSet([question('q1')]))
      renderQuiz()

      await openQuiz(user)
      const alert = await screen.findByRole('alert')

      expect(alert).toHaveTextContent(reason)
      expect(alert).toHaveTextContent(step)
      expect(alert).not.toHaveTextContent('请求失败，请检查网络后重试')
      await user.click(within(alert).getByRole('button', { name: '重试' }))
      expect(await screen.findByText('Stem of q1')).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    },
  )

  it.each(agentCases)(
    'shows the %s reason and next step when grading an answer and keeps the input',
    async (_name, status, code, message, reason, step) => {
      setTestLanguage('zh')
      const user = userEvent.setup()
      const item = question('q1')
      stored(quizSet([item]))
      api.answerQuizQuestion.mockRejectedValueOnce(await gatewayFailure(status, code, message))
      api.answerQuizQuestion.mockResolvedValueOnce({ question: answered(item), mastery: null, restated: false })
      renderQuiz()

      await openQuiz(user)
      await user.type(screen.getByRole('textbox'), '我的答案')
      await user.click(screen.getByRole('button', { name: '提交' }))
      const alert = await screen.findByRole('alert')

      expect(alert).toHaveTextContent(reason)
      expect(alert).toHaveTextContent(step)
      expect(screen.getByRole('textbox')).toHaveValue('我的答案')
      await user.click(within(alert).getByRole('button', { name: '重试' }))
      expect(await screen.findByText('回答正确')).toBeInTheDocument()
    },
  )

  it('keeps the generic wording for a network failure while generating', async () => {
    const user = userEvent.setup()
    api.createQuizSet.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    renderQuiz()

    await openQuiz(user)

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The request failed. Check the connection and try again.',
    )
  })

  it.each([
    [
      'an ordinary 503',
      () => new ApiError('upstream busy', 503, 'Service Unavailable'),
      'The service is temporarily unavailable. Try again.',
    ],
    [
      'a network failure',
      () => new TypeError('Failed to fetch'),
      'The request failed. Check the connection and try again.',
    ],
  ])('keeps the generic wording after %s while grading', async (_name, failure, message) => {
    const user = userEvent.setup()
    const item = question('q1')
    stored(quizSet([item]))
    api.answerQuizQuestion.mockRejectedValueOnce(failure())
    renderQuiz()

    await openStoredSet(user)
    await user.type(screen.getByRole('textbox'), 'mine')
    await user.click(screen.getByRole('button', { name: 'Submit' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(message)
    expect(screen.getByRole('textbox')).toHaveValue('mine')
  })
})
