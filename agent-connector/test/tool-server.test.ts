import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

import { DAEMON_VERSION, type RunTool, type ToolResult } from '../src/protocol.js'
import { startToolServer } from '../src/tool-server.js'

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-ac-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition timed out')
    await sleep(5)
  }
}

function waitClosed(client: net.Socket, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (client.destroyed) {
      resolve()
      return
    }
    const timer = setTimeout(() => reject(new Error('socket did not close')), timeoutMs)
    client.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

const TOOLS: RunTool[] = [
  {
    name: 'echo',
    description: 'Echo text back',
    input_schema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
  {
    name: 'image',
    description: 'Return an image',
    input_schema: { type: 'object', properties: {} },
  },
]

interface TestClient {
  socket: net.Socket
  send(value: unknown): void
  nextMessage(): Promise<Record<string, unknown>>
  close(): void
}

function connectClient(socketPath: string, token: string): Promise<TestClient> {
  const socket = net.connect(socketPath)
  let buffer = ''
  const queue: string[] = []
  const waiters: Array<(line: string) => void> = []
  socket.on('error', () => undefined)
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const waiter = waiters.shift()
      if (waiter) waiter(line)
      else queue.push(line)
      newline = buffer.indexOf('\n')
    }
  })
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    socket.once('error', onError)
    socket.once('connect', () => {
      socket.off('error', onError)
      socket.write(`${token}\n`)
      resolve({
        socket,
        send(value: unknown) {
          socket.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`)
        },
        nextMessage() {
          const queued = queue.shift()
          if (queued !== undefined) return Promise.resolve(JSON.parse(queued) as Record<string, unknown>)
          return new Promise<string>((resolveLine, rejectLine) => {
            const timer = setTimeout(() => rejectLine(new Error('no response line')), 3000)
            waiters.push((line) => {
              clearTimeout(timer)
              resolveLine(line)
            })
          }).then((line) => JSON.parse(line) as Record<string, unknown>)
        },
        close() {
          socket.destroy()
        },
      })
    })
  })
}

test('tool server: bridge completes initialize, tools/list and tools/call over a unix socket', async (t) => {
  const socketPath = path.join(tempDir('tools'), 'tools.sock')
  const imageData = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64')
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const server = await startToolServer({
    tools: TOOLS,
    unixSocketPath: socketPath,
    log: () => undefined,
    async call(name, args): Promise<ToolResult> {
      calls.push({ name, args })
      if (name === 'echo') {
        return { content: [{ type: 'text', text: `回显：${String(args.text)}` }] }
      }
      if (name === 'image') {
        return { content: [{ type: 'image', data: imageData, mimeType: 'image/png' }] }
      }
      throw new Error(`unknown tool ${name}`)
    },
  })
  t.after(() => server.close())

  assert.match(server.token, /^[0-9a-f]{64}$/)
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600)

  const bridge = spawn(process.execPath, [
    fileURLToPath(new URL('../src/sandbox-tools.js', import.meta.url)),
    '--socket',
    socketPath,
    '--token',
    server.token,
  ])
  t.after(() => {
    bridge.kill()
  })
  const stdoutChunks: Buffer[] = []
  let stderr = ''
  bridge.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  bridge.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  const closed = new Promise<number | null>((resolve) => {
    bridge.once('close', (code) => resolve(code))
  })

  bridge.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    })}\n`,
  )
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
  bridge.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'echo', arguments: { text: '你好，世界 🌏' } },
    })}\n`,
  )
  bridge.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'image', arguments: {} } })}\n`,
  )
  bridge.stdin.end()

  const code = await closed
  assert.equal(code, 0, stderr)
  assert.equal(stderr, '')

  const lines = Buffer.concat(stdoutChunks).toString('utf8').split('\n').filter((line) => line.length > 0)
  assert.equal(lines.length, 4)
  const responses = lines.map((line) => JSON.parse(line) as Record<string, any>)
  assert.deepEqual(
    responses.map((response) => response.id),
    [1, 2, 3, 4],
  )

  assert.equal(responses[0].result.protocolVersion, '2025-03-26')
  assert.deepEqual(responses[0].result.capabilities, { tools: {} })
  assert.deepEqual(responses[0].result.serverInfo, { name: 'skiplec', version: DAEMON_VERSION })

  assert.deepEqual(responses[1].result.tools, [
    { name: 'echo', description: 'Echo text back', inputSchema: TOOLS[0].input_schema },
    { name: 'image', description: 'Return an image', inputSchema: TOOLS[1].input_schema },
  ])

  assert.deepEqual(responses[2].result, {
    content: [{ type: 'text', text: '回显：你好，世界 🌏' }],
    isError: false,
  })
  assert.deepEqual(responses[3].result, {
    content: [{ type: 'image', data: imageData, mimeType: 'image/png' }],
    isError: false,
  })

  assert.deepEqual(calls, [
    { name: 'echo', args: { text: '你好，世界 🌏' } },
    { name: 'image', args: {} },
  ])
})

test('tool server: falls back to the default protocol version for unknown initialize versions', async (t) => {
  const socketPath = path.join(tempDir('tools-proto'), 'tools.sock')
  const server = await startToolServer({
    tools: TOOLS,
    unixSocketPath: socketPath,
    call: async () => ({ content: [] }),
  })
  t.after(() => server.close())
  const client = await connectClient(socketPath, server.token)
  t.after(() => client.close())

  client.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '1999-01-01', capabilities: {} },
  })
  const response = await client.nextMessage()
  assert.equal(response.id, 1)
  assert.equal((response.result as { protocolVersion: string }).protocolVersion, '2025-06-18')
})

test('tool server: bridge works over a loopback TCP port', async (t) => {
  const server = await startToolServer({
    tools: TOOLS,
    call: async () => ({ content: [] }),
  })
  t.after(() => server.close())
  assert.equal(typeof server.port, 'number')
  assert.ok((server.port as number) > 0)

  const bridge = spawn(process.execPath, [
    fileURLToPath(new URL('../src/sandbox-tools.js', import.meta.url)),
    '--port',
    String(server.port),
    '--token',
    server.token,
  ])
  t.after(() => {
    bridge.kill()
  })
  const stdoutChunks: Buffer[] = []
  let stderr = ''
  bridge.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
  bridge.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  const closed = new Promise<number | null>((resolve) => {
    bridge.once('close', (code) => resolve(code))
  })
  bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'p', method: 'ping' })}\n`)
  bridge.stdin.end()

  assert.equal(await closed, 0, stderr)
  const responses = Buffer.concat(stdoutChunks)
    .toString('utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.deepEqual(responses, [{ jsonrpc: '2.0', id: 'p', result: {} }])
})

test('tool server: wrong token closes the connection without a reply and never calls a tool', async (t) => {
  const socketPath = path.join(tempDir('tools-auth'), 'tools.sock')
  let called = 0
  const server = await startToolServer({
    tools: TOOLS,
    unixSocketPath: socketPath,
    log: () => undefined,
    call: async () => {
      called += 1
      return { content: [] }
    },
  })
  t.after(() => server.close())

  const client = net.connect(socketPath)
  t.after(() => client.destroy())
  let received = ''
  client.on('error', () => undefined)
  client.on('data', (chunk: Buffer) => {
    received += chunk.toString('utf8')
  })
  await new Promise<void>((resolve) => client.once('connect', resolve))
  client.write(`not-${server.token}\n${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`)
  await waitClosed(client)
  assert.equal(received, '')
  assert.equal(called, 0)
})

test('tool server: reports call failures, unknown methods, parse errors and concurrent ids', async (t) => {
  const socketPath = path.join(tempDir('tools-rpc'), 'tools.sock')
  let serverFailedMessage = ''
  const pending: Array<{ args: Record<string, unknown>; resolve: (result: ToolResult) => void }> = []
  const server = await startToolServer({
    tools: TOOLS,
    unixSocketPath: socketPath,
    log: (event, fields) => {
      if (event === 'tool_server_call_failed') serverFailedMessage = String(fields?.message ?? '')
    },
    call(name, args) {
      if (name === 'fail') return Promise.reject(new Error('工具崩溃了'))
      return new Promise<ToolResult>((resolve) => {
        pending.push({ args, resolve })
      })
    },
  })
  t.after(() => server.close())
  const client = await connectClient(socketPath, server.token)
  t.after(() => client.close())

  client.send({ jsonrpc: '2.0', id: 'slow-1', method: 'tools/call', params: { name: 'work', arguments: { order: 1 } } })
  client.send({ jsonrpc: '2.0', id: 'slow-2', method: 'tools/call', params: { name: 'work', arguments: { order: 2 } } })
  await waitFor(() => pending.length === 2)
  pending[1].resolve({ content: [{ type: 'text', text: 'second' }] })
  pending[0].resolve({ content: [{ type: 'text', text: 'first' }] })

  const firstResponse = await client.nextMessage()
  const secondResponse = await client.nextMessage()
  assert.equal(firstResponse.id, 'slow-2')
  assert.deepEqual(firstResponse.result, { content: [{ type: 'text', text: 'second' }], isError: false })
  assert.equal(secondResponse.id, 'slow-1')
  assert.deepEqual(secondResponse.result, { content: [{ type: 'text', text: 'first' }], isError: false })

  client.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'fail', arguments: {} } })
  const failure = await client.nextMessage()
  assert.equal(failure.id, 7)
  assert.deepEqual(failure.result, {
    content: [{ type: 'text', text: '工具崩溃了' }],
    isError: true,
  })
  assert.equal(serverFailedMessage, '工具崩溃了')

  client.send({ jsonrpc: '2.0', id: 8, method: 'notifications/cancelled' })
  const unknown = await client.nextMessage()
  assert.equal(unknown.id, 8)
  assert.equal((unknown.error as { code: number }).code, -32601)

  client.send('{not json')
  const parseError = await client.nextMessage()
  assert.equal(parseError.id, null)
  assert.equal((parseError.error as { code: number }).code, -32700)
})

test('tool server: reassembles UTF-8 characters split across chunks', async (t) => {
  const socketPath = path.join(tempDir('tools-utf8'), 'tools.sock')
  const server = await startToolServer({
    tools: TOOLS,
    unixSocketPath: socketPath,
    call: async (_name, args) => ({ content: [{ type: 'text', text: String(args.text) }] }),
  })
  t.after(() => server.close())
  const client = await connectClient(socketPath, server.token)
  t.after(() => client.close())

  const request = `${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: '汉字跨数据块' } },
  })}\n`
  const bytes = Buffer.from(request, 'utf8')
  const charIndex = bytes.indexOf(Buffer.from('汉', 'utf8'))
  let offset = 0
  for (const end of [charIndex + 1, charIndex + 2, bytes.length]) {
    client.socket.write(bytes.subarray(offset, end))
    offset = end
    await sleep(5)
  }
  const response = await client.nextMessage()
  assert.deepEqual(response.result, {
    content: [{ type: 'text', text: '汉字跨数据块' }],
    isError: false,
  })
})

test('tool server: disconnects a client that sends a line over 1 MiB', async (t) => {
  const socketPath = path.join(tempDir('tools-large'), 'tools.sock')
  const server = await startToolServer({
    tools: TOOLS,
    unixSocketPath: socketPath,
    call: async () => ({ content: [] }),
  })
  t.after(() => server.close())
  const client = await connectClient(socketPath, server.token)
  t.after(() => client.close())

  client.socket.write(`${'x'.repeat(1024 * 1024 + 1)}\n`)
  await waitClosed(client.socket)
})

test('tool server: close() removes the unix socket file', async () => {
  const socketPath = path.join(tempDir('tools-close'), 'tools.sock')
  const server = await startToolServer({
    tools: TOOLS,
    unixSocketPath: socketPath,
    call: async () => ({ content: [] }),
  })
  assert.ok(fs.existsSync(socketPath))
  await server.close()
  assert.equal(fs.existsSync(socketPath), false)
})
