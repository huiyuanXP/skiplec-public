import type { ReadingProgressStore, SavedChapters } from '../../pages/HtmlNotes/readingProgressStore'
import { apiService, ApiError } from '@/services/api'
import type { NoteProgress, QuizAnswerResult, QuizQuestion, QuizSet } from '@/services/api'
import { refreshKnowledge } from '../../hooks/useNoteSuggestions'
import { agentProviderFailure } from '../../lib/providerErrors'

export type ReloadNote = (signal: AbortSignal) => Promise<boolean>

/** Why the last request of a card or a question ended without a result. */
export type QuickCheckFailure =
  | 'save'
  | 'unverified'
  | 'changed'
  | 'reload'
  | 'ungrounded'
  | 'malformed'
  | 'unjudged'
  | 'balance'
  | 'timeout'
  | 'settled'
  | 'missing'
  | 'unavailable'
  | 'replaced'
  | 'failed'

/** A failed card or question request with the external Agent message when it came from an Agent Provider. */
export interface QuickCheckFailureInfo {
  reason: QuickCheckFailure
  /** Backend message of a failed external Agent Provider call, shown with its next step. */
  agent?: string
}

export interface QuestionFailure extends QuickCheckFailureInfo {
  action: 'answer' | 'reveal'
}

export interface QuestionState {
  text: string
  choices: string[]
  pending: 'answer' | 'reveal' | null
  failure: QuestionFailure | null
  /** Submitted without an answer. */
  blank: boolean
  mastery: QuizAnswerResult['mastery']
  restated: boolean
}

export interface CardState {
  set: QuizSet | null
  open: boolean
  exampleOpen: boolean
  working: 'saving' | 'writing' | null
  failure: QuickCheckFailureInfo | null
  /** True once the reader did something here, so completion changes are announced. */
  acted: boolean
  questions: Record<string, QuestionState>
}

export interface QuickCheckState {
  load: 'loading' | 'ready' | 'failed'
  /** By chapter key, which holds while the note is edited around the chapter. */
  cards: Record<string, CardState>
  /** The chapter ends on the page, by chapter index. */
  chapters: ChapterPosition[]
  /** A request to bring one chapter's open panel into view and focus it. */
  focus: { key: string; nonce: number } | null
  progress: Pick<NoteProgress, 'note_digest' | 'chapters' | 'opened'> | null
  saved: SavedChapters | null
}

export interface ChapterPosition {
  key: string
  index: number
}

export const EMPTY_QUESTION: QuestionState = {
  text: '',
  choices: [],
  pending: null,
  failure: null,
  blank: false,
  mastery: null,
  restated: false,
}

export const EMPTY_CARD: CardState = {
  set: null,
  open: false,
  exampleOpen: true,
  working: null,
  failure: null,
  acted: false,
  questions: {},
}

/** A first visit is recorded by the reading tracker moments after the note opens. */
export const FIRST_VISIT_PROGRESS_DELAY_MS = 1500

const CODE_FAILURES: Record<string, QuickCheckFailure> = {
  quiz_ungrounded: 'ungrounded',
  quiz_malformed: 'malformed',
  judgement_unusable: 'unjudged',
}

const STATUS_FAILURES: Record<number, QuickCheckFailure> = {
  402: 'balance',
  404: 'missing',
  409: 'settled',
  502: 'unavailable',
  503: 'unavailable',
  504: 'timeout',
}

export function quickCheckFailure(error: unknown): QuickCheckFailureInfo {
  const agent = agentProviderFailure(error)
  if (agent) return { reason: 'failed', agent }
  if (!(error instanceof ApiError)) return { reason: 'failed' }
  const code = (error.detail as { code?: unknown } | undefined)?.code
  const reason = (typeof code === 'string' && CODE_FAILURES[code]) || STATUS_FAILURES[error.statusCode] || 'failed'
  return { reason }
}

/** A request in flight for one card; `key` follows the card when it moves to another chapter. */
interface CardRequest {
  key: string
}

/** A question closed on screen stays closed: a read can be older than the answer's reply. */
function keepClosed(read: QuizSet, shown: QuizSet): QuizSet {
  const closed = new Map(shown.questions.filter((item) => item.status !== 'open').map((item) => [item.id, item]))
  return { ...read, questions: read.questions.map((item) => (item.status === 'open' && closed.get(item.id)) || item) }
}

/** The Quick Check of one open note: its stored sets, what the reader typed and what is in flight. */
export function createQuickCheckStore(taskId: string, reloadNote?: ReloadNote) {
  let state: QuickCheckState = { load: 'loading', cards: {}, chapters: [], focus: null, progress: null, saved: null }
  let controller = new AbortController()
  let chapters: ChapterPosition[] = []
  /** Stored sets whose chapter is not on the page yet, by chapter index. */
  let unplaced = new Map<number, QuizSet>()
  const requests = new Set<CardRequest>()
  let quizRequest = 0
  let reading = false
  let progressRequest = 0
  let loadingProgress = false
  let pendingDigest: string | undefined
  let unsubscribe: (() => void) | undefined
  let measurements: ReadingProgressStore | undefined
  let progressTimer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()

  const publish = (next: Partial<QuickCheckState>) => {
    state = { ...state, ...next }
    listeners.forEach((listener) => listener())
  }
  const card = (key: string) => state.cards[key] ?? EMPTY_CARD
  const question = (key: string, questionId: string) => card(key).questions[questionId] ?? EMPTY_QUESTION
  const patchCard = (key: string, patch: Partial<CardState>) =>
    publish({ cards: { ...state.cards, [key]: { ...card(key), ...patch } } })
  /** Opens one chapter's panel and closes the others, so only one quiz is open at a time. */
  const openOnly = (key: string, patch: Partial<CardState>) => {
    const cards: Record<string, CardState> = {}
    for (const [chapter, entry] of Object.entries(state.cards)) {
      cards[chapter] = chapter === key ? { ...entry, ...patch } : entry.open ? { ...entry, open: false } : entry
    }
    cards[key] = { ...(state.cards[key] ?? EMPTY_CARD), ...patch }
    publish({ cards })
  }
  const patchQuestion = (key: string, questionId: string, patch: Partial<QuestionState>) =>
    patchCard(key, { questions: { ...card(key).questions, [questionId]: { ...question(key, questionId), ...patch } } })
  const putQuestion = (key: string, next: QuizQuestion) => {
    const set = card(key).set
    if (!set) return
    patchCard(key, { set: { ...set, questions: set.questions.map((item) => (item.id === next.id ? next : item)) } })
  }

  /** Typed inputs of sets absent from the last read, by set id and question id. */
  const typedInputs = new Map<string, Record<string, { text: string; choices: string[] }>>()
  const rememberInputs = (setId: string, questions: Record<string, QuestionState>) => {
    const kept: Record<string, { text: string; choices: string[] }> = {}
    for (const [id, entry] of Object.entries(questions)) {
      if (entry.text !== '' || entry.choices.length > 0) kept[id] = { text: entry.text, choices: [...entry.choices] }
    }
    if (Object.keys(kept).length) typedInputs.set(setId, kept)
    else typedInputs.delete(setId)
  }
  const restoreInputs = (setId: string): Record<string, QuestionState> => {
    const kept = typedInputs.get(setId)
    if (!kept) return {}
    typedInputs.delete(setId)
    return Object.fromEntries(
      Object.entries(kept).map(([id, entry]) => [id, { ...EMPTY_QUESTION, text: entry.text, choices: [...entry.choices] }]),
    )
  }

  /** Runs a request of one card, which finds its card wherever that has moved. */
  const forCard = async (key: string, work: (at: CardRequest) => Promise<void>) => {
    const at = { key }
    requests.add(at)
    try {
      await work(at)
    } finally {
      requests.delete(at)
    }
  }

  /** Re-keys cards and their requests, all at once so that two cards can trade places. */
  const moveCards = (moves: ReadonlyMap<string, string>) => {
    const cards = Object.fromEntries(Object.entries(state.cards).filter(([key]) => !moves.has(key)))
    moves.forEach((to, from) => (cards[to] = state.cards[from]))
    requests.forEach((at) => (at.key = moves.get(at.key) ?? at.key))
    return cards
  }

  const place = (next: ChapterPosition[]) => {
    const previous = chapters
    chapters = next
    const known = new Set(previous.map((chapter) => chapter.key))
    const present = new Set(next.map((chapter) => chapter.key))
    for (const { key, index } of next) {
      if (state.cards[key]) continue
      // A heading that was added or retyped takes over the card at its position. A chapter that
      // was already on the page leaves other cards where their own heading can come back to them.
      const former = known.has(key)
        ? undefined
        : previous.find((chapter) => chapter.index === index && !present.has(chapter.key) && state.cards[chapter.key])
      const set = unplaced.get(index)
      if (former) {
        publish({ cards: moveCards(new Map([[former.key, key]])) })
      } else if (set) {
        unplaced.delete(index)
        patchCard(key, { set, questions: restoreInputs(set.id) })
      }
    }
    const listed =
      state.chapters.length === next.length &&
      next.every(
        (chapter, index) => state.chapters[index].key === chapter.key && state.chapters[index].index === chapter.index,
      )
    if (!listed) publish({ chapters: next })
  }

  /** Takes over the server's current sets, each on the chapter the server numbered it to. */
  const adopt = (sets: QuizSet[]) => {
    // The reload notice belongs to the chapter even when a different set arrives with the new body.
    const notice = (shown: CardState) => (shown.failure?.reason === 'changed' ? shown.failure : null)
    const keys = new Map(chapters.map((chapter) => [chapter.index, chapter.key]))
    const moves = new Map<string, string>()
    for (const set of sets) {
      const from = Object.keys(state.cards).find((key) => state.cards[key].set?.id === set.id)
      const to = keys.get(set.chapter_index)
      // A card waiting for its own questions stays on its chapter.
      if (from !== undefined && to !== undefined && from !== to && !card(to).working) moves.set(from, to)
    }
    for (const to of moves.values()) {
      // The card gives way to the one moving in; its own set may come back later.
      const covered = moves.has(to) ? undefined : state.cards[to]
      if (covered?.set) rememberInputs(covered.set.id, covered.questions)
    }
    const cards = moveCards(moves)
    const current = new Map(sets.map((set) => [set.id, set]))
    for (const [key, shown] of Object.entries(cards)) {
      if (!shown.set) continue
      const set = current.get(shown.set.id)
      if (set) {
        cards[key] = { ...shown, set: keepClosed(set, shown.set) }
      } else {
        rememberInputs(shown.set.id, shown.questions)
        cards[key] = { ...shown, set: null, failure: notice(shown), questions: {} }
      }
    }
    const held = new Set(Object.values(cards).map((entry) => entry.set?.id))
    unplaced = new Map()
    for (const set of sets) {
      if (held.has(set.id)) continue
      const key = keys.get(set.chapter_index)
      if (key === undefined) unplaced.set(set.chapter_index, set)
      else {
        const shown = cards[key] ?? EMPTY_CARD
        cards[key] = { ...shown, set, exampleOpen: true, failure: notice(shown), questions: restoreInputs(set.id) }
      }
    }
    publish({ load: 'ready', cards })
  }

  /** Reads the note's sets; only the latest read is taken over. */
  const read = async () => {
    const { signal } = controller
    const request = ++quizRequest
    reading = true
    try {
      const quiz = await apiService.getQuiz(taskId, { signal })
      if (!signal.aborted && request === quizRequest) adopt(quiz.chapters)
    } catch {
      // After the first load, a failed read keeps what is on screen.
      if (!signal.aborted && request === quizRequest && state.load !== 'ready') publish({ load: 'failed' })
    } finally {
      if (request === quizRequest) reading = false
    }
  }

  const load = () => {
    publish({ load: 'loading' })
    return read()
  }

  /** Completion shown beside the cards; the last known figures stay when a read fails. */
  const refreshProgress = async (retryUnopened = true, requestedDigest?: string) => {
    const { signal } = controller
    const request = ++progressRequest
    loadingProgress = true
    pendingDigest = undefined
    clearTimeout(progressTimer)
    try {
      const progress = await apiService.getNoteProgress(taskId)
      if (signal.aborted || request !== progressRequest) return
      publish({ progress })
      if (!progress.opened && retryUnopened) {
        progressTimer = setTimeout(() => void refreshProgress(false), FIRST_VISIT_PROGRESS_DELAY_MS)
      }
    } catch {
      // The cards work without the completion figure.
    } finally {
      if (!signal.aborted && request === progressRequest) {
        loadingProgress = false
        // A report can finish while this GET is still returning the previous chapters.
        if (pendingDigest && pendingDigest !== requestedDigest) refreshAfterReport(pendingDigest)
      }
    }
  }

  const refreshAfterReport = (digest: string) => {
    if (loadingProgress) {
      pendingDigest = digest
      return
    }
    if (state.progress?.opened && state.progress.note_digest === digest && state.saved?.digest === digest) return
    void refreshProgress(false, digest)
  }

  const readWithProgress = () => {
    const { signal } = controller
    clearTimeout(progressTimer)
    progressRequest += 1
    loadingProgress = true
    const loaded = state.load === 'ready' ? read() : load()
    const request = quizRequest
    void loaded.then(() => {
      if (!signal.aborted && request === quizRequest) void refreshProgress()
    })
  }

  /** Reads the chapter's current set again after the server disagreed with the one on screen. */
  const reread = async (at: CardRequest) => {
    const { signal } = controller
    if (!card(at.key).set) return
    const quiz = await apiService.getQuiz(taskId, { signal })
    const shown = card(at.key).set
    if (signal.aborted || !shown) return
    const index = chapters.find((chapter) => chapter.key === at.key)?.index ?? shown.chapter_index
    const same = quiz.chapters.find((set) => set.id === shown.id)
    const current = same ?? quiz.chapters.find((set) => set.chapter_index === index)
    if (same) patchCard(at.key, { set: same, failure: null })
    else if (current) {
      rememberInputs(shown.id, card(at.key).questions)
      patchCard(at.key, { set: current, failure: { reason: 'replaced' }, questions: restoreInputs(current.id) })
    } else {
      rememberInputs(shown.id, card(at.key).questions)
      patchCard(at.key, { set: null, failure: { reason: 'missing' }, questions: {} })
    }
  }

  const settle = (key: string, questionId: string, action: 'answer' | 'reveal', answer: string) =>
    forCard(key, async (at) => {
      const { signal } = controller
      patchCard(at.key, { acted: true })
      patchQuestion(at.key, questionId, { pending: action, failure: null, blank: false })
      try {
        if (action === 'answer') {
          const result = await apiService.answerQuizQuestion(questionId, answer, { signal })
          if (signal.aborted) return
          putQuestion(at.key, result.question)
          patchQuestion(at.key, questionId, { pending: null, mastery: result.mastery, restated: result.restated })
          refreshKnowledge()
        } else {
          const result = await apiService.revealQuizQuestion(questionId, { signal })
          if (signal.aborted) return
          putQuestion(at.key, result.question)
          patchQuestion(at.key, questionId, { pending: null })
        }
        void refreshProgress()
      } catch (error) {
        if (signal.aborted) return
        const failure = quickCheckFailure(error)
        if (failure.reason === 'settled') {
          // Answered or revealed elsewhere: show what the server holds.
          await reread(at).catch(() => undefined)
          if (signal.aborted) return
          refreshKnowledge()
          void refreshProgress()
        }
        patchQuestion(at.key, questionId, { pending: null, failure: { ...failure, action } })
      }
    })

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getState: () => state,
    progressAt(index: number) {
      const { progress, saved } = state
      if (!saved || !progress?.opened || progress.note_digest !== saved.digest || progress.chapters.length !== saved.count) return
      const previous = saved.indices[index]
      return progress.chapters.find((chapter) => chapter.index === previous)
    },
    start(source?: ReadingProgressStore) {
      controller = new AbortController()
      measurements = source
      readWithProgress()
      unsubscribe = source?.subscribeChapters(taskId, (saved, reportedDigest) => {
        if (saved !== state.saved) publish({ saved })
        if (reportedDigest) refreshAfterReport(reportedDigest)
      })
    },
    /** Drops every request still in flight; their replies change nothing. */
    stop() {
      unsubscribe?.()
      controller.abort()
      clearTimeout(progressTimer)
    },
    retryLoad: () => void load(),
    place,
    /** The saved note changed: its sets may now be stale or belong to another chapter number. */
    noteSaved: readWithProgress,
    /** Opens one chapter's panel and closes the others. */
    setOpen(key: string, open: boolean) {
      if (!open) return patchCard(key, { open: false })
      openOnly(key, { open: true })
    },
    /** Asks the open panel of one chapter to scroll into view and take focus. */
    focus(key: string) {
      publish({ focus: { key, nonce: (state.focus?.nonce ?? 0) + 1 } })
    },
    setExampleOpen: (key: string, exampleOpen: boolean) => patchCard(key, { exampleOpen }),
    setText: (key: string, questionId: string, text: string) => patchQuestion(key, questionId, { text, blank: false }),
    toggleChoice(key: string, questionId: string, label: string, multiple: boolean) {
      const { choices, pending } = question(key, questionId)
      // The answer on its way is the one on screen.
      if (pending) return
      const next = !multiple
        ? [label]
        : choices.includes(label)
          ? choices.filter((choice) => choice !== label)
          : [...choices, label]
      patchQuestion(key, questionId, { choices: next, blank: false })
    },

    /** Writes a chapter's first set, or one replacing the set on screen, from the saved note. */
    async generate(key: string, save: () => Promise<boolean>) {
      if (card(key).working) return
      await forCard(key, async (at) => {
        const { signal } = controller
        openOnly(at.key, { working: 'saving', failure: null, acted: true, open: true })
        const saved = await save().catch(() => false)
        if (signal.aborted) return
        if (!saved) return patchCard(at.key, { working: null, failure: { reason: 'save' } })
        const index = chapters.find((chapter) => chapter.key === at.key)?.index
        if (index === undefined) return patchCard(at.key, { working: null })
        // During edits the displayed progress can still refer to the last saved body.
        const body = state.saved
        if (
          !body ||
          measurements?.getDigest() !== body.digest ||
          body.count !== chapters.length ||
          body.indices[index] !== index
        ) {
          return patchCard(at.key, { working: null, failure: { reason: 'unverified' } })
        }
        patchCard(at.key, { working: 'writing' })
        try {
          const set = await apiService.createQuizSet(
            taskId,
            index,
            { replaces: card(at.key).set?.id ?? null, note_digest: body.digest, chapter_count: body.count },
            { signal },
          )
          if (signal.aborted) return
          const same = set.id === card(at.key).set?.id
          patchCard(at.key, {
            set,
            working: null,
            exampleOpen: true,
            ...(same ? {} : { questions: {} }),
          })
          // A read still on its way predates this set, so a newer one replaces it.
          if (reading) void read()
          void refreshProgress()
        } catch (error) {
          if (signal.aborted) return
          if (error instanceof ApiError && error.statusCode === 409) {
            const refreshed = await reloadNote?.(signal).catch(() => false)
            if (!signal.aborted) {
              patchCard(at.key, { working: null, failure: { reason: refreshed ? 'changed' : 'reload' } })
            }
            return
          }
          patchCard(at.key, { working: null, failure: quickCheckFailure(error) })
        }
      })
    },

    /** Reads the current set again; offered when the server no longer knows what is on screen. */
    async reload(key: string) {
      const questions = Object.fromEntries(
        Object.entries(card(key).questions).map(([id, entry]) => [id, { ...entry, failure: null }]),
      )
      patchCard(key, { failure: null, questions })
      await forCard(key, async (at) => {
        try {
          if (card(at.key).set) await reread(at)
          else await load()
        } catch (error) {
          if (!controller.signal.aborted) patchCard(at.key, { failure: quickCheckFailure(error) })
        }
      })
    },

    async answer(key: string, questionId: string) {
      const item = card(key).set?.questions.find((entry) => entry.id === questionId)
      const entry = question(key, questionId)
      if (!item || item.status !== 'open' || entry.pending) return
      const answer =
        item.question_type === 'choice'
          ? item.options
              .map((option) => option.label)
              .filter((label) => entry.choices.includes(label))
              .join(',')
          : entry.text.trim()
      if (!answer) return patchQuestion(key, questionId, { blank: true })
      await settle(key, questionId, 'answer', answer)
    },

    async reveal(key: string, questionId: string) {
      const item = card(key).set?.questions.find((entry) => entry.id === questionId)
      if (!item || item.status !== 'open' || question(key, questionId).pending) return
      await settle(key, questionId, 'reveal', '')
    },
  }
}

export type QuickCheckStore = ReturnType<typeof createQuickCheckStore>
