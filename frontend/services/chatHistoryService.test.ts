import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationMessageInput } from './api'
import type { ChatMessage } from '../types'
import { normalizeChatTree } from '../components/ChatInterface/chatTree'

const api = vi.hoisted(() => ({
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  startTurn: vi.fn(),
  createConversation: vi.fn(),
  appendConversationMessages: vi.fn(),
  updateConversation: vi.fn(),
  deleteConversation: vi.fn(),
  setConversationMessageFeedback: vi.fn(),
  clearConversationMessageFeedback: vi.fn(),
  exportConversation: vi.fn(),
  saveConversationAsNote: vi.fn(),
  listChatNoteIds: vi.fn(async () => ({})),
}))
const captureError = vi.hoisted(() => vi.fn())

vi.mock('./api', () => ({ apiService: api }))
vi.mock('../lib/errors', () => ({ captureError }))

type Service = typeof import('./chatHistoryService')

// The service checks errors with `instanceof`, so tests build them from the same module instance.
let ApiError: typeof import('./api/client').ApiError

/** A fresh module per test: the legacy import runs once per module instance, like once per page load. */
async function loadService(): Promise<Service> {
  vi.resetModules()
  ;({ ApiError } = await import('./api/client'))
  return import('./chatHistoryService')
}

function message(
  id: string,
  role: 'user' | 'assistant',
  content: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return { id, role, content, timestamp: new Date('2026-12-10T08:00:00Z'), ...extra }
}

const SERVER_CONVERSATION = {
  id: 'c1',
  title: 'Entropy',
  date: '2026-12-10T08:00:00+00:00',
  updated_at: '2026-12-10T09:00:00+00:00',
  note_id: 'note-1',
  model: 'gpt-5',
}

describe('chatHistoryService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  describe('session turns', () => {
    const turn = { id: 't', conversationId: 'c1', parentId: 'q', model: 'gpt-5', status: 'running' }

    it('returns the active turn when reopening a session and null once settled', async () => {
      const service = await loadService()
      const conversation = { ...SERVER_CONVERSATION, messages: [] }
      api.getConversation
        .mockResolvedValueOnce({
          ...conversation,
          active_turn: {
            id: 't',
            conversation_id: 'c1',
            parent_id: 'q',
            model: 'gpt-5',
            status: 'running',
            provider: 'local',
            rewrite_of: 'paragraph',
          },
        })
        .mockResolvedValueOnce({ ...conversation, active_turn: null })
      expect((await service.getSession('c1'))?.activeTurn).toEqual({
        ...turn,
        provider: 'local',
        rewriteOf: 'paragraph',
      })
      expect((await service.getSession('c1'))?.activeTurn).toBeNull()
    })

    it('starts a session with the quoted question, attachments and conversation settings', async () => {
      const service = await loadService()
      const scope = { note_ids: ['note-1'], course_ids: [] }
      const attachment = { id: 'file', kind: 'text' as const, name: 'a.txt', size: 123, mime_type: 'text/plain' }
      const question = message('q', 'user', 'Explain', {
        parentId: service.WELCOME_MESSAGE_ID,
        quotedText: 'quote',
        attachments: [attachment],
      })
      const signal = new AbortController().signal
      api.startTurn.mockResolvedValueOnce({ turn, conversation: { ...SERVER_CONVERSATION, message_count: 1 } })
      const result = await service.startSessionTurn(
        'c1',
        {
          turnId: 't',
          model: 'gpt-5',
          provider: 'local',
          thinking: 'high',
          userMessage: question,
          resourceScope: scope,
          customInstruction: 'Brief',
          create: { noteId: 'note-1', title: 'Entropy', resourceScope: scope, customInstruction: null },
        },
        signal,
      )
      expect(api.startTurn).toHaveBeenCalledWith(
        'c1',
        {
          turn_id: 't',
          model: 'gpt-5',
          provider: 'local',
          thinking: 'high',
          resource_scope: scope,
          custom_instruction: 'Brief',
          user_message: {
            id: 'q',
            parent_id: null,
            content: 'Explain',
            quoted_text: 'quote',
            attachments: [attachment],
          },
          create: {
            note_id: 'note-1',
            note_id_format: 'canonical',
            title: 'Entropy',
            resource_scope: scope,
            custom_instruction: null,
          },
        },
        signal,
      )
      expect(result).toMatchObject({ turn, conversation: { id: 'c1', noteId: 'note-1', messageCount: 1 } })
    })

    it('retries against the stored question with the document position and replacement target', async () => {
      const service = await loadService()
      const documentScope = { kind: 'html_note' as const, task_id: 'note-1', file_name: 'note.md', current_page: 2 }
      api.startTurn.mockResolvedValueOnce({ turn, conversation: { ...SERVER_CONVERSATION, message_count: 1 } })
      await service.startSessionTurn('c1', {
        turnId: 't',
        model: 'gpt-5',
        parentId: 'q',
        replaceFrom: 'old',
        rewriteOf: 'paragraph',
        documentScope,
      })
      expect(api.startTurn).toHaveBeenCalledWith(
        'c1',
        {
          turn_id: 't',
          model: 'gpt-5',
          parent_id: 'q',
          replace_from: 'old',
          rewrite_of: 'paragraph',
          document_scope: documentScope,
        },
        undefined,
      )
    })
  })

  describe('reading', () => {
    it('lists the conversations of a note as summaries', async () => {
      const service = await loadService()
      api.listConversations.mockResolvedValue([
        { ...SERVER_CONVERSATION, provider: 'lab', thinking: 'high', message_count: 4 },
      ])

      const sessions = await service.getSessionsForNote('note-1')

      expect(api.listConversations).toHaveBeenCalledWith({ noteId: 'note-1' })
      expect(sessions).toEqual([
        {
          id: 'c1',
          noteId: 'note-1',
          title: 'Entropy',
          model: 'gpt-5',
          provider: 'lab',
          thinking: 'high',
          messageCount: 4,
          createdAt: Date.parse('2026-12-10T08:00:00Z'),
          updatedAt: Date.parse('2026-12-10T09:00:00Z'),
        },
      ])
    })

    it('keeps a long Chinese title note id while listing and creating its conversations', async () => {
      const service = await loadService()
      const noteId = `chat-0123456789ab-${'长'.repeat(70)}.md`
      api.listConversations.mockResolvedValue([{ ...SERVER_CONVERSATION, note_id: noteId, message_count: 0 }])
      api.createConversation.mockResolvedValue({ ...SERVER_CONVERSATION, note_id: noteId, messages: [] })

      const sessions = await service.getSessionsForNote(noteId)
      await service.createSession(noteId, { title: '长标题', messages: [message('m1', 'user', 'q')] })

      expect(api.listConversations).toHaveBeenCalledWith({ noteId })
      expect(sessions[0].noteId).toBe(noteId)
      expect(api.createConversation.mock.calls[0][0].note_id).toBe(noteId)
    })

    it('loads a conversation with its steps, quote, model and failure details', async () => {
      const service = await loadService()
      api.getConversation.mockResolvedValue({
        ...SERVER_CONVERSATION,
        provider: 'lab',
        thinking: 'high',
        messages: [
          { id: 'm1', role: 'user', content: 'q', timestamp: '2026-12-10T08:00:00+00:00', quoted_text: 'H(X)' },
          {
            id: 'm2',
            role: 'assistant',
            content: 'partial',
            timestamp: '2026-12-10T08:00:05+00:00',
            model: 'gpt-5',
            provider: 'lab',
            steps: [{ kind: 'note', id: 'n1', text: 'Reading' }],
            status: 'failed',
            error: 'boom',
            error_kind: null,
            rewrite_of: 'Old paragraph',
          },
        ],
      })

      const session = await service.getSession('c1')

      expect(session?.model).toBe('gpt-5')
      expect(session?.provider).toBe('lab')
      expect(session?.thinking).toBe('high')
      expect(session?.messages[0]).toMatchObject({ id: 'm1', quotedText: 'H(X)' })
      expect(session?.messages[0].timestamp).toEqual(new Date('2026-12-10T08:00:00Z'))
      expect(session?.messages[1]).toMatchObject({
        model: 'gpt-5',
        provider: 'lab',
        steps: [{ kind: 'note', id: 'n1', text: 'Reading' }],
        status: 'failed',
        error: 'boom',
        rewriteOf: 'Old paragraph',
      })
      expect(session?.messages[1]).not.toHaveProperty('errorKind')
    })

    it('maps parent ids and token usage from the server and back', async () => {
      const service = await loadService()
      api.getConversation.mockResolvedValue({
        ...SERVER_CONVERSATION,
        messages: [
          { id: 'q1', role: 'user', content: 'q', timestamp: '2026-12-10T08:00:00+00:00', parent_id: null },
          {
            id: 'a1',
            role: 'assistant',
            content: 'a',
            timestamp: '2026-12-10T08:00:05+00:00',
            parent_id: 'q1',
            usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.5 },
          },
        ],
      })
      api.createConversation.mockResolvedValue({ ...SERVER_CONVERSATION, messages: [] })

      const session = await service.getSession('c1')
      expect(session?.messages[1]).toMatchObject({
        parentId: 'q1',
        usage: { promptTokens: 10, completionTokens: 5, cost: 0.5 },
      })
      expect(session?.messages[0]).toHaveProperty('parentId', null)

      await service.createSession('note-1', {
        title: 't',
        messages: [
          message('q1', 'user', 'q', { parentId: null }),
          message('a1', 'assistant', 'a', {
            parentId: 'q1',
            usage: { promptTokens: 10, completionTokens: 5 },
          }),
        ],
      })
      const [body] = api.createConversation.mock.calls[0]
      expect(body.messages[1]).toMatchObject({
        parent_id: 'q1',
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })
      expect(body.messages[0]).toMatchObject({ parent_id: null })
    })

    it('keeps an omitted legacy parent for timeline normalization and omits it when saving', async () => {
      const service = await loadService()
      api.getConversation.mockResolvedValue({
        ...SERVER_CONVERSATION,
        messages: [
          { id: 'legacy-q', role: 'user', content: 'old question', timestamp: '2026-12-10T08:00:00+00:00' },
          {
            id: 'legacy-a',
            role: 'assistant',
            content: 'old answer',
            timestamp: '2026-12-10T08:00:05+00:00',
          },
        ],
      })
      api.createConversation.mockResolvedValue({ ...SERVER_CONVERSATION, messages: [] })

      const session = await service.getSession('c1')
      expect(session?.messages[0]).not.toHaveProperty('parentId')
      expect(session?.messages[1]).not.toHaveProperty('parentId')
      expect(normalizeChatTree(session?.messages ?? []).map((m) => [m.id, m.parentId])).toEqual([
        ['legacy-q', null],
        ['legacy-a', 'legacy-q'],
      ])

      await service.createSession('note-1', { title: 't', messages: session?.messages ?? [] })
      const [body] = api.createConversation.mock.calls[0]
      expect(body.messages[0]).not.toHaveProperty('parent_id')
      expect(body.messages[1]).not.toHaveProperty('parent_id')
    })

    it('stores non-finite token usage as zero so appends stay valid', async () => {
      const service = await loadService()
      api.createConversation.mockResolvedValue({ ...SERVER_CONVERSATION, messages: [] })

      await service.createSession('note-1', {
        title: 't',
        messages: [
          message('q1', 'user', 'q'),
          message('a1', 'assistant', 'a', {
            parentId: 'q1',
            usage: {
              promptTokens: Number.NaN,
              completionTokens: Number.POSITIVE_INFINITY,
              cost: Number.NaN,
            },
          }),
        ],
      })

      const [body] = api.createConversation.mock.calls[0]
      expect(body.messages[1].usage).toEqual({ prompt_tokens: 0, completion_tokens: 0 })
    })

    it('maps feedback from the server and stores, updates and clears it through the API', async () => {
      const service = await loadService()
      api.getConversation.mockResolvedValue({
        ...SERVER_CONVERSATION,
        messages: [
          {
            id: 'a1',
            role: 'assistant',
            content: 'answer',
            timestamp: '2026-12-10T08:00:05+00:00',
            feedback_rating: 'down',
            feedback_reason: 'missed the proof',
          },
          { id: 'a2', role: 'assistant', content: 'other', timestamp: '2026-12-10T08:00:06+00:00' },
        ],
      })
      api.setConversationMessageFeedback.mockResolvedValueOnce({ message_id: 'a1', rating: 'up', reason: null })
      api.setConversationMessageFeedback.mockResolvedValueOnce({
        message_id: 'a1',
        rating: 'down',
        reason: 'too long',
      })
      api.clearConversationMessageFeedback.mockResolvedValue({ message_id: 'a1', rating: null, reason: null })

      const session = await service.getSession('c1')
      expect(session?.messages[0].feedback).toEqual({ rating: 'down', reason: 'missed the proof' })
      expect(session?.messages[1]).not.toHaveProperty('feedback')

      await expect(service.setMessageFeedback('c1', 'a1', 'up')).resolves.toEqual({ rating: 'up' })
      expect(api.setConversationMessageFeedback).toHaveBeenNthCalledWith(1, 'c1', 'a1', { rating: 'up' })
      await expect(service.setMessageFeedback('c1', 'a1', 'down', 'too long')).resolves.toEqual({
        rating: 'down',
        reason: 'too long',
      })
      expect(api.setConversationMessageFeedback).toHaveBeenNthCalledWith(2, 'c1', 'a1', {
        rating: 'down',
        reason: 'too long',
      })
      await expect(service.clearMessageFeedback('c1', 'a1')).resolves.toBeUndefined()
      expect(api.clearConversationMessageFeedback).toHaveBeenCalledWith('c1', 'a1')
    })

    it('exports the current branch and saves it as a note through the API', async () => {
      const service = await loadService()
      api.exportConversation.mockResolvedValue({ file_name: 'Entropy.md', content: '# Entropy\n' })
      api.saveConversationAsNote.mockResolvedValue({ task_id: 'chat-1', file_name: 'Entropy.md', title: 'Entropy' })

      await expect(service.exportConversation('c1', 'a2')).resolves.toEqual({
        fileName: 'Entropy.md',
        content: '# Entropy\n',
      })
      await expect(service.saveConversationAsNote('c1', 'a2')).resolves.toEqual({
        taskId: 'chat-1',
        fileName: 'Entropy.md',
        title: 'Entropy',
      })
      expect(api.exportConversation).toHaveBeenCalledWith('c1', 'a2')
      expect(api.saveConversationAsNote).toHaveBeenCalledWith('c1', 'a2')
    })

    it('maps source scope, conversation instruction, attachments and used sources both ways', async () => {
      const service = await loadService()
      const scope = { note_ids: ['note-1'], course_ids: ['course-1'] }
      const attachment = {
        id: 'att-1',
        name: 'notes.txt',
        mime_type: 'text/plain',
        kind: 'text' as const,
        size: 12,
      }
      const source = { kind: 'course' as const, id: 'course-1', label: 'Biology' }
      api.listConversations.mockResolvedValue([
        {
          ...SERVER_CONVERSATION,
          message_count: 2,
          resource_scope: scope,
          custom_instruction: 'Answer briefly.',
        },
      ])
      api.getConversation.mockResolvedValue({
        ...SERVER_CONVERSATION,
        resource_scope: scope,
        custom_instruction: 'Answer briefly.',
        messages: [
          { id: 'u1', role: 'user', content: 'q', timestamp: '2026-12-10T08:00:00+00:00', attachments: [attachment] },
          {
            id: 'a1',
            role: 'assistant',
            content: 'a',
            timestamp: '2026-12-10T08:00:05+00:00',
            sources: [{ ...source, truncated: true }],
            truncated: true,
            output_truncated: true,
          },
        ],
      })
      api.createConversation.mockResolvedValue({ ...SERVER_CONVERSATION, messages: [] })

      const summaries = await service.getSessionsForNote('note-1')
      expect(summaries[0]).toMatchObject({ resourceScope: scope, customInstruction: 'Answer briefly.' })

      const session = await service.getSession('c1')
      expect(session).toMatchObject({ resourceScope: scope, customInstruction: 'Answer briefly.' })
      expect(session?.messages[0].attachments).toEqual([attachment])
      expect(session?.messages[1].sources).toEqual([{ ...source, truncated: true }])
      expect(session?.messages[1].truncated).toBe(true)
      expect(session?.messages[1].outputTruncated).toBe(true)

      await service.createSession('note-1', {
        title: 't',
        resourceScope: scope,
        customInstruction: 'Answer briefly.',
        messages: session?.messages ?? [],
      })
      const [body] = api.createConversation.mock.calls[0]
      expect(body).toMatchObject({
        resource_scope: scope,
        custom_instruction: 'Answer briefly.',
      })
      expect(body.messages[0].attachments).toEqual([attachment])
      expect(body.messages[1].sources).toEqual([{ ...source, truncated: true }])
      expect(body.messages[1].truncated).toBe(true)
      expect(body.messages[1].output_truncated).toBe(true)
    })

    it('reports a conversation that no longer exists as null and passes other failures on', async () => {
      const service = await loadService()
      api.getConversation.mockRejectedValueOnce(new ApiError('Conversation not found', 404, 'Not Found'))
      api.getConversation.mockRejectedValueOnce(new ApiError('Server error', 500, 'Internal Server Error'))

      await expect(service.getSession('gone')).resolves.toBeNull()
      await expect(service.getSession('broken')).rejects.toThrow('Server error')
    })
  })

  describe('writing', () => {
    const turn = [
      message('welcome-less', 'user', 'q', { quotedText: 'H(X)' }),
      message('m2', 'assistant', 'a', {
        model: 'gpt-5',
        provider: 'lab',
        steps: [{ kind: 'note', id: 'n1', text: 'Reading' }],
        rewriteOf: 'Old paragraph',
        status: 'stopped',
      }),
    ]

    it('creates a conversation for a note with its first turn, leaving the greeting out', async () => {
      const service = await loadService()
      api.createConversation.mockResolvedValue({ ...SERVER_CONVERSATION, messages: [] })

      const session = await service.createSession('note-1', {
        title: 'Entropy',
        model: 'gpt-5',
        messages: [message('1', 'assistant', 'Hello!'), ...turn],
      })

      const [body] = api.createConversation.mock.calls[0]
      expect(api.appendConversationMessages).not.toHaveBeenCalled()
      expect(body).toMatchObject({ title: 'Entropy', note_id: 'note-1', model: 'gpt-5' })
      expect(body.messages.map((m: { id: string }) => m.id)).toEqual(['welcome-less', 'm2'])
      expect(body.messages[0]).toMatchObject({ role: 'user', content: 'q', quoted_text: 'H(X)' })
      expect(body.messages[1]).toMatchObject({
        model: 'gpt-5',
        provider: 'lab',
        steps: [{ kind: 'note', id: 'n1', text: 'Reading' }],
        rewrite_of: 'Old paragraph',
        status: 'stopped',
        created_at: '2026-12-10T08:00:00.000Z',
      })
      expect(session.id).toBe('c1')
    })

    it('flags a rebuilt conversation as current activity while normal creates keep their history dates', async () => {
      const service = await loadService()
      api.createConversation.mockResolvedValue({ ...SERVER_CONVERSATION, messages: [] })

      await service.createSession('note-1', { title: 'Normal', messages: turn })
      await service.createSession('note-1', { title: 'Rebuild', messages: turn, rebuild: true })

      expect(api.createConversation.mock.calls[0][0]).not.toHaveProperty('rebuild')
      expect(api.createConversation.mock.calls[1][0]).toMatchObject({ rebuild: true })
    })

    it('appends a turn, replacing the failed one on retry', async () => {
      const service = await loadService()
      api.appendConversationMessages.mockResolvedValue({ ...SERVER_CONVERSATION, message_count: 2 })

      const summary = await service.appendTurn('c1', turn, { title: 'New title', model: 'gpt-5', replaceFrom: 'old-q' })

      const [id, body] = api.appendConversationMessages.mock.calls[0]
      expect(id).toBe('c1')
      expect(body).toMatchObject({ title: 'New title', model: 'gpt-5', replace_from: 'old-q' })
      expect(body.messages).toHaveLength(2)
      expect(summary.messageCount).toBe(2)
    })

    it('persists a 150-message rebuild through createSession in parent-first batches bounded by 100', async () => {
      const service = await loadService()
      const stored = new Map<string, string | null>()
      const accept = (items: Array<{ id: string; parent_id?: string | null }>) => {
        expect(items.length).toBeLessThanOrEqual(100)
        for (const item of items) {
          if (item.parent_id && !stored.has(item.parent_id)) {
            throw new ApiError('Unknown parent message', 422, 'Unprocessable Entity')
          }
          stored.set(item.id, item.parent_id ?? null)
        }
      }
      api.createConversation.mockImplementation(async (body: any) => {
        accept(body.messages)
        return { ...SERVER_CONVERSATION, id: 'rebuilt-1', messages: [] }
      })
      api.appendConversationMessages.mockImplementation(async (_id: string, body: any) => {
        accept(body.messages)
        return { ...SERVER_CONVERSATION, id: 'rebuilt-1', message_count: stored.size }
      })
      const chain = Array.from({ length: 150 }, (_, index) =>
        message(`m${index}`, index % 2 === 0 ? 'user' : 'assistant', `message ${index}`, {
          parentId: index === 0 ? null : `m${index - 1}`,
          timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
        }),
      )

      const session = await service.createSession('note-1', {
        title: 'Long rebuild',
        messages: [...chain].reverse(),
      })

      expect(api.createConversation).toHaveBeenCalledTimes(1)
      expect(api.appendConversationMessages).toHaveBeenCalledTimes(1)
      const created = api.createConversation.mock.calls[0][0].messages
      const appended = api.appendConversationMessages.mock.calls[0][1].messages
      expect(created.map((item: any) => item.id)).toEqual(chain.slice(0, 100).map((item) => item.id))
      expect(appended.map((item: any) => item.id)).toEqual(chain.slice(100).map((item) => item.id))
      expect(stored.size).toBe(150)
      expect(stored.get('m0')).toBeNull()
      for (let index = 1; index < 150; index += 1) {
        expect(stored.get(`m${index}`)).toBe(`m${index - 1}`)
      }
      expect(session.messages.map((item) => item.id)).toEqual(chain.map((item) => item.id))
    })

    it('reports the created conversation and remaining messages when a rebuild batch fails', async () => {
      const service = await loadService()
      const stored = new Map<string, string | null>()
      api.createConversation.mockImplementation(async (body: any) => {
        for (const item of body.messages) stored.set(item.id, item.parent_id ?? null)
        return { ...SERVER_CONVERSATION, messages: [] }
      })
      api.appendConversationMessages.mockRejectedValueOnce(new Error('offline'))
      const chain = Array.from({ length: 150 }, (_, index) =>
        message(`m${index}`, index % 2 === 0 ? 'user' : 'assistant', `message ${index}`, {
          parentId: index === 0 ? null : `m${index - 1}`,
        }),
      )

      let failure: unknown
      try {
        await service.createSession('note-1', { title: 'Long rebuild', messages: chain })
      } catch (error) {
        failure = error
      }

      expect(failure).toBeInstanceOf(service.PartialSessionCreateError)
      const partial = failure as InstanceType<typeof service.PartialSessionCreateError>
      expect(partial.session.id).toBe('c1')
      expect(partial.remainingMessages.map((item) => item.id)).toEqual(chain.slice(100).map((item) => item.id))
      expect(stored.size).toBe(100)
      expect(stored.has('m0')).toBe(true)
      expect(stored.has('m49')).toBe(true)
      expect(stored.has('m149')).toBe(false)
    })

    it('renames, changes the model and deletes through the API', async () => {
      const service = await loadService()

      await service.renameSession('c1', 'Better')
      await service.setSessionModel('c1', 'gpt-5', 'lab', 'high')
      await service.setSessionModel('c1', 'gpt-5')
      await service.deleteSession('c1')

      expect(api.updateConversation).toHaveBeenNthCalledWith(1, 'c1', { title: 'Better' })
      expect(api.updateConversation).toHaveBeenNthCalledWith(2, 'c1', {
        model: 'gpt-5',
        provider: 'lab',
        thinking: 'high',
      })
      expect(api.updateConversation).toHaveBeenNthCalledWith(3, 'c1', {
        model: 'gpt-5',
        provider: '',
        thinking: '',
      })
      expect(api.deleteConversation).toHaveBeenCalledWith('c1')
    })

    it('stores and clears a conversation source scope and custom instruction', async () => {
      const service = await loadService()
      const scope = { note_ids: ['n1'], course_ids: ['c1'] }

      await service.setSessionExtras('c1', { resourceScope: scope, customInstruction: 'Be brief.' })
      await service.setSessionExtras('c1', { resourceScope: null, customInstruction: null })
      await service.setSessionExtras('c1', {})

      expect(api.updateConversation).toHaveBeenCalledTimes(2)
      expect(api.updateConversation).toHaveBeenNthCalledWith(1, 'c1', {
        resource_scope: scope,
        custom_instruction: 'Be brief.',
      })
      expect(api.updateConversation).toHaveBeenNthCalledWith(2, 'c1', {
        resource_scope: null,
        custom_instruction: null,
      })
    })

    it('lets failures reach the caller', async () => {
      const service = await loadService()
      api.deleteConversation.mockRejectedValue(new ApiError('Server error', 500, 'Internal Server Error'))

      await expect(service.deleteSession('c1')).rejects.toThrow('Server error')
    })
  })

  describe('import of the browser-only history', () => {
    type ImportBody = {
      import_id?: string
      import_last_message_at?: string
      note_id: string
      title: string
      messages: ConversationMessageInput[]
    }
    function stored({ import_id, note_id, title, messages }: ImportBody) {
      return {
        ...SERVER_CONVERSATION,
        id: import_id ?? SERVER_CONVERSATION.id,
        note_id,
        title,
        messages: messages.map((message, index) => ({
          ...message,
          timestamp: message.created_at ?? SERVER_CONVERSATION.date,
          parent_id: messages[index - 1]?.id ?? null,
        })),
      }
    }

    beforeEach(() => {
      api.createConversation.mockReset().mockImplementation(stored)
      api.listConversations.mockReset().mockResolvedValue([])
      api.appendConversationMessages.mockReset()
      api.getConversation.mockReset()
    })

    function store(sessions: unknown[]) {
      localStorage.setItem('swl_chat_sessions', JSON.stringify(sessions))
    }

    function legacy(id: string, noteId: string, updatedAt: number, messages: unknown[]) {
      return { id, noteId, title: `Chat ${id}`, messages, createdAt: updatedAt, updatedAt }
    }

    const messages = [
      { id: 'msg_1_aaa', role: 'user', content: 'q', timestamp: '2026-12-09T08:00:00.000Z', quotedText: 'ctx' },
      {
        id: 'msg_2_bbb',
        role: 'assistant',
        content: 'a',
        timestamp: '2026-12-09T08:00:09.000Z',
        steps: [{ kind: 'note', id: 'n', text: 't' }],
        rewriteOf: 'Old',
      },
    ]

    function longHistory(count: number) {
      const turns = Array.from({ length: count }, (_, i) => ({
        ...messages[i % 2],
        id: 'original-' + i,
        content: '第' + i + '条',
        timestamp: new Date(Date.UTC(2026, 11, 1, 10, 0, i)).toISOString(),
        ...(i === 99 || i === 101
          ? { status: 'failed', errorKind: 'insufficient_tokens', error: 'out of tokens' }
          : {}),
      }))
      store([legacy('long', 'note-1', 100, turns)])
      return turns
    }

    function server() {
      let data: ImportBody
      api.createConversation.mockImplementation(async (body: ImportBody) => {
        data = structuredClone(body)
        return stored(data)
      })
      api.appendConversationMessages.mockImplementation(async (id, { messages }) => {
        expect(id).toBe(data.import_id)
        data.messages.push(...structuredClone(messages))
        return { ...stored(data), message_count: data.messages.length }
      })
      api.getConversation.mockImplementation(async (id) => {
        expect(id).toBe(data.import_id)
        return stored(data)
      })
      return () => data
    }

    it.each([99, 100, 101, 120, 200, 243])('moves %i messages in order and preserves failed replies', async (count) => {
      const original = longHistory(count)
      const read = server()
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      const writes = [
        api.createConversation.mock.calls[0][0],
        ...api.appendConversationMessages.mock.calls.map(([, b]) => b),
      ]
      expect(writes.map((body) => body.messages.length)).toEqual(
        Array.from({ length: Math.ceil(count / 100) }, (_, i) => Math.min(100, count - i * 100)),
      )
      expect(read().messages.map((m) => m.id)).toEqual(original.map((m) => m.id))
      expect(read().messages.map((m) => m.content)).toEqual(original.map((m) => m.content))
      expect(read().messages.map((m) => m.created_at)).toEqual(original.map((m) => m.timestamp))
      expect(read().import_last_message_at).toBe(original[count - 1].timestamp)
      expect(read().import_id).toBeTruthy()
      if (count >= 100) {
        expect(read().messages[99]).toMatchObject({
          status: 'failed',
          error: 'out of tokens',
          error_kind: 'insufficient_tokens',
          steps: messages[1].steps,
        })
      }
      if (count > 101) expect(read().messages[101].status).toBe('failed')
      expect(localStorage.length).toBe(0)
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      expect(api.createConversation).toHaveBeenCalledTimes(1)
    })

    it.each(['create', 'append', 'final', 'before-append'])(
      'recovers an interruption at %s without replaying saved batches',
      async (where) => {
        const original = longHistory(219)
        const raw = localStorage.getItem('swl_chat_sessions')
        const read = server()
        const apiCall = where === 'create' ? api.createConversation : api.appendConversationMessages
        const persist = apiCall.getMockImplementation()
        if (!persist) throw new Error('Missing server fixture')
        if (where === 'final') apiCall.mockImplementationOnce(persist)
        apiCall.mockImplementationOnce(async (...args) => {
          if (where !== 'before-append') await persist(...args)
          throw new Error('disconnected')
        })
        await expect((await loadService()).importLegacySessions()).rejects.toThrow('disconnected')
        expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
        expect(read().import_id).toBeTruthy()
        expect(read().import_last_message_at).toBe(original[218].timestamp)
        await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
        expect(read().messages.map((m) => m.id)).toEqual(original.map((m) => m.id))
        expect(read().messages.map((m) => m.created_at)).toEqual(original.map((m) => m.timestamp))
        expect(localStorage.length).toBe(0)
        expect(api.createConversation).toHaveBeenCalledTimes(1)
        expect(api.appendConversationMessages).toHaveBeenCalledTimes(where === 'before-append' ? 3 : 2)
      },
    )

    it.each([2, 100, 120])(
      'retries %i messages with the original id and activity after capacity becomes available',
      async (count) => {
        const original = longHistory(count)
        const raw = localStorage.getItem('swl_chat_sessions')
        const read = server()
        const first = await loadService()
        api.createConversation.mockRejectedValueOnce(new ApiError('Outside history limit', 409, 'Conflict'))
        await expect(first.importLegacySessions()).resolves.toBe(1)
        expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
        expect(api.appendConversationMessages).not.toHaveBeenCalled()
        const retry = await loadService()
        api.getConversation.mockRejectedValueOnce(new ApiError('Not found', 404, 'Not Found'))
        await expect(retry.importLegacySessions()).resolves.toBe(0)
        expect(read().import_id).toBe(api.createConversation.mock.calls[0][0].import_id)
        expect(read().import_last_message_at).toBe(original[count - 1].timestamp)
        expect(read().messages.map((m) => m.created_at)).toEqual(original.map((m) => m.timestamp))
        expect(localStorage.length).toBe(0)
      },
    )

    it.each([2, 101, 1103])(
      'checks the whole normalized clock across batches after losing the first response (%i)',
      async (count) => {
        const original = longHistory(count)
        original.forEach((m, i) => {
          m.timestamp = i === 0 ? '2022-04-15T05:20:01.000Z' : '2022-04-15T05:20:00.000Z'
        })
        store([legacy('clock', 'note-1', 1, original)])
        const raw = localStorage.getItem('swl_chat_sessions')
        const read = server()
        const persist = api.createConversation.getMockImplementation()
        if (!persist) throw new Error('Missing create fixture')
        api.createConversation.mockImplementationOnce(async (body) => {
          await persist(body)
          throw new Error('connection lost')
        })
        await expect((await loadService()).importLegacySessions()).rejects.toThrow('connection lost')
        expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
        api.getConversation.mockImplementation(async (id) => {
          expect(id).toBe(read().import_id)
          const detail = stored(read())
          detail.messages.forEach((m, i) => {
            m.timestamp = '2022-04-15T05:20:01.' + String(i).padStart(6, '0') + '+00:00'
          })
          return detail
        })
        await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
        expect(api.createConversation).toHaveBeenCalledTimes(1)
        expect(read().messages.map((m) => m.id)).toEqual(original.map((m) => m.id))
        expect(localStorage.length).toBe(0)
      },
    )

    it.each(['00.000000', '01.000000', '01.000002', '01.001000'])(
      'preserves the original when a backward clock was changed to an unexpected time (%s)',
      async (seconds) => {
        const original = longHistory(101)
        original[0].timestamp = '2022-04-15T05:20:01.000Z'
        original[1].timestamp = '2022-04-15T05:20:00.000Z'
        store([legacy('clock', 'note-1', 1, original)])
        const raw = localStorage.getItem('swl_chat_sessions')
        api.createConversation.mockImplementationOnce(async (body: ImportBody) => {
          const created = stored(body)
          created.messages[1].timestamp = '2022-04-15T05:20:' + seconds + 'Z'
          return created
        })
        await expect((await loadService()).importLegacySessions()).resolves.toBe(1)
        expect(api.appendConversationMessages).not.toHaveBeenCalled()
        expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
      },
    )

    /**
     * A server whose clock is 90 seconds behind the browser. Like `stamp_messages` and `plan_inserts`, it stores no
     * time later than its own clock and advances a time that does not follow its predecessor by one microsecond.
     */
    function slowerClockServer() {
      let data: ImportBody
      let now = Date.parse('2026-12-01T09:58:30.000Z') * 1000
      const times: number[] = []
      function stamp(batch: ConversationMessageInput[]) {
        now += 1_000_000
        let previous = -Infinity
        for (const { created_at } of batch) {
          previous = Math.max(Math.min(created_at ? Date.parse(created_at) * 1000 : now, now), previous + 1)
          times.push(Math.max(previous, (times.at(-1) ?? -Infinity) + 1))
        }
      }
      function detail() {
        const conversation = stored(data)
        conversation.messages.forEach((message, index) => {
          const milliseconds = new Date(Math.floor(times[index] / 1000)).toISOString().slice(0, -1)
          message.timestamp = milliseconds + String(times[index] % 1000).padStart(3, '0') + '+00:00'
        })
        return conversation
      }
      api.createConversation.mockImplementation(async (body: ImportBody) => {
        data = structuredClone(body)
        stamp(data.messages)
        return detail()
      })
      api.appendConversationMessages.mockImplementation(async (_id, { messages }) => {
        stamp(messages)
        data.messages.push(...structuredClone(messages))
        return { ...detail(), message_count: data.messages.length }
      })
      api.getConversation.mockImplementation(async () => detail())
      return () => data.messages.map((message) => message.id)
    }

    it.each([2, 101, 230])(
      'confirms a history from a browser clock ahead of the server and uploads it once (%i)',
      async (count) => {
        const original = longHistory(count)
        const savedIds = slowerClockServer()
        await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
        expect(savedIds()).toEqual(original.map((m) => m.id))
        expect(localStorage.length).toBe(0)
        await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
        expect(api.createConversation).toHaveBeenCalledTimes(1)
        expect(api.appendConversationMessages).toHaveBeenCalledTimes(Math.ceil(count / 100) - 1)
      },
    )

    it('resumes a clock-ahead history after a lost append and keeps the original until it is complete', async () => {
      const original = longHistory(101)
      const raw = localStorage.getItem('swl_chat_sessions')
      const savedIds = slowerClockServer()
      api.appendConversationMessages.mockRejectedValueOnce(new Error('offline'))
      await expect((await loadService()).importLegacySessions()).rejects.toThrow('offline')
      expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      expect(savedIds()).toEqual(original.map((m) => m.id))
      expect(api.createConversation).toHaveBeenCalledTimes(1)
      expect(localStorage.length).toBe(0)
    })

    it.each(['id', 'owner', 'title', 'partial', 'content', 'parent', 'failure', 'steps', 'timestamp'])(
      'refuses to continue when the saved %s differs, even with another matching list entry',
      async (change) => {
        longHistory(120)
        const raw = localStorage.getItem('swl_chat_sessions')
        const read = server()
        api.appendConversationMessages.mockRejectedValueOnce(new Error('offline'))
        await expect((await loadService()).importLegacySessions()).rejects.toThrow('offline')
        const other = stored(read())
        api.listConversations.mockResolvedValueOnce([{ ...other, id: 'another', message_count: 100 }])
        const candidate = structuredClone(other)
        if (change === 'id') candidate.id = 'another'
        if (change === 'owner') candidate.note_id = 'note-2'
        if (change === 'title') candidate.title = 'renamed'
        if (change === 'partial') candidate.messages.pop()
        if (change === 'content') candidate.messages[30].content = 'different'
        if (change === 'parent') candidate.messages[30].parent_id = null
        if (change === 'failure') candidate.messages[99].error = 'different'
        if (change === 'steps') candidate.messages[33].steps = []
        if (change === 'timestamp') candidate.messages[52].timestamp = SERVER_CONVERSATION.date
        api.getConversation.mockResolvedValueOnce(candidate)
        await expect((await loadService()).importLegacySessions()).resolves.toBe(1)
        expect(api.createConversation).toHaveBeenCalledTimes(1)
        expect(api.appendConversationMessages).toHaveBeenCalledTimes(1)
        expect(api.listConversations).not.toHaveBeenCalled()
        api.listConversations.mockReset()
        expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
      },
    )

    it('retains the original if append reports success but the final stored messages disagree', async () => {
      longHistory(120)
      const raw = localStorage.getItem('swl_chat_sessions')
      const read = server()
      api.getConversation.mockImplementationOnce(async () => {
        const result = stored(read())
        result.messages[119].content = 'another reply'
        return result
      })
      await expect((await loadService()).importLegacySessions()).resolves.toBe(1)
      expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
    })

    it('keeps a long import on a conflicting first batch and never adopts another conversation', async () => {
      longHistory(120)
      const raw = localStorage.getItem('swl_chat_sessions')
      const service = await loadService()
      api.createConversation.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      await expect(service.importLegacySessions()).resolves.toBe(1)
      expect(api.listConversations).not.toHaveBeenCalled()
      expect(api.appendConversationMessages).not.toHaveBeenCalled()
      expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
    })

    it('uploads the stored sessions oldest first with their original times, then clears the key', async () => {
      const service = await loadService()
      store([legacy('new', 'note-2', 200, messages), legacy('old', 'note-1', 100, messages)])

      await service.importLegacySessions()

      expect(api.createConversation).toHaveBeenCalledTimes(2)
      const [first, second] = api.createConversation.mock.calls.map(([body]) => body)
      expect(first).toMatchObject({ title: 'Chat old', note_id: 'note-1' })
      expect(second).toMatchObject({ title: 'Chat new', note_id: 'note-2' })
      expect(first.messages[0]).toEqual({
        id: 'msg_1_aaa',
        role: 'user',
        content: 'q',
        quoted_text: 'ctx',
        created_at: '2026-12-09T08:00:00.000Z',
      })
      expect(first.messages[1]).toMatchObject({ steps: [{ kind: 'note', id: 'n', text: 't' }], rewrite_of: 'Old' })
      expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
    })

    it('uploads nothing when the browser holds no history, and only once per page load', async () => {
      const service = await loadService()
      await service.importLegacySessions()
      store([legacy('s', 'note-1', 100, messages)])

      await service.importLegacySessions()
      await service.importLegacySessions()

      expect(api.createConversation).not.toHaveBeenCalled()
      expect(localStorage.getItem('swl_chat_sessions')).not.toBeNull()
    })

    it('skips greetings while retaining sessions with invalid messages or missing ownership', async () => {
      const service = await loadService()
      store([
        legacy('empty', 'note-1', 100, []),
        legacy('welcome-only', 'note-1', 110, [{ id: '1', role: 'assistant', content: 'Hello', timestamp: 'x' }]),
        legacy('mixed', 'note-1', 120, [
          { id: 'bad id!', role: 'user', content: 'q', timestamp: 'x' },
          { id: 'ok_1', role: 'system', content: 'q', timestamp: 'x' },
          { id: 'ok_2', role: 'user', content: 7, timestamp: 'x' },
          { id: 'ok_3', role: 'user', content: 'kept', timestamp: 'not a date' },
        ]),
        { ...legacy('no-note', '', 130, messages) },
      ])

      await expect(service.importLegacySessions()).resolves.toBe(2)

      expect(api.createConversation).not.toHaveBeenCalled()
      const remaining = JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')
      expect(remaining.map((item: { id: string }) => item.id)).toEqual(['mixed', 'no-note'])
      expect(remaining[0].messages).toHaveLength(4)
    })

    it('keeps the sessions whose upload failed temporarily and tries them again on the next load', async () => {
      let service = await loadService()
      api.createConversation.mockImplementationOnce(stored)
      api.createConversation.mockRejectedValueOnce(new ApiError('Bad gateway', 502, 'Bad Gateway'))
      store([legacy('a', 'note-1', 100, messages), legacy('b', 'note-1', 200, messages)])

      await expect(service.importLegacySessions()).rejects.toThrow('Bad gateway')

      const kept = JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')
      expect(kept.map((session: { id: string }) => session.id)).toEqual(['b'])
      expect(captureError).toHaveBeenCalled()

      service = await loadService()
      await service.importLegacySessions()
      expect(api.createConversation).toHaveBeenCalledTimes(3)
      expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
    })

    it('reports validation errors and keeps unconfirmed originals', async () => {
      const service = await loadService()
      api.createConversation.mockRejectedValue(new ApiError('Unprocessable', 422, 'Unprocessable Entity'))
      store([legacy('bad', 'note-1', 100, messages)])

      await expect(service.importLegacySessions()).resolves.toBe(1)

      expect(captureError).toHaveBeenCalled()
      expect(localStorage.getItem('swl_chat_sessions')).toContain('msg_1_aaa')
    })

    it('retains the complete step trail on validation errors', async () => {
      const service = await loadService()
      api.createConversation.mockRejectedValueOnce(new ApiError('Too large', 422, 'Unprocessable Entity'))
      store([legacy('big', 'note-1', 100, messages)])
      const original = localStorage.getItem('swl_chat_sessions')
      await expect(service.importLegacySessions()).resolves.toBe(1)
      expect(api.createConversation).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem('swl_chat_sessions')).toBe(original)
    })

    it('moves legacy composite identifiers to their single owning task id', async () => {
      const service = await loadService()
      api.listChatNoteIds.mockResolvedValue({
        'lecture-lecture.md': 'lecture',
        'renamed-note-Old title.md': 'renamed-note',
      })
      store([
        legacy('exact', 'lecture-lecture.md', 100, messages),
        legacy('renamed', 'renamed-note-Old title.md', 200, messages),
      ])

      await expect(service.importLegacySessions()).resolves.toBe(0)

      expect(api.listChatNoteIds).toHaveBeenCalledTimes(1)
      expect(api.createConversation.mock.calls.map(([body]) => body.note_id)).toEqual(['lecture', 'renamed-note'])
      const first = api.createConversation.mock.calls[0][0]
      expect(first.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'msg_1_aaa', content: 'q', quoted_text: 'ctx' }),
          expect.objectContaining({ id: 'msg_2_bbb', content: 'a' }),
        ]),
      )
    })

    it('keeps ambiguous and unknown originals locally while importing verified records', async () => {
      const service = await loadService()
      api.listChatNoteIds.mockResolvedValueOnce({ 'old-extra-note.md': null, 'week-one-第一周.md': 'week-one' })
      const pending = [legacy('collision', 'old-extra-note.md', 200, messages), legacy('unknown', 'ghost-note.md', 300, messages)]
      store([legacy('pure', 'old-extra', 100, messages), ...pending, legacy('exact', 'week-one-第一周.md', 400, messages)])
      await expect(service.importLegacySessions()).resolves.toBe(2)
      expect(api.createConversation.mock.calls.map(([body]) => body.note_id)).toEqual(['old-extra', 'week-one'])
      expect(JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')).toEqual(pending)

      api.listChatNoteIds.mockResolvedValueOnce({ 'old-extra-note.md': 'old' })
      await expect((await loadService()).importLegacySessions()).resolves.toBe(2)
      expect(api.createConversation).toHaveBeenCalledTimes(2)
    })

    it('keeps a confirmed conflict locally across reloads without scanning or uploading again', async () => {
      const original = [legacy('ambiguous', 'week-one-note.md', 100, messages)]
      store(original)
      api.listChatNoteIds.mockResolvedValueOnce({ 'week-one-note.md': null })
      for (let i = 0; i < 3; i++) {
        await expect((await loadService()).importLegacySessions()).resolves.toBe(1)
        expect(JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')).toEqual(original)
      }
      expect(api.listChatNoteIds).toHaveBeenCalledTimes(1)
      expect(api.createConversation).not.toHaveBeenCalled()
    })

    it('retains a missing key until fresh evidence verifies ownership, then imports exactly once', async () => {
      const original = [legacy('waiting', 'week-one-课堂.md', 100, messages)]
      store(original)
      api.listChatNoteIds.mockResolvedValueOnce({})
      await expect((await loadService()).importLegacySessions()).resolves.toBe(1)
      expect(api.createConversation).not.toHaveBeenCalled()
      expect(JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')).toEqual(original)

      api.listChatNoteIds.mockResolvedValueOnce({ 'week-one-课堂.md': 'week-one' })
      api.createConversation.mockImplementationOnce(stored)
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      expect(api.createConversation.mock.calls.map(([body]) => body.note_id)).toEqual(['week-one'])
      expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
    })

    it('does not fetch aliases for sessions that already use a pure task id', async () => {
      const service = await loadService()
      store([legacy('pure', 'note-1', 100, messages)])
      await service.importLegacySessions()
      expect(api.listChatNoteIds).not.toHaveBeenCalled()
      expect(api.createConversation.mock.calls[0][0].note_id).toBe('note-1')
    })

    it('keeps legacy sessions in the browser when the note list cannot be loaded', async () => {
      const service = await loadService()
      api.listChatNoteIds.mockRejectedValueOnce(new ApiError('Bad gateway', 502, 'Bad Gateway'))
      store([legacy('pending', 'lecture-Old title.md', 100, messages)])

      await expect(service.importLegacySessions()).rejects.toThrow('Bad gateway')

      expect(api.createConversation).not.toHaveBeenCalled()
      expect(captureError).toHaveBeenCalled()
      const kept = JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')
      expect(kept.map((session: { id: string }) => session.id)).toEqual(['pending'])
    })

    function exhaustStorage() {
      const key = 'swl_chat_sessions'
      const original = localStorage.getItem(key) ?? ''
      // Fill the jsdom origin's quota, including both keys, before the service reads the sessions.
      localStorage.setItem('padding', 'x'.repeat(5_000_000 - key.length - original.length - 'padding'.length))
      expect(() => localStorage.setItem('probe', 'x')).toThrow(expect.objectContaining({ name: 'QuotaExceededError' }))
      return original
    }

    it('imports a verified short history even when no conflict marker or reservation fits', async () => {
      const service = await loadService()
      const key = 'week-one-' + '长标题笔记'.repeat(11) + '.md'
      const uncertain = legacy('first', 'a-b-note.md', 1, messages)
      store([uncertain, legacy('next', key, 2, messages)])
      exhaustStorage()
      api.listChatNoteIds.mockResolvedValueOnce({ 'a-b-note.md': null, [key]: 'week-one' })
      await expect(service.importLegacySessions()).rejects.toMatchObject({ name: 'QuotaExceededError' })
      expect(api.createConversation).toHaveBeenCalledTimes(1)
      expect(api.createConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          note_id: 'week-one',
          import_id: expect.any(String),
          import_last_message_at: messages[1].timestamp,
        }),
      )
      expect(JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')).toEqual([uncertain])
    })

    it.each([true, false])(
      'verifies the complete atomic import after a lost response at quota (match=%s)',
      async (match) => {
        const original = longHistory(100)
        const raw = exhaustStorage()
        const read = server()
        const persist = api.createConversation.getMockImplementation()
        if (!persist) throw new Error('Missing create fixture')
        api.createConversation.mockImplementationOnce(async (body) => {
          await persist(body)
          throw new Error('response lost')
        })
        await expect((await loadService()).importLegacySessions()).rejects.toThrow('response lost')
        expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
        expect(read().import_id).toBeTruthy()
        expect(read().import_last_message_at).toBe(original[99].timestamp)
        const saved = stored(read())
        if (!match) saved.messages[99].error = 'different failure'
        api.listConversations.mockResolvedValue([{ ...saved, message_count: saved.messages.length }])
        api.getConversation.mockResolvedValue(saved)
        const retry = await loadService()
        api.createConversation.mockRejectedValue(new ApiError('Conflict', 409, 'Conflict'))
        await expect(retry.importLegacySessions()).resolves.toBe(match ? 0 : 1)
        expect(api.getConversation).toHaveBeenCalledWith(saved.id)
        if (match) expect(api.createConversation).toHaveBeenCalledTimes(1)
        expect(api.appendConversationMessages).not.toHaveBeenCalled()
        expect(localStorage.getItem('swl_chat_sessions')).toBe(match ? null : raw)
      },
    )

    it('requires a durable reservation before sending any part of a multi-batch history', async () => {
      const original = longHistory(101)
      const raw = exhaustStorage()
      const read = server()
      await expect((await loadService()).importLegacySessions()).rejects.toMatchObject({ name: 'QuotaExceededError' })
      expect(api.createConversation).not.toHaveBeenCalled()
      expect(api.appendConversationMessages).not.toHaveBeenCalled()
      expect(localStorage.getItem('swl_chat_sessions')).toBe(raw)
      localStorage.removeItem('padding')
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      expect(read().messages.map((m) => m.id)).toEqual(original.map((m) => m.id))
      expect(localStorage.length).toBe(0)
    })

    it('separates a paper and a renamed export whose original file was note.md', async () => {
      const service = await loadService()
      const paper = 'chat-b1bf35aa1963-note.md'
      const exported = 'chat-a5e528366593-note.md'
      api.listChatNoteIds.mockResolvedValueOnce({ [paper]: 'paper/chat-b1bf35aa1963', [exported]: 'chat-a5e528366593' })
      store([legacy('paper', paper, 100, messages), legacy('exported', exported, 200, messages)])
      await expect(service.importLegacySessions()).resolves.toBe(0)
      expect(api.createConversation.mock.calls.map(([body]) => body.note_id)).toEqual(['paper/chat-b1bf35aa1963', 'chat-a5e528366593'])
    })

    it('keeps stored sessions while candidates load and removes them after upload', async () => {
      const service = await loadService()
      let resolveNotes: (notes: Record<string, string>) => void = () => undefined
      api.listChatNoteIds.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNotes = resolve
          }),
      )
      store([legacy('pending', 'lecture-Old title.md', 100, messages)])

      const pending = service.importLegacySessions()
      expect(JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')).toHaveLength(1)

      resolveNotes({ 'lecture-Old title.md': 'lecture' })
      await expect(pending).resolves.toBe(0)

      expect(api.createConversation.mock.calls.map(([body]) => body.note_id)).toEqual(['lecture'])
      expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
    })

    it('keeps a session stored during an upload while removing the uploaded one', async () => {
      const service = await loadService()
      let resolveUpload: () => void = () => undefined
      api.createConversation.mockImplementationOnce(
        (body: ImportBody) =>
          new Promise((resolve) => {
            resolveUpload = () => resolve(stored(body))
          }),
      )
      store([legacy('uploaded', 'note-1', 100, messages)])

      const pending = service.importLegacySessions()
      expect(api.createConversation).toHaveBeenCalledTimes(1)
      const current = JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')
      const added = legacy('added', 'note-2', 200, messages)
      localStorage.setItem('swl_chat_sessions', JSON.stringify([...current, added]))

      resolveUpload()
      await expect(pending).resolves.toBe(0)

      const kept = JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')
      expect(kept.map((session: { id: string }) => session.id)).toEqual(['added'])
    })

    it.each([401, 403, 408, 429])('keeps the complete original on HTTP %i and retries after recovery', async (status) => {
      const service = await loadService()
      store([legacy('pending', 'note-1', 100, messages)])
      const original = localStorage.getItem('swl_chat_sessions')
      api.createConversation.mockRejectedValueOnce(new ApiError('Retry later', status, 'Retry'))
      await expect(service.importLegacySessions()).rejects.toThrow('Retry later')
      expect(api.createConversation).toHaveBeenCalledTimes(1)
      expect(localStorage.getItem('swl_chat_sessions')).toBe(original)

      api.createConversation.mockImplementationOnce(stored)
      await expect(service.importLegacySessions()).resolves.toBe(0)
      expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
    })

    const saved = {
      ...SERVER_CONVERSATION,
      title: 'Chat lost',
      messages: [
        { ...messages[0], quoted_text: 'ctx', parent_id: null },
        { ...messages[1], rewrite_of: 'Old', parent_id: 'msg_1_aaa', steps: [{ text: 't', id: 'n', kind: 'note' }] },
      ],
    }

    it('reconciles a lost response once, including steps, quotes and replies', async () => {
      const first = await loadService()
      store([legacy('lost', 'note-1', 100, messages)])
      api.createConversation.mockRejectedValueOnce(new TypeError('offline'))
      await expect(first.importLegacySessions()).rejects.toThrow('offline')
      expect(localStorage.getItem('swl_chat_sessions')).toContain('msg_2_bbb')

      const next = await loadService()
      const id = api.createConversation.mock.calls[0][0].import_id
      expect(id).toBeTruthy()
      api.getConversation.mockResolvedValueOnce({ ...saved, id })
      await expect(next.importLegacySessions()).resolves.toBe(0)
      expect(api.getConversation).toHaveBeenCalledWith(id)
      expect(api.listConversations).not.toHaveBeenCalled()
      expect(localStorage.length).toBe(0)
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      expect(api.createConversation).toHaveBeenCalledTimes(1)
    })

    it('confirms a complete single upload from a client that had no reserved id', async () => {
      const next = await loadService()
      store([legacy('lost', 'note-1', 100, messages)])
      api.createConversation.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      api.listConversations.mockResolvedValueOnce([{ ...saved, message_count: 2 }])
      api.getConversation.mockResolvedValueOnce(saved)
      await expect(next.importLegacySessions()).resolves.toBe(0)
      expect(api.listConversations).toHaveBeenCalledWith({ noteId: 'note-1' })
      expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
      await expect((await loadService()).importLegacySessions()).resolves.toBe(0)
      expect(api.createConversation).toHaveBeenCalledTimes(1)
    })

    it.each([
      { note_id: 'other' },
      { messages: [saved.messages[0]] },
      { messages: [saved.messages[0], { ...saved.messages[1], content: 'different' }] },
      { messages: [saved.messages[0], { ...saved.messages[1], steps: [] }] },
      { messages: [saved.messages[0], { ...saved.messages[1], parent_id: null }] },
    ])('preserves an unconfirmed 409 when readback differs (%#)', async (change) => {
      const service = await loadService()
      api.createConversation.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      api.listConversations.mockResolvedValueOnce([{ ...saved, message_count: 2 }])
      api.getConversation.mockResolvedValueOnce({ ...saved, ...change })
      store([legacy('lost', 'note-1', 100, messages)])
      const original = localStorage.getItem('swl_chat_sessions')
      await expect(service.importLegacySessions()).resolves.toBe(1)
      expect(localStorage.getItem('swl_chat_sessions')).toBe(original)
    })

    it.each([
      { status: 'failed', error: 'stream interrupted' },
      { status: 'failed', error: 'quota', errorKind: 'insufficient_tokens' },
      { status: 'stopped' },
    ])('requires the original reply state to reconcile a 409 (%#)', async (state) => {
      const service = await loadService()
      const original = legacy('lost', 'note-1', 100, [messages[0], { ...messages[1], ...state }])
      store([original])
      api.createConversation.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      api.listConversations.mockResolvedValueOnce([{ ...saved, message_count: 2 }])
      api.getConversation.mockResolvedValueOnce(saved)
      await expect(service.importLegacySessions()).resolves.toBe(1)
      const sent = api.createConversation.mock.calls[0][0].messages[1]
      expect(sent.status).toBe(state.status)
      expect(sent.error).toBe(state.error)
      expect(sent.error_kind).toBe(state.errorKind)
      expect(localStorage.getItem('swl_chat_sessions')).toBe(JSON.stringify([original]))

      const reload = await loadService()
      api.getConversation.mockRejectedValueOnce(new ApiError('Not found', 404, 'Not Found'))
      api.createConversation.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      api.listConversations.mockResolvedValueOnce([{ ...saved, message_count: 2 }])
      api.getConversation.mockResolvedValueOnce({ ...saved, messages: [saved.messages[0], { ...saved.messages[1], ...sent }] })
      await expect(reload.importLegacySessions()).resolves.toBe(0)
      expect(localStorage.getItem('swl_chat_sessions')).toBeNull()
    })

    it('retains the entire browser copy when a conflict cannot be checked', async () => {
      const service = await loadService()
      api.createConversation.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      api.listConversations.mockResolvedValueOnce([{ ...saved, message_count: 2 }])
      api.getConversation.mockRejectedValueOnce(new ApiError('Offline', 503, 'Service unavailable'))
      store([legacy('lost', 'note-1', 100, messages)])
      const original = localStorage.getItem('swl_chat_sessions')
      await expect(service.importLegacySessions()).rejects.toThrow('Offline')
      expect(localStorage.getItem('swl_chat_sessions')).toBe(original)
    })

    it('keeps a session when only one of its message ids conflicts with stored history', async () => {
      const service = await loadService()
      api.listConversations.mockResolvedValueOnce([{ ...saved, message_count: 1 }])
      const storedMessageIds = new Set(['msg_1_aaa'])
      api.createConversation.mockImplementation(async (body: { messages: Array<{ id: string }> }) => {
        if (body.messages.some((message) => storedMessageIds.has(message.id))) {
          throw new ApiError('Message id is already in use', 409, 'Conflict')
        }
        return { ...SERVER_CONVERSATION, messages: [] }
      })
      store([legacy('partial-conflict', 'note-1', 100, messages)])

      await expect(service.importLegacySessions()).resolves.toBe(1)

      expect(api.createConversation).toHaveBeenCalledTimes(1)
      expect(captureError).toHaveBeenCalled()
      const kept = JSON.parse(localStorage.getItem('swl_chat_sessions') ?? '[]')
      expect(kept.map((session: { id: string }) => session.id)).toEqual(['partial-conflict'])
      expect(kept[0].messages.map((message: { id: string }) => message.id)).toEqual(['msg_1_aaa', 'msg_2_bbb'])
    })

    it('reports and preserves stored history that cannot be read', async () => {
      const service = await loadService()
      localStorage.setItem('swl_chat_sessions', '{not json')

      await expect(service.importLegacySessions()).resolves.toBe(1)

      expect(api.createConversation).not.toHaveBeenCalled()
      expect(captureError).toHaveBeenCalled()
      expect(localStorage.getItem('swl_chat_sessions')).toBe('{not json')
    })
  })
})
