import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ApiError } from '../../services/api/client'
import type { ChatMessage } from '../../types'
import { useChatSessions } from './useChatSessions'
import { chatSlot, rememberContentSlot, writeDraft } from './chatDraft'

vi.mock('react-i18next', () => import('@/test/localeI18n'))

const notifySuccess = vi.hoisted(() => vi.fn())
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess, notifyError: vi.fn() }),
}))

vi.mock('../../services/api', () => ({
  apiService: {
    startTurn: vi.fn(),
    listConversations: vi.fn(),
    appendConversationMessages: vi.fn(),
    createConversation: vi.fn(),
    getConversation: vi.fn(),
    updateConversation: vi.fn(),
    deleteConversation: vi.fn(),
    restoreTrashItem: vi.fn(),
  },
}))

import { apiService } from '../../services/api'

const SERVER_CONVERSATION = {
  id: 'created-1',
  title: 'Follow-up',
  date: '2026-12-10T08:00:00+00:00',
  updated_at: '2026-12-10T08:00:00+00:00',
  note_id: 'note-a',
  model: null,
  messages: [],
}

function message(id: string, role: ChatMessage['role'], content: string, parentId: string | null): ChatMessage {
  return { id, role, content, timestamp: new Date('2026-12-10T08:00:00Z'), parentId }
}

function makeSubmission() {
  return {
    conversationId: 'created-1',
    noteId: 'note-a',
    title: 'Question',
    extras: { resourceScope: null, customInstruction: null },
    seed: [],
    request: {
      turnId: 't',
      model: 'm',
      userMessage: message('q', 'user', 'Question', null),
      create: { title: 'Question', noteId: 'note-a' },
    },
  }
}

function accepted(conversation = SERVER_CONVERSATION) {
  return { conversation, turn: { id: 't', conversationId: conversation.id, status: 'running', parentId: 'q' } }
}

describe('useChatSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(apiService.startTurn as Mock).mockResolvedValue(accepted())
    localStorage.clear()
    ;(apiService.listConversations as Mock).mockResolvedValue([])
  })

  it('opens the conversation holding the last unfinished content instead of the newest one', async () => {
    const recent = { ...SERVER_CONVERSATION, id: 'recent', title: 'Recent' }
    const remembered = { ...SERVER_CONVERSATION, id: 'remembered', title: 'Half written' }
    rememberContentSlot('note-a', chatSlot('remembered', 'note-a'))
    writeDraft(chatSlot('remembered', 'note-a'), 'half a thought')
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([recent, remembered])
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(remembered)
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel: vi.fn() }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe('remembered'))
    expect(apiService.getConversation).toHaveBeenCalledWith('remembered')
  })

  it('stays on the new chat when its slot holds the last unfinished content of the note', async () => {
    const slot = chatSlot(null, 'note-a')
    rememberContentSlot('note-a', slot)
    writeDraft(slot, 'new chat draft')
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION])
    const onRestoreModel = vi.fn()
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel }),
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.activeSessionId).toBeNull()
    expect(apiService.getConversation).not.toHaveBeenCalled()
    expect(onRestoreModel).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a cleared remembered conversation',
      () => {
        rememberContentSlot('note-a', chatSlot('created-1', 'note-a'))
        writeDraft(chatSlot('created-1', 'note-a'), '')
      },
    ],
    [
      'a remembered conversation outside the list',
      () => {
        rememberContentSlot('note-a', chatSlot('removed', 'note-a'))
        writeDraft(chatSlot('removed', 'note-a'), 'orphan draft')
      },
    ],
  ])('falls back to the latest conversation for %s', async (_label, prepare) => {
    prepare()
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION])
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(SERVER_CONVERSATION)
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel: vi.fn() }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id))
  })

  it('lets an explicit conversation selection override the remembered new chat', async () => {
    const slot = chatSlot(null, 'note-a')
    rememberContentSlot('note-a', slot)
    writeDraft(slot, 'new chat draft')
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION])
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(SERVER_CONVERSATION)
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel: vi.fn() }),
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.activeSessionId).toBeNull()
    await act(async () => result.current.selectSession(SERVER_CONVERSATION.id))
    await waitFor(() => expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id))
  })

  it('opens a deep linked conversation before the remembered conversation', async () => {
    const recent = { ...SERVER_CONVERSATION, id: 'recent', title: 'Recent' }
    const linked = { ...SERVER_CONVERSATION, id: 'linked', title: 'Linked' }
    rememberContentSlot('note-a', chatSlot('recent', 'note-a'))
    writeDraft(chatSlot('recent', 'note-a'), 'recent draft')
    ;(apiService.listConversations as Mock).mockResolvedValue([recent, linked])
    ;(apiService.getConversation as Mock).mockImplementation(async (id: string) => (id === 'linked' ? linked : recent))
    const { result } = renderHook(() =>
      useChatSessions({
        noteId: 'note-a',
        openSession: { sessionId: 'linked', nonce: 1 },
        showConversation: vi.fn(),
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
      }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe('linked'))
  })

  it('keeps the initial draft selection and restores the default for New chat', async () => {
    const onRestoreModel = vi.fn()
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel }),
    )
    await waitFor(() => expect(result.current.loading).toBeFalsy())
    expect(onRestoreModel).not.toHaveBeenCalled()

    act(() => result.current.newChat())
    expect(onRestoreModel.mock.calls).toEqual([[null]])
  })

  it('restores the default when opening a conversation without a saved model', async () => {
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION])
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(SERVER_CONVERSATION)
    const onRestoreModel = vi.fn()
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id))
    expect(onRestoreModel.mock.calls).toEqual([[null]])
  })

  it('restores the saved model, source and thinking effort and resets the draft after deleting it', async () => {
    const stored = { ...SERVER_CONVERSATION, model: 'saved-model', provider: 'lab', thinking: 'high' }
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([stored])
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(stored)
    const onRestoreModel = vi.fn()
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe(stored.id))
    expect(onRestoreModel.mock.calls).toEqual([[{ model: 'saved-model', provider: 'lab', thinking: 'high' }]])

    await act(async () => result.current.deleteSession(stored.id))
    expect(result.current.activeSessionId).toBeNull()
    expect(onRestoreModel).toHaveBeenLastCalledWith(null)
  })

  it('restores a saved model without a source with an empty source', async () => {
    const stored = { ...SERVER_CONVERSATION, model: 'saved-model', provider: null, thinking: null }
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([stored])
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(stored)
    const onRestoreModel = vi.fn()
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe(stored.id))
    expect(onRestoreModel.mock.calls).toEqual([[{ model: 'saved-model', provider: '', thinking: '' }]])
  })

  it('saves the model, source and thinking effort together on the active conversation', async () => {
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION])
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(SERVER_CONVERSATION)
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel: vi.fn() }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id))

    await act(async () => result.current.saveModel('saved-model', 'lab', 'high'))

    expect(apiService.updateConversation).toHaveBeenCalledWith('created-1', {
      model: 'saved-model',
      provider: 'lab',
      thinking: 'high',
    })
  })

  it('explains opening and renaming failures while keeping the active conversation', async () => {
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION])
    ;(apiService.getConversation as Mock)
      .mockResolvedValueOnce(SERVER_CONVERSATION)
      .mockRejectedValueOnce(new Error('Service Unavailable'))
    ;(apiService.updateConversation as Mock).mockRejectedValueOnce(new Error(''))
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation: vi.fn(), detach: vi.fn(), onRestoreModel: vi.fn() }),
    )
    await waitFor(() => expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id))

    await act(async () => result.current.selectSession('older'))
    expect(result.current.notice).toBe('Could not load this conversation. Service Unavailable. Try again in a moment.')
    await act(async () => result.current.renameSession(SERVER_CONVERSATION.id, 'Changed'))
    expect(result.current.notice).toBe('Could not rename this conversation. Try again in a moment.')
    expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id)
  })

  it.each(['rename', 'delete', 'save'] as const)(
    'keeps a delayed %s on its originating note during the next history load',
    async (operation) => {
      const recent = { ...SERVER_CONVERSATION, id: 'recent', note_id: 'next', title: '长标题笔记'.repeat(15) }
      let finish!: () => void
      let list!: () => void
      const write = new Promise((resolve) => {
        finish = () => resolve(accepted())
      })
      const nextList = new Promise((resolve) => {
        list = () => resolve([recent])
      })
      ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION]).mockReturnValueOnce(nextList)
      ;(apiService.getConversation as Mock).mockResolvedValueOnce(SERVER_CONVERSATION).mockResolvedValueOnce(recent)
      const method =
        operation === 'rename'
          ? apiService.updateConversation
          : operation === 'delete'
            ? apiService.deleteConversation
            : apiService.startTurn
      ;(method as Mock).mockReturnValueOnce(write)
      const { result, rerender } = renderHook(
        (noteId: string) =>
          useChatSessions({
            noteId,
            showConversation: vi.fn(),
            detach: vi.fn(),
            onRestoreModel: vi.fn(),
          }),
        { initialProps: 'note-a' },
      )
      await waitFor(() => expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id))
      act(() => {
        if (operation === 'rename') void result.current.renameSession(SERVER_CONVERSATION.id, 'Changed')
        else if (operation === 'delete') void result.current.deleteSession(SERVER_CONVERSATION.id)
        else void result.current.submit(makeSubmission())
      })
      await waitFor(() => expect(method).toHaveBeenCalled())
      rerender('next')
      await waitFor(() => expect(apiService.listConversations).toHaveBeenCalledWith({ noteId: 'next' }))
      await act(async () => finish())
      await act(async () => list())
      await waitFor(() => expect(result.current.activeSessionId).toBe('recent'))
      expect(apiService.listConversations).toHaveBeenCalledTimes(2)
      expect(result.current.notice).toBeNull()
    },
  )

  it('lists a saved first turn without reopening it over the next draft on the same note', async () => {
    let finish!: () => void
    ;(apiService.startTurn as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(accepted())
        }),
    )
    const show = vi.fn()
    const { result } = renderHook(() =>
      useChatSessions({
        noteId: 'note-a',
        showConversation: show,
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
      }),
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    act(() => {
      void result.current.submit(makeSubmission())
    })
    await waitFor(() => expect(apiService.startTurn).toHaveBeenCalledTimes(1))
    act(() => result.current.newChat())
    const draft = result.current.activeChatRef.current
    show.mockClear()
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION])
    await act(async () => {
      finish()
    })
    expect(result.current.sessions.map((s) => s.id)).toEqual([SERVER_CONVERSATION.id])
    expect(result.current.activeChatRef.current).toBe(draft)
    expect(result.current.activeSessionId).toBeNull()
    expect(show).not.toHaveBeenCalled()
    ;(apiService.getConversation as Mock).mockResolvedValueOnce(SERVER_CONVERSATION)
    await act(async () => result.current.selectSession(SERVER_CONVERSATION.id))
    expect(result.current.activeSessionId).toBe(SERVER_CONVERSATION.id)
  })

  it('discards errors from a superseded detail and a write on the previous note', async () => {
    const older = { ...SERVER_CONVERSATION, id: 'older' }
    let failDetail!: () => void
    let failRename!: () => void
    ;(apiService.listConversations as Mock).mockResolvedValueOnce([SERVER_CONVERSATION, older])
    ;(apiService.getConversation as Mock)
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failDetail = () => reject(new Error('Unavailable'))
          }),
      )
      .mockResolvedValueOnce(older)
    ;(apiService.updateConversation as Mock).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failRename = () => reject(new Error('Unavailable'))
        }),
    )
    const { result, rerender } = renderHook(
      (noteId: string) =>
        useChatSessions({
          noteId,
          showConversation: vi.fn(),
          detach: vi.fn(),
          onRestoreModel: vi.fn(),
        }),
      { initialProps: 'note-a' },
    )
    await waitFor(() => expect(apiService.getConversation).toHaveBeenCalledWith(SERVER_CONVERSATION.id))
    await act(async () => result.current.selectSession('older'))
    await act(async () => failDetail())
    expect(result.current.activeSessionId).toBe('older')
    expect(result.current.notice).toBeNull()
    act(() => {
      void result.current.renameSession('older', 'Changed')
    })
    rerender('next')
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => failRename())
    expect(result.current.notice).toBeNull()
    expect(apiService.listConversations).toHaveBeenCalledTimes(2)
  })

  it('resumes a partially rebuilt 150-message conversation in place without losing the first 50', async () => {
    const append = apiService.appendConversationMessages as Mock
    const create = apiService.createConversation as Mock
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
    let failAppend = true
    append.mockImplementation(async (id: string, body: any) => {
      if (id === 'gone') throw new ApiError('Conversation not found', 404, 'Not Found')
      if (id === 'created-1' && failAppend) {
        failAppend = false
        throw new Error('offline')
      }
      accept(body.messages)
      return { ...SERVER_CONVERSATION, message_count: stored.size }
    })
    create.mockImplementation(async (body: any) => {
      accept(body.messages)
      return { ...SERVER_CONVERSATION, messages: [] }
    })
    const chain = Array.from({ length: 150 }, (_, index) =>
      message(
        `old-${index}`,
        index % 2 === 0 ? 'user' : 'assistant',
        `message ${index}`,
        index === 0 ? null : `old-${index - 1}`,
      ),
    )
    const { result } = renderHook(() =>
      useChatSessions({
        noteId: 'note-a',
        showConversation: vi.fn(),
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
      }),
    )
    await waitFor(() => expect(apiService.listConversations).toHaveBeenCalled())
    const draft = result.current.activeChatRef.current
    draft.id = 'gone'
    const submission = {
      ...makeSubmission(),
      conversationId: 'gone',
      seed: chain,
      request: { turnId: 'reply', model: 'm', userMessage: message('new', 'user', 'new', 'old-149') },
    }
    ;(apiService.startTurn as Mock).mockRejectedValueOnce(new ApiError('Gone', 404, 'Not Found'))
    await act(async () => {
      await expect(result.current.submit(submission)).rejects.toThrow('offline')
    })
    expect(draft.id).toBe('created-1')
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0][0].rebuild).toBe(true)
    const firstBatch = create.mock.calls[0][0].messages
    expect(firstBatch).toHaveLength(100)
    expect(stored.size).toBe(100)
    const failedBatch = append.mock.calls.find((call) => call[0] === 'created-1')?.[1].messages
    expect(failedBatch).toHaveLength(50)
    const lastMappedId = failedBatch[49].id

    await act(async () => {
      await result.current.submit(submission)
    })
    expect(create).toHaveBeenCalledTimes(1)
    expect(append).toHaveBeenCalledTimes(2)
    expect(append.mock.calls[1][1].messages).toEqual(failedBatch)
    expect(stored.size).toBe(150)
    expect(apiService.startTurn).toHaveBeenLastCalledWith(
      'created-1',
      expect.objectContaining({ user_message: expect.objectContaining({ parent_id: lastMappedId }) }),
      undefined,
    )
  })

  it('requires intentional selection when the latest detail is detached from a stale list', async () => {
    const showConversation = vi.fn()
    ;(apiService.listConversations as Mock).mockResolvedValue([
      { ...SERVER_CONVERSATION, id: 'isolated', note_id: null, message_count: 1 },
      { ...SERVER_CONVERSATION, id: 'stale', message_count: 1 },
    ])
    ;(apiService.getConversation as Mock).mockResolvedValue({
      ...SERVER_CONVERSATION,
      id: 'stale',
      note_id: null,
      messages: [message('old', 'user', 'original', null)],
    })
    const { result } = renderHook(() =>
      useChatSessions({ noteId: 'note-a', showConversation, detach: vi.fn(), onRestoreModel: vi.fn() }),
    )
    await waitFor(() => expect(apiService.getConversation).toHaveBeenCalledWith('stale'))
    expect(result.current.activeChatRef.current.id).toBeNull()
    expect(result.current.sessions).toEqual([])
    expect(showConversation.mock.calls.every(([messages]) => messages.length === 0)).toBe(true)

    await act(async () => result.current.selectSession('stale'))
    expect(result.current.detached).toBe(true)
    expect(showConversation).toHaveBeenLastCalledWith([expect.objectContaining({ content: 'original' })])
  })

  it('opens a searched conversation from another note detached and keeps saving turns into it', async () => {
    const conversation = {
      id: 'conv-x',
      title: 'Real title',
      date: '2026-12-10T08:00:00+00:00',
      updated_at: '2026-12-10T08:00:00+00:00',
      note_id: 'note-b',
      model: null,
      messages: [message('x1', 'user', 'hello', null)],
    }
    ;(apiService.getConversation as Mock).mockResolvedValue(conversation)
    ;(apiService.appendConversationMessages as Mock).mockResolvedValue(conversation)
    const showConversation = vi.fn()
    const { result, rerender } = renderHook(
      (props: {
        noteId: string | null
        openSession: { sessionId: string; nonce: number } | null
        showConversation: (messages: ChatMessage[]) => void
        detach: () => void
        onRestoreModel: (selection: { model: string; provider: string; thinking: string } | null) => void
      }) =>
        useChatSessions({
          noteId: props.noteId,
          openSession: props.openSession,
          showConversation: props.showConversation,
          detach: props.detach,
          onRestoreModel: props.onRestoreModel,
        }),
      {
        initialProps: {
          noteId: 'note-a' as string | null,
          openSession: null,
          showConversation,
          detach: vi.fn(),
          onRestoreModel: vi.fn(),
        },
      },
    )
    await waitFor(() => expect(apiService.listConversations).toHaveBeenCalled())
    expect(result.current.detached).toBe(false)

    rerender({
      noteId: 'note-a',
      openSession: { sessionId: 'conv-x', nonce: 1 },
      showConversation,
      detach: vi.fn(),
      onRestoreModel: vi.fn(),
    })
    await waitFor(() => expect(result.current.detached).toBe(true))
    await waitFor(() =>
      expect(showConversation).toHaveBeenCalledWith([expect.objectContaining({ id: 'x1', role: 'user' })]),
    )
    // The searched conversation sits outside the open note's list; its own summary is shown.
    const summary = result.current.sessions.find((session) => session.id === 'conv-x')
    expect(summary).toMatchObject({ id: 'conv-x', title: 'Real title', noteId: 'note-b' })
    expect(result.current.activeChatRef.current.id).toBe('conv-x')

    await act(async () => {
      await result.current.submit({
        ...makeSubmission(),
        conversationId: 'conv-x',
        noteId: null,
        request: { turnId: 't', model: 'm', userMessage: message('n1', 'user', 'next', 'x1') },
      })
    })
    expect(apiService.startTurn).toHaveBeenCalledWith(
      'conv-x',
      expect.objectContaining({ user_message: expect.objectContaining({ id: 'n1', parent_id: 'x1' }) }),
      undefined,
    )
  })

  it('derives ownership from each loaded conversation when switching between note-bound and detached', async () => {
    const conversation = (id: string, noteId: string | null) => ({
      id,
      title: 'Result for ' + id,
      date: '2026-12-10T08:00:00+00:00',
      updated_at: '2026-12-10T08:00:00+00:00',
      note_id: noteId,
      model: null,
      messages: [message(id + '-m', 'user', 'hello from ' + id, null)],
    })
    ;(apiService.getConversation as Mock).mockImplementation(async (id: string) => {
      const noteId =
        id === 'own'
          ? 'paper/task-a'
          : id === 'by-task'
            ? 'task-a'
            : id === 'prefixed'
              ? 'task-a-other-note.md'
              : id === 'renamed'
                ? 'task-a-stale-name.md'
                : null
      return conversation(id, noteId)
    })
    const { result } = renderHook(() =>
      useChatSessions({
        noteId: 'paper/task-a',
        showConversation: vi.fn(),
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
      }),
    )
    await waitFor(() => expect(apiService.listConversations).toHaveBeenCalled())

    await act(async () => result.current.selectSession('own'))
    expect(result.current.detached).toBe(false)
    await act(async () => result.current.selectSession('detached'))
    expect(result.current.detached).toBe(true)
    await act(async () => result.current.selectSession('own'))
    expect(result.current.detached).toBe(false)
    await act(async () => result.current.selectSession('by-task'))
    expect(result.current.detached).toBe(true)
    // Prefix-shaped identifiers do not establish ownership.
    await act(async () => result.current.selectSession('prefixed'))
    expect(result.current.detached).toBe(true)
    await act(async () => result.current.selectSession('renamed'))
    expect(result.current.detached).toBe(true)
    await act(async () => result.current.selectSession('detached'))
    expect(result.current.detached).toBe(true)
  })

  it('drops an in-flight searched conversation open when the reader switches notes first', async () => {
    let releaseNoteAList: (() => void) | null = null
    const conversation = (id: string, noteId: string | null) => ({
      id,
      title: 'Result for ' + id,
      date: '2026-12-10T08:00:00+00:00',
      updated_at: '2026-12-10T08:00:00+00:00',
      note_id: noteId,
      model: null,
      messages: [message(id + '-m', 'user', 'hello from ' + id, null)],
    })
    ;(apiService.listConversations as Mock).mockImplementation(async ({ noteId }: { noteId: string }) => {
      if (noteId === 'note-a') {
        await new Promise<void>((resolve) => {
          releaseNoteAList = resolve
        })
        return [conversation('own', 'note-a')]
      }
      return [conversation('newest', 'note-b')]
    })
    ;(apiService.getConversation as Mock).mockImplementation(async (id: string) =>
      conversation(id, id === 'global' ? null : 'note-b'),
    )
    const showConversation = vi.fn()
    const { result, rerender } = renderHook(
      (props: { noteId: string | null; openSession: { sessionId: string; nonce: number } | null }) =>
        useChatSessions({
          noteId: props.noteId,
          openSession: props.openSession,
          showConversation,
          detach: vi.fn(),
          onRestoreModel: vi.fn(),
        }),
      {
        initialProps: {
          noteId: 'note-a' as string | null,
          openSession: null as { sessionId: string; nonce: number } | null,
        },
      },
    )
    await waitFor(() => expect(apiService.listConversations).toHaveBeenCalled())

    rerender({ noteId: 'note-a', openSession: { sessionId: 'global', nonce: 1 } })
    await waitFor(() => expect((apiService.listConversations as Mock).mock.calls.length).toBeGreaterThan(1))
    expect(releaseNoteAList).toBeTruthy()
    expect(apiService.getConversation).not.toHaveBeenCalled()

    // The reader moves to another note while the searched open still waits on the first list.
    rerender({ noteId: 'note-b', openSession: { sessionId: 'global', nonce: 1 } })
    await act(async () => {
      releaseNoteAList?.()
    })
    await waitFor(() => expect(apiService.getConversation).toHaveBeenCalledWith('newest'))
    await waitFor(() => expect(result.current.activeChatRef.current.id).toBe('newest'))
    expect(apiService.getConversation).not.toHaveBeenCalledWith('global')
    expect(result.current.detached).toBe(false)
  })

  it('restores a conversation source scope and instruction and resets them for a new chat', async () => {
    const scope = { note_ids: ['note-1'], course_ids: ['course-1'] }
    const summary = {
      ...SERVER_CONVERSATION,
      id: 'conv-scoped',
      note_id: 'note-a',
      title: 'Scoped chat',
      message_count: 1,
      resource_scope: scope,
      custom_instruction: 'Answer in bullet points.',
    }
    ;(apiService.listConversations as Mock).mockResolvedValue([summary])
    ;(apiService.getConversation as Mock).mockResolvedValue({
      ...summary,
      messages: [{ id: 'm1', role: 'user', content: 'hello', timestamp: '2026-12-10T08:00:00+00:00' }],
    })
    const onRestoreSessionExtras = vi.fn()
    const { result } = renderHook(() =>
      useChatSessions({
        noteId: 'note-a',
        showConversation: vi.fn(),
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
        onRestoreSessionExtras,
      }),
    )

    await waitFor(() =>
      expect(onRestoreSessionExtras).toHaveBeenLastCalledWith({
        resourceScope: scope,
        customInstruction: 'Answer in bullet points.',
      }),
    )
    expect(onRestoreSessionExtras).toHaveBeenCalledWith({ resourceScope: null, customInstruction: null })

    act(() => result.current.newChat())
    expect(onRestoreSessionExtras).toHaveBeenLastCalledWith({ resourceScope: null, customInstruction: null })
  })

  it('saves extras to the conversation active when the change was requested', async () => {
    const scope = { note_ids: ['note-1'], course_ids: [] }
    let releaseUpdate: (value: { id: string; title: string }) => void = () => undefined
    ;(apiService.updateConversation as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseUpdate = resolve
        }),
    )
    const { result } = renderHook(() =>
      useChatSessions({
        noteId: 'note-a',
        showConversation: vi.fn(),
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
      }),
    )
    await waitFor(() => expect(apiService.listConversations).toHaveBeenCalled())

    result.current.activeChatRef.current = { id: 'conv-a' }
    const pending = result.current.saveExtras({ resourceScope: scope })
    result.current.activeChatRef.current = { id: 'conv-b' }
    await waitFor(() => expect(apiService.updateConversation).toHaveBeenCalled())
    releaseUpdate({ id: 'conv-a', title: 'A' })
    await act(async () => {
      await pending
    })

    expect(apiService.updateConversation).toHaveBeenCalledWith('conv-a', { resource_scope: scope })
    expect(apiService.updateConversation).not.toHaveBeenCalledWith('conv-b', expect.anything())
  })

  it('creates a conversation with its extras and saves later extras changes to it', async () => {
    const scope = { note_ids: ['note-1'], course_ids: [] }
    ;(apiService.createConversation as Mock).mockResolvedValue({ ...SERVER_CONVERSATION, messages: [] })
    ;(apiService.updateConversation as Mock).mockResolvedValue({ id: 'created-1', title: 'Scoped' })
    const { result } = renderHook(() =>
      useChatSessions({
        noteId: 'note-a',
        showConversation: vi.fn(),
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
      }),
    )
    await waitFor(() => expect(apiService.listConversations).toHaveBeenCalled())

    await act(async () => {
      const submission = makeSubmission()
      await result.current.submit({
        ...submission,
        request: {
          ...submission.request,
          create: { title: 'Scoped', resourceScope: scope, customInstruction: null },
        },
      })
    })
    expect(apiService.startTurn).toHaveBeenCalledWith(
      'created-1',
      expect.objectContaining({ create: expect.objectContaining({ resource_scope: scope, custom_instruction: null }) }),
      undefined,
    )

    await act(async () => {
      await result.current.saveExtras({
        resourceScope: { note_ids: [], course_ids: ['c1'] },
        customInstruction: 'Be brief.',
      })
    })
    expect(apiService.updateConversation).toHaveBeenCalledWith('created-1', {
      resource_scope: { note_ids: [], course_ids: ['c1'] },
      custom_instruction: 'Be brief.',
    })
  })

  describe('operations that finish after the reader returns to the note', () => {
    type Row = Omit<typeof SERVER_CONVERSATION, 'note_id'> & { note_id: string }
    const row = (id: string, note_id = 'note-a'): Row => ({ ...SERVER_CONVERSATION, id, title: id, note_id })
    /** The server's conversations, most recently updated first. */
    let rows: Row[]
    const list = apiService.listConversations as Mock
    const detail = apiService.getConversation as Mock
    const listed = async ({ noteId }: { noteId: string }) => rows.filter((entry) => entry.note_id === noteId)
    const read = async (id: string) => {
      const found = rows.find((entry) => entry.id === id)
      if (!found) throw new ApiError('Not found', 404, 'Not Found')
      return found
    }

    /** A request that stays in flight until the test settles it. */
    function hold<T>(request: Mock, respond: () => T | Promise<T>) {
      let resolve!: () => void
      let reject!: () => void
      request.mockImplementationOnce(
        () =>
          new Promise<T>((done, fail) => {
            resolve = () => done(respond())
            reject = () => fail(new Error('Unavailable'))
          }),
      )
      return { resolve: () => act(async () => resolve()), reject: () => act(async () => reject()) }
    }

    const holdDelete = (id: string) =>
      hold(apiService.deleteConversation as Mock, () => {
        rows = rows.filter((entry) => entry.id !== id)
        return { restorable: true }
      })
    const holdRename = (id: string) =>
      hold(apiService.updateConversation as Mock, () => {
        rows = rows.map((entry) => (entry.id === id ? { ...entry, title: 'Changed' } : entry))
        return {}
      })

    beforeEach(() => {
      rows = []
      list.mockReset().mockImplementation(listed)
      detail.mockReset().mockImplementation(read)
      ;(apiService.deleteConversation as Mock).mockReset()
    })

    async function openNoteA() {
      const show = vi.fn()
      const hook = renderHook(
        (noteId: string) =>
          useChatSessions({ noteId, showConversation: show, detach: vi.fn(), onRestoreModel: vi.fn() }),
        { initialProps: 'note-a' },
      )
      const loaded = () => waitFor(() => expect(hook.result.current.loading).toBe(false))
      await loaded()
      const leave = async () => {
        hook.rerender('note-b')
        await loaded()
      }
      /** Comes back to note A; `settled: false` leaves its history load in flight. */
      const comeBack = async ({ settled = true } = {}) => {
        await act(async () => hook.rerender('note-a'))
        if (settled) await loaded()
      }
      const ids = () => hook.result.current.sessions.map((entry) => entry.id)
      return { ...hook, show, loaded, leave, comeBack, ids }
    }

    it('lists a first turn saved after the return and keeps the new draft', async () => {
      const view = await openNoteA()
      const create = hold(apiService.startTurn as Mock, () => {
        rows = [row('created-1')]
        return accepted(rows[0])
      })
      act(() => {
        void view.result.current.submit(makeSubmission())
      })
      await waitFor(() => expect(apiService.startTurn).toHaveBeenCalled())
      await view.leave()
      await view.comeBack()
      const draft = view.result.current.activeChatRef.current
      view.show.mockClear()
      await create.resolve()
      expect(view.ids()).toEqual(['created-1'])
      expect(view.result.current.activeChatRef.current).toBe(draft)
      expect(view.show).not.toHaveBeenCalled()
      expect(view.result.current.notice).toBeNull()
    })

    it('lists a deletion undone after the return', async () => {
      rows = [row('only')]
      ;(apiService.restoreTrashItem as Mock).mockImplementation(async () => {
        rows = [row('only')]
      })
      const view = await openNoteA()
      const remove = holdDelete('only')
      act(() => void view.result.current.deleteSession('only'))
      await remove.resolve()
      await view.loaded()
      await view.leave()
      await view.comeBack()
      await act(async () => notifySuccess.mock.calls[0][3].onClick())
      expect(view.ids()).toEqual(['only'])
      expect(view.result.current.activeSessionId).toBeNull()
    })

    it('leaves the list of the note on screen alone when another note deletion is undone', async () => {
      rows = [row('only'), row('other', 'note-b')]
      const view = await openNoteA()
      const remove = holdDelete('only')
      act(() => void view.result.current.deleteSession('only'))
      await view.leave()
      await remove.resolve()
      list.mockClear()
      await act(async () => notifySuccess.mock.calls[0][3].onClick())
      expect(view.ids()).toEqual(['other'])
      expect(view.result.current.activeSessionId).toBe('other')
      expect(list).not.toHaveBeenCalled()
    })

    it('shows the new title of a rename finishing after the return', async () => {
      rows = [row('recent')]
      const view = await openNoteA()
      const rename = holdRename('recent')
      act(() => void view.result.current.renameSession('recent', 'Changed'))
      await view.leave()
      await view.comeBack()
      await rename.resolve()
      expect(view.result.current.sessions.map((entry) => entry.title)).toEqual(['Changed'])
      expect(view.result.current.activeSessionId).toBe('recent')
    })

    it.each(['open', 'loading its list', 'loading its detail'])(
      'replaces a conversation deleted after the return while the note is %s',
      async (state) => {
        rows = [row('recent'), row('older')]
        const view = await openNoteA()
        const remove = holdDelete('recent')
        act(() => void view.result.current.deleteSession('recent'))
        await view.leave()
        const stale = [...rows]
        const slow =
          state === 'loading its list'
            ? hold(list, () => stale)
            : state === 'loading its detail'
              ? hold(detail, () => stale[0])
              : null
        await view.comeBack({ settled: !slow })
        await remove.resolve()
        await slow?.resolve()
        await view.loaded()
        expect(view.ids()).toEqual(['older'])
        expect(view.result.current.activeSessionId).toBe('older')
        expect(view.result.current.notice).toBeNull()
      },
    )

    it('removes a conversation deleted after the return and keeps the one the reader selected', async () => {
      rows = [row('recent'), row('older')]
      const view = await openNoteA()
      const remove = holdDelete('recent')
      act(() => void view.result.current.deleteSession('recent'))
      await view.leave()
      await view.comeBack()
      await act(async () => view.result.current.selectSession('older'))
      view.show.mockClear()
      await remove.resolve()
      expect(view.ids()).toEqual(['older'])
      expect(view.result.current.activeSessionId).toBe('older')
      expect(view.show).not.toHaveBeenCalled()
    })

    it('opens the latest remaining conversation when two deletions finish back to back', async () => {
      rows = [row('first'), row('second'), row('third')]
      const view = await openNoteA()
      const removeFirst = holdDelete('first')
      const removeSecond = holdDelete('second')
      act(() => {
        void view.result.current.deleteSession('first')
        void view.result.current.deleteSession('second')
      })
      const stale = rows.slice(1)
      const slow = hold(list, () => stale)
      await removeFirst.resolve()
      await removeSecond.resolve()
      await slow.resolve()
      await view.loaded()
      expect(view.ids()).toEqual(['third'])
      expect(view.result.current.activeSessionId).toBe('third')
      expect(view.result.current.notice).toBeNull()
    })

    it('still opens the latest conversation when a save refreshes the list during the history load', async () => {
      rows = [row('older')]
      const view = await openNoteA()
      act(() => view.result.current.newChat())
      const create = hold(apiService.startTurn as Mock, () => {
        rows = [row('created-1'), ...rows]
        return accepted(rows[0])
      })
      act(() => {
        void view.result.current.submit(makeSubmission())
      })
      await waitFor(() => expect(apiService.startTurn).toHaveBeenCalled())
      await view.leave()
      const slow = hold(list, () => rows)
      await view.comeBack({ settled: false })
      await create.resolve()
      await slow.resolve()
      await view.loaded()
      expect(view.result.current.activeSessionId).toBe('created-1')
      expect(view.ids()).toEqual(['created-1', 'older'])
    })

    it.each(['after', 'before'])(
      'opens from the newer list when the superseded history request fails %s it arrives',
      async (order) => {
        rows = [row('recent')]
        const view = await openNoteA()
        const rename = holdRename('recent')
        act(() => void view.result.current.renameSession('recent', 'Changed'))
        await view.leave()
        const older = hold(list, () => rows)
        const newer = hold(list, () => rows)
        await view.comeBack({ settled: false })
        await rename.resolve()
        if (order === 'after') {
          await newer.resolve()
          await older.reject()
        } else {
          await older.reject()
          await newer.resolve()
        }
        await view.loaded()
        expect(view.result.current.activeSessionId).toBe('recent')
        expect(view.result.current.notice).toBeNull()
      },
    )

    it('reports a history that cannot be loaded when every list request fails', async () => {
      rows = [row('recent')]
      const view = await openNoteA()
      const rename = holdRename('recent')
      act(() => void view.result.current.renameSession('recent', 'Changed'))
      await view.leave()
      const older = hold(list, () => rows)
      const newer = hold(list, () => rows)
      await view.comeBack({ settled: false })
      await rename.resolve()
      await older.reject()
      await newer.reject()
      await view.loaded()
      expect(view.result.current.notice).toBe('Could not load chat history. Unavailable')
    })
  })
})
