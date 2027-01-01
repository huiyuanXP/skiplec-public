import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { MACOS_SANDBOX_PATH, macosSandboxProfile } from '../src/policy.js'
import { ClaudeProvider } from '../src/providers/claude.js'
import type { ProviderConfig, ProviderRunInput } from '../src/providers/types.js'

const tempDirs: string[] = []
const originalHome = process.env.HOME

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-ac-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function fakeSandboxExecScript(logFile: string): string {
  return `#!${process.execPath}
import { spawn } from 'node:child_process'
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args }) + '\\n')
if (args[0] !== '-p' || !args[2]) process.exit(2)
const child = spawn(args[2], args.slice(3), { stdio: 'inherit', env: process.env })
child.on('error', () => process.exit(1))
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
`
}

function fakeSecurityScript(stateFile: string, logFile: string): string {
  return String.raw`#!${process.execPath}
import fs from 'node:fs'
const args = process.argv.slice(2)
const stdin = args[0] === '-i' ? fs.readFileSync(0, 'utf8') : ''
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + '\n')
if (args[0] === 'find-generic-password') {
  try {
    process.stdout.write(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8') + '\n')
  } catch {
    process.exit(44)
  }
} else if (args[0] === '-i') {
  const line = stdin.trim().split(/\r?\n/)[0] ?? ''
  const tokens = []
  const pattern = /"((?:\\.|[^"\\])*)"|(\S+)/g
  let match
  while ((match = pattern.exec(line)) !== null) {
    tokens.push(match[1] !== undefined ? JSON.parse('"' + match[1] + '"') : match[2])
  }
  if (tokens[0] !== 'add-generic-password') process.exit(2)
  const passwordIndex = tokens.indexOf('-w')
  if (passwordIndex < 0 || passwordIndex + 1 >= tokens.length) process.exit(2)
  fs.writeFileSync(${JSON.stringify(stateFile)}, tokens[passwordIndex + 1], { mode: 0o600 })
} else {
  process.exit(2)
}
`
}

function fakeClaudeScript(scenario: string, logFile: string): string {
  return `#!${process.execPath}
import fs from 'node:fs'
const scenario = ${JSON.stringify(scenario)}
const configDir = process.env.CLAUDE_CONFIG_DIR ?? null
const credentialFile = configDir ? configDir + '/.credentials.json' : null
let credentialBefore = null
try { credentialBefore = credentialFile ? fs.readFileSync(credentialFile, 'utf8') : null } catch {}
fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify({
  scenario,
  cwd: process.cwd(),
  env: {
    home: process.env.HOME ?? null,
    configDir,
    tmpdir: process.env.TMPDIR ?? null,
    path: process.env.PATH ?? null,
    httpsProxy: process.env.HTTPS_PROXY ?? null,
  },
  credentialBefore,
}))
if (scenario === 'refresh') {
  fs.writeFileSync(credentialFile, '{"claudeAiOauth":{"accessToken":"keychain-refreshed"}}', { mode: 0o600 })
}
const emit = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
emit({
  type: 'system',
  subtype: 'init',
  session_id: 'fake-session',
  tools: ['StructuredOutput'],
  mcp_servers: [],
  model: 'fake-model',
  permissionMode: 'default',
  claude_code_version: '2.1.351-fake',
  agents: ['claude'],
  plugins: [],
  slash_commands: ['help'],
  apiKeySource: 'none',
  cwd: process.cwd(),
})
emit({
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms: 1,
  duration_api_ms: 1,
  num_turns: 1,
  result: '{"answer":"mac-fake"}',
  structured_output: { answer: 'mac-fake' },
  session_id: 'fake-session',
  total_cost_usd: 0,
  usage: { input_tokens: 1, output_tokens: 1 },
})
setTimeout(() => process.exit(0), 50)
`
}

function setup(scenario: string): {
  provider: ClaudeProvider
  dir: string
  logFile: string
  guardLog: string
  securityLog: string
  securityState: string
  stateDir: string
  hostHome: string
} {
  const dir = tempDir('mac')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { mode: 0o700 })
  const hostHome = path.join(dir, 'host-home')
  fs.mkdirSync(hostHome, { mode: 0o700 })
  process.env.HOME = hostHome
  const claudeBin = path.join(dir, 'fake-claude')
  const logFile = path.join(dir, 'invocation.json')
  fs.writeFileSync(claudeBin, fakeClaudeScript(scenario, logFile), { mode: 0o755 })
  const guardLog = path.join(dir, 'sandbox-exec.jsonl')
  const sandboxBin = path.join(dir, 'sandbox-exec')
  fs.writeFileSync(sandboxBin, fakeSandboxExecScript(guardLog), { mode: 0o755 })
  const securityLog = path.join(dir, 'security.jsonl')
  const securityState = path.join(dir, 'keychain-state.json')
  fs.writeFileSync(securityState, '{"claudeAiOauth":{"accessToken":"keychain-initial"}}', { mode: 0o600 })
  const securityBin = path.join(dir, 'security')
  fs.writeFileSync(securityBin, fakeSecurityScript(securityState, securityLog), { mode: 0o755 })
  const config: ProviderConfig = {
    claudeBin,
    codexBin: path.join(dir, 'missing-codex'),
    stateDir,
    sandboxBin,
    securityBin,
    platform: 'darwin',
  }
  return {
    provider: new ClaudeProvider(config),
    dir,
    logFile,
    guardLog,
    securityLog,
    securityState,
    stateDir,
    hostHome,
  }
}

function runInput(overrides: Partial<ProviderRunInput> = {}): ProviderRunInput {
  return {
    runId: 'mac-run',
    model: 'fake-model',
    prompt: 'hello mac',
    signal: new AbortController().signal,
    registerChild: () => undefined,
    unregisterChild: () => undefined,
    log: () => undefined,
    ...overrides,
  }
}

function readLines(file: string): Array<Record<string, any>> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

test('macOS Claude describes as available without a credential file because sign-in lives in Keychain', () => {
  const { provider, hostHome } = setup('success')
  assert.equal(fs.existsSync(path.join(hostHome, '.claude', '.credentials.json')), false)
  const descriptor = provider.describe()
  assert.equal(descriptor.id, 'claude')
  assert.equal(descriptor.status.available, true)
  assert.equal(descriptor.status.code, '')
  assert.equal(descriptor.status.reason, '')
  assert.deepEqual(descriptor.capabilities, {
    images: true,
    structured_output: 'native',
    streaming: true,
    sessions: true,
  })
})

test('macOS Claude reads the login Keychain host-side and mounts a writable run copy for the sandbox', async () => {
  const { provider, logFile, guardLog, securityLog, securityState, hostHome } = setup('success')
  const logs: Array<{ event: string; fields: any }> = []
  const result = await provider.run(
    runInput({
      outputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false },
      log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
    }),
  )
  assert.deepEqual(result.structured_output, { answer: 'mac-fake' })
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.equal(invocation.credentialBefore, '{"claudeAiOauth":{"accessToken":"keychain-initial"}}')
  assert.equal(invocation.env.path, MACOS_SANDBOX_PATH)
  assert.equal(invocation.env.home.includes('skiplec-run-'), true)
  assert.equal(invocation.env.configDir.endsWith(path.sep + 'provider'), true)
  assert.match(invocation.env.httpsProxy, /^http:\/\/skiplec:[0-9a-f]{48}@127\.0\.0\.1:\d+$/)
  assert.equal(fs.existsSync(path.join(hostHome, '.claude', '.credentials.json')), false)
  assert.equal(fs.existsSync(invocation.env.configDir), false, 'the run copy is removed with the run directory')
  assert.equal(fs.readFileSync(securityState, 'utf8'), '{"claudeAiOauth":{"accessToken":"keychain-initial"}}')
  assert.ok(!logs.some((entry) => entry.event === 'credential_refreshed'))

  const guard = readLines(guardLog)
  assert.equal(guard.length, 2, 'probe plus provider run')
  const profile: string = guard[1].args[1]
  const proxyPort = new URL(invocation.env.httpsProxy).port
  assert.deepEqual(profile.match(/\(allow network-outbound[^\n]*\)/g), [
    `(allow network-outbound (remote ip "127.0.0.1:${proxyPort}"))`,
    `(allow network-outbound (remote ip "localhost:${proxyPort}"))`,
  ])
  assert.ok(!profile.includes('(allow network*)'))
  assert.ok(!profile.includes('com.apple.SecurityServer'))
  assert.ok(!profile.includes('Keychain'))
  assert.ok(profile.includes(`(subpath ${JSON.stringify(invocation.env.configDir)})`))
  assert.ok(!profile.includes(hostHome))
  const proxyToken = new URL(invocation.env.httpsProxy).password
  assert.match(proxyToken, /^[0-9a-f]{48}$/)
  assert.ok(!profile.includes(proxyToken), 'the proxy credential stays in the environment, not the profile')
  const securityCalls = readLines(securityLog)
  assert.deepEqual(securityCalls[0], { args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], stdin: '' })
  assert.equal(securityCalls.length, 1)
})

test('macOS sandbox profile only allows the tool server port when toolPort is set', () => {
  const base = {
    runRoot: '/tmp/run',
    homeDir: '/tmp/run/home',
    workspaceDir: '/tmp/run/workspace',
    inputDir: '/tmp/run/input',
    providerDir: '/tmp/run/provider',
    proxyPort: 45678,
    tmpDir: '/tmp/run/tmp',
    roPaths: ['/usr/bin'],
  }
  const withoutTools = macosSandboxProfile(base)
  assert.deepEqual(withoutTools.match(/\(allow network-outbound[^\n]*\)/g), [
    '(allow network-outbound (remote ip "127.0.0.1:45678"))',
    '(allow network-outbound (remote ip "localhost:45678"))',
  ])
  assert.ok(!withoutTools.includes('45679'))
  const withTools = macosSandboxProfile({ ...base, toolPort: 45679 })
  assert.deepEqual(withTools.match(/\(allow network-outbound[^\n]*\)/g), [
    '(allow network-outbound (remote ip "127.0.0.1:45678"))',
    '(allow network-outbound (remote ip "localhost:45678"))',
    '(allow network-outbound (remote ip "127.0.0.1:45679"))',
    '(allow network-outbound (remote ip "localhost:45679"))',
  ])
  assert.equal(
    withTools,
    `${withoutTools}\n(allow network-outbound (remote ip "127.0.0.1:45679"))\n(allow network-outbound (remote ip "localhost:45679"))`,
  )
  assert.ok(!withTools.includes('(allow network*)'))
})

test('macOS Claude writes a refreshed Keychain token back from the run copy', async () => {
  const { provider, securityState } = setup('refresh')
  const logs: Array<{ event: string; fields: any }> = []
  await provider.run(runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }))
  assert.equal(fs.readFileSync(securityState, 'utf8'), '{"claudeAiOauth":{"accessToken":"keychain-refreshed"}}')
  assert.ok(logs.some((entry) => entry.event === 'credential_refreshed' && entry.fields.provider === 'claude' && entry.fields.source === 'keychain'))
})
