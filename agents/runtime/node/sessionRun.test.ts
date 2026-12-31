// @vitest-environment node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { runSession, type SessionEvent, type SessionInput } from './sessionRun.ts'

const tool = {
  name: 'read',
  label: 'Read',
  operation: 'source.document_context',
  description: 'Find text',
  input_schema: {
    type: 'object',
    additionalProperties: false,
    properties: { query: { type: 'string' }, resource_scope: { type: 'string' } },
    required: ['query', 'resource_scope'],
  },
  bound: { resource_scope: 'current' },
  empty_text: 'Nothing found',
}

type Reply = (res: ServerResponse) => void

function stream(...chunks: unknown[]): Reply {
  return (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    for (const chunk of chunks) res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    res.end('data: [DONE]\n\n')
  }
}

function delta(content: string, finish_reason: string | null = null) {
  return { choices: [{ delta: { content }, finish_reason }] }
}

const usage = { usage: { prompt_tokens: 7, completion_tokens: 2 } }
const answer = stream(delta('答'), delta('案', 'stop'), usage)

function readDocument(reason = 'tool_calls', args = '{"query":"cat","resource_scope":"other"}') {
  const tool_calls = [{ index: 0, id: 'call1', type: 'function', function: { name: 'read', arguments: args } }]
  return stream(delta('检索'), { choices: [{ delta: { tool_calls }, finish_reason: reason }] }, usage)
}

async function endpoints(replies: Reply[], toolResult?: unknown) {
  const gateway: { authorization?: string; body: Record<string, unknown> }[] = []
  const mcp: { authorization?: string; method: string; params: unknown }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const authorization = req.headers.authorization
    if (req.url === '/v1/chat/completions') {
      gateway.push({ authorization, body })
      const reply = replies[gateway.length - 1]
      if (reply) reply(res)
      else res.writeHead(400).end('Unexpected model request')
    } else if (req.url === '/mcp') {
      const { method, params, id } = body
      mcp.push({ authorization, method, params })
      if (method !== 'tools/call') return res.writeHead(400).end('Unexpected MCP request')
      if (typeof toolResult === 'function') return toolResult(res)
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: toolResult }))
    } else res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP address')
  const base = `http://127.0.0.1:${address.port}`
  const input: SessionInput = {
    system: 'Study',
    messages: [{ role: 'user', content: '提问' }],
    gateway: { url: `${base}/v1`, token: 'gateway-key' },
    mcp: { url: `${base}/mcp`, token: 'mcp-key' },
    model: { id: 'test-model', max_tokens: 1234, temperature: 0, accepts_images: true },
    tools: toolResult ? [tool] : [],
    max_turns: 3,
    budget: { max_tool_result_chars: 1000, max_context_chars: 10000 },
  }
  const events: SessionEvent[] = []
  const run = (signal?: AbortSignal) => runSession(input, (event) => events.push(event), { signal })
  return { input, gateway, mcp, events, run }
}

describe('runSession', () => {
  it('streams text, sends history and images in order and skips MCP with an empty tool list', async () => {
    const { input, gateway, mcp, events, run } = await endpoints([answer])
    input.messages = [
      { role: 'user', content: 'previous' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'image?', images: [{ mime_type: 'image/png', data: 'YWJj' }] },
    ]
    expect(await run()).toBe(0)
    expect(mcp).toEqual([])
    expect(gateway).toMatchObject([
      {
        authorization: 'Bearer gateway-key',
        body: {
          model: 'test-model',
          stream: true,
          max_tokens: 1234,
          temperature: 0,
          messages: [
            { role: 'system', content: 'Study' },
            { role: 'user', content: 'previous' },
            { role: 'assistant', content: 'reply' },
            {
              role: 'user',
              content: [
                { type: 'text', text: 'image?' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJj' } },
              ],
            },
          ],
        },
      },
    ])
    expect(events).toEqual([
      { event: 'text', delta: '答' },
      { event: 'text', delta: '案' },
      {
        event: 'result',
        final_text: '答案',
        stop_reason: 'stop',
        usage: {
          input_tokens: 7,
          output_tokens: 2,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          cost: 0,
        },
      },
    ])
  })

  it('binds strict schemas and sends the hint, fallback text and images only to the model', async () => {
    const { gateway, mcp, events, run } = await endpoints([readDocument(), answer], {
      structuredContent: { content: '', items: [{ page: 2 }], truncated: true, next_offset: 8 },
      content: [
        { type: 'text', text: 'raw JSON' },
        { type: 'image', mimeType: 'image/jpeg', data: 'YWJj' },
      ],
    })
    expect(await run()).toBe(0)
    expect(gateway).toHaveLength(2)
    for (const call of gateway) {
      expect(call.authorization).toBe('Bearer gateway-key')
      expect(call.body).toMatchObject({ max_tokens: 1234, temperature: 0 })
    }
    expect(gateway[0].body.tools).toMatchObject([
      {
        function: {
          name: 'read',
          description: tool.description,
          parameters: { properties: { query: { type: 'string' } }, required: ['query'] },
        },
      },
    ])
    expect(JSON.stringify(gateway[0].body.tools)).not.toContain('resource_scope')
    expect(mcp).toEqual([
      {
        authorization: 'Bearer mcp-key',
        method: 'tools/call',
        params: {
          name: tool.operation,
          arguments: { query: 'cat', resource_scope: 'current' },
        },
      },
    ])
    expect(gateway[1].body.messages).toEqual(
      expect.arrayContaining([
        {
          role: 'tool',
          tool_call_id: 'call1',
          content:
            'This is only part of the document. To read on, call read again with the same query and sources and offset 8.\nNothing found',
        },
        {
          role: 'user',
          content: expect.arrayContaining([{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,YWJj' } }]),
        },
      ]),
    )
    expect(events.slice(1, 4)).toMatchObject([
      { event: 'step', step: { kind: 'note', text: '检索' } },
      { event: 'step', step: { id: 'call1', tool: 'read', status: 'running', query: 'cat' } },
      { event: 'step', step: { id: 'call1', status: 'done', found: { count: 1, labels: ['p.2'], truncated: true } } },
    ])
    expect(JSON.stringify(events)).not.toContain('YWJj')
    expect(events.at(-1)).toMatchObject({
      event: 'result',
      final_text: '答案',
      usage: { input_tokens: 14, output_tokens: 4 },
    })
  })

  it.each([
    { isError: true, content: [{ type: 'text', text: '{"code":"denied","detail":"Access denied"}' }] },
    (res: ServerResponse) => res.writeHead(403).end('{"detail":"Access denied"}'),
  ])('reports a tool failure and lets the model recover (%#)', async (failure) => {
    const { events, run, gateway } = await endpoints([readDocument(), answer], failure)
    expect(await run()).toBe(0)
    expect(events).toContainEqual({
      event: 'step',
      step: expect.objectContaining({ status: 'error', error: 'Access denied' }),
    })
    expect(gateway[1].body.messages).toContainEqual({ role: 'tool', tool_call_id: 'call1', content: 'Access denied' })
    expect(events.at(-1)).toMatchObject({ event: 'result', final_text: '答案' })
  })

  it('contacts MCP only when the model calls a tool', async () => {
    const { run, mcp, gateway } = await endpoints([answer], {})
    expect(await run()).toBe(0)
    expect(gateway[0].body.tools).toHaveLength(1)
    expect(mcp).toEqual([])
  })

  it('sends the MCP text blocks when the operation has a different result schema', async () => {
    const { input, gateway, run } = await endpoints([readDocument(), answer], {
      structuredContent: { count: 2 },
      content: [{ type: 'text', text: 'one' }, { type: 'resource_link' }, { type: 'text', text: 'two' }],
    })
    delete input.model.temperature
    expect(await run()).toBe(0)
    expect(gateway[1].body.temperature).toBe(0.7)
    expect(gateway[1].body.messages).toContainEqual({ role: 'tool', tool_call_id: 'call1', content: 'one\ntwo' })
  })

  it('stops when the caller aborts an outstanding tool request', async () => {
    const controller = new AbortController()
    const { events, gateway, run } = await endpoints([readDocument()], () => controller.abort())
    expect(await run(controller.signal)).toBe(1)
    expect(gateway).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ event: 'error', kind: 'failed' })
  })

  it('returns turn_limit before another model request', async () => {
    const { input, events, run, gateway } = await endpoints([readDocument()], {
      content: [{ type: 'text', text: 'ok' }],
    })
    input.max_turns = 1
    expect(await run()).toBe(1)
    expect(gateway).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ event: 'error', kind: 'turn_limit' })
  })

  it('keeps the text and ends at length before dispatching a partial tool call', async () => {
    const { gateway, mcp, events, run } = await endpoints([readDocument('length', '{"query":"cat')], {})
    expect(await run()).toBe(0)
    expect(gateway).toHaveLength(1)
    expect(mcp).toEqual([])
    expect(events).toMatchObject([
      { event: 'text', delta: '检索' },
      { event: 'result', final_text: '检索', stop_reason: 'length', usage: { input_tokens: 7 } },
    ])
  })

  it('makes a single HTTP request for a gateway 500', async () => {
    const fail = (res: ServerResponse) => res.writeHead(500).end('{"error":{"message":"Unavailable"}}')
    const { gateway, events, run } = await endpoints([fail, fail, fail])
    expect(await run()).toBe(1)
    expect(gateway).toHaveLength(1)
    expect(events).toMatchObject([{ event: 'error', kind: 'failed', message: expect.stringContaining('Unavailable') }])
  })

  it('keeps partial text when the gateway emits a stream error', async () => {
    const { events, run } = await endpoints([stream(delta('partial'), { error: { message: 'Interrupted' } })])
    expect(await run()).toBe(1)
    expect(events).toMatchObject([
      { event: 'text', delta: 'partial' },
      { event: 'error', kind: 'failed', message: expect.stringContaining('Interrupted'), final_text: 'partial' },
    ])
  })

  it('sends the model effort as reasoning_effort in the upstream request body', async () => {
    const { input, gateway, run } = await endpoints([answer])
    input.model.effort = 'xhigh'
    expect(await run()).toBe(0)
    expect(gateway[0].body.reasoning_effort).toBe('xhigh')
  })

  it('omits reasoning_effort when the model has no effort', async () => {
    const { gateway, run } = await endpoints([answer])
    expect(await run()).toBe(0)
    expect(gateway[0].body).not.toHaveProperty('reasoning_effort')
  })
})

function startCli() {
  const cli = fileURLToPath(new URL('./sessionCli.ts', import.meta.url))
  // Hosted CI runs Node 20 with vite-node. The backend runs TypeScript directly.
  const loader =
    'typescript' in process.features && process.features.typescript ? [] : [require.resolve('vite-node/vite-node.mjs')]
  const child = spawn(process.execPath, [...loader, cli], { env: { ...process.env, OPENAI_LOG: 'debug' } })
  onTestFinished(() => {
    if (child.exitCode === null) child.kill()
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
  const closed = once(child, 'close').then(([code]) => ({ code, stdout, stderr }))
  return { child, closed }
}

describe('sessionCli', () => {
  it('exits quietly when an idle process loses stdin', async () => {
    const { child, closed } = startCli()
    child.stdin.end()
    expect(await closed).toEqual({ code: 0, stdout: '', stderr: '' })
  })

  it('flushes the final line while the parent keeps stdin open', async () => {
    const text = '中文\n'.repeat(30000)
    const { input } = await endpoints([stream(delta(text, 'stop'))])
    const { child, closed } = startCli()
    child.stdin.write(`${JSON.stringify(input)}\n`)
    const { code, stdout, stderr } = await closed
    expect(code).toBe(0)
    expect(stderr).toBe('')
    expect(stdout.endsWith('\n')).toBe(true)
    expect(
      stdout
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toMatchObject([
      { event: 'text', delta: text },
      { event: 'result', final_text: text, stop_reason: 'stop' },
    ])
  })

  it('aborts an active stream as soon as the parent closes stdin', async () => {
    const { input } = await endpoints([
      (res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify(delta('first'))}\n\n`)
      },
    ])
    const { child, closed } = startCli()
    child.stdout.once('data', () => child.stdin.end())
    child.stdin.write(`${JSON.stringify(input)}\n`)
    const { code, stdout } = await closed
    expect(code).toBe(1)
    expect(
      stdout
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toMatchObject([
      { event: 'text', delta: 'first' },
      { event: 'error', kind: 'failed', final_text: 'first' },
    ])
  })
})
