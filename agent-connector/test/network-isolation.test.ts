import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createProviderSandbox, resolveSandboxBinary, type SandboxedCommand } from '../src/policy.js'
import { CODEX_ALLOWED_HOSTS } from '../src/providers/codex.js'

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
