import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadLegacyNoteIds } from '../../services/legacyNoteId'
import type { ChatAttachment } from '../../services/api'
import type { QuotedContext } from '../QuotedContextPopup'
import {
  chatSlot,
  clearPlainDraft,
  hasLegacyDrafts,
  migrateLegacyDrafts,
  migrateLegacyDraftsOnce,
  migrateNoteDraftToSlot,
  moveDetachedDraft,
  readDraft,
  readDraftAttachments,
  readEditDraft,
  readLastContentSlot,
  readQuote,
  readUnsent,
  rememberContentSlot,
  removeUnsent,
  resetLegacyDraftMigration,
  saveUnsent,
  slotHasContent,
  unsentSlotFor,
  useUnsentQuestions,
  writeDraft,
  writeDraftAttachments,
  writeEditDraft,
  writeQuote,
  type EditDraft,
  type UnsentQuestion,
} from './chatDraft'

const api = vi.hoisted(() => ({
  listChatNoteIds: vi.fn(),
}))
const captureError = vi.hoisted(() => vi.fn())

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('../../lib/errors', () => ({ captureError }))
vi.mock('@sentry/react', () => ({
  withScope: vi.fn(),
  captureException: vi.fn(),
}))

const NOTES = {
  'lecture-lecture.md': 'lecture',
  'renamed-Old title.md': 'renamed',
  'renamed-Old A.md': 'renamed',
  'renamed-Old B.md': 'renamed',
  'old-extra-note.md': null,
}

describe('chat drafts', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    api.listChatNoteIds.mockReset().mockResolvedValue({})
    resetLegacyDraftMigration()
  })

  it('moves an exact or renamed composite draft to the stable task id and removes the old key', () => {
    localStorage.setItem('swl_chat_draft:lecture-lecture.md', 'exact draft')
    localStorage.setItem('swl_chat_draft:renamed-Old title.md', 'renamed draft')
    localStorage.setItem('swl_chat_draft:plain', 'plain draft')

    expect(hasLegacyDrafts()).toBe(true)
    expect(migrateLegacyDrafts(NOTES).moved.sort()).toEqual(['lecture', 'renamed'])

    expect(readDraft('lecture')).toBe('exact draft')
    expect(readDraft('renamed')).toBe('renamed draft')
    expect(readDraft('plain')).toBe('plain draft')
    expect(localStorage.getItem('swl_chat_draft:lecture-lecture.md')).toBeNull()
    expect(localStorage.getItem('swl_chat_draft:renamed-Old title.md')).toBeNull()
    expect(hasLegacyDrafts()).toBe(false)
  })

  it('keeps an existing stable draft and leaves the old key beside it', () => {
    localStorage.setItem('swl_chat_draft:lecture-lecture.md', 'old draft')
    localStorage.setItem('swl_chat_draft:lecture', 'stable draft')

    expect(migrateLegacyDrafts(NOTES)).toEqual({ moved: [], failed: false })

    expect(readDraft('lecture')).toBe('stable draft')
    expect(localStorage.getItem('swl_chat_draft:lecture-lecture.md')).toBe('old draft')
    expect(hasLegacyDrafts()).toBe(true)
  })

  it('leaves colliding, unknown, and pure-id drafts untouched', () => {
    localStorage.setItem('swl_chat_draft:old-extra-note.md', 'ambiguous draft')
    localStorage.setItem('swl_chat_draft:ghost-note.md', 'unknown draft')
    localStorage.setItem('swl_chat_draft:old-extra', 'pure draft')

    expect(migrateLegacyDrafts(NOTES)).toEqual({ moved: [], failed: false })

    expect(localStorage.getItem('swl_chat_draft:old-extra-note.md')).toBe('ambiguous draft')
    expect(localStorage.getItem('swl_chat_draft:ghost-note.md')).toBe('unknown draft')
    expect(localStorage.getItem('swl_chat_draft:old-extra')).toBe('pure draft')
    expect(localStorage.getItem('swl_chat_draft:old')).toBeNull()
    expect(localStorage.getItem('swl_chat_draft:old-extra')).toBe('pure draft')
  })

  it('leaves all old keys when two of them claim the same note', () => {
    localStorage.setItem('swl_chat_draft:renamed-Old A.md', 'first draft')
    localStorage.setItem('swl_chat_draft:renamed-Old B.md', 'second draft')

    expect(migrateLegacyDrafts(NOTES)).toEqual({ moved: [], failed: false })

    expect(localStorage.getItem('swl_chat_draft:renamed-Old A.md')).toBe('first draft')
    expect(localStorage.getItem('swl_chat_draft:renamed-Old B.md')).toBe('second draft')
    expect(localStorage.getItem('swl_chat_draft:renamed')).toBeNull()
  })

  it('keeps the old draft when writing the stable key fails', () => {
    localStorage.setItem('swl_chat_draft:lecture-lecture.md', 'old draft')
    localStorage.setItem('swl_chat_draft:renamed-Old title.md', 'other draft')
    const setItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key: string, value: string) {
      if (key === 'swl_chat_draft:lecture') throw new DOMException('quota', 'QuotaExceededError')
      setItem.call(this, key, value)
    })

    expect(migrateLegacyDrafts(NOTES)).toEqual({ moved: ['renamed'], failed: true })

    expect(localStorage.getItem('swl_chat_draft:lecture-lecture.md')).toBe('old draft')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBeNull()
    expect(readDraft('renamed')).toBe('other draft')
  })

  it('writes the stable key before removing the old one', () => {
    localStorage.setItem('swl_chat_draft:lecture-lecture.md', 'old draft')
    const calls: string[] = []
    const setItem = Storage.prototype.setItem
    const removeItem = Storage.prototype.removeItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key: string, value: string) {
      calls.push(`set:${key}`)
      setItem.call(this, key, value)
    })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (key: string) {
      calls.push(`remove:${key}`)
      removeItem.call(this, key)
    })

    expect(migrateLegacyDrafts(NOTES)).toEqual({ moved: ['lecture'], failed: false })
    expect(calls).toEqual(['set:swl_chat_draft:lecture', 'remove:swl_chat_draft:lecture-lecture.md'])
  })

  it('retains both detached drafts if the replacement already holds a value', () => {
    writeDraft('conversation/D', 'next question')
    writeDraft('conversation/R', '')
    expect(moveDetachedDraft('conversation/D', 'conversation/R')).toBe(false)
    expect(readDraft('conversation/D')).toBe('next question')
    expect(readDraft('conversation/R')).toBe('')
  })

  it('preserves the detached original if persisting the replacement fails', () => {
    writeDraft('conversation/D', 'next question')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    expect(moveDetachedDraft('conversation/D', 'conversation/R')).toBe(false)
    expect(readDraft('conversation/D')).toBe('next question')
    expect(readDraft('conversation/R')).toBe('')
  })

  it('writes and clears drafts under the stable key with an explicit empty value', () => {
    writeDraft('lecture', 'half a thought')
    expect(readDraft('lecture')).toBe('half a thought')
    writeDraft('lecture', '')
    expect(readDraft('lecture')).toBe('')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBe('')
  })

  it('keeps an explicitly cleared stable draft over an older composite draft', () => {
    localStorage.setItem('swl_chat_draft:lecture-lecture.md', 'old draft')
    localStorage.setItem('swl_chat_draft:lecture', '')

    expect(migrateLegacyDrafts(NOTES)).toEqual({ moved: [], failed: false })

    expect(readDraft('lecture')).toBe('')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBe('')
    expect(localStorage.getItem('swl_chat_draft:lecture-lecture.md')).toBe('old draft')
  })

  it('keeps a PaperReader draft beside a note sharing its prefix', () => {
    const paperDraft = 'swl_chat_draft:welcome-b1bf35aa1963-note.md'
    localStorage.setItem(paperDraft, 'paper draft')
    const candidates = { 'welcome-b1bf35aa1963-note.md': 'paper/welcome-b1bf35aa1963' }

    expect(readDraft('welcome-b1bf35aa1963-note.md')).toBe('')
    expect(migrateLegacyDrafts(candidates)).toEqual({ moved: ['paper/welcome-b1bf35aa1963'], failed: false })

    expect(localStorage.getItem(paperDraft)).toBeNull()
    expect(readDraft('paper/welcome-b1bf35aa1963')).toBe('paper draft')
    expect(hasLegacyDrafts()).toBe(false)
    expect(localStorage.getItem('swl_chat_draft:welcome')).toBeNull()
  })

  it('isolates a v2 draft shared by a literal task and paper, including across reloads', async () => {
    const literal = 'review-123456789abc-note.md'
    const paper = 'paper/review-123456789abc'
    const oldKey = 'swl_chat_draft_v2:' + literal
    localStorage.setItem(oldKey, 'uncertain')
    api.listChatNoteIds.mockResolvedValueOnce({ [literal]: null })
    expect(readDraft(literal)).toBe('')
    expect(readDraft(paper)).toBe('')
    await migrateLegacyDraftsOnce()
    writeDraft(literal, 'note draft')
    writeDraft(paper, 'paper draft')
    resetLegacyDraftMigration()
    await migrateLegacyDraftsOnce()
    expect(readDraft(literal)).toBe('note draft')
    expect(readDraft(paper)).toBe('paper draft')
    expect(localStorage.getItem(oldKey)).toBe('uncertain')
    expect(api.listChatNoteIds).toHaveBeenCalledTimes(1)
  })

  it('preserves a v2 literal key that now matches another task’s file', () => {
    const key = 'swl_chat_draft_v2:lecture-original.md'
    localStorage.setItem(key, 'prior literal task')
    expect(migrateLegacyDrafts({ 'lecture-original.md': 'lecture' }).moved).toEqual([])
    expect(readDraft('lecture')).toBe('')
    expect(localStorage.getItem(key)).toBe('prior literal task')
  })

  it('moves a uniquely identified v2 paper draft once', () => {
    const old = 'swl_chat_draft_v2:review-123456789abc-note.md'
    localStorage.setItem(old, 'paper')
    migrateLegacyDrafts({ 'review-123456789abc-note.md': 'paper/review-123456789abc' })
    expect(readDraft('paper/review-123456789abc')).toBe('paper')
    expect(localStorage.getItem(old)).toBeNull()
    expect(hasLegacyDrafts()).toBe(false)
  })

  it.each(['lecture-original.md', 'paper/welcome-b1bf35aa1963'])(
    'never treats new inputs on %s as old browser history, even after a reload',
    async (id) => {
      writeDraft(id, 'new draft')
      api.listChatNoteIds.mockRejectedValue(new Error('offline'))
      for (let load = 0; load < 3; load++) {
        resetLegacyDraftMigration()
        expect(hasLegacyDrafts()).toBe(false)
        await expect(migrateLegacyDraftsOnce()).resolves.toEqual({ moved: [], failed: false })
        expect(readDraft(id)).toBe('new draft')
      }
      expect(api.listChatNoteIds).not.toHaveBeenCalled()
    },
  )

  it('keeps a draft ambiguous between a visible prefix note and a trashed note id', () => {
    localStorage.setItem('swl_chat_draft:old-extra-note.md', 'trashed neighbor draft')
    const candidates = { 'old-other.md': 'old', 'old-extra-note.md': null }

    expect(migrateLegacyDrafts(candidates)).toEqual({ moved: [], failed: false })

    expect(localStorage.getItem('swl_chat_draft:old-extra-note.md')).toBe('trashed neighbor draft')
    expect(localStorage.getItem('swl_chat_draft:old')).toBeNull()
  })

  it('moves a draft to a unique trashed note id', () => {
    localStorage.setItem('swl_chat_draft:old-extra-note.md', 'trashed draft')
    const candidates = { 'old-extra-note.md': 'old-extra' }

    expect(migrateLegacyDrafts(candidates)).toEqual({ moved: ['old-extra'], failed: false })

    expect(readDraft('old-extra')).toBe('trashed draft')
    expect(localStorage.getItem('swl_chat_draft:old-extra-note.md')).toBeNull()
  })

  it('keeps a collision detached after purge and reload leave one remaining match', async () => {
    localStorage.setItem('swl_chat_draft:week-one-第一周.md', 'original draft')
    api.listChatNoteIds.mockResolvedValueOnce({ 'week-one-第一周.md': null })
    await expect(migrateLegacyDraftsOnce()).resolves.toEqual({ moved: [], failed: false })
    resetLegacyDraftMigration()
    api.listChatNoteIds.mockResolvedValueOnce({ 'week-one-第一周.md': 'week' })
    await expect(migrateLegacyDraftsOnce()).resolves.toEqual({ moved: [], failed: false })
    expect(readDraft('week')).toBe('')
    expect(readDraft('week-one-第一周.md')).toBe('')
    expect(localStorage.getItem('swl_chat_draft:week-one-第一周.md')).toBe('original draft')
    expect(api.listChatNoteIds).toHaveBeenCalledTimes(1)
  })

  it('shares one in-flight lookup and obtains fresh evidence on the next attempt', async () => {
    api.listChatNoteIds.mockResolvedValueOnce(NOTES)
    const [first, second] = await Promise.all([loadLegacyNoteIds(), loadLegacyNoteIds()])
    expect(second).toBe(first)
    expect(api.listChatNoteIds).toHaveBeenCalledTimes(1)
    await expect(loadLegacyNoteIds()).resolves.toEqual({})
    expect(api.listChatNoteIds).toHaveBeenCalledTimes(2)
  })

  it('scans notes and trash once while unmigratable old drafts stay in the browser', async () => {
    localStorage.setItem('swl_chat_draft:old-extra-note.md', 'neighbor draft')
    api.listChatNoteIds.mockResolvedValueOnce(NOTES)

    const first = migrateLegacyDraftsOnce()
    const second = migrateLegacyDraftsOnce()

    await expect(first).resolves.toEqual({ moved: [], failed: false })
    await expect(second).resolves.toEqual({ moved: [], failed: false })
    await expect(migrateLegacyDraftsOnce()).resolves.toEqual({ moved: [], failed: false })
    expect(api.listChatNoteIds).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('swl_chat_draft:old-extra-note.md')).toBe('neighbor draft')
  })

  it('retries the migration after a candidate load failure and leaves the draft intact', async () => {
    localStorage.setItem('swl_chat_draft:lecture-Old title.md', 'old draft')
    api.listChatNoteIds.mockRejectedValueOnce(new Error('offline'))

    await expect(migrateLegacyDraftsOnce()).rejects.toThrow('offline')
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBe('old draft')
    expect(localStorage.getItem('swl_chat_draft:lecture')).toBeNull()

    api.listChatNoteIds.mockResolvedValueOnce({ 'lecture-Old title.md': 'lecture' })

    await expect(migrateLegacyDraftsOnce()).resolves.toEqual({ moved: ['lecture'], failed: false })
    expect(readDraft('lecture')).toBe('old draft')
    expect(localStorage.getItem('swl_chat_draft:lecture-Old title.md')).toBeNull()
    expect(api.listChatNoteIds).toHaveBeenCalledTimes(2)
  })
})

const QUOTE: QuotedContext = { html: '<p>quoted</p>', text: 'quoted' }
const ATTACHMENT: ChatAttachment = {
  id: 'att-1',
  name: 'slide.pdf',
  mime_type: 'application/pdf',
  kind: 'pdf',
  size: 2048,
}

function edited(overrides: Partial<EditDraft> = {}): EditDraft {
  return {
    conversationId: 'conversation-a',
    messageId: 'question-1',
    text: 'edited question',
    quote: QUOTE,
    attachments: [ATTACHMENT],
    ...overrides,
  }
}

function asked(overrides: Partial<UnsentQuestion> = {}): UnsentQuestion {
  return {
    turnId: 'turn-1',
    questionId: 'question-1',
    conversationId: 'conversation-a',
    text: 'unsent question',
    quote: QUOTE,
    attachments: [ATTACHMENT],
    savedAt: 100,
    ...overrides,
  }
}

describe('chat quotes', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    captureError.mockClear()
  })

  it('stores quotes under their own key, clears on null and keeps two ids independent', () => {
    const other: QuotedContext = { html: '<b>other</b>', text: 'other' }
    expect(writeQuote('note-a', QUOTE)).toBe(true)
    expect(writeQuote('note-b', other)).toBe(true)
    expect(localStorage.getItem('swl_chat_quote:note-a')).not.toBeNull()

    expect(readQuote('note-a')).toEqual(QUOTE)
    expect(readQuote('note-b')).toEqual(other)

    expect(writeQuote('note-a', null)).toBe(true)
    expect(localStorage.getItem('swl_chat_quote:note-a')).toBeNull()
    expect(readQuote('note-a')).toBeNull()
    expect(readQuote('note-b')).toEqual(other)
  })

  it('returns null and accepts writes for a missing id', () => {
    expect(readQuote(null)).toBeNull()
    expect(readQuote('')).toBeNull()
    expect(writeQuote(undefined, QUOTE)).toBe(true)
    expect(localStorage.length).toBe(0)
  })

  it('returns null and captures malformed or wrong-shape quotes', () => {
    localStorage.setItem('swl_chat_quote:note-a', '{not json')
    expect(readQuote('note-a')).toBeNull()
    expect(captureError).toHaveBeenCalledTimes(1)

    localStorage.setItem('swl_chat_quote:note-a', JSON.stringify({ html: '<p>x</p>' }))
    expect(readQuote('note-a')).toBeNull()
    expect(captureError).toHaveBeenCalledTimes(2)
  })

  it('returns false and captures a failed quote write', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    expect(writeQuote('note-a', QUOTE)).toBe(false)
    expect(captureError).toHaveBeenCalledTimes(1)
  })
})

describe('chat edit drafts', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    captureError.mockClear()
  })

  it('stores an edit draft, clears on null and keeps two ids independent', () => {
    const first = edited()
    const second = edited({ conversationId: 'conversation-b', messageId: 'question-2', quote: null, attachments: [] })
    expect(writeEditDraft('note-a', first)).toBe(true)
    expect(writeEditDraft('note-b', second)).toBe(true)
    expect(localStorage.getItem('swl_chat_edit:note-a')).not.toBeNull()

    expect(readEditDraft('note-a')).toEqual(first)
    expect(readEditDraft('note-b')).toEqual(second)

    expect(writeEditDraft('note-a', null)).toBe(true)
    expect(localStorage.getItem('swl_chat_edit:note-a')).toBeNull()
    expect(readEditDraft('note-a')).toBeNull()
    expect(readEditDraft('note-b')).toEqual(second)
  })

  it('returns null and accepts writes for a missing id', () => {
    expect(readEditDraft(null)).toBeNull()
    expect(readEditDraft('')).toBeNull()
    expect(writeEditDraft(undefined, edited())).toBe(true)
    expect(localStorage.length).toBe(0)
  })

  it('returns null and captures malformed or wrong-shape edit drafts', () => {
    const cases = [
      '{broken',
      JSON.stringify({ ...edited(), text: 3 }),
      JSON.stringify({ ...edited(), quote: { html: '<p>x</p>' } }),
      JSON.stringify({ ...edited(), attachments: [{ id: 'att-1', name: 'a.txt' }] }),
      JSON.stringify({ ...edited(), attachments: 'none' }),
    ]
    for (const raw of cases) {
      localStorage.setItem('swl_chat_edit:note-a', raw)
      expect(readEditDraft('note-a')).toBeNull()
    }
    expect(captureError).toHaveBeenCalledTimes(cases.length)
  })

  it('returns false and captures a failed edit draft write', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    expect(writeEditDraft('note-a', edited())).toBe(false)
    expect(captureError).toHaveBeenCalledTimes(1)
  })
})

describe('unsent chat questions', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    captureError.mockClear()
  })

  it('saves questions under their own key and overwrites by turn id, oldest first', () => {
    const newest = asked({ turnId: 'turn-3', savedAt: 300, text: 'newest' })
    const oldest = asked({ turnId: 'turn-1', savedAt: 100, text: 'oldest' })
    const middle = asked({ turnId: 'turn-2', savedAt: 200, text: 'middle' })
    expect(saveUnsent('note-a', newest)).toBe(true)
    expect(saveUnsent('note-a', oldest)).toBe(true)
    expect(saveUnsent('note-a', middle)).toBe(true)
    expect(localStorage.getItem('swl_chat_unsent:note-a')).not.toBeNull()

    expect(readUnsent('note-a').map((q) => q.turnId)).toEqual(['turn-1', 'turn-2', 'turn-3'])
    expect(readUnsent('other')).toEqual([])
    expect(captureError).not.toHaveBeenCalled()

    const replacement = asked({ turnId: 'turn-2', savedAt: 50, text: 'replacement', editOf: 'question-1' })
    expect(saveUnsent('note-a', replacement)).toBe(true)
    const stored = readUnsent('note-a')
    expect(stored.map((q) => q.turnId)).toEqual(['turn-2', 'turn-1', 'turn-3'])
    expect(stored[0]).toEqual(replacement)
    expect(stored).toHaveLength(3)
  })

  it('reads older entries without a source and validates a stored source', () => {
    const older = {
      turnId: 'turn-old',
      questionId: 'question-old',
      conversationId: 'conversation-a',
      text: 'older question',
      quote: null,
      attachments: [],
      savedAt: 100,
    }
    localStorage.setItem('swl_chat_unsent:note-a', JSON.stringify([older]))
    expect(readUnsent('note-a')).toEqual([older])

    const withSource = asked({
      turnId: 'turn-new',
      source: { model: 'claude-sonnet', provider: 'agent:claude', thinking: 'high' },
    })
    expect(saveUnsent('note-a', withSource)).toBe(true)
    expect(readUnsent('note-a').find((entry) => entry.turnId === 'turn-new')?.source).toEqual({
      model: 'claude-sonnet',
      provider: 'agent:claude',
      thinking: 'high',
    })

    localStorage.setItem(
      'swl_chat_unsent:note-b',
      JSON.stringify([{ ...asked(), source: { model: 'claude-sonnet', provider: 'agent:claude', thinking: 2 } }]),
    )
    expect(readUnsent('note-b')).toEqual([])
  })

  it('keeps the existing source when the same question is saved again without one', () => {
    const source = { model: 'claude-sonnet', provider: 'agent:claude', thinking: 'high' }
    saveUnsent('note-a', asked({ turnId: 'turn-1', source }))
    expect(saveUnsent('note-a', asked({ turnId: 'turn-1', text: 'saved again' }))).toBe(true)
    expect(readUnsent('note-a')).toEqual([asked({ turnId: 'turn-1', text: 'saved again', source })])
  })

  it('removes a question by turn id and deletes the key when the last one goes', () => {
    saveUnsent('note-a', asked({ turnId: 'turn-1', savedAt: 100 }))
    saveUnsent('note-a', asked({ turnId: 'turn-2', savedAt: 200 }))

    removeUnsent('note-a', 'turn-missing')
    expect(readUnsent('note-a')).toHaveLength(2)

    removeUnsent('note-a', 'turn-1')
    expect(readUnsent('note-a').map((q) => q.turnId)).toEqual(['turn-2'])
    expect(localStorage.getItem('swl_chat_unsent:note-a')).not.toBeNull()

    removeUnsent('note-a', 'turn-2')
    expect(readUnsent('note-a')).toEqual([])
    expect(localStorage.getItem('swl_chat_unsent:note-a')).toBeNull()
  })

  it('returns empty and accepts writes for a missing id', () => {
    expect(readUnsent(null)).toEqual([])
    expect(readUnsent('')).toEqual([])
    expect(saveUnsent(undefined, asked())).toBe(true)
    removeUnsent(null, 'turn-1')
    expect(localStorage.length).toBe(0)
  })

  it('returns empty and captures malformed or wrong-shape question lists', () => {
    const cases = [
      '{broken',
      JSON.stringify({ turnId: 'turn-1' }),
      JSON.stringify([{ ...asked(), savedAt: 'yesterday' }]),
      JSON.stringify([{ ...asked(), quote: 'quoted' }]),
      JSON.stringify([{ ...asked(), attachments: [{ id: 'att-1' }] }]),
      JSON.stringify([{ ...asked(), editOf: 7 }]),
    ]
    for (const raw of cases) {
      localStorage.setItem('swl_chat_unsent:note-a', raw)
      expect(readUnsent('note-a')).toEqual([])
    }
    expect(captureError).toHaveBeenCalledTimes(cases.length)
  })

  it('returns false and captures a failed question write', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    expect(saveUnsent('note-a', asked())).toBe(false)
    expect(captureError).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('swl_chat_unsent:note-a')).toBeNull()
  })

  it('keeps quotes, edits and unsent questions out of the legacy draft scan', () => {
    writeQuote('lecture-lecture.md', QUOTE)
    writeEditDraft('lecture-lecture.md', edited())
    saveUnsent('lecture-lecture.md', asked())
    saveUnsent('conversation/abc', asked())

    expect(hasLegacyDrafts()).toBe(false)
    expect(migrateLegacyDrafts({ 'lecture-lecture.md': 'lecture' })).toEqual({ moved: [], failed: false })
    expect(readQuote('lecture-lecture.md')).toEqual(QUOTE)
    expect(readEditDraft('lecture-lecture.md')).toEqual(edited())
    expect(readUnsent('lecture-lecture.md')).toEqual([asked()])
    expect(readUnsent('conversation/abc')).toEqual([asked()])
    expect(localStorage.getItem('swl_chat_quote:lecture')).toBeNull()
    expect(localStorage.getItem('swl_chat_edit:lecture')).toBeNull()
    expect(localStorage.getItem('swl_chat_unsent:lecture')).toBeNull()
  })

  it('keeps a literal task id and a paper id on separate keys', () => {
    const literal = 'review-123456789abc-note.md'
    const paper = 'paper/review-123456789abc'
    writeQuote(literal, QUOTE)
    writeQuote(paper, { html: '<p>paper</p>', text: 'paper' })
    writeUnsentEditAndQuestions(literal, paper)
    expect(readQuote(literal)).toEqual(QUOTE)
    expect(readQuote(paper)).toEqual({ html: '<p>paper</p>', text: 'paper' })
    expect(readEditDraft(literal)?.messageId).toBe('literal')
    expect(readEditDraft(paper)?.messageId).toBe('paper')
    expect(readUnsent(literal).map((q) => q.turnId)).toEqual(['literal'])
    expect(readUnsent(paper).map((q) => q.turnId)).toEqual(['paper'])
  })
})

function writeUnsentEditAndQuestions(literal: string, paper: string): void {
  writeEditDraft(literal, edited({ messageId: 'literal' }))
  writeEditDraft(paper, edited({ messageId: 'paper' }))
  saveUnsent(literal, asked({ turnId: 'literal' }))
  saveUnsent(paper, asked({ turnId: 'paper' }))
}

describe('moving a detached conversation', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    captureError.mockClear()
  })

  it('moves draft text, quote, edit draft and unsent questions and rewrites their conversation id', () => {
    writeDraft('conversation/D', 'next question')
    writeQuote('conversation/D', QUOTE)
    writeEditDraft('conversation/D', edited({ conversationId: 'D' }))
    saveUnsent('conversation/D', asked({ turnId: 'turn-1', conversationId: 'D', savedAt: 100 }))
    saveUnsent('conversation/D', asked({ turnId: 'turn-2', conversationId: 'other', savedAt: 200 }))

    expect(moveDetachedDraft('conversation/D', 'conversation/R')).toBe(true)

    expect(readDraft('conversation/D')).toBe('')
    expect(readDraft('conversation/R')).toBe('next question')
    expect(readQuote('conversation/D')).toBeNull()
    expect(readQuote('conversation/R')).toEqual(QUOTE)
    expect(readEditDraft('conversation/D')).toBeNull()
    expect(readEditDraft('conversation/R')).toEqual(edited({ conversationId: 'R' }))
    expect(readUnsent('conversation/D')).toEqual([asked({ turnId: 'turn-2', conversationId: 'other', savedAt: 200 })])
    expect(readUnsent('conversation/R')).toEqual([
      asked({ turnId: 'turn-1', conversationId: 'R', savedAt: 100 }),
    ])
  })

  it('keeps each conflicting category at the old key and moves the rest', () => {
    writeDraft('conversation/D', 'next question')
    writeQuote('conversation/D', QUOTE)
    writeEditDraft('conversation/D', edited({ conversationId: 'D' }))
    saveUnsent('conversation/D', asked({ conversationId: 'D' }))

    writeQuote('conversation/R', { html: '<p>existing</p>', text: 'existing' })

    expect(moveDetachedDraft('conversation/D', 'conversation/R')).toBe(false)

    expect(readQuote('conversation/D')).toEqual(QUOTE)
    expect(readQuote('conversation/R')).toEqual({ html: '<p>existing</p>', text: 'existing' })
    expect(readDraft('conversation/D')).toBe('')
    expect(readDraft('conversation/R')).toBe('next question')
    expect(readEditDraft('conversation/D')).toBeNull()
    expect(readEditDraft('conversation/R')).toEqual(edited({ conversationId: 'R' }))
    expect(readUnsent('conversation/D')).toEqual([])
    expect(readUnsent('conversation/R')).toEqual([asked({ conversationId: 'R' })])
  })

  it('keeps the original of a category whose destination write fails and moves the rest', () => {
    writeDraft('conversation/D', 'next question')
    writeQuote('conversation/D', QUOTE)
    const setItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key: string, value: string) {
      if (key.startsWith('swl_chat_quote')) throw new DOMException('full', 'QuotaExceededError')
      setItem.call(this, key, value)
    })

    expect(moveDetachedDraft('conversation/D', 'conversation/R')).toBe(false)

    expect(readQuote('conversation/D')).toEqual(QUOTE)
    expect(readQuote('conversation/R')).toBeNull()
    expect(readDraft('conversation/R')).toBe('next question')
    expect(readDraft('conversation/D')).toBe('')
    expect(captureError).toHaveBeenCalled()
  })
})

describe('useUnsentQuestions', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
    captureError.mockClear()
  })

  it('starts empty, updates on save and remove, and keeps a stable snapshot across unrelated updates', () => {
    const { result, rerender, unmount } = renderHook(({ id }) => useUnsentQuestions(id), {
      initialProps: { id: 'note-a' },
    })
    const empty = result.current
    expect(empty).toEqual([])

    const first = asked({ turnId: 'turn-1', savedAt: 100 })
    const second = asked({ turnId: 'turn-2', savedAt: 200 })
    act(() => {
      saveUnsent('note-a', second)
      saveUnsent('note-a', first)
    })
    expect(result.current.map((q) => q.turnId)).toEqual(['turn-1', 'turn-2'])
    const withTwo = result.current

    rerender({ id: 'note-a' })
    expect(result.current).toBe(withTwo)

    act(() => {
      saveUnsent('note-b', asked({ turnId: 'turn-b', savedAt: 150 }))
    })
    expect(result.current).toBe(withTwo)

    act(() => {
      removeUnsent('note-a', 'turn-1')
    })
    expect(result.current.map((q) => q.turnId)).toEqual(['turn-2'])
    const withOne = result.current

    act(() => {
      removeUnsent('note-a', 'turn-2')
    })
    expect(result.current).toEqual([])
    expect(result.current).not.toBe(withOne)
    unmount()
  })

  it('updates from another tab through the storage event and ignores unrelated keys', () => {
    const { result, unmount } = renderHook(() => useUnsentQuestions('note-a'))
    expect(result.current).toEqual([])

    const before = result.current
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated-key', newValue: '1' }))
    })
    expect(result.current).toBe(before)

    const stored = asked({ turnId: 'turn-1', text: 'from another tab' })
    localStorage.setItem('swl_chat_unsent:note-a', JSON.stringify([stored]))
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'swl_chat_unsent:note-a', newValue: JSON.stringify([stored]) }))
    })
    expect(result.current).toEqual([stored])
    const afterSave = result.current

    localStorage.removeItem('swl_chat_unsent:note-a')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'swl_chat_unsent:note-a', newValue: null }))
    })
    expect(result.current).toEqual([])
    expect(result.current).not.toBe(afterSave)
    unmount()
  })

  it('follows the id prop and returns a stable empty snapshot without an id', () => {
    saveUnsent('note-a', asked({ turnId: 'turn-a' }))
    saveUnsent('note-b', asked({ turnId: 'turn-b' }))
    const { result, rerender, unmount } = renderHook(({ id }) => useUnsentQuestions(id), {
      initialProps: { id: 'note-a' as string | null },
    })
    expect(result.current.map((q) => q.turnId)).toEqual(['turn-a'])

    rerender({ id: 'note-b' })
    expect(result.current.map((q) => q.turnId)).toEqual(['turn-b'])

    rerender({ id: null })
    const empty = result.current
    expect(empty).toEqual([])
    rerender({ id: null })
    expect(result.current).toBe(empty)
    unmount()
  })
})

describe('chat slots', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  const att = (id: string): ChatAttachment => ({
    id,
    name: `${id}.png`,
    mime_type: 'image/png',
    kind: 'image',
    size: 1,
  })

  it('maps conversations, note new chats and the empty-course new chat to slots', () => {
    expect(chatSlot('conv-1', 'note-a')).toBe('conversation/conv-1')
    expect(chatSlot(null, 'note-a')).toBe('new/note-a')
    expect(chatSlot(null, null)).toBe('new/')
    expect(chatSlot(null, '')).toBe('new/')
  })

  it('assigns an unsent question to the new slot for a create request and the conversation otherwise', () => {
    expect(
      unsentSlotFor({ noteId: 'note-a', conversationId: 'new-id', request: { create: { noteId: 'note-a' } } }),
    ).toBe('new/note-a')
    expect(
      unsentSlotFor({ noteId: null, conversationId: 'new-id', request: { create: { noteId: null } } }),
    ).toBe('new/')
    expect(unsentSlotFor({ noteId: 'note-a', conversationId: 'conv-1', request: {} })).toBe(
      'conversation/conv-1',
    )
  })

  it('reports content for each category and ignores an explicit empty draft', () => {
    expect(slotHasContent('conversation/a')).toBe(false)
    writeDraft('conversation/a', '')
    expect(slotHasContent('conversation/a')).toBe(false)
    writeDraft('conversation/a', 'text')
    expect(slotHasContent('conversation/a')).toBe(true)
    clearPlainDraft('conversation/a')
    writeQuote('conversation/a', QUOTE)
    expect(slotHasContent('conversation/a')).toBe(true)
    clearPlainDraft('conversation/a')
    writeDraftAttachments('conversation/a', [att('a')])
    expect(slotHasContent('conversation/a')).toBe(true)
    clearPlainDraft('conversation/a')
    writeEditDraft('conversation/a', edited())
    expect(slotHasContent('conversation/a')).toBe(true)
    writeEditDraft('conversation/a', null)
    saveUnsent('conversation/a', asked())
    expect(slotHasContent('conversation/a')).toBe(true)
  })

  it('remembers the last content slot per note and remaps it when a slot moves', () => {
    rememberContentSlot('note-a', 'conversation/D')
    rememberContentSlot('note-b', 'new/note-b')
    expect(readLastContentSlot('note-a')).toBe('conversation/D')
    expect(readLastContentSlot('note-b')).toBe('new/note-b')
    expect(readLastContentSlot(null)).toBeNull()
    moveDetachedDraft('conversation/D', 'conversation/R')
    expect(readLastContentSlot('note-a')).toBe('conversation/R')
    expect(readLastContentSlot('note-b')).toBe('new/note-b')
  })

  it('remaps edited message targets when a rebuilt conversation assigns new ids', () => {
    writeEditDraft('conversation/D', edited({ conversationId: 'D', messageId: 'q-old' }))
    saveUnsent('conversation/D', asked({ turnId: 'edit-entry', conversationId: 'D', editOf: 'q-old' }))

    expect(
      moveDetachedDraft('conversation/D', 'conversation/R', 'D', 'R', new Map([['q-old', 'q-new']])),
    ).toBe(true)
    expect(readEditDraft('conversation/R')).toMatchObject({ conversationId: 'R', messageId: 'q-new' })
    expect(readUnsent('conversation/R')[0]).toMatchObject({ conversationId: 'R', editOf: 'q-new' })
  })

  it('moves plain attachments with the other categories and keeps the ones that do not match', () => {
    writeDraftAttachments('conversation/D', [att('one')])
    writeDraft('conversation/D', 'text')
    writeQuote('conversation/D', QUOTE)
    writeEditDraft('conversation/D', edited({ conversationId: 'D' }))
    saveUnsent('conversation/D', asked({ turnId: 'matching', conversationId: 'D', savedAt: 1 }))
    saveUnsent('conversation/D', asked({ turnId: 'other', conversationId: 'X', savedAt: 2 }))

    expect(moveDetachedDraft('conversation/D', 'conversation/R')).toBe(true)
    expect(readDraftAttachments('conversation/D')).toEqual([])
    expect(readDraftAttachments('conversation/R')).toEqual([att('one')])
    expect(readDraft('conversation/R')).toBe('text')
    expect(readQuote('conversation/R')).toEqual(QUOTE)
    expect(readEditDraft('conversation/R')).toEqual(edited({ conversationId: 'R' }))
    expect(readUnsent('conversation/R').map((entry) => entry.turnId)).toEqual(['matching'])
    expect(readUnsent('conversation/D').map((entry) => entry.turnId)).toEqual(['other'])
  })

  it('moves a submitted new-chat question to its accepted conversation and leaves other new-chat questions', () => {
    saveUnsent('new/note-a', asked({ turnId: 'accepted', conversationId: 'conv-new', savedAt: 1 }))
    saveUnsent('new/note-a', asked({ turnId: 'later', conversationId: 'conv-later', savedAt: 2 }))
    writeDraft('new/note-a', 'follow up')

    expect(moveDetachedDraft('new/note-a', 'conversation/conv-new')).toBe(true)
    expect(readDraft('new/note-a')).toBe('')
    expect(readDraft('conversation/conv-new')).toBe('follow up')
    expect(readUnsent('conversation/conv-new').map((entry) => entry.turnId)).toEqual(['accepted'])
    expect(readUnsent('new/note-a').map((entry) => entry.turnId)).toEqual(['later'])
  })

  it('moves new-chat entries with an empty conversation id into the accepted conversation', () => {
    writeEditDraft('new/note-a', edited({ conversationId: '', messageId: 'stale-q' }))
    saveUnsent('new/note-a', asked({ turnId: 'plain-kept', conversationId: '', savedAt: 1 }))
    saveUnsent('new/note-a', asked({ turnId: 'failed-first', conversationId: 'failed-random', savedAt: 2 }))

    expect(moveDetachedDraft('new/note-a', 'conversation/conv-new')).toBe(true)

    expect(readEditDraft('new/note-a')).toBeNull()
    expect(readEditDraft('conversation/conv-new')).toEqual(
      edited({ conversationId: 'conv-new', messageId: 'stale-q' }),
    )
    expect(readUnsent('conversation/conv-new')).toEqual([
      asked({ turnId: 'plain-kept', conversationId: 'conv-new', savedAt: 1 }),
    ])
    expect(readUnsent('new/note-a')).toEqual([
      asked({ turnId: 'failed-first', conversationId: 'failed-random', savedAt: 2 }),
    ])
  })

  it('migrates a note draft only into an empty slot and clears an old explicit empty draft', () => {
    localStorage.setItem('swl_chat_draft:note-a', 'old draft')
    writeDraft('new/note-a', 'current')
    expect(migrateNoteDraftToSlot('note-a', 'new/note-a')).toEqual({ moved: false, failed: false })
    expect(readDraft('new/note-a')).toBe('current')
    expect(localStorage.getItem('swl_chat_draft:note-a')).toBe('old draft')

    writeDraft('conversation/empty', '')
    expect(migrateNoteDraftToSlot('note-a', 'conversation/empty')).toEqual({ moved: false, failed: false })
    expect(localStorage.getItem('swl_chat_draft:note-a')).toBe('old draft')
    expect(readDraft('conversation/empty')).toBe('')

    clearPlainDraft('conversation/empty')
    expect(migrateNoteDraftToSlot('note-a', 'conversation/empty')).toEqual({ moved: true, failed: false })
    expect(readDraft('conversation/empty')).toBe('old draft')
    expect(localStorage.getItem('swl_chat_draft:note-a')).toBeNull()

    localStorage.setItem('swl_chat_draft:note-b', '')
    expect(migrateNoteDraftToSlot('note-b', 'new/note-b')).toEqual({ moved: false, failed: false })
    expect(localStorage.getItem('swl_chat_draft:note-b')).toBeNull()
    expect(readDraft('new/note-b')).toBe('')
  })

  it('keeps the note draft when the slot write fails', () => {
    localStorage.setItem('swl_chat_draft:note-a', 'old draft')
    const original = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === 'swl_chat_draft_v3:new/note-a') throw new Error('quota')
      original.call(this, key, value)
    })
    try {
      expect(migrateNoteDraftToSlot('note-a', 'new/note-a')).toEqual({ moved: false, failed: true })
      expect(localStorage.getItem('swl_chat_draft:note-a')).toBe('old draft')
      expect(readDraft('new/note-a')).toBe('')
    } finally {
      spy.mockRestore()
    }
  })
})
