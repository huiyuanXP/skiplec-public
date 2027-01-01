import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import type { CredentialSource } from '../src/credential-sync.js'
import { createProviderSandbox, resolveSandboxBinary, type SandboxedCommand } from '../src/policy.js'
import { CODEX_ALLOWED_HOSTS } from '../src/providers/codex.js'
import { DaemonError } from '../src/protocol.js'

function findRealBwrap(): string | undefined {
  if (process.platform !== 'linux') return undefined
  const codexCandidates = [process.env.SKIPLEC_CODEX_BIN, path.join(os.homedir(), '.local', 'bin', 'codex')].filter(
    (entry): entry is string => Boolean(entry),
  )
  for (const codexBin of codexCandidates) {
    try {
      return resolveSandboxBinary({ platform: 'linux', bundledBin: codexBin })
    } catch {
      // Try the next Codex installation that may bundle bwrap.
    }
  }
  try {
    return resolveSandboxBinary({ platform: 'linux' })
  } catch {
    return undefined
  }
}

function runWrapped(wrapped: SandboxedCommand): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(wrapped.command, wrapped.args, {
      cwd: wrapped.cwd,
      env: wrapped.env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

function runStdio(
  wrapped: SandboxedCommand,
  input: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(wrapped.command, wrapped.args, {
      cwd: wrapped.cwd,
      env: wrapped.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.stdin.end(input)
  })
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-ac-${prefix}-`))
}

const realBwrap = findRealBwrap()
const skip =
  process.platform !== 'linux'
    ? 'requires Linux bubblewrap'
    : realBwrap
      ? false
      : 'bubblewrap is unavailable on this machine'

test('real bwrap sandbox cannot reach host loopback or metadata and denies non-allowlisted proxy hosts', { skip }, async () => {
  assert.ok(realBwrap)
  let hostConnections = 0
  const hostServer = net.createServer((socket) => {
    hostConnections += 1
    socket.end('HOST_LOOPBACK_SECRET')
  })
  await new Promise<void>((resolve) => hostServer.listen(0, '127.0.0.1', resolve))
  const hostPort = (hostServer.address() as net.AddressInfo).port
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const sandbox = await createProviderSandbox({
    provider: 'codex',
    executable: fs.realpathSync('/bin/bash'),
    sandboxBin: realBwrap,
    allowedHosts: CODEX_ALLOWED_HOSTS,
    configEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
    credentialName: 'auth.json',
    log,
  })
  try {
    const probe = `
set -e
node=/opt/skiplec-proxy/node
"$node" -e "
const net = require('node:net');
const socket = net.connect(${hostPort}, '127.0.0.1');
socket.setTimeout(1500, () => { console.log('HOST_LOOPBACK_TIMEOUT'); socket.destroy(); process.exit(0); });
socket.on('connect', () => { console.log('HOST_LOOPBACK_CONNECTED'); socket.destroy(); process.exit(1); });
socket.on('error', (error) => { console.log('HOST_LOOPBACK_BLOCKED:' + error.code); process.exit(0); });
"
"$node" -e "
const net = require('node:net');
const socket = net.connect(80, '169.254.169.254');
socket.setTimeout(1500, () => { console.log('METADATA_TIMEOUT'); socket.destroy(); process.exit(0); });
socket.on('connect', () => { console.log('METADATA_CONNECTED'); socket.destroy(); process.exit(1); });
socket.on('error', (error) => { console.log('METADATA_BLOCKED:' + error.code); process.exit(0); });
"
"$node" -e "
const net = require('node:net');
const proxy = new URL(process.env.HTTPS_PROXY);
const auth = 'Basic ' + Buffer.from(proxy.username + ':' + proxy.password).toString('base64');
function connect(authorized) {
  const socket = net.connect(Number(proxy.port), proxy.hostname);
  let response = '';
  socket.setTimeout(2000, () => { console.log('PROXY_ERROR:TIMEOUT'); process.exit(1); });
  socket.on('connect', () => {
    const lines = ['CONNECT example.com:443 HTTP/1.1', 'Host: example.com:443'];
    if (authorized) lines.push('Proxy-Authorization: ' + auth);
    socket.write(lines.join('\\r\\n') + '\\r\\n\\r\\n');
  });
  socket.on('data', (chunk) => {
    response += chunk.toString('latin1');
    const match = /^HTTP\\/1\\.1 (\\d{3})/.exec(response);
    if (!match) return;
    console.log((authorized ? 'PROXY_STATUS:' : 'PROXY_NOAUTH_STATUS:') + match[1]);
    socket.destroy();
    if (!authorized) connect(true);
    else process.exit(match[1] === '403' ? 0 : 1);
  });
  socket.on('error', (error) => { console.log('PROXY_ERROR:' + error.code); process.exit(1); });
}
connect(false);
"
`
    const result = await runWrapped(sandbox.wrap(fs.realpathSync('/bin/bash'), ['-c', probe]))
    assert.equal(result.code, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`)
    assert.match(result.stdout, /HOST_LOOPBACK_BLOCKED:|HOST_LOOPBACK_TIMEOUT/)
    assert.match(result.stdout, /METADATA_BLOCKED:|METADATA_TIMEOUT/)
    assert.ok(!result.stdout.includes('HOST_LOOPBACK_CONNECTED'))
    assert.ok(!result.stdout.includes('METADATA_CONNECTED'))
    assert.match(result.stdout, /PROXY_NOAUTH_STATUS:407/)
    assert.match(result.stdout, /PROXY_STATUS:403/)
    assert.equal(hostConnections, 0, 'the host loopback listener received no sandbox connection')
    assert.ok(
      events.some(
        (entry) =>
          entry.event === 'network_proxy_denied' &&
          entry.fields.provider === 'codex' &&
          entry.fields.host === 'example.com' &&
          entry.fields.reason === 'proxy_auth_required',
      ),
    )
    assert.ok(
      events.some(
        (entry) =>
          entry.event === 'network_proxy_denied' &&
          entry.fields.provider === 'codex' &&
          entry.fields.host === 'example.com' &&
          entry.fields.reason === 'host_not_allowed',
      ),
    )
  } finally {
    await sandbox.cleanup()
    await new Promise<void>((resolve) => hostServer.close(() => resolve()))
  }
  assert.equal(fs.existsSync(sandbox.rootDir), false)
})

test('real bwrap sandbox serves run tools over MCP while direct network access stays blocked', { skip }, async () => {
  assert.ok(realBwrap)
  let hostConnections = 0
  const hostServer = net.createServer((socket) => {
    hostConnections += 1
    socket.end('HOST_LOOPBACK_SECRET')
  })
  await new Promise<void>((resolve) => hostServer.listen(0, '127.0.0.1', resolve))
  const hostPort = (hostServer.address() as net.AddressInfo).port
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const sandbox = await createProviderSandbox({
    provider: 'codex',
    executable: fs.realpathSync('/bin/bash'),
    sandboxBin: realBwrap,
    allowedHosts: CODEX_ALLOWED_HOSTS,
    configEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
    credentialName: 'auth.json',
    tools: {
      list: [
        {
          name: 'lookup',
          description: 'Look up a value',
          input_schema: {
            type: 'object',
            properties: { key: { type: 'string' } },
            required: ['key'],
          },
        },
      ],
      call: async (name, args) => {
        toolCalls.push({ name, args })
        return { content: [{ type: 'text', text: `value:${String(args.key)}` }] }
      },
    },
  })
  try {
    assert.ok(sandbox.toolServer)
    const input =
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0' },
          },
        },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'lookup', arguments: { key: 'alpha' } } },
      ]
        .map((message) => JSON.stringify(message))
        .join('\n') + '\n'
    const reply = await runStdio(
      sandbox.wrap(sandbox.toolServer.command, sandbox.toolServer.args),
      input,
    )
    assert.equal(reply.code, 0, `stdout:\n${reply.stdout}\nstderr:\n${reply.stderr}`)
    const messages = reply.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, any>)
    const init = messages.find((message) => message.id === 1)
    assert.equal(init?.result.protocolVersion, '2025-06-18')
    assert.deepEqual(init?.result.capabilities, { tools: {} })
    const list = messages.find((message) => message.id === 2)
    assert.deepEqual(
      list?.result.tools.map((tool: { name: string }) => tool.name),
      ['lookup'],
    )
    const call = messages.find((message) => message.id === 3)
    assert.deepEqual(call?.result, {
      content: [{ type: 'text', text: 'value:alpha' }],
      isError: false,
    })
    assert.deepEqual(toolCalls, [{ name: 'lookup', args: { key: 'alpha' } }])

    const probe = `
node=/opt/skiplec-proxy/node
"$node" -e "
const net = require('node:net');
const socket = net.connect(${hostPort}, '127.0.0.1');
socket.setTimeout(1500, () => { console.log('HOST_OTHER_PORT_TIMEOUT'); socket.destroy(); process.exit(0); });
socket.on('connect', () => { console.log('HOST_OTHER_PORT_CONNECTED'); socket.destroy(); process.exit(1); });
socket.on('error', (error) => { console.log('HOST_OTHER_PORT_BLOCKED:' + error.code); process.exit(0); });
"
"$node" -e "
const net = require('node:net');
const socket = net.connect(443, '1.1.1.1');
socket.setTimeout(1500, () => { console.log('EXTERNAL_TIMEOUT'); socket.destroy(); process.exit(0); });
socket.on('connect', () => { console.log('EXTERNAL_CONNECTED'); socket.destroy(); process.exit(1); });
socket.on('error', (error) => { console.log('EXTERNAL_BLOCKED:' + error.code); process.exit(0); });
"
`
    const network = await runWrapped(sandbox.wrap(fs.realpathSync('/bin/bash'), ['-c', probe]))
    assert.equal(network.code, 0, `stdout:\n${network.stdout}\nstderr:\n${network.stderr}`)
    assert.match(network.stdout, /HOST_OTHER_PORT_BLOCKED:|HOST_OTHER_PORT_TIMEOUT/)
    assert.match(network.stdout, /EXTERNAL_BLOCKED:|EXTERNAL_TIMEOUT/)
    assert.ok(!network.stdout.includes('HOST_OTHER_PORT_CONNECTED'))
    assert.ok(!network.stdout.includes('EXTERNAL_CONNECTED'))
    assert.equal(hostConnections, 0, 'the host loopback listener received no sandbox connection')
  } finally {
    await sandbox.cleanup()
    await new Promise<void>((resolve) => hostServer.close(() => resolve()))
  }
  assert.equal(fs.existsSync(sandbox.rootDir), false)
})

test('real bwrap sandbox restores and saves a session while staging the current login file', { skip }, async () => {
  assert.ok(realBwrap)
  const work = tempDir('session-sandbox')
  const stateDir = path.join(work, 'state')
  fs.mkdirSync(stateDir, { mode: 0o700 })
  const credentialSource = (content: string): CredentialSource => ({
    kind: 'file',
    lockPath: path.join(work, 'credential.lock'),
    read: async () => Buffer.from(content),
    write: async () => undefined,
  })
  const options = {
    provider: 'codex' as const,
    executable: fs.realpathSync('/bin/bash'),
    sandboxBin: realBwrap,
    allowedHosts: CODEX_ALLOWED_HOSTS,
    configEnv: ({ configDir }: { configDir: string }) => ({ CODEX_HOME: configDir }),
    credentialName: 'auth.json',
    stateDir,
  }
  const first = await createProviderSandbox({
    ...options,
    credentialSource: credentialSource('login-from-first-run'),
    session: { id: 'conversation-1' },
  })
  try {
    const write = await runWrapped(
      first.wrap(fs.realpathSync('/bin/bash'), [
        '-c',
        'printf first-home > "$HOME/home-note.txt" && printf first-provider > "$CODEX_HOME/provider-note.txt"',
      ]),
    )
    assert.equal(write.code, 0, `stdout:\n${write.stdout}\nstderr:\n${write.stderr}`)
    assert.equal(await first.saveSession('harness-1'), true)
  } finally {
    await first.cleanup()
  }
  assert.equal(fs.existsSync(first.rootDir), false)

  const second = await createProviderSandbox({
    ...options,
    credentialSource: credentialSource('login-from-host-now'),
    session: { id: 'conversation-2', resume: 'conversation-1' },
  })
  try {
    assert.equal(second.resumedSessionId, 'harness-1')
    assert.equal(fs.readFileSync(path.join(second.rootDir, 'home', 'home-note.txt'), 'utf8'), 'first-home')
    assert.equal(
      fs.readFileSync(path.join(second.rootDir, 'provider', 'provider-note.txt'), 'utf8'),
      'first-provider',
    )
    assert.equal(
      fs.readFileSync(path.join(second.rootDir, 'provider', 'auth.json'), 'utf8'),
      'login-from-host-now',
    )
    const listed = fs.readdirSync(path.join(stateDir, 'sessions'))
    assert.deepEqual(listed, ['conversation-1'])
  } finally {
    await second.cleanup()
    fs.rmSync(work, { recursive: true, force: true })
  }
})

test('createProviderSandbox rejects a missing session snapshot and removes its run directory', { skip }, async () => {
  assert.ok(realBwrap)
  const work = tempDir('missing-session')
  const stateDir = path.join(work, 'state')
  const runTmp = path.join(work, 'run-tmp')
  fs.mkdirSync(stateDir, { mode: 0o700 })
  fs.mkdirSync(runTmp, { mode: 0o700 })
  const previousTmpDir = process.env.TMPDIR
  process.env.TMPDIR = runTmp
  try {
    await assert.rejects(
      createProviderSandbox({
        provider: 'codex',
        executable: fs.realpathSync('/bin/bash'),
        sandboxBin: realBwrap,
        allowedHosts: CODEX_ALLOWED_HOSTS,
        configEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
        credentialName: 'auth.json',
        stateDir,
        session: { id: 'conversation-1', resume: 'missing-snapshot' },
      }),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError)
        assert.equal(error.code, 'session_not_found')
        return true
      },
    )
    assert.deepEqual(fs.readdirSync(runTmp), [])
  } finally {
    if (previousTmpDir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmpDir
    fs.rmSync(work, { recursive: true, force: true })
  }
})
