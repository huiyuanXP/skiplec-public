import { getSchema } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { createReadingProgressStore } from '../../pages/HtmlNotes/readingProgressStore'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type NoteProgress, type QuizQuestion, type QuizSet } from '@/services/api'
import { createQuickCheckStore, EMPTY_QUESTION, type ChapterPosition } from './quickCheckStore'

const { api, refreshKnowledge } = vi.hoisted(() => ({
  api: {
    getQuiz: vi.fn(),
    createQuizSet: vi.fn(),
    answerQuizQuestion: vi.fn(),
    revealQuizQuestion: vi.fn(),
    getNoteProgress: vi.fn(),
  },
  refreshKnowledge: vi.fn(),
}))
vi.mock('@/services/api', async () => {
  const client = await vi.importActual<typeof import('@/services/api/client')>('@/services/api/client')
  return { API_BASE_URL: '/api', ApiError: client.ApiError, apiService: api }
})
vi.mock('../../hooks/useNoteSuggestions', () => ({ refreshKnowledge }))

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

const stored = (...sets: QuizSet[]) => api.getQuiz.mockResolvedValue({ task_id: 't1', chapters: sets })

function twoQuestions() {
  return [
    question('q1'),
    question('q2', {
      question_type: 'choice',
      options: [
        { label: 'A', text: 'first' },
        { label: 'B', text: 'second' },
      ],
    }),
  ]
}

async function loadStore(chapters: ChapterPosition[], ...sets: QuizSet[]) {
  stored(...sets)
  const store = createQuickCheckStore('t1')
  store.place(chapters)
  store.start()
  await vi.waitFor(() => expect(store.getState().load).toBe('ready'))
  return store
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.resetAllMocks()
  stored()
  api.getNoteProgress.mockResolvedValue(progress)
})

describe('completion for the measured body', () => {
  const schema = getSchema([StarterKit])
  const view = (...titles: string[]) => ({
    titles,
    position: 0,
    furthest: 0,
    chapters: [],
    doc: schema.node('doc', null, titles.map((title) => schema.node('heading', { level: 2 }, schema.text(title)))),
  })
  const old = { opened: true, note_digest: 'old', chapters: [{ index: 0, completion: 1 }, { index: 1, completion: 0 }] }
  const current = { opened: true, note_digest: 'current', chapters: [{ index: 0, completion: 0 }, { index: 1, completion: 1 }] }

  it('waits for a confirmed body instead of sending the baseline projected onto a draft', async () => {
    const source = createReadingProgressStore()
    source.reset('t1')
    source.measure('t1', view('Energy'), 'old')
    source.replace('t1', [0.5], 'old')
    source.measure('t1', view('Heat'), null)
    const store = createQuickCheckStore('t1')
    store.place([{ key: 'Heat', index: 0 }])
    store.start(source)
    await store.generate('Heat', async () => true)
    expect(api.createQuizSet).not.toHaveBeenCalled()
    expect(store.getState().cards.Heat.failure?.reason).toBe('unverified')
    store.stop()
  })

  it('hides completion when the digest matches but the measured count differs', async () => {
    const source = createReadingProgressStore()
    source.reset('t1')
    source.measure('t1', view('Extra', 'Lunar', 'Solar'), 'old')
    const store = createQuickCheckStore('t1')
    api.getNoteProgress.mockResolvedValue(old)
    store.start(source)
    await vi.waitFor(() => expect(store.getState().progress).toEqual(old))
    expect(store.progressAt(0)).toBeUndefined()
    source.measure('t1', view('Lunar', 'Solar'), 'old')
    expect(store.progressAt(0)?.completion).toBe(1)
    store.stop()
  })

  it('maps completion through unsaved edits and hides it after a save until the digest matches', async () => {
    const source = createReadingProgressStore()
    source.reset('t1')
    source.measure('t1', view('Lunar', 'Solar'), 'old')
    source.replace('t1', [0.95, 0], 'old')
    const store = createQuickCheckStore('t1')
    api.getNoteProgress.mockResolvedValueOnce(old).mockResolvedValue({
      ...current, chapters: [...current.chapters, { index: 2, completion: 0 }],
    })
    store.start(source)
    await vi.waitFor(() => expect(store.progressAt(0)?.completion).toBe(1))

    source.measure('t1', view('Preface', 'Lunar', 'Solar'), null)
    expect(store.progressAt(0)).toBeUndefined()
    expect(store.progressAt(1)?.completion).toBe(1)
    source.measure('t1', view('Preface', 'Solar', 'Lunar'), null)
    expect(store.progressAt(1)?.completion).toBe(0)
    expect(store.progressAt(2)?.completion).toBe(1)
    source.measure('t1', view('Preface', 'Lunar', 'Solar'), 'current')
    expect(store.progressAt(0)).toBeUndefined()
    expect(store.progressAt(1)).toBeUndefined()
    expect(store.progressAt(2)).toBeUndefined()

    source.reported('t1', 'current')
    source.reported('t1', 'current')
    await vi.waitFor(() => expect(store.progressAt(1)?.completion).toBe(1))
    expect(store.progressAt(0)?.completion).toBe(0)
    source.reported('t1', 'current')
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
    store.stop()
  })

  it('hides completion after two edits exchange the bodies until the new placement is confirmed', async () => {
    const body = (first: string, second: string) => ({
      ...view('A', 'B'),
      doc: schema.node('doc', null, [
        schema.node('heading', { level: 2 }, schema.text('A')),
        schema.node('paragraph', null, schema.text(first)),
        schema.node('heading', { level: 2 }, schema.text('B')),
        schema.node('paragraph', null, schema.text(second)),
      ]),
    })
    const source = createReadingProgressStore()
    source.reset('t1')
    source.measure('t1', body('Alpha', 'Beta'), 'old')
    source.replace('t1', [0.95, 0], 'old')
    const store = createQuickCheckStore('t1')
    api.getNoteProgress.mockResolvedValueOnce(old).mockResolvedValue(current)
    store.start(source)
    await vi.waitFor(() => expect(store.progressAt(0)?.completion).toBe(1))

    source.measure('t1', body('Beta', 'Beta'))
    expect(store.progressAt(0)?.completion).toBe(1)
    const swapped = body('Beta', 'Alpha')
    source.measure('t1', swapped)
    expect(store.progressAt(0)).toBeUndefined()
    expect(store.progressAt(1)).toBeUndefined()
    source.measure('t1', swapped, 'current')
    expect(store.progressAt(0)).toBeUndefined()
    expect(store.progressAt(1)).toBeUndefined()

    source.replace('t1', [0, 0.95], 'current')
    source.reported('t1', 'current')
    await vi.waitFor(() => expect(store.progressAt(1)?.completion).toBe(1))
    expect(store.progressAt(0)?.completion).toBe(0)
    store.stop()
  })

  it('coalesces reports and stops after one refresh when progress remains stale', async () => {
    const source = createReadingProgressStore()
    source.reset('t1')
    source.measure('t1', view('Preface', 'Lunar'), 'current')
    const store = createQuickCheckStore('t1')
    const get = deferred<typeof old>()
    api.getNoteProgress.mockResolvedValueOnce(old).mockReturnValue(get.promise)
    store.start(source)
    await vi.waitFor(() => expect(store.getState().progress?.note_digest).toBe('old'))
    source.reported('t1', 'current')
    source.reported('t1', 'current')
    get.resolve(old)
    await get.promise
    expect(store.progressAt(0)).toBeUndefined()
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
    store.stop()
  })

  it.each(['before', 'during'])('refreshes stale progress received %s the first reading response', async (timing) => {
    const source = createReadingProgressStore()
    source.reset('t1')
    source.measure('t1', view('Preface', 'Lunar'), 'current')
    const store = createQuickCheckStore('t1')
    const get = deferred<typeof old>()
    api.getNoteProgress.mockReturnValueOnce(get.promise).mockResolvedValue(current)
    store.start(source)
    await vi.waitFor(() => expect(api.getNoteProgress).toHaveBeenCalledTimes(1))
    if (timing === 'during') source.reported('t1', 'current')
    get.resolve(old)
    await get.promise
    expect(store.progressAt(0)).toBeUndefined()
    if (timing === 'before') source.reported('t1', 'current')
    await vi.waitFor(() => expect(store.progressAt(1)?.completion).toBe(1))
    expect(api.getNoteProgress).toHaveBeenCalledTimes(2)
    store.stop()
  })
})

describe('opening a note', () => {
  it('reads the progress after the sets so the chapters match the relinked progress', async () => {
    const quiz = deferred<{ task_id: string; chapters: QuizSet[] }>()
    api.getQuiz.mockReturnValue(quiz.promise)
    const store = createQuickCheckStore('t1')
    store.place([{ key: 'One#1', index: 0 }])
    store.start()

    expect(api.getQuiz).toHaveBeenCalledTimes(1)
    expect(api.getNoteProgress).not.toHaveBeenCalled()

    quiz.resolve({ task_id: 't1', chapters: [quizSet([question('q1')])] })
    await vi.waitFor(() => expect(api.getNoteProgress).toHaveBeenCalledTimes(1))

    expect(store.getState().load).toBe('ready')
    expect(store.getState().cards['One#1']?.set?.id).toBe('set-1')
  })

  it('skips the progress read when the store stops before the sets arrive', async () => {
    const quiz = deferred<{ task_id: string; chapters: QuizSet[] }>()
    api.getQuiz.mockReturnValue(quiz.promise)
    const store = createQuickCheckStore('t1')
    store.place([{ key: 'One#1', index: 0 }])
    store.start()
    store.stop()

    quiz.resolve({ task_id: 't1', chapters: [quizSet([question('q1')])] })
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((done) => setTimeout(done, 0))

    expect(api.getNoteProgress).not.toHaveBeenCalled()
  })
})

describe('a set that returns after being absent from a read', () => {
  it('keeps typed answers when a title and body save returns the same set under a new key', async () => {
    const items = twoQuestions()
    const store = await loadStore([{ key: 'One#1', index: 0 }], quizSet(items))
    store.setText('One#1', 'q1', 'half')
    store.toggleChoice('One#1', 'q2', 'A', false)
    store.place([{ key: 'Two#1', index: 0 }])
    stored(quizSet(items, { stale: true }))
    store.noteSaved()

    await vi.waitFor(() => expect(store.getState().cards['Two#1']?.set?.stale).toBe(true))

    const card = store.getState().cards['Two#1']
    expect(card.set?.id).toBe('set-1')
    expect(card.questions.q1).toEqual({ ...EMPTY_QUESTION, text: 'half' })
    expect(card.questions.q2).toEqual({ ...EMPTY_QUESTION, choices: ['A'] })
    expect(store.getState().cards['One#1']).toBeUndefined()
  })

  it('keeps typed answers when the read decides stale before the new key is placed', async () => {
    const items = twoQuestions()
    const store = await loadStore([{ key: 'One#1', index: 0 }], quizSet(items))
    store.setText('One#1', 'q1', 'half')
    store.toggleChoice('One#1', 'q2', 'A', false)
    stored(quizSet(items, { stale: true }))
    store.noteSaved()

    await vi.waitFor(() => expect(store.getState().cards['One#1']?.set?.stale).toBe(true))
    store.place([{ key: 'Two#1', index: 0 }])

    const card = store.getState().cards['Two#1']
    expect(card.set?.id).toBe('set-1')
    expect(card.set?.stale).toBe(true)
    expect(card.questions.q1).toEqual({ ...EMPTY_QUESTION, text: 'half' })
    expect(card.questions.q2).toEqual({ ...EMPTY_QUESTION, choices: ['A'] })
    expect(store.getState().cards['One#1']).toBeUndefined()
  })

  it('restores typed inputs when the set comes back under a new key after one absent read', async () => {
    const items = twoQuestions()
    const store = await loadStore([{ key: 'One#1', index: 0 }], quizSet(items))
    store.setText('One#1', 'q1', 'half')
    store.toggleChoice('One#1', 'q2', 'B', false)
    stored()
    store.noteSaved()

    await vi.waitFor(() => expect(store.getState().cards['One#1']?.set).toBeNull())
    expect(store.getState().cards['One#1'].questions).toEqual({})

    store.place([{ key: 'Two#1', index: 0 }])
    stored(quizSet(items))
    store.noteSaved()

    await vi.waitFor(() => expect(store.getState().cards['Two#1']?.set?.id).toBe('set-1'))
    const card = store.getState().cards['Two#1']
    expect(card.questions.q1).toEqual({ ...EMPTY_QUESTION, text: 'half' })
    expect(card.questions.q2).toEqual({ ...EMPTY_QUESTION, choices: ['B'] })
  })

  it('leaves a set with another id empty after the previous set was absent', async () => {
    const items = twoQuestions()
    const store = await loadStore([{ key: 'One#1', index: 0 }], quizSet(items))
    store.setText('One#1', 'q1', 'half')
    store.toggleChoice('One#1', 'q2', 'A', false)
    stored()
    store.noteSaved()

    await vi.waitFor(() => expect(store.getState().cards['One#1']?.set).toBeNull())

    stored(quizSet([question('q9')], { id: 'set-2' }))
    store.noteSaved()

    await vi.waitFor(() => expect(store.getState().cards['One#1']?.set?.id).toBe('set-2'))
    expect(store.getState().cards['One#1'].questions).toEqual({})
  })

  it('restores typed inputs when the chapter is placed after the returning set was read', async () => {
    const items = twoQuestions()
    const store = await loadStore([{ key: 'One#1', index: 0 }], quizSet(items))
    store.setText('One#1', 'q1', 'half')
    store.toggleChoice('One#1', 'q2', 'B', false)
    store.place([])
    stored()
    const beforeAbsent = store.getState()
    store.noteSaved()
    await vi.waitFor(() => expect(store.getState()).not.toBe(beforeAbsent))
    await vi.waitFor(() => expect(store.getState().cards['One#1']?.set).toBeNull())

    stored(quizSet(items))
    const beforeReturn = store.getState()
    store.noteSaved()
    await vi.waitFor(() => expect(store.getState()).not.toBe(beforeReturn))

    store.place([{ key: 'Three#1', index: 0 }])

    const card = store.getState().cards['Three#1']
    expect(card.set?.id).toBe('set-1')
    expect(card.questions.q1).toEqual({ ...EMPTY_QUESTION, text: 'half' })
    expect(card.questions.q2).toEqual({ ...EMPTY_QUESTION, choices: ['B'] })
  })

  it('restores typed inputs after another card had moved onto the chapter', async () => {
    const one = quizSet([question('q1')])
    const two = quizSet([question('q9')], { id: 'set-2', chapter_index: 1 })
    const both = [{ key: 'One#1', index: 0 }, { key: 'Two#1', index: 1 }]
    const store = await loadStore(both, one, two)
    store.setText('One#1', 'q1', 'half')

    // One is deleted and Two takes its heading.
    store.place([{ key: 'One#1', index: 0 }])
    stored({ ...two, chapter_index: 0 })
    store.noteSaved()
    await vi.waitFor(() => expect(store.getState().cards['One#1']?.set?.id).toBe('set-2'))
    expect(store.getState().cards['One#1'].questions).toEqual({})

    store.place(both)
    stored(one, two)
    store.noteSaved()
    await vi.waitFor(() => expect(store.getState().cards['One#1']?.set?.id).toBe('set-1'))
    expect(store.getState().cards['One#1'].questions.q1).toEqual({ ...EMPTY_QUESTION, text: 'half' })
    expect(store.getState().cards['Two#1']?.set?.id).toBe('set-2')
  })
})

it('keeps a quiz collapsed when its questions arrive', async () => {
  const pending = deferred<QuizSet>()
  api.createQuizSet.mockReturnValueOnce(pending.promise)
  const source = createReadingProgressStore()
  source.reset('t1')
  source.measure('t1', { position: 0, furthest: 0, titles: ['One'], chapters: [] }, 'saved')
  const store = createQuickCheckStore('t1')
  store.place([{ key: 'One#1', index: 0 }])
  store.start(source)
  await vi.waitFor(() => expect(store.getState().load).toBe('ready'))
  const generating = store.generate('One#1', async () => true)
  await vi.waitFor(() => expect(api.createQuizSet).toHaveBeenCalled())
  store.setOpen('One#1', false)
  pending.resolve(quizSet([question('q')]))
  await generating
  expect(store.getState().cards['One#1']).toMatchObject({ open: false, working: null, set: { id: 'set-1' } })
  store.stop()
})

describe('refreshing knowledge highlights after an answer', () => {
  const oneQuestion = () => quizSet([question('q1')])

  it('refreshes open notes after an answer is recorded', async () => {
    const store = await loadStore([{ key: 'One#1', index: 0 }], oneQuestion())
    api.answerQuizQuestion.mockResolvedValue({
      question: question('q1', { status: 'answered' }),
      mastery: null,
      restated: false,
    })
    store.setText('One#1', 'q1', 'answer')

    await store.answer('One#1', 'q1')

    expect(refreshKnowledge).toHaveBeenCalledTimes(1)
  })

  it('leaves highlights alone when a question is revealed', async () => {
    const store = await loadStore([{ key: 'One#1', index: 0 }], oneQuestion())
    api.revealQuizQuestion.mockResolvedValue({ question: question('q1', { status: 'revealed' }) })

    await store.reveal('One#1', 'q1')

    expect(refreshKnowledge).not.toHaveBeenCalled()
  })

  it('leaves highlights alone when the answer request fails', async () => {
    const store = await loadStore([{ key: 'One#1', index: 0 }], oneQuestion())
    api.answerQuizQuestion.mockRejectedValue(new ApiError('offline', 500, 'Server Error'))
    store.setText('One#1', 'q1', 'answer')

    await store.answer('One#1', 'q1')

    expect(refreshKnowledge).not.toHaveBeenCalled()
  })

  it('refreshes open notes after rereading a question answered elsewhere', async () => {
    const store = await loadStore([{ key: 'One#1', index: 0 }], oneQuestion())
    api.answerQuizQuestion.mockRejectedValue(new ApiError('settled', 409, 'Conflict'))
    stored(quizSet([question('q1', { status: 'answered' })]))
    store.setText('One#1', 'q1', 'answer')

    await store.answer('One#1', 'q1')

    expect(refreshKnowledge).toHaveBeenCalledTimes(1)
    expect(store.getState().cards['One#1'].questions.q1.failure?.reason).toBe('settled')
  })
})
