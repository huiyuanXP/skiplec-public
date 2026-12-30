import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

import { isPublicIpAddress, startNetworkProxy } from '../src/network-proxy.js'
import { CLAUDE_ALLOWED_HOSTS } from '../src/providers/claude.js'
import { CODEX_ALLOWED_HOSTS } from '../src/providers/codex.js'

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

function authHeader(token: string): string {
  return `Proxy-Authorization: Basic ${Buffer.from(`skiplec:${token}`).toString('base64')}\r\n`
}

function connectRequest(authority: string, token?: string, extraHeaders = ''): string {
  return `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${token ? authHeader(token) : ''}${extraHeaders}\r\n`
}

function proxyRequest(
  options: { port?: number; socketPath?: string },
  request?: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const client = options.socketPath
      ? net.connect(options.socketPath)
      : net.connect(options.port as number, '127.0.0.1')
    let response = ''
    client.setTimeout(3000, () => client.destroy(new Error('proxy request timed out')))
    client.on('connect', () => {
      if (request !== undefined) client.write(request)
    })
    client.on('data', (chunk) => {
      response += chunk.toString('latin1')
    })
    client.on('error', reject)
    client.on('close', () => {
      const match = /^HTTP\/1\.1 (\d{3}) /.exec(response)
      resolve({ status: match ? Number(match[1]) : 0, text: response })
    })
  })
}

async function connectThroughProxy(port: number, host: string, token: string): Promise<{ client: net.Socket; head: string }> {
  const client = net.connect(port, '127.0.0.1')
  let head = ''
  await new Promise<void>((resolve, reject) => {
    client.on('error', reject)
    client.on('connect', () => client.write(connectRequest(`${host}:443`, token)))
    const onData = (chunk: Buffer) => {
      head += chunk.toString('latin1')
      if (head.includes('\r\n\r\n')) {
        client.off('data', onData)
        resolve()
      }
    }
    client.on('data', onData)
  })
  return { client, head }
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

function tlsExtension(type: number, data: Buffer): Buffer {
  const extension = Buffer.alloc(4 + data.length)
  extension.writeUInt16BE(type, 0)
  extension.writeUInt16BE(data.length, 2)
  data.copy(extension, 4)
  return extension
}

function serverNameExtension(names: Array<string | Buffer>): Buffer {
  const entries = names.map((name) => {
    const bytes = typeof name === 'string' ? Buffer.from(name, 'ascii') : name
    const entry = Buffer.alloc(3 + bytes.length)
    entry.writeUInt8(0, 0)
    entry.writeUInt16BE(bytes.length, 1)
    bytes.copy(entry, 3)
    return entry
  })
  const entryBytes = Buffer.concat(entries)
  const list = Buffer.alloc(2 + entryBytes.length)
  list.writeUInt16BE(entryBytes.length, 0)
  entryBytes.copy(list, 2)
  return tlsExtension(0, list)
}

function tlsClientHelloWithExtensions(extensions: Buffer[]): Buffer {
  const bodyParts: Buffer[] = [
    Buffer.from([0x03, 0x03]),
    Buffer.alloc(32, 0x5a),
    Buffer.from([0]),
    Buffer.from([0, 2, 0x13, 0x01]),
    Buffer.from([1, 0]),
  ]
  if (extensions.length > 0) {
    const extensionBytes = Buffer.concat(extensions)
    const extensionLength = Buffer.alloc(2)
    extensionLength.writeUInt16BE(extensionBytes.length, 0)
    bodyParts.push(extensionLength, extensionBytes)
  }
  const body = Buffer.concat(bodyParts)
  const handshakeHeader = Buffer.alloc(4)
  handshakeHeader[0] = 0x01
  handshakeHeader.writeUIntBE(body.length, 1, 3)
  const recordHeader = Buffer.alloc(5)
  recordHeader[0] = 0x16
  recordHeader[1] = 0x03
  recordHeader[2] = 0x01
  recordHeader.writeUInt16BE(handshakeHeader.length + body.length, 3)
  return Buffer.concat([recordHeader, handshakeHeader, body])
}

function tlsClientHello(hostname?: string | Buffer): Buffer {
  return tlsClientHelloWithExtensions(hostname === undefined ? [] : [serverNameExtension([hostname])])
}

async function startUpstream(onConnection?: (socket: net.Socket) => void): Promise<{
  port: number
  received: Buffer[]
  connectionCount: () => number
  close: () => Promise<void>
}> {
  const received: Buffer[] = []
  let connections = 0
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    connections += 1
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    socket.on('data', (chunk) => received.push(chunk))
    onConnection?.(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    received,
    connectionCount: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

for (const size of [150 * 1024, 1024 * 1024, 5 * 1024 * 1024]) {
  test(`sandbox forwarder: ${size} bytes through CONNECT and blocking harness stdout`, { timeout: 15_000 }, async (t) => {
    const host = 'chatgpt.com'
    const hello = tlsClientHello(host)
    const body = randomBytes(size)
    const upstream = await startUpstream((socket) => {
      socket.on('data', () => {
        if (socket.bytesRead === hello.length) {
          socket.write('ready')
          if (size === 5 * 1024 * 1024) {
            socket.pause()
            setTimeout(() => socket.resume(), 100)
          }
        }
        if (socket.bytesRead === hello.length + size) socket.write('accepted')
      })
    })
    t.after(() => upstream.close())
    const unixSocketPath = path.join(tempDir('forward'), 'proxy.sock')
    const proxy = await startNetworkProxy({
      provider: 'codex',
      allowedHosts: CODEX_ALLOWED_HOSTS,
      unixSocketPath,
      log: () => undefined,
      lookup: async () => [{ address: '1.1.1.1', family: 4 }],
      connect: () => net.connect(upstream.port, '127.0.0.1'),
    })
    t.after(() => proxy.close())

    // Like Codex, the harness writes a large notification synchronously after network activity.
    const harness = `
      const fs = require('node:fs')
      fs.writeSync(2, new URL(process.env.HTTPS_PROXY).port)
      const message = fs.readFileSync(0)
      let offset = 0
      while (offset < message.length) offset += fs.writeSync(1, message, offset)
    `
    const child = spawn(process.execPath, [
      fileURLToPath(new URL('../src/sandbox-forwarder.js', import.meta.url)),
      '--socket', unixSocketPath, '--token', proxy.authToken, '--', process.execPath, '-e', harness,
    ])
    t.after(() => { child.kill() })
    const closed = once(child, 'close')
    const [port] = await once(child.stderr, 'data')
    let errors = ''
    child.stderr.on('data', (chunk) => { errors += chunk })
    const { client, head } = await connectThroughProxy(Number(port), host, proxy.authToken)
    t.after(() => { client.destroy() })
    assert.match(head, /^HTTP\/1\.1 200 /)
    client.write(hello)
    assert.equal(String((await once(client, 'data'))[0]), 'ready')
    const response = once(client, 'data')
    if (!client.write(body)) await once(client, 'drain')
    assert.equal(String((await response)[0]), 'accepted')
    assert.ok(Buffer.concat(upstream.received).equals(Buffer.concat([hello, body])))

    const message = Buffer.from(JSON.stringify({ method: 'item/started', image: body.toString('base64') }) + '\n')
    child.stdin.end(message)
    const chunks: Buffer[] = []
    for await (const chunk of child.stdout) {
      // Attach the reader first: Node discards unread stdout when the child exits without one.
      if (!chunks.length) await sleep(50)
      chunks.push(chunk)
    }
    assert.equal((await closed)[0], 0, errors)
    assert.ok(Buffer.concat(chunks).equals(message))
  })
}

test('network proxy: public address check rejects loopback, private, link-local, metadata, mapped and embedded IPv4 ranges', () => {
  const blocked = [
    '127.0.0.1',
    '10.0.0.5',
    '172.17.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'ff02::1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:0:127.0.0.1',
    '64:ff9b::7f00:1',
    '64:ff9b:1::7f00:1',
    '2002:7f00:1::',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '0:0:0:0:0:ffff:7f00:1',
    '2001::1',
    '2001:10::1',
    '2001:2::1',
    '3fff::1',
    '5f00::1',
    'fec0::1',
    'not-an-address',
  ]
  for (const address of blocked) {
    assert.equal(isPublicIpAddress(address), false, address)
  }
  for (const address of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '::ffff:8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPublicIpAddress(address), true, address)
  }
})

test('network proxy: requires the per-run Proxy-Authorization credential before host checks', async () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const proxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  try {
    assert.match(proxy.authToken, /^[0-9a-f]{48}$/)
    const core = proxy.tcpPort as number
    const native = await proxyRequest({ port: core }, connectRequest('evil.example:443'))
    assert.equal(native.status, 407)
    assert.match(native.text, /proxy_auth_required/)
    assert.match(native.text, /Proxy-Authenticate: Basic realm="skiplec"/)
    const invalid = await proxyRequest(
      { port: core },
      connectRequest('api.anthropic.com:443', '0'.repeat(48)),
    )
    assert.equal(invalid.status, 407)
    assert.match(invalid.text, /proxy_auth_invalid/)
    assert.ok(
      events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'proxy_auth_required'),
    )
    assert.ok(
      events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'proxy_auth_invalid'),
    )
  } finally {
    await proxy.close()
  }
})

test('network proxy: allows only Provider API domains on port 443 through CONNECT', async () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const proxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  })
  try {
    assert.ok(proxy.tcpPort)
    const port = proxy.tcpPort as number
    const disallowed = await proxyRequest(
      { port },
      connectRequest('evil.example:443', proxy.authToken),
    )
    assert.equal(disallowed.status, 403)
    assert.match(disallowed.text, /host_not_allowed/)
    const wrongPort = await proxyRequest(
      { port },
      connectRequest('api.anthropic.com:80', proxy.authToken),
    )
    assert.equal(wrongPort.status, 403)
    assert.match(wrongPort.text, /port_not_allowed/)
    const wrongMethod = await proxyRequest(
      { port },
      `GET http://api.anthropic.com/ HTTP/1.1\r\nHost: api.anthropic.com\r\n${authHeader(proxy.authToken)}\r\n`,
    )
    assert.equal(wrongMethod.status, 405)
    const malformed = await proxyRequest({ port }, `CONNECT not-a-target HTTP/1.1\r\nHost: x\r\n${authHeader(proxy.authToken)}\r\n`)
    assert.equal(malformed.status, 400)
    assert.ok(
      events.some(
        (entry) =>
          entry.event === 'network_proxy_denied' &&
          entry.fields.provider === 'claude' &&
          entry.fields.host === 'evil.example' &&
          entry.fields.reason === 'host_not_allowed',
      ),
    )
    assert.ok(
      events.some(
        (entry) => entry.event === 'network_proxy_denied' && entry.fields.host === 'api.anthropic.com' && entry.fields.reason === 'port_not_allowed',
      ),
    )
  } finally {
    await proxy.close()
  }
})

test('network proxy: rejects every resolved private address and DNS failures for allowlisted hosts', async () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const proxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    lookup: async (hostname) => {
      if (hostname === 'api.anthropic.com') return [{ address: '127.0.0.1', family: 4 }]
      if (hostname === 'claude.ai') {
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ]
      }
      if (hostname === 'console.anthropic.com') throw new Error('NXDOMAIN')
      return []
    },
  })
  try {
    const port = proxy.tcpPort as number
    const loopback = await proxyRequest(
      { port },
      connectRequest('api.anthropic.com:443', proxy.authToken),
    )
    assert.equal(loopback.status, 403)
    assert.match(loopback.text, /private_address/)
    const mixed = await proxyRequest({ port }, connectRequest('claude.ai:443', proxy.authToken))
    assert.equal(mixed.status, 403)
    assert.match(mixed.text, /private_address/)
    const failed = await proxyRequest(
      { port },
      connectRequest('console.anthropic.com:443', proxy.authToken),
    )
    assert.equal(failed.status, 502)
    assert.match(failed.text, /dns_failed/)
    const empty = await proxyRequest(
      { port },
      connectRequest('platform.claude.com:443', proxy.authToken),
    )
    assert.equal(empty.status, 502)
    assert.match(empty.text, /dns_empty/)
    assert.ok(events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'private_address' && entry.fields.host === 'api.anthropic.com'))
    assert.ok(events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'dns_failed'))
    assert.ok(events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'dns_empty'))
    assert.ok(!events.some((entry) => entry.event === 'network_proxy_allowed'))
  } finally {
    await proxy.close()
  }
})

test('network proxy: Unix socket is private and serves codex allowlist', async () => {
  const dir = tempDir('proxy-unix')
  const socketPath = path.join(dir, 'proxy', 'proxy.sock')
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const proxy = await startNetworkProxy({
    provider: 'codex',
    allowedHosts: CODEX_ALLOWED_HOSTS,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
    unixSocketPath: socketPath,
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  })
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600)
  try {
    const denied = await proxyRequest(
      { socketPath },
      connectRequest('api.anthropic.com:443', proxy.authToken),
    )
    assert.equal(denied.status, 403)
    assert.match(denied.text, /host_not_allowed/)
    const resolvedPrivate = await proxyRequest(
      { socketPath },
      connectRequest('api.openai.com:443', proxy.authToken),
    )
    assert.equal(resolvedPrivate.status, 403)
    assert.match(resolvedPrivate.text, /private_address/)
    assert.deepEqual(CODEX_ALLOWED_HOSTS, ['api.openai.com', 'auth.openai.com', 'chatgpt.com'])
  } finally {
    await proxy.close()
  }
  assert.equal(fs.existsSync(socketPath), false)
})

test('network proxy: caps concurrent sockets and times out idle headers and connecting upstreams', async () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const capProxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    maxConnections: 2,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connect: () => {
      const failed = new net.Socket()
      setImmediate(() => failed.emit('error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })))
      return failed
    },
  })
  const idle: net.Socket[] = []
  try {
    const port = capProxy.tcpPort as number
    const openIdle = () =>
      new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => resolve(socket))
        socket.on('error', reject)
      })
    idle.push(await openIdle(), await openIdle())
    await sleep(20)
    const capped = await proxyRequest({ port }, connectRequest('api.anthropic.com:443', capProxy.authToken))
    assert.equal(capped.status, 503)
    assert.match(capped.text, /too_many_connections/)
    assert.ok(events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'too_many_connections'))
  } finally {
    for (const socket of idle) socket.destroy()
    await capProxy.close()
  }

  const headerProxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    headerTimeoutMs: 50,
  })
  try {
    const slowHeader = await proxyRequest({ port: headerProxy.tcpPort as number })
    assert.equal(slowHeader.status, 408)
    assert.match(slowHeader.text, /header_timeout/)
    assert.ok(events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'header_timeout'))
  } finally {
    await headerProxy.close()
  }

  const connectProxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    connectTimeoutMs: 50,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connect: () => new net.Socket(),
  })
  try {
    const started = Date.now()
    const timedOut = await proxyRequest(
      { port: connectProxy.tcpPort as number },
      connectRequest('api.anthropic.com:443', connectProxy.authToken),
    )
    assert.equal(timedOut.status, 502)
    assert.match(timedOut.text, /upstream_timeout/)
    assert.ok(Date.now() - started < 2000)
    assert.ok(events.some((entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'upstream_timeout'))
  } finally {
    await connectProxy.close()
  }
})

test('network proxy: connects every resolved address in order and validates a fragmented ClientHello SNI', async () => {
  const upstream = await startUpstream()
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const attempts: Array<{ address: string; port: number; family: number }> = []
  const proxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '93.184.216.35', family: 4 },
    ],
    connect: (target) => {
      attempts.push(target)
      if (attempts.length === 1) {
        const failed = new net.Socket()
        setImmediate(() => failed.emit('error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' })))
        return failed
      }
      return net.connect({ host: '127.0.0.1', port: upstream.port })
    },
  })
  try {
    const { client, head } = await connectThroughProxy(
      proxy.tcpPort as number,
      'api.anthropic.com',
      proxy.authToken,
    )
    assert.match(head, /^HTTP\/1\.1 200 Connection Established/)
    const hello = tlsClientHello('api.anthropic.com')
    client.write(hello.subarray(0, 12))
    await sleep(15)
    client.write(hello.subarray(12))
    const deadline = Date.now() + 2000
    while (Buffer.concat(upstream.received).length < hello.length && Date.now() < deadline) await sleep(10)
    assert.deepEqual(Buffer.concat(upstream.received), hello)
    assert.deepEqual(attempts, [
      { address: '93.184.216.34', port: 443, family: 4 },
      { address: '93.184.216.35', port: 443, family: 4 },
    ])
    assert.ok(
      events.some(
        (entry) =>
          entry.event === 'network_proxy_allowed' &&
          entry.fields.host === 'api.anthropic.com' &&
          entry.fields.address === '93.184.216.35',
      ),
    )
    client.destroy()
    await waitClosed(client)
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('network proxy: disconnects before forwarding when ClientHello SNI is missing or differs from the CONNECT host', async () => {
  for (const entry of [
    { hello: tlsClientHello('evil.example'), reason: 'sni_mismatch' },
    { hello: tlsClientHello(), reason: 'sni_missing' },
    { hello: Buffer.from('not-a-tls-record'), reason: 'sni_invalid' },
    {
      hello: tlsClientHelloWithExtensions([
        serverNameExtension(['api.anthropic.com']),
        tlsExtension(0xfe0d, Buffer.from([0x00, 0x01, 0x02])),
      ]),
      reason: 'sni_invalid',
    },
    {
      hello: tlsClientHelloWithExtensions([
        serverNameExtension(['api.anthropic.com']),
        tlsExtension(0xffce, Buffer.from([0x00, 0x01, 0x02])),
      ]),
      reason: 'sni_invalid',
    },
    {
      hello: tlsClientHelloWithExtensions([
        serverNameExtension(['api.anthropic.com']),
        serverNameExtension(['api.anthropic.com']),
      ]),
      reason: 'sni_invalid',
    },
    {
      hello: tlsClientHelloWithExtensions([
        serverNameExtension(['api.anthropic.com']),
        tlsExtension(0x0017, Buffer.alloc(0)),
        tlsExtension(0x0017, Buffer.alloc(0)),
      ]),
      reason: 'sni_invalid',
    },
    {
      hello: tlsClientHelloWithExtensions([
        serverNameExtension(['api.anthropic.com', 'api.anthropic.com']),
      ]),
      reason: 'sni_invalid',
    },
  ]) {
    const upstream = await startUpstream()
    const events: Array<{ event: string; fields: Record<string, unknown> }> = []
    const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
    const proxy = await startNetworkProxy({
      provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
      log,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      connect: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
    })
    try {
      const { client, head } = await connectThroughProxy(
        proxy.tcpPort as number,
        'api.anthropic.com',
        proxy.authToken,
      )
      assert.match(head, /^HTTP\/1\.1 200 Connection Established/)
      const closed = waitClosed(client)
      client.write(entry.hello)
      await closed
      await sleep(30)
      assert.equal(Buffer.concat(upstream.received).length, 0, `${entry.reason} forwards no bytes`)
      assert.ok(
        events.some(
          (event) =>
            event.event === 'network_proxy_denied' &&
            event.fields.host === 'api.anthropic.com' &&
            event.fields.reason === entry.reason,
        ),
        entry.reason,
      )
      assert.ok(!events.some((event) => event.event === 'network_proxy_allowed'))
      assert.equal(upstream.connectionCount(), 1)
    } finally {
      await proxy.close()
      await upstream.close()
    }
  }
})

test('network proxy: rejects high-bit SNI bytes that only match after ASCII masking', async () => {
  const upstream = await startUpstream()
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const proxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log,
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connect: () => net.connect({ host: '127.0.0.1', port: upstream.port }),
  })
  try {
    const { client, head } = await connectThroughProxy(
      proxy.tcpPort as number,
      'api.anthropic.com',
      proxy.authToken,
    )
    assert.match(head, /^HTTP\/1\.1 200 Connection Established/)
    const closed = waitClosed(client)
    const highBitName = Buffer.concat([Buffer.from([0xc1]), Buffer.from('pi.anthropic.com', 'ascii')])
    client.write(tlsClientHello(highBitName))
    await closed
    await sleep(30)
    assert.equal(Buffer.concat(upstream.received).length, 0, 'high-bit SNI forwards no bytes')
    assert.ok(
      events.some(
        (event) =>
          event.event === 'network_proxy_denied' &&
          event.fields.host === 'api.anthropic.com' &&
          event.fields.reason === 'sni_mismatch',
      ),
    )
    assert.ok(!events.some((event) => event.event === 'network_proxy_allowed'))
    assert.equal(upstream.connectionCount(), 1)
  } finally {
    await proxy.close()
    await upstream.close()
  }
})

test('network proxy: a reset from a connection rejected by the cap raises no uncaught error', { timeout: 5000 }, async () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const proxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
    maxConnections: 1,
    headerTimeoutMs: 5000,
  })
  const sockets: net.Socket[] = []
  let uncaught: unknown
  const onUncaught = (error: unknown) => {
    uncaught = error
  }
  process.on('uncaughtException', onUncaught)
  try {
    const port = proxy.tcpPort as number
    const first = await new Promise<net.Socket>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => resolve(socket))
      socket.on('error', reject)
    })
    sockets.push(first)
    await sleep(30)
    const flag = new Int32Array(new SharedArrayBuffer(4))
    const worker = new Worker(
      `
const { workerData } = require('node:worker_threads');
const net = require('node:net');
const flag = new Int32Array(workerData.buffer);
const socket = net.connect(workerData.port, '127.0.0.1');
const finish = () => { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); };
socket.on('connect', () => { socket.resetAndDestroy(); finish(); });
socket.on('error', () => finish());
`,
      { eval: true, workerData: { port, buffer: flag.buffer } },
    )
    const wait = Atomics.wait(flag, 0, 0, 3000)
    await new Promise((resolve) => worker.once('exit', resolve))
    assert.notEqual(wait, 'timed-out')
    await sleep(100)
    assert.equal(uncaught, undefined)
    assert.ok(
      events.some(
        (entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'too_many_connections',
      ),
    )
  } finally {
    process.off('uncaughtException', onUncaught)
    for (const socket of sockets) socket.destroy()
    await proxy.close()
  }
})

test('network proxy: closes tunnels after SNI timeout or tunnel idle timeout', async () => {
  const sniUpstream = await startUpstream()
  const sniEvents: Array<{ event: string; fields: Record<string, unknown> }> = []
  const sniProxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log: (event, fields) => sniEvents.push({ event, fields: fields ?? {} }),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connect: () => net.connect({ host: '127.0.0.1', port: sniUpstream.port }),
    sniTimeoutMs: 50,
  })
  try {
    const { client, head } = await connectThroughProxy(
      sniProxy.tcpPort as number,
      'api.anthropic.com',
      sniProxy.authToken,
    )
    assert.match(head, /^HTTP\/1\.1 200 Connection Established/)
    await waitClosed(client)
    assert.ok(
      sniEvents.some(
        (entry) => entry.event === 'network_proxy_denied' && entry.fields.reason === 'sni_timeout',
      ),
    )
  } finally {
    await sniProxy.close()
    await sniUpstream.close()
  }

  const idleUpstream = await startUpstream()
  const idleEvents: Array<{ event: string; fields: Record<string, unknown> }> = []
  const idleProxy = await startNetworkProxy({
    provider: 'claude',
    allowedHosts: CLAUDE_ALLOWED_HOSTS,
    log: (event, fields) => idleEvents.push({ event, fields: fields ?? {} }),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connect: () => net.connect({ host: '127.0.0.1', port: idleUpstream.port }),
    tunnelIdleTimeoutMs: 80,
  })
  try {
    const { client, head } = await connectThroughProxy(
      idleProxy.tcpPort as number,
      'api.anthropic.com',
      idleProxy.authToken,
    )
    assert.match(head, /^HTTP\/1\.1 200 Connection Established/)
    const hello = tlsClientHello('api.anthropic.com')
    client.write(hello)
    const deadline = Date.now() + 2000
    while (Buffer.concat(idleUpstream.received).length < hello.length && Date.now() < deadline) await sleep(10)
    assert.deepEqual(Buffer.concat(idleUpstream.received), hello)
    await waitClosed(client)
    assert.ok(
      idleEvents.some(
        (entry) =>
          entry.event === 'network_proxy_idle_closed' && entry.fields.host === 'api.anthropic.com',
      ),
    )
  } finally {
    await idleProxy.close()
    await idleUpstream.close()
  }
})
