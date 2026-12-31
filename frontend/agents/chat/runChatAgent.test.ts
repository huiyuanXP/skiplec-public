import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, StreamingMessage } from '../../services/api'
import { MAX_OUTPUT_TOKENS, OUTPUT_LIMITS } from '../outputLimits'
import { TURN_LIMIT_MESSAGE, runPiChatAgent } from './runChatAgent'

import { buildAgentSystemPrompt, chatToolNames } from './prompt'
import type { ChatResourceScope } from '../../services/api'

function runDocument(
  request: {
    message: string
    model: string
    provider?: string
    driver?: EndpointConfig['driver']
    resource_scope?: ChatResourceScope
    thinking?: string
  },
  onChunk: (chunk: StreamingMessage) => void,
  signal?: AbortSignal,
  { outputPurpose = 'explain' }: { outputPurpose?: 'explain' | 'branch' } = {},
) {
  const scope = request.resource_scope ?? { kind: 'html_note', task_id: 'task', file_name: 'note.md' }
  return runPiChatAgent({ ...request, resource_scope: scope }, onChunk, signal, {
    systemPrompt: buildAgentSystemPrompt(scope),
    toolNames: chatToolNames(scope),
    outputPurpose,
    purpose: 'vibe_study',
    plugin: 'vibe-study',
    maxProviderTurns: 12,
  })
}

const EMPTY_USAGE = {
  input: 4,
  output: 2,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 6,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const TOOL_TURN_USAGE = {
  ...EMPTY_USAGE,
  cost: { ...EMPTY_USAGE.cost, total: 2 },
}

const FINAL_TURN_USAGE = {
  ...EMPTY_USAGE,
  cost: { ...EMPTY_USAGE.cost, total: 3 },
}

interface ProxyRequestMessage {
  role: string
  content?: string | Array<{ type: string; text?: string }>
}

interface ProxyRequestBody {
  context: {
    systemPrompt: string
    messages: ProxyRequestMessage[]
    tools: Array<{ parameters: { properties: Record<string, unknown> } }>
  }
  model: Record<string, unknown>
  options?: { maxTokens?: number; reasoning?: string }
}

function sseResponse(events: object[]) {
  const payload = new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))
  let sent = false
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined }
          sent = true
          return { done: false, value: payload }
        },
        cancel: async () => undefined,
      }),
    },
  }
}

describe('runPiChatAgent', () => {
  beforeEach(() => {
    localStorage.setItem('auth_token', 'test-token')
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('runs the real pi tool loop and streams the final grounded response', async () => {
    const proxyBodies: ProxyRequestBody[] = []
    const contextBodies: unknown[] = []
    let proxyTurn = 0
    const fetchMock = vi.fn().mockImplementation(async (url: string, options: RequestInit) => {
      if (url === '/api/operations/source.document_context') {
        contextBodies.push(JSON.parse(String(options.body)))
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            content: '[markdown] note.md\nA Markov chain is memoryless.',
            items: [{ source: 'markdown', label: 'note.md', text: 'A Markov chain is memoryless.' }],
            truncated: false,
            next_offset: null,
          }),
        }
      }

      expect(url).toBe('/api/chat/pi/api/stream')
      proxyBodies.push(JSON.parse(String(options.body)) as ProxyRequestBody)
      proxyTurn += 1
      if (proxyTurn === 1) {
        return sseResponse([
          { type: 'start' },
          {
            type: 'toolcall_start',
            contentIndex: 0,
            id: 'call-context-1',
            toolName: 'read_current_document',
          },
          {
            type: 'toolcall_delta',
            contentIndex: 0,
            delta: '{"query":"Markov","sources":["markdown"]}',
          },
          { type: 'toolcall_end', contentIndex: 0 },
          { type: 'done', reason: 'toolUse', usage: TOOL_TURN_USAGE },
        ])
      }
      return sseResponse([
        { type: 'start' },
        { type: 'text_start', contentIndex: 0 },
        { type: 'text_delta', contentIndex: 0, delta: 'It is ' },
        { type: 'text_delta', contentIndex: 0, delta: 'memoryless.' },
        { type: 'text_end', contentIndex: 0 },
        { type: 'done', reason: 'stop', usage: FINAL_TURN_USAGE },
      ])
    })
    vi.stubGlobal('fetch', fetchMock)
    const chunks: StreamingMessage[] = []

    await runDocument(
      {
        message: 'Explain the selected statement',
        model: 'gpt-test',
        provider: 'lab',
        driver: 'openai_responses',
        resource_scope: {
          kind: 'paper_reader',
          task_id: 'paper-1',
          file_name: 'note.md',
        },
      },
      (chunk) => chunks.push(chunk),
    )

    expect(proxyBodies[0].model).toMatchObject({
      purpose: 'vibe_study', plugin: 'vibe-study', provider: 'lab', api: 'openai-responses',
    })
    expect(proxyBodies).toHaveLength(2)
    expect(proxyBodies.map((body) => body.options?.maxTokens)).toEqual([OUTPUT_LIMITS.explain, OUTPUT_LIMITS.explain])
    expect(proxyBodies[0].context.systemPrompt).toContain('read_current_document')
    const finalRequestContent = proxyBodies[0].context.messages.at(-1)?.content
    const finalRequestText = Array.isArray(finalRequestContent)
      ? finalRequestContent.map((part) => part.text || '').join('')
      : finalRequestContent
    expect(finalRequestText).toContain('Explain the selected statement')
    expect(proxyBodies[0].context.tools[0].parameters.properties).not.toHaveProperty('task_id')
    expect(contextBodies).toEqual([
      {
        resource_scope: {
          kind: 'paper_reader',
          task_id: 'paper-1',
          file_name: 'note.md',
        },
        query: 'Markov',
        sources: ['markdown'],
      },
    ])
    const secondTurnMessages = proxyBodies[1].context.messages
    expect(secondTurnMessages.some((message) => message.role === 'toolResult')).toBe(true)
    expect(
      chunks
        .filter((chunk) => !chunk.done)
        .map((chunk) => chunk.content)
        .join(''),
    ).toBe('It is memoryless.')
    expect(chunks.filter((chunk) => chunk.step).map((chunk) => chunk.step)).toEqual([
      {
        kind: 'tool',
        id: 'call-context-1',
        tool: 'read_current_document',
        status: 'running',
        query: 'Markov',
        sources: ['markdown'],
      },
      {
        kind: 'tool',
        id: 'call-context-1',
        tool: 'read_current_document',
        status: 'done',
        query: 'Markov',
        sources: ['markdown'],
        found: { count: 1, labels: ['note.md'], truncated: false },
      },
    ])
    expect(chunks.at(-1)).toEqual(
      expect.objectContaining({
        done: true,
        final_content: 'It is memoryless.',
        usage: {
          prompt_tokens: 8,
          completion_tokens: 4,
          cost: 5,
        },
      }),
    )
  })

  it('uses the Vibe reasoning policy and output limit for each purpose', async () => {
    const proxyBodies: ProxyRequestBody[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, options: RequestInit) => {
        expect(url).toBe('/api/chat/pi/api/stream')
        proxyBodies.push(JSON.parse(String(options.body)) as ProxyRequestBody)
        return sseResponse([
          { type: 'start' },
          { type: 'text_start', contentIndex: 0 },
          { type: 'text_delta', contentIndex: 0, delta: 'Answer.' },
          { type: 'text_end', contentIndex: 0 },
          { type: 'done', reason: 'stop', usage: EMPTY_USAGE },
        ])
      }),
    )
    const request = { message: 'Explain entropy', model: 'gpt-test', provider: 'lab' }
    const vibePurposes = ['explain', 'branch'] as const

    for (const purpose of vibePurposes) await runDocument(request, vi.fn(), undefined, { outputPurpose: purpose })
    expect(proxyBodies.map((body) => body.options?.maxTokens)).toEqual(
      vibePurposes.map((purpose) => OUTPUT_LIMITS[purpose]),
    )
    expect(proxyBodies.map((body) => body.options?.reasoning)).toEqual(['minimal', 'minimal'])
    expect(proxyBodies.every((body) => !('effort' in body.model))).toBe(true)
  })

  it('sends the selected thinking effort with the purpose output limit', async () => {
    const proxyBodies: ProxyRequestBody[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, options: RequestInit) => {
        expect(url).toBe('/api/chat/pi/api/stream')
        proxyBodies.push(JSON.parse(String(options.body)) as ProxyRequestBody)
        return sseResponse([
          { type: 'start' },
          { type: 'text_start', contentIndex: 0 },
          { type: 'text_delta', contentIndex: 0, delta: 'Answer.' },
          { type: 'text_end', contentIndex: 0 },
          { type: 'done', reason: 'stop', usage: EMPTY_USAGE },
        ])
      }),
    )

    await runDocument(
      { message: 'Explain entropy', model: 'gpt-test', provider: 'lab', thinking: 'medium' },
      vi.fn(),
      undefined,
      { outputPurpose: 'branch' },
    )

    expect(proxyBodies[0].model.effort).toBe('medium')
    expect(proxyBodies[0].options?.maxTokens).toBe(OUTPUT_LIMITS.branch)
  })

  it.each(['high', 'xhigh', 'max'])(
    'raises the output limit to use the full window for %s thinking',
    async (thinking) => {
      const proxyBodies: ProxyRequestBody[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation(async (url: string, options: RequestInit) => {
          expect(url).toBe('/api/chat/pi/api/stream')
          proxyBodies.push(JSON.parse(String(options.body)) as ProxyRequestBody)
          return sseResponse([
            { type: 'start' },
            { type: 'text_start', contentIndex: 0 },
            { type: 'text_delta', contentIndex: 0, delta: 'Answer.' },
            { type: 'text_end', contentIndex: 0 },
            { type: 'done', reason: 'stop', usage: EMPTY_USAGE },
          ])
        }),
      )

      await runDocument(
        { message: 'Explain entropy', model: 'gpt-test', provider: 'lab', thinking },
        vi.fn(),
        undefined,
        { outputPurpose: 'branch' },
      )

      expect(proxyBodies[0].model.effort).toBe(thinking)
      expect(proxyBodies[0].options?.maxTokens).toBe(MAX_OUTPUT_TOKENS)
    },
  )

  it('sanitizes non-finite provider usage and sums the application token fee across turns', async () => {
    let proxyTurn = 0
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/operations/source.document_context') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ content: 'context', items: [], truncated: false, next_offset: null }),
          }
        }
        expect(url).toBe('/api/chat/pi/api/stream')
        proxyTurn += 1
        if (proxyTurn === 1) {
          return sseResponse([
            { type: 'start' },
            {
              type: 'toolcall_start',
              contentIndex: 0,
              id: 'call-usage-1',
              toolName: 'read_current_document',
            },
            { type: 'toolcall_delta', contentIndex: 0, delta: '{"query":"entropy"}' },
            { type: 'toolcall_end', contentIndex: 0 },
            {
              type: 'done',
              reason: 'toolUse',
              // A malformed provider usage omits input and cost.total.
              usage: { output: 2, cost: {} },
            },
          ])
        }
        return sseResponse([
          { type: 'start' },
          { type: 'text_start', contentIndex: 0 },
          { type: 'text_delta', contentIndex: 0, delta: 'Answer' },
          { type: 'text_end', contentIndex: 0 },
          {
            type: 'done',
            reason: 'stop',
            usage: {
              input: 5,
              output: 1,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 6,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
            },
          },
        ])
      }),
    )
    const chunks: StreamingMessage[] = []

    await runDocument(
      {
        message: 'Explain entropy',
        model: 'gpt-test',
        provider: 'lab',
        resource_scope: { kind: 'html_note', task_id: 'note-1', file_name: 'note.md' },
      },
      (chunk) => chunks.push(chunk),
    )

    expect(chunks.at(-1)).toEqual(
      expect.objectContaining({
        done: true,
        usage: { prompt_tokens: 5, completion_tokens: 3, cost: 0.1 },
      }),
    )
  })

  it('fetches the current page image first and sends it to the model as an image block', async () => {
    const proxyBodies: ProxyRequestBody[] = []
    const sourceRequests: Array<{ url: string; body: unknown }> = []
    let proxyTurn = 0
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string, options: RequestInit) => {
        if (url.startsWith('/api/operations/source.')) {
          sourceRequests.push({ url, body: JSON.parse(String(options.body)) })
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              content: '[p.3] cite as *slides-[ab1234c5_003]: image attached',
              items: [{ label: 'p.3', text: '', page: 3, ref: 'ab1234c5_003' }],
              images: [{ label: 'p.3', mime_type: 'image/jpeg', data: 'QUJD', page: 3, ref: 'ab1234c5_003' }],
              truncated: false,
            }),
          }
        }
        proxyBodies.push(JSON.parse(String(options.body)) as ProxyRequestBody)
        proxyTurn += 1
        if (proxyTurn === 1) {
          return sseResponse([
            { type: 'start' },
            { type: 'toolcall_start', contentIndex: 0, id: 'call-image-1', toolName: 'get_page_image' },
            { type: 'toolcall_delta', contentIndex: 0, delta: '{"scope":"current"}' },
            { type: 'toolcall_end', contentIndex: 0 },
            { type: 'done', reason: 'toolUse', usage: TOOL_TURN_USAGE },
          ])
        }
        return sseResponse([
          { type: 'start' },
          { type: 'text_start', contentIndex: 0 },
          { type: 'text_delta', contentIndex: 0, delta: 'A birth-death chain *slides-[ab1234c5_003].' },
          { type: 'text_end', contentIndex: 0 },
          { type: 'done', reason: 'stop', usage: FINAL_TURN_USAGE },
        ])
      }),
    )
    const chunks: StreamingMessage[] = []
    const scope = {
      kind: 'html_note' as const,
      task_id: 'lecture-1',
      file_name: 'lecture.md',
      current_page: 3,
      current_hash: 'ab1234c5',
    }

    await runDocument({ message: 'Explain the figure on page 3', model: 'gpt-test', resource_scope: scope }, (chunk) =>
      chunks.push(chunk),
    )

    expect(proxyBodies[0].model).toMatchObject({ provider: '', api: 'openai-completions' })
    const firstContext = proxyBodies[0].context
    expect(firstContext.systemPrompt).toContain('The reader is currently at page 3')
    expect(firstContext.tools.map((tool) => (tool as unknown as { name: string }).name)).toEqual([
      'read_current_document',
      'get_page_image',
      'get_page_text',
      'get_video_frames',
      'get_transcript',
    ])
    expect(sourceRequests).toEqual([
      { url: '/api/operations/source.page_images', body: { resource_scope: scope, scope: 'current' } },
    ])
    const toolResult = proxyBodies[1].context.messages.find((message) => message.role === 'toolResult')
    expect(toolResult?.content).toEqual([
      { type: 'text', text: '[p.3] cite as *slides-[ab1234c5_003]: image attached' },
      { type: 'image', data: 'QUJD', mimeType: 'image/jpeg' },
    ])
    expect(chunks.filter((chunk) => chunk.step).at(-1)?.step).toEqual({
      kind: 'tool',
      id: 'call-image-1',
      tool: 'get_page_image',
      status: 'done',
      scope: 'current',
      found: { count: 1, labels: ['p.3'], truncated: false },
    })
    expect(chunks.at(-1)?.final_content).toBe('A birth-death chain *slides-[ab1234c5_003].')
  })

  it('moves narration before a tool call into a note step and reports tool failures', async () => {
    let proxyTurn = 0
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/operations/source.document_context') {
          return new Response(JSON.stringify({ code: 'not_found', status: 404, detail: 'Document not found' }), {
            status: 404,
            statusText: 'Not Found',
          })
        }

        proxyTurn += 1
        if (proxyTurn === 1) {
          return sseResponse([
            { type: 'start' },
            { type: 'text_start', contentIndex: 0 },
            { type: 'text_delta', contentIndex: 0, delta: 'Let me check the document.' },
            { type: 'text_end', contentIndex: 0 },
            {
              type: 'toolcall_start',
              contentIndex: 1,
              id: 'call-context-2',
              toolName: 'read_current_document',
            },
            { type: 'toolcall_delta', contentIndex: 1, delta: '{"query":"entropy"}' },
            { type: 'toolcall_end', contentIndex: 1 },
            { type: 'done', reason: 'toolUse', usage: EMPTY_USAGE },
          ])
        }
        return sseResponse([
          { type: 'start' },
          { type: 'text_start', contentIndex: 0 },
          { type: 'text_delta', contentIndex: 0, delta: 'Entropy measures uncertainty.' },
          { type: 'text_end', contentIndex: 0 },
          { type: 'done', reason: 'stop', usage: EMPTY_USAGE },
        ])
      }),
    )
    const chunks: StreamingMessage[] = []

    await runDocument(
      {
        message: 'What is entropy?',
        model: 'gpt-test',
        provider: 'lab',
        resource_scope: { kind: 'html_note', task_id: 'note-1', file_name: 'note.md' },
      },
      (chunk) => chunks.push(chunk),
    )

    const noteIndex = chunks.findIndex((chunk) => chunk.step?.kind === 'note')
    expect(chunks[noteIndex].step).toEqual({ kind: 'note', id: 'note-1', text: 'Let me check the document.' })
    expect(
      chunks
        .slice(0, noteIndex)
        .map((chunk) => chunk.content)
        .join(''),
    ).toBe('Let me check the document.')
    expect(chunks.filter((chunk) => chunk.step?.kind === 'tool').at(-1)?.step).toEqual({
      kind: 'tool',
      id: 'call-context-2',
      tool: 'read_current_document',
      status: 'error',
      query: 'entropy',
      error: 'Document not found',
    })
    expect(chunks.at(-1)).toEqual(
      expect.objectContaining({ done: true, final_content: 'Entropy measures uncertainty.' }),
    )
  })

  it('offers a new provider choice when the pi proxy rejects a stale provider', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        statusText: 'Not Found',
        json: async () => ({ detail: 'Unknown endpoint: mine', error: '404 Unknown endpoint: mine' }),
      }),
    )

    await expect(runDocument({ message: 'Hi', model: 'm', provider: 'mine' }, vi.fn())).rejects.toMatchObject({
      statusCode: 404,
      message: 'This model endpoint is unavailable. Refresh the page and select another endpoint.',
    })
  })

  it('preserves insufficient-token status through the pi proxy error stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        json: async () => ({ detail: { code: 'INSUFFICIENT_TOKENS' } }),
      }),
    )

    await expect(
      runDocument(
        {
          message: 'Explain entropy',
          model: 'gpt-test',
          provider: 'lab',
        },
        vi.fn(),
      ),
    ).rejects.toMatchObject({
      name: 'ApiError',
      statusCode: 402,
    })
  })

  it.each(['event', 'http'])('maps a proxy image rejection from %s to a retryable 422', async (path) => {
    const message =
      'This model cannot read image attachments. Choose a vision-capable model or remove the images, then try again.'
    const response =
      path === 'event'
        ? sseResponse([
            { type: 'start' },
            {
              type: 'error',
              reason: 'error',
              errorMessage: message,
              errorKind: 'image_not_supported',
              usage: EMPTY_USAGE,
            },
          ])
        : Response.json({ detail: message, error: message }, { status: 422 })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
    await expect(runDocument({ message: 'Explain this figure', model: 'vision' }, vi.fn())).rejects.toMatchObject({
      name: 'ApiError',
      statusCode: 422,
      message,
    })
  })

  it('bounds repeated provider tool turns for one user request', async () => {
    let proxyTurns = 0
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url === '/api/operations/source.document_context') {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ content: 'bounded context', items: [], truncated: false, next_offset: null }),
          }
        }

        proxyTurns += 1
        if (proxyTurns > 12) {
          return sseResponse([
            { type: 'start' },
            { type: 'text_start', contentIndex: 0 },
            { type: 'text_delta', contentIndex: 0, delta: 'eventually stopped' },
            { type: 'text_end', contentIndex: 0 },
            { type: 'done', reason: 'stop', usage: EMPTY_USAGE },
          ])
        }
        return sseResponse([
          { type: 'start' },
          {
            type: 'toolcall_start',
            contentIndex: 0,
            id: `call-loop-${proxyTurns}`,
            toolName: 'read_current_document',
          },
          {
            type: 'toolcall_delta',
            contentIndex: 0,
            delta: '{"query":"retry","sources":["markdown"]}',
          },
          { type: 'toolcall_end', contentIndex: 0 },
          { type: 'done', reason: 'toolUse', usage: EMPTY_USAGE },
        ])
      }),
    )

    await expect(
      runDocument(
        {
          message: 'Read this paper',
          model: 'gpt-test',
          provider: 'lab',
          resource_scope: {
            kind: 'paper_reader',
            task_id: 'paper-1',
            file_name: 'note.md',
          },
        },
        vi.fn(),
      ),
    ).rejects.toThrow(TURN_LIMIT_MESSAGE)
    expect(proxyTurns).toBe(12)
  })

  it('reports a reply cut off by the output limit and keeps the partial text', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(async () =>
          sseResponse([
            { type: 'start' },
            { type: 'text_start', contentIndex: 0 },
            { type: 'text_delta', contentIndex: 0, delta: 'Partial answer.' },
            { type: 'text_end', contentIndex: 0 },
            { type: 'done', reason: 'length', usage: FINAL_TURN_USAGE },
          ]),
        ),
    )
    const chunks: StreamingMessage[] = []

    await runDocument({ message: 'Explain entropy', model: 'gpt-test', provider: 'lab' }, (chunk) =>
      chunks.push(chunk),
    )

    expect(chunks.at(-1)).toEqual(
      expect.objectContaining({
        done: true,
        final_content: 'Partial answer.',
        stop_reason: 'length',
      }),
    )
  })

  it('aborts the Agent run and rejects with AbortError when the signal fires', async () => {
    let proxySignal: AbortSignal | undefined
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            proxySignal = init.signal ?? undefined
            init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          }),
      ),
    )
    const controller = new AbortController()
    const onChunk = vi.fn()

    const run = runDocument(
      { message: 'Explain entropy', model: 'gpt-test', provider: 'lab' },
      onChunk,
      controller.signal,
    )
    await vi.waitFor(() => expect(proxySignal).toBeDefined())
    controller.abort()

    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    expect(proxySignal?.aborted).toBe(true)
    expect(onChunk).not.toHaveBeenCalledWith(expect.objectContaining({ done: true }))
  })

  it('retries the stream while the database is resuming and emits the answer once', async () => {
    vi.useFakeTimers()
    let streamCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        expect(url).toBe('/api/chat/pi/api/stream')
        streamCalls += 1
        if (streamCalls <= 2) {
          return {
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            json: async () => ({ error: '503 Database is resuming' }),
          }
        }
        return sseResponse([
          { type: 'start' },
          { type: 'text_start', contentIndex: 0 },
          { type: 'text_delta', contentIndex: 0, delta: 'Recovered.' },
          { type: 'text_end', contentIndex: 0 },
          { type: 'done', reason: 'stop', usage: EMPTY_USAGE },
        ])
      }),
    )
    const chunks: StreamingMessage[] = []
    const run = runDocument({ message: 'Explain entropy', model: 'gpt-test', provider: 'lab' }, (chunk) =>
      chunks.push(chunk),
    )

    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(run).resolves.toBeUndefined()
    expect(streamCalls).toBe(3)
    expect(
      chunks
        .filter((chunk) => !chunk.done)
        .map((chunk) => chunk.content)
        .join(''),
    ).toBe('Recovered.')
    expect(chunks.at(-1)).toEqual(expect.objectContaining({ done: true, final_content: 'Recovered.' }))
  })

  it('aborts while waiting for the database and sends no further stream requests', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: async () => ({ error: '503 Database is resuming' }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const run = runDocument(
      { message: 'Explain entropy', model: 'gpt-test', provider: 'lab' },
      vi.fn(),
      controller.signal,
    )
    const settled = run.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    controller.abort()
    expect(await settled).toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('gives up after about 45 seconds when the database never resumes', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: async () => ({ error: '503 Database is resuming' }),
    }))
    vi.stubGlobal('fetch', fetchMock)
    const run = runDocument({ message: 'Explain entropy', model: 'gpt-test', provider: 'lab' }, vi.fn())
    const settled = run.catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(45_000)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(await settled).toMatchObject({
      message: 'The server is still starting up. Please try again in a moment.',
    })
    expect(fetchMock).toHaveBeenCalledTimes(23)
  })

  it('reports an ordinary proxy 503 immediately without retrying', async () => {
    let streamCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => {
        streamCalls += 1
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          json: async () => ({ error: '503 Provider is not configured' }),
        }
      }),
    )

    await expect(
      runDocument({ message: 'Explain entropy', model: 'gpt-test', provider: 'lab' }, vi.fn()),
    ).rejects.toMatchObject({
      statusCode: 503,
      message: 'Proxy error: 503 Provider is not configured',
    })
    expect(streamCalls).toBe(1)
  })
})
