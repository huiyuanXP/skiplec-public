import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  startTurn: vi.fn(),
  getConversation: vi.fn(),
  listConversations: vi.fn(async () => []),
  createConversation: vi.fn(),
  appendConversationMessages: vi.fn(),
}))

vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('react-i18next', () => import('@/test/localeI18n'))
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }),
}))
vi.mock('../../lib/analytics', () => ({ trackTokenDeducted: vi.fn(), trackChatMessageSent: vi.fn() }))
vi.mock('../../lib/errors', () => ({
  captureError: vi.fn(),
  toMessage: (error: unknown) => (error instanceof Error ? error.message : 'An unexpected error occurred'),
}))
vi.mock('../../services/agentTurns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/agentTurns')>()),
  followTurn: vi.fn(),
  stopTurn: vi.fn(),
  stopSubmitted: vi.fn(),
}))
vi.mock('../../services/chatHistoryService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/chatHistoryService')>()),
  getSession: vi.fn(),
}))

import { captureError } from '../../lib/errors'
import { followTurn, stopSubmitted, stopTurn, type AgentTurn } from '../../services/agentTurns'
import { ApiClient, ApiError } from '../../services/api/client'
import { registerChatApi, ReplyNotReplaceableError, TurnActiveError } from '../../services/api/chatApi'
import { getSession } from '../../services/chatHistoryService'
import type { ChatMessage } from '../../types'
import { useChatSessions, type Submission } from './useChatSessions'
import { useChatTurn } from './useChatTurn'

type TurnOptions = Parameters<typeof useChatTurn>[0]

function message(id: string, content: string, parentId: string | null = null): ChatMessage {
  return { id, role: 'user', content, timestamp: new Date('2026-12-10T08:00:00Z'), parentId }
}

function makeSubmission(turnId = 'turn-1', seed: ChatMessage[] = []): Submission {
  return {
    conversationId: 'conv-1',
    noteId: 'note-a',
    title: 'Question',
    extras: { resourceScope: null, customInstruction: null },
    seed,
    request: {
      turnId,
      model: 'm',
      userMessage: message('q', 'Question'),
      create: { title: 'Question', noteId: 'note-a' },
    },
  }
}

function turn(overrides: Partial<AgentTurn> = {}): AgentTurn {
  return {
    id: 'turn-1',
    conversationId: 'conv-1',
    status: 'running',
    parentId: 'q',
    model: 'm',
    ...overrides,
  }
}

function sessionWith(messages: ChatMessage[] = [], activeTurn: AgentTurn | null = null) {
  return {
    id: 'conv-1',
    noteId: 'note-a',
    title: 'Chat',
    model: 'm',
    messages,
    createdAt: 1,
    updatedAt: 2,
    activeTurn,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function setup(overrides: Partial<TurnOptions> = {}) {
  let session: string | null = 'conv-1'
  const submit = vi.fn()
  const refresh = vi.fn()
  const finish = vi.fn()
  const conflict = vi.fn()
  const report = vi.fn()
  const delivery = vi.fn()
  const staleRetry = vi.fn()
  const options: TurnOptions = {
    sessionId: () => session,
    submit: submit as unknown as TurnOptions['submit'],
    refresh: refresh as unknown as TurnOptions['refresh'],
    finish: finish as unknown as TurnOptions['finish'],
    conflict: conflict as unknown as TurnOptions['conflict'],
    report: report as unknown as TurnOptions['report'],
    delivery: delivery as unknown as TurnOptions['delivery'],
    staleRetry: staleRetry as unknown as TurnOptions['staleRetry'],
    ...overrides,
  }
  const hook = renderHook((props: TurnOptions) => useChatTurn(props), { initialProps: options })
  return {
    ...hook,
    options,
    submit,
    refresh,
    finish,
    conflict,
    report,
    delivery,
    staleRetry,
    setSession: (id: string | null) => {
      session = id
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(followTurn).mockReturnValue(new Promise(() => {}))
  vi.mocked(stopTurn).mockResolvedValue('stopped')
  vi.mocked(stopSubmitted).mockResolvedValue(undefined)
  vi.mocked(getSession).mockResolvedValue(sessionWith())
  api.startTurn.mockReset()
  api.createConversation.mockReset()
  api.appendConversationMessages.mockReset()
})

describe('useChatTurn', () => {
  it('stops a submission that has not reached the server and finishes a retryable stopped reply', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    let signal!: AbortSignal
    view.submit.mockImplementation((_submission: Submission, submitSignal: AbortSignal) => {
      signal = submitSignal
      return request.promise
    })
    const check = deferred<void>()
    vi.mocked(stopSubmitted).mockReturnValue(check.promise)

    act(() => {
      expect(view.result.current.start(submission)).toBe(true)
    })
    act(() => view.result.current.stop())

    expect(signal.aborted).toBe(true)
    expect(view.delivery).toHaveBeenCalledWith(submission, false)
    expect(stopSubmitted).toHaveBeenCalledWith('turn-1', expect.any(AbortSignal))
    expect(view.finish).toHaveBeenCalledTimes(1)
    const [reply, result, source] = view.finish.mock.calls[0]
    expect(reply).toMatchObject({ id: 'turn-1', role: 'assistant', content: '', status: 'stopped', parentId: 'q' })
    expect(result).toMatchObject({ status: 'stopped', clientError: true, content: '' })
    expect(source).toBe(submission)
    expect(view.result.current.unsent).toBe(submission)
    expect(view.result.current.liveReply).toBeNull()

    await act(async () => {
      request.reject(new DOMException('The operation was aborted.', 'AbortError'))
      await check.resolve()
    })
    expect(view.report).not.toHaveBeenCalled()
    expect(view.delivery).toHaveBeenCalledTimes(1)
  })

  it('reloads a stopped submission after stopSubmitted and reports delivery when the server received it', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    view.submit.mockReturnValue(request.promise)
    const check = deferred<void>()
    vi.mocked(stopSubmitted).mockReturnValue(check.promise)

    act(() => {
      view.result.current.start(submission)
    })
    act(() => view.result.current.stop())
    await act(async () => {
      request.reject(new DOMException('The operation was aborted.', 'AbortError'))
    })
    expect(view.result.current.unsent).toBe(submission)

    vi.mocked(getSession).mockResolvedValueOnce(sessionWith([], turn({ id: 'turn-1' })))
    await act(async () => {
      await check.resolve()
    })

    await waitFor(() => expect(getSession).toHaveBeenCalledWith('conv-1'))
    await waitFor(() => expect(view.delivery).toHaveBeenLastCalledWith(submission, true))
    expect(view.refresh).toHaveBeenLastCalledWith([], expect.objectContaining({ id: 'turn-1' }))
    expect(stopTurn).toHaveBeenCalledWith('turn-1')
    view.rerender(view.options)
    expect(view.result.current.unsent).toBeNull()
  })

  it('reuses the same turn id on retry and cancels the background stop check', async () => {
    const submission = makeSubmission()
    const view = setup()
    const first = deferred<AgentTurn>()
    const second = deferred<AgentTurn>()
    view.submit.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const check = deferred<void>()
    let checkSignal!: AbortSignal
    vi.mocked(stopSubmitted).mockImplementation((_id, signal) => {
      checkSignal = signal as AbortSignal
      return check.promise
    })

    act(() => {
      view.result.current.start(submission)
    })
    act(() => view.result.current.stop())
    expect(checkSignal.aborted).toBe(false)
    await act(async () => {
      first.reject(new DOMException('The operation was aborted.', 'AbortError'))
    })

    const retry = view.result.current.unsent
    expect(retry).toBe(submission)
    if (!retry) throw new Error('Expected a pending submission')
    act(() => {
      expect(view.result.current.start(retry)).toBe(true)
    })
    expect(checkSignal.aborted).toBe(true)
    expect(view.submit).toHaveBeenCalledTimes(2)
    expect(view.submit.mock.calls[0][0]).toBe(submission)
    expect(view.submit.mock.calls[1][0]).toBe(submission)
    expect(view.submit.mock.calls[1][0].request.turnId).toBe('turn-1')

    await act(async () => {
      second.resolve(turn())
      await check.resolve()
    })
    expect(stopTurn).not.toHaveBeenCalled()
    expect(followTurn).toHaveBeenCalledWith('turn-1', expect.anything())
  })

  it('stops the turn when the submission succeeds after the stop request', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    view.submit.mockReturnValue(request.promise)

    act(() => {
      view.result.current.start(submission)
    })
    act(() => view.result.current.stop())
    expect(stopTurn).not.toHaveBeenCalled()

    await act(async () => {
      request.resolve(turn())
    })
    expect(stopTurn).toHaveBeenCalledWith('turn-1')
    expect(followTurn).toHaveBeenCalledWith('turn-1', expect.anything())
    expect(view.result.current.liveReply).toMatchObject({ id: 'turn-1' })
    expect(view.delivery).toHaveBeenLastCalledWith(submission, true)
  })

  it('follows and stops a stopped submission that reload finds running', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    view.submit.mockReturnValue(request.promise)

    act(() => {
      view.result.current.start(submission)
    })
    act(() => view.result.current.stop())
    await act(async () => {
      request.reject(new DOMException('The operation was aborted.', 'AbortError'))
    })

    vi.mocked(getSession).mockResolvedValueOnce(sessionWith([], turn()))
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() => expect(followTurn).toHaveBeenCalled())
    expect(stopTurn).toHaveBeenCalledWith('turn-1')
    expect(view.delivery).toHaveBeenLastCalledWith(submission, true)
    expect(view.refresh).toHaveBeenCalledWith([], expect.objectContaining({ id: 'turn-1' }))
    expect(view.result.current.unsent).toBeNull()
  })

  it('confirms delivery through reload when the server already stored a pending turn', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    view.submit.mockReturnValue(request.promise)

    act(() => {
      view.result.current.start(submission)
    })
    await act(async () => {
      request.reject(new Error('offline'))
    })
    expect(view.result.current.unsent).toBe(submission)
    expect(view.delivery).toHaveBeenCalledWith(submission, false)

    vi.mocked(getSession).mockResolvedValueOnce(sessionWith([message('turn-1', 'Done')]))
    await act(async () => {
      window.dispatchEvent(new Event('online'))
    })
    await waitFor(() => expect(view.delivery).toHaveBeenLastCalledWith(submission, true))
    expect(view.refresh).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'turn-1' })], null)
    view.rerender(view.options)
    expect(view.result.current.unsent).toBeNull()
  })

  it('keeps an in-flight submission after the panel detaches and reports delivery', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    let signal!: AbortSignal
    view.submit.mockImplementation((_submission: Submission, submitSignal: AbortSignal) => {
      signal = submitSignal
      return request.promise
    })

    act(() => {
      view.result.current.start(submission)
    })
    act(() => view.result.current.detach())
    expect(signal.aborted).toBe(false)

    await act(async () => {
      request.resolve(turn())
    })
    await waitFor(() => expect(view.delivery).toHaveBeenCalledWith(submission, true))
    expect(view.delivery).toHaveBeenCalledTimes(1)
    expect(followTurn).not.toHaveBeenCalled()
    expect(view.result.current.liveReply).toBeNull()
  })

  it('reports delivery when the submission finishes after the panel unmounts', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    let signal!: AbortSignal
    view.submit.mockImplementation((_submission: Submission, submitSignal: AbortSignal) => {
      signal = submitSignal
      return request.promise
    })

    act(() => {
      view.result.current.start(submission)
    })
    view.unmount()
    expect(signal.aborted).toBe(false)

    await act(async () => {
      request.resolve(turn())
    })
    await waitFor(() => expect(view.delivery).toHaveBeenCalledWith(submission, true))
    expect(view.delivery).toHaveBeenCalledTimes(1)
    expect(followTurn).not.toHaveBeenCalled()
  })

  it('reports a detached failure as undelivered without touching the panel', async () => {
    const submission = makeSubmission()
    const view = setup()
    const request = deferred<AgentTurn>()
    view.submit.mockReturnValue(request.promise)

    act(() => {
      view.result.current.start(submission)
    })
    act(() => view.result.current.detach())
    await act(async () => {
      request.reject(new Error('offline'))
    })
    expect(view.delivery).toHaveBeenCalledWith(submission, false)
    expect(view.finish).not.toHaveBeenCalled()
    expect(view.report).not.toHaveBeenCalled()
  })

  it('treats an unreplaceable reply as a stale retry and reloads the conversation', async () => {
    const seed = [message('s1', 'Earlier')]
    const submission = makeSubmission('turn-1', seed)
    const view = setup()
    const error = new ReplyNotReplaceableError(
      new ApiError('Reply cannot be replaced', 409, 'Conflict', { code: 'REPLY_NOT_REPLACEABLE' }),
    )
    view.submit.mockRejectedValue(error)
    vi.mocked(getSession).mockResolvedValueOnce(sessionWith([message('s1', 'Earlier'), message('q', 'Question')]))

    await act(async () => {
      view.result.current.start(submission)
    })
    await waitFor(() => expect(getSession).toHaveBeenCalledWith('conv-1'))
    expect(view.staleRetry).toHaveBeenCalledWith(submission)
    expect(view.refresh.mock.calls[0]).toEqual([seed, null])
    expect(view.refresh).toHaveBeenLastCalledWith([expect.objectContaining({ id: 's1' }), expect.any(Object)], null)
    expect(view.finish).not.toHaveBeenCalled()
    expect(view.conflict).not.toHaveBeenCalled()
    expect(view.report).not.toHaveBeenCalled()
    expect(view.delivery).toHaveBeenCalledWith(submission, false)
    expect(captureError).not.toHaveBeenCalled()
    expect(view.result.current.unsent).toBeNull()
  })

  it('shows only the load failure when the stale retry reload fails', async () => {
    const seed = [message('s1', 'Earlier')]
    const submission = makeSubmission('turn-1', seed)
    const view = setup()
    view.submit.mockRejectedValue(
      new ReplyNotReplaceableError(
        new ApiError('Reply cannot be replaced', 409, 'Conflict', { code: 'REPLY_NOT_REPLACEABLE' }),
      ),
    )
    vi.mocked(getSession).mockRejectedValueOnce(new Error('offline'))

    await act(async () => {
      view.result.current.start(submission)
    })
    await waitFor(() => expect(view.report).toHaveBeenCalledWith('Could not load this conversation.', expect.any(Error)))
    expect(view.staleRetry).not.toHaveBeenCalled()
    expect(view.refresh).toHaveBeenCalledWith(seed, null)
    expect(view.finish).not.toHaveBeenCalled()
  })

  it('reports an active turn conflict as undelivered and resumes the active turn', async () => {
    const submission = makeSubmission()
    const view = setup()
    const activeTurn = turn({ id: 'other' })
    view.submit.mockRejectedValue(
      new TurnActiveError(new ApiError('Turn active', 409, 'Conflict', { code: 'TURN_ACTIVE' }), activeTurn),
    )
    vi.mocked(getSession).mockResolvedValueOnce(sessionWith([], activeTurn))

    await act(async () => {
      view.result.current.start(submission)
    })
    await waitFor(() => expect(view.conflict).toHaveBeenCalledWith(submission))
    expect(view.delivery).toHaveBeenCalledWith(submission, false)
    expect(view.report).not.toHaveBeenCalled()
    expect(followTurn).toHaveBeenCalledWith('other', expect.anything())
  })

  it('keeps a failed submission retryable and reports it as undelivered', async () => {
    const submission = makeSubmission()
    const view = setup()
    view.submit.mockRejectedValue(new TypeError('offline'))

    await act(async () => {
      view.result.current.start(submission)
    })
    expect(view.result.current.unsent).toBe(submission)
    expect(view.delivery).toHaveBeenCalledWith(submission, false)
    expect(captureError).toHaveBeenCalled()
    expect(view.finish).toHaveBeenCalledTimes(1)
    expect(view.finish.mock.calls[0][1]).toMatchObject({ status: 'failed', clientError: true })
  })
})

describe('useChatSessions submission abort', () => {
  function renderSessions() {
    return renderHook(() =>
      useChatSessions({
        noteId: null,
        showConversation: vi.fn(),
        detach: vi.fn(),
        onRestoreModel: vi.fn(),
      }),
    )
  }

  it('stops before resending remaining messages after an abort', async () => {
    const abort = new AbortController()
    abort.abort()
    const { result } = renderSessions()
    const submission = makeSubmission()
    result.current.activeChatRef.current.remainingMessages = [message('left', 'Left')]

    await expect(result.current.submit(submission, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(api.appendConversationMessages).not.toHaveBeenCalled()
    expect(api.startTurn).not.toHaveBeenCalled()
  })

  it('stops before rebuilding a missing conversation and creates no new session', async () => {
    const abort = new AbortController()
    api.startTurn.mockImplementationOnce(async () => {
      abort.abort()
      throw new ApiError('Conversation not found', 404, 'Not Found')
    })
    const { result } = renderSessions()
    const submission = makeSubmission()
    submission.request = { turnId: 'turn-1', model: 'm', userMessage: message('q', 'Question') }

    await expect(result.current.submit(submission, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(api.startTurn).toHaveBeenCalledTimes(1)
    expect(api.createConversation).not.toHaveBeenCalled()
  })
})

describe('chat turn start errors', () => {
  it('converts a 409 REPLY_NOT_REPLACEABLE into ReplyNotReplaceableError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ detail: { code: 'REPLY_NOT_REPLACEABLE' } }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )
    const chat = registerChatApi(new ApiClient())
    const result = chat.startTurn('conv-1', { turn_id: 'turn-1', model: 'm' } as never)
    await expect(result).rejects.toBeInstanceOf(ReplyNotReplaceableError)
    vi.unstubAllGlobals()
  })
})
