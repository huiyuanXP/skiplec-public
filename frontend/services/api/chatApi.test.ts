import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from './client'
import { registerChatApi, TurnActiveError } from './chatApi'

describe('startTurn', () => {
  const chat = registerChatApi(new ApiClient())
  const fetchMock = vi.fn()
  const request = { turn_id: 't', model: 'model', parent_id: 'q' }
  const turn = {
    id: 't',
    conversation_id: 'c',
    parent_id: 'q',
    status: 'queued',
    model: 'model',
    provider: null,
    rewrite_of: 'text',
  }
  const mapped = {
    id: 't',
    conversationId: 'c',
    parentId: 'q',
    status: 'queued',
    model: 'model',
    rewriteOf: 'text',
  }
  const conversation = { id: 'c', message_count: 1 }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', fetchMock.mockReset())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('reuses the serialized request after a lost response even when the caller edits its inputs', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('disconnected'))
      .mockResolvedValueOnce(Response.json({ turn, conversation }))
    const body = { ...request }
    const result = chat.startTurn('a/b', body, new AbortController().signal)
    body.turn_id = 'changed'
    await vi.advanceTimersByTimeAsync(500)
    expect(await result).toEqual({ turn: mapped, conversation })
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      ['/api/conversations/a%2Fb/turns', 'POST', JSON.stringify(request)],
      ['/api/conversations/a%2Fb/turns', 'POST', JSON.stringify(request)],
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retries shutdown and database wake-up with the same turn id', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ detail: 'Server is shutting down' }, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json(
          { detail: 'Database is resuming' },
          {
            status: 503,
            headers: { 'Retry-After': '2' },
          },
        ),
      )
      .mockResolvedValueOnce(Response.json({ turn, conversation }, { status: 201 }))
    const result = chat.startTurn('c', request)
    await vi.advanceTimersByTimeAsync(2499)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toEqual({ turn: mapped, conversation })
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([request, request, request])
  })

  it.each([
    { document_scope: { kind: 'paper_reader' as const, task_id: 'p', file_name: 'paper.md', current_page: 3 } },
    { resource_scope: { note_ids: ['n'], course_ids: ['course'] } },
    {},
  ])('submits attachments and the context boundary in a single turn %j', async (scope) => {
    fetchMock.mockResolvedValueOnce(Response.json({ turn, conversation }, { status: 201 }))
    const body = {
      ...scope,
      turn_id: 't',
      model: 'model',
      custom_instruction: 'Brief',
      user_message: {
        id: 'q',
        parent_id: null,
        content: 'Explain',
        quoted_text: 'selection',
        attachments: [{ id: 'img', name: 'image.png', kind: 'image' as const, mime_type: 'image/png', size: 1 }],
      },
    }
    await expect(chat.startTurn('c', body)).resolves.toEqual({ turn: mapped, conversation })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/conversations/c/turns',
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
    )
  })

  it('reports the other active turn on conflict', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ detail: { code: 'TURN_ACTIVE', turn } }, { status: 409 }))
    const result = chat.startTurn('c', request)
    await expect(result).rejects.toBeInstanceOf(TurnActiveError)
    await expect(result).rejects.toMatchObject({ code: 'TURN_ACTIVE', statusCode: 409, turn: mapped })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([400, 401, 403, 404, 409, 422, 503])('surfaces permanent HTTP %s failures immediately', async (status) => {
    fetchMock.mockResolvedValueOnce(Response.json({ detail: 'permanent' }, { status }))
    await expect(chat.startTurn('c', request)).rejects.toMatchObject({ name: 'ApiError', statusCode: status })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('limits the total retry time to one minute', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    const result = expect(chat.startTurn('c', request)).rejects.toThrow('offline')
    await vi.advanceTimersByTimeAsync(59_999)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(2)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(vi.getTimerCount()).toBe(0)
  })

  it('cancels the wait for a new attempt', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    const controller = new AbortController()
    const result = chat.startTurn('c', request, controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('chat API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uploads a chat attachment as multipart form data with the stored auth token', async () => {
    localStorage.setItem('auth_token', 'test-token')
    const attachment = { id: 'att-1', name: 'notes.txt', mime_type: 'text/plain', kind: 'text' as const, size: 12 }
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify(attachment), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const uploaded = await registerChatApi({} as ApiClient).uploadChatAttachment(
      new File(['hello'], 'notes.txt', { type: 'text/plain' }),
    )

    expect(uploaded).toEqual(attachment)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toMatch(/\/chat\/attachments$/)
    expect(init.method).toBe('POST')
    expect(init.body).toBeInstanceOf(FormData)
    const headers = init.headers as Headers
    expect(headers.get('Authorization')).toBe('Bearer test-token')
    expect(headers.get('Content-Type')).toBeNull()
    localStorage.removeItem('auth_token')
  })

  it('throws the server error detail when an attachment upload is rejected', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: 'File is too large.' }), {
        status: 413,
        statusText: 'Payload Too Large',
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      registerChatApi({} as ApiClient).uploadChatAttachment(new File(['x'], 'big.pdf', { type: 'application/pdf' })),
    ).rejects.toMatchObject({ statusCode: 413, message: 'File is too large.' })
  })
})

describe('chat attachment endpoints', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('checks attachment existence through authFetch: 200 true and 404 false', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'Not found' }), {
          status: 404,
          statusText: 'Not Found',
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    const chatApi = registerChatApi({} as ApiClient)

    await expect(chatApi.chatAttachmentExists('att-1')).resolves.toBe(true)
    await expect(chatApi.chatAttachmentExists('att-1')).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/\/chat\/attachments\/att-1$/),
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it('throws server errors and network failures from the existence check', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Server error' }), {
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const chatApi = registerChatApi({} as ApiClient)

    const pending = expect(chatApi.chatAttachmentExists('att-1')).rejects.toMatchObject({ statusCode: 500 })
    await vi.advanceTimersByTimeAsync(250)
    await pending
    expect(fetchMock).toHaveBeenCalledTimes(2)

    vi.useRealTimers()
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
    await expect(chatApi.chatAttachmentExists('att-1')).rejects.toThrow('offline')
  })

  it('treats an in-use attachment deletion as complete and rethrows other failures', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: { code: 'ATTACHMENT_IN_USE' } }), {
          status: 409,
          statusText: 'Conflict',
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'Conflict' }), {
          status: 409,
          statusText: 'Conflict',
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)
    const chatApi = registerChatApi({} as ApiClient)

    await expect(chatApi.deleteChatAttachment('att-1')).resolves.toBeUndefined()
    await expect(chatApi.deleteChatAttachment('att-1')).rejects.toMatchObject({ statusCode: 409 })
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/\/chat\/attachments\/att-1$/),
      expect.objectContaining({ method: 'DELETE' }),
    )
  })
})

describe('chat API custom instruction endpoints', () => {
  function fakeClient() {
    return { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), deleteRequest: vi.fn() }
  }

  it('reads, saves and resets the user chat instruction', () => {
    const client = fakeClient()
    const chatApi = registerChatApi(client as unknown as ApiClient)

    chatApi.getChatInstruction()
    chatApi.saveChatInstruction('Be concise.')
    chatApi.resetChatInstruction()

    expect(client.get).toHaveBeenCalledWith('/chat/instruction')
    expect(client.put).toHaveBeenCalledWith('/chat/instruction', { instruction: 'Be concise.' })
    expect(client.deleteRequest).toHaveBeenCalledWith('/chat/instruction')
  })
})

describe('chat API conversation endpoints', () => {
  function fakeClient() {
    return { get: vi.fn(), post: vi.fn(), patch: vi.fn(), deleteRequest: vi.fn() }
  }

  it('lists the conversations of one note with paging', () => {
    const client = fakeClient()
    const chatApi = registerChatApi(client as unknown as ApiClient)

    chatApi.listConversations({ noteId: 'note 1/a', limit: 20, offset: 40 })
    chatApi.listConversations()

    expect(client.get).toHaveBeenNthCalledWith(
      1,
      '/conversations/?note_id=note+1%2Fa&note_id_format=canonical&limit=20&offset=40',
    )
    expect(client.get).toHaveBeenNthCalledWith(2, '/conversations/')
  })

  it('creates, appends to, renames and deletes a conversation by its encoded id', () => {
    const client = fakeClient()
    const chatApi = registerChatApi(client as unknown as ApiClient)
    const messages = [{ id: 'm1', role: 'user' as const, content: 'q' }]

    chatApi.createConversation({ note_id: 'n', title: 't', messages })
    chatApi.appendConversationMessages('a/b', { messages, replace_from: 'old' })
    chatApi.updateConversation('a/b', { title: 'New' })
    chatApi.getConversation('a/b')
    chatApi.deleteConversation('a/b')

    expect(client.post).toHaveBeenNthCalledWith(1, '/conversations/', {
      note_id: 'n',
      note_id_format: 'canonical',
      title: 't',
      messages,
    })
    expect(client.post).toHaveBeenNthCalledWith(2, '/conversations/a%2Fb/messages', { messages, replace_from: 'old' })
    expect(client.patch).toHaveBeenCalledWith('/conversations/a%2Fb', { title: 'New' })
    expect(client.get).toHaveBeenCalledWith('/conversations/a%2Fb')
    expect(client.deleteRequest).toHaveBeenCalledWith('/conversations/a%2Fb')
  })

  it('keeps a long Chinese title note id intact when listing and creating conversations', () => {
    const client = fakeClient()
    const chatApi = registerChatApi(client as unknown as ApiClient)
    const noteId = `chat-0123456789ab-${'长'.repeat(70)}.md`
    const messages = [{ id: 'm1', role: 'user' as const, content: 'q' }]

    chatApi.listConversations({ noteId })
    chatApi.createConversation({ note_id: noteId, title: '长标题', messages })

    const url = client.get.mock.calls[0][0] as string
    expect(new URL(url, 'http://localhost').searchParams.get('note_id')).toBe(noteId)
    expect(new URL(url, 'http://localhost').searchParams.get('note_id_format')).toBe('canonical')
    expect(client.post).toHaveBeenCalledWith('/conversations/', {
      note_id: noteId,
      note_id_format: 'canonical',
      title: '长标题',
      messages,
    })
  })

  it('carries resource scope and custom instruction on create and update', () => {
    const client = fakeClient()
    const chatApi = registerChatApi(client as unknown as ApiClient)
    const scope = { note_ids: ['n1'], course_ids: ['c1'] }

    chatApi.createConversation({ title: 't', resource_scope: scope, custom_instruction: 'Be brief.' })
    chatApi.updateConversation('c1', { resource_scope: null, custom_instruction: null })

    expect(client.post).toHaveBeenCalledWith('/conversations/', {
      title: 't',
      resource_scope: scope,
      custom_instruction: 'Be brief.',
    })
    expect(client.patch).toHaveBeenCalledWith('/conversations/c1', { resource_scope: null, custom_instruction: null })
  })

  it('exports a branch as Markdown and saves it as a note', () => {
    const client = fakeClient()
    const chatApi = registerChatApi(client as unknown as ApiClient)

    chatApi.exportConversation('a/b', 'leaf 1')
    chatApi.exportConversation('a/b')
    chatApi.saveConversationAsNote('a/b', 'leaf 1')
    chatApi.saveConversationAsNote('a/b')

    expect(client.get).toHaveBeenNthCalledWith(1, '/conversations/a%2Fb/export?leaf_id=leaf%201')
    expect(client.get).toHaveBeenNthCalledWith(2, '/conversations/a%2Fb/export')
    expect(client.post).toHaveBeenNthCalledWith(1, '/conversations/a%2Fb/export/note', { leaf_id: 'leaf 1' })
    expect(client.post).toHaveBeenNthCalledWith(2, '/conversations/a%2Fb/export/note', {})
  })
})
