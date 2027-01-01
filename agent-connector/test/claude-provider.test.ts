import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { pendingCredentialPath } from '../src/credential-sync.js'
import { DaemonError } from '../src/protocol.js'
import { isPidAlive } from '../src/process-tree.js'
import { ClaudeProvider } from '../src/providers/claude.js'
import type { ProviderConfig, ProviderRunInput } from '../src/providers/types.js'
import { assertSandboxArgs, readBwrapEvents, writeFakeBwrap } from './fake-bwrap.js'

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  throw new Error('condition was not met in time')
}

function fakeClaudeScript(scenario: string, logFile: string, pidFile: string): string {
  return `#!${process.execPath}
import fs from 'node:fs'
import readline from 'node:readline'

const scenario = ${JSON.stringify(scenario)}
const logFile = ${JSON.stringify(logFile)}
const pidFile = ${JSON.stringify(pidFile)}
const credentialFile = process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR + '/.credentials.json' : null
let credentialBefore = null
try { credentialBefore = credentialFile ? fs.readFileSync(credentialFile, 'utf8') : null } catch {}
const markerPath = process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CONFIG_DIR + '/projects/workspace/fake-session.jsonl' : null
let markerBefore = null
try { markerBefore = markerPath ? fs.readFileSync(markerPath, 'utf8') : null } catch {}
const permissionResponses = []
const invocation = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  inputFiles: (() => {
    try { return fs.readdirSync(process.cwd() + '/../input').sort() } catch { return [] }
  })(),
  env: {
    claudecode: process.env.CLAUDECODE ?? null,
    claudeEntrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
    anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
    keepMe: process.env.KEEP_ME ?? null,
    clientApp: process.env.CLAUDE_AGENT_SDK_CLIENT_APP ?? null,
    home: process.env.HOME ?? null,
    configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
    configDirOriginal: process.env.FAKE_SANDBOX_CONFIG_DIR ?? null,
    tmpdir: process.env.TMPDIR ?? null,
    path: process.env.PATH ?? null,
    httpsProxy: process.env.HTTPS_PROXY ?? null,
    nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY ?? null,
  },
  credentialBefore,
  markerBefore,
  permissionResponses,
}
const stdinMessages = []
let resolveUserMessage = () => {}
const firstUserMessage = new Promise((resolve) => { resolveUserMessage = resolve })
const controlWaiters = new Map()
const writeInvocation = () => fs.writeFileSync(logFile, JSON.stringify({ ...invocation, stdinMessages, permissionResponses }))
writeInvocation()
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  try {
    const message = JSON.parse(line)
    stdinMessages.push(message)
    if (message.type === 'user') {
      writeInvocation()
      resolveUserMessage()
    } else if (message.type === 'control_response') {
      const waiter = controlWaiters.get(message.response && message.response.request_id)
      if (waiter) {
        controlWaiters.delete(message.response.request_id)
        waiter(message.response)
      }
    }
  } catch {}
})
const waitForPrompt = () =>
  Promise.race([firstUserMessage, new Promise((resolve) => setTimeout(resolve, 1000))])
const emit = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const requestPermission = (requestId, toolName, input) =>
  new Promise((resolve) => {
    controlWaiters.set(requestId, resolve)
    emit({
      type: 'control_request',
      request_id: requestId,
      request: { subtype: 'can_use_tool', tool_name: toolName, input },
    })
  })
const isResume = process.argv.slice(2).some((arg) => arg === '--resume' || arg.startsWith('--resume='))
const emitSessionSuccess = () => {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: '{"answer":"session"}',
    structured_output: { answer: 'session' },
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  })
  setTimeout(() => process.exit(0), 50)
}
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
void (async () => {
if (scenario === 'write_limit') {
  fs.writeFileSync(pidFile, String(process.pid))
  fs.writeFileSync(process.cwd() + '/large.bin', Buffer.alloc(4096, 0x61))
  setInterval(() => {}, 1000)
} else if (scenario === 'write_provider_limit') {
  fs.writeFileSync(pidFile, String(process.pid))
  fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/provider-large.bin', Buffer.alloc(8192, 0x61))
  setInterval(() => {}, 1000)
} else if (scenario === 'hang') {
  fs.writeFileSync(pidFile, String(process.pid))
  setInterval(() => {}, 1000)
} else if (scenario === 'refresh') {
  fs.writeFileSync(credentialFile, '{"claudeAiOauth":{"accessToken":"refreshed-token"}}', { mode: 0o600 })
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: '{"answer":"refreshed"}',
    structured_output: { answer: 'refreshed' },
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'concurrent') {
  fs.writeFileSync(credentialFile, '{"claudeAiOauth":{"accessToken":"sandbox-refresh"}}', { mode: 0o600 })
  fs.writeFileSync(pidFile + '.ready', '1')
  const timer = setInterval(() => {
    if (fs.existsSync(pidFile + '.release')) {
      clearInterval(timer)
      emit({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 1,
        duration_api_ms: 1,
        num_turns: 1,
        result: '{"answer":"concurrent"}',
        structured_output: { answer: 'concurrent' },
        session_id: 'fake-session',
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
      })
      setTimeout(() => process.exit(0), 50)
    }
  }, 10)
} else if (scenario === 'unchanged') {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: '{"answer":"unchanged"}',
    structured_output: { answer: 'unchanged' },
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'rate') {
  emit({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    api_error_status: 429,
    errors: ['API Error: 429 rate limit exceeded'],
    result: '',
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'auth') {
  emit({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    api_error_status: 401,
    errors: ['API Error: 401 Unauthorized'],
    result: '',
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'quota') {
  emit({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    api_error_status: 429,
    errors: ['API Error: 429 usage limit exceeded'],
    result: '',
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'no_usage') {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: '{"answer":"no-usage"}',
    structured_output: { answer: 'no-usage' },
    session_id: 'fake-session',
    total_cost_usd: 0,
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'max_turns') {
  emit({
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    errors: [],
    result: '',
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    stop_reason: null,
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'structured_retries') {
  emit({
    type: 'result',
    subtype: 'error_max_structured_output_retries',
    is_error: true,
    errors: ['Failed to provide valid structured output after 5 attempts'],
    result: '',
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 6,
    stop_reason: 'tool_use',
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'capture') {
  await waitForPrompt()
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: '{"answer":"capture"}',
    structured_output: { answer: 'capture' },
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'session') {
  await waitForPrompt()
  if (markerPath) {
    fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR + '/projects/workspace', { recursive: true })
    fs.writeFileSync(markerPath, JSON.stringify({ turn: 'one' }) + '\\n', { mode: 0o600 })
  }
  emitSessionSuccess()
} else if (scenario === 'resume_throw') {
  if (isResume) {
    process.stderr.write('No conversation found with session ID: fake-session\\n')
    setTimeout(() => process.exit(1), 50)
  } else {
    emitSessionSuccess()
  }
} else if (scenario === 'resume_result') {
  if (isResume) {
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['No conversation found with session ID: fake-session'],
      result: '',
      duration_ms: 1,
      duration_api_ms: 1,
      num_turns: 1,
      session_id: 'fake-session',
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
    })
    setTimeout(() => process.exit(0), 50)
  } else {
    emitSessionSuccess()
  }
} else if (scenario === 'permission') {
  await waitForPrompt()
  const denied = await requestPermission('perm-bash', 'Bash', { command: 'ls' })
  const allowed = await requestPermission('perm-tool', 'mcp__skiplec__note_read', { id: 'n1' })
  permissionResponses.push({ tool: 'Bash', response: denied }, { tool: 'mcp__skiplec__note_read', response: allowed })
  writeInvocation()
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: '{"answer":"permission"}',
    structured_output: { answer: 'permission' },
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 1 },
  })
  setTimeout(() => process.exit(0), 50)
} else if (scenario === 'stream') {
  await waitForPrompt()
  emit({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
    parent_tool_use_id: null,
    uuid: 'stream-1',
    session_id: 'fake-session',
  })
  emit({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
    parent_tool_use_id: null,
    uuid: 'stream-2',
    session_id: 'fake-session',
  })
  emit({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'secret thought' } },
    parent_tool_use_id: null,
    uuid: 'stream-3',
    session_id: 'fake-session',
  })
  emit({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"secret":true}' } },
    parent_tool_use_id: null,
    uuid: 'stream-4',
    session_id: 'fake-session',
  })
  emit({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'subagent text' } },
    parent_tool_use_id: 'toolu_1',
    uuid: 'stream-5',
    session_id: 'fake-session',
  })
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: 'Hello',
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: { input_tokens: 1, output_tokens: 2 },
  })
  setTimeout(() => process.exit(0), 50)
} else {
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 2,
    result: '{"answer":"fake-claude"}',
    structured_output: { answer: 'fake-claude' },
    session_id: 'fake-session',
    total_cost_usd: 0,
    usage: {
      input_tokens: 5,
      output_tokens: 7,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 1,
    },
  })
  setTimeout(() => process.exit(0), 50)
}
})()
`
}

function setup(scenario: string): {
  provider: ClaudeProvider
  config: ProviderConfig
  dir: string
  stateDir: string
  hostCredential: string
  logFile: string
  bwrapLog: string
  pidFile: string
} {
  const dir = tempDir('claude')
  const claudeBin = path.join(dir, 'fake-claude')
  const logFile = path.join(dir, 'invocation.json')
  const pidFile = path.join(dir, 'pid')
  fs.writeFileSync(claudeBin, fakeClaudeScript(scenario, logFile, pidFile), { mode: 0o755 })
  const hostHome = path.join(dir, 'host-home')
  fs.mkdirSync(path.join(hostHome, '.claude'), { recursive: true, mode: 0o700 })
  const hostCredential = path.join(hostHome, '.claude', '.credentials.json')
  fs.writeFileSync(hostCredential, '{"claudeAiOauth":{"accessToken":"initial-token"}}', { mode: 0o600 })
  process.env.HOME = hostHome
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const { bwrapBin, logFile: bwrapLog } = writeFakeBwrap(dir)
  const config: ProviderConfig = {
    claudeBin,
    codexBin: path.join(dir, 'missing-codex'),
    stateDir,
    sandboxBin: bwrapBin,
  }
  return { provider: new ClaudeProvider(config), config, dir, stateDir, hostCredential, logFile, bwrapLog, pidFile }
}

function runInput(overrides: Partial<ProviderRunInput> = {}): ProviderRunInput {
  return {
    runId: 'claude-run',
    model: 'fake-model',
    prompt: 'hello claude',
    signal: new AbortController().signal,
    registerChild: () => undefined,
    unregisterChild: () => undefined,
    log: () => undefined,
    ...overrides,
  }
}

test('claude: success forwards isolation flags, structured output, usage and metadata', async () => {
  const { provider, logFile, bwrapLog } = setup('success')
  const original = {
    CLAUDECODE: process.env.CLAUDECODE,
    CLAUDE_CODE_ENTRYPOINT: process.env.CLAUDE_CODE_ENTRYPOINT,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    KEEP_ME: process.env.KEEP_ME,
  }
  process.env.CLAUDECODE = 'nested-session'
  process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk'
  process.env.ANTHROPIC_BASE_URL = 'http://keep-user-config'
  process.env.KEEP_ME = 'yes'
  const logs: Array<{ event: string; fields: any }> = []
  const registered: number[] = []
  const unregistered: number[] = []
  try {
    const schema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    }
    const result = await provider.run(
      runInput({
        outputSchema: schema,
        systemPrompt: 'append this system text',
        effort: 'low',
        registerChild: (pid) => registered.push(pid),
        unregisterChild: (pid) => unregistered.push(pid),
        log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
      }),
    )
    assert.equal(result.text, '{"answer":"fake-claude"}')
    assert.equal(result.harness_session_id, undefined)
    assert.deepEqual(result.structured_output, { answer: 'fake-claude' })
    assert.deepEqual(result.usage, {
      input_tokens: 5,
      output_tokens: 7,
      cache_read_tokens: 2,
      cache_write_tokens: 1,
      total_tokens: 15,
    })
    assert.equal(result.provider_meta?.permission_mode, 'default')
    assert.deepEqual(result.provider_meta?.tools, ['StructuredOutput'])
    assert.deepEqual(result.provider_meta?.mcp_servers, [])
    assert.deepEqual(result.provider_meta?.hooks, [])
    assert.equal(result.provider_meta?.claude_code_version, '2.1.351-fake')
    assert.equal(result.provider_meta?.num_turns, 2)
    assert.equal(result.provider_meta?.subtype, 'success')

    const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
    const argv: string[] = invocation.argv
    assert.ok(argv.includes('--setting-sources='), argv.join(' '))
    assert.ok(argv.includes('--tools='), argv.join(' '))
    assert.ok(argv.includes('--strict-mcp-config'))
    assert.ok(argv.includes('--permission-mode=default'))
    assert.ok(argv.includes('--no-session-persistence'))
    assert.ok(argv.includes('--model=fake-model'))
    assert.ok(argv.includes('--max-turns=5'), 'a schema run needs the five StructuredOutput attempts')
    assert.ok(argv.includes('--effort=low'))
    assert.ok(!argv.includes('--include-partial-messages'), 'partial messages stay off without onText')
    const disallowed = argv.find((entry) => entry.startsWith('--disallowedTools=')) ?? ''
    for (const tool of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'Skill', 'mcp__*']) {
      assert.ok(disallowed.includes(tool), `${tool} should be disallowed`)
    }
    assert.ok(argv.some((entry) => entry.startsWith('--json-schema=') && entry.includes('"answer"')))
    assert.ok(invocation.cwd.startsWith(path.join(os.tmpdir(), 'skiplec-run-')), invocation.cwd)
    assert.equal(invocation.cwd, path.join(path.dirname(invocation.cwd), 'workspace'))
    assert.equal(invocation.env.claudecode, null)
    assert.notEqual(invocation.env.claudeEntrypoint, 'sdk')
    assert.equal(invocation.env.anthropicBaseUrl, null)
    assert.equal(invocation.env.keepMe, null)
    assert.equal(invocation.env.clientApp, 'skiplec-daemon/0.1.0')
    assert.equal(invocation.env.home, '/home/skiplec')
    assert.equal(invocation.env.configDirOriginal, '/run/skiplec/claude')
    assert.equal(invocation.env.tmpdir, '/tmp')
    assert.equal(invocation.env.path, '/usr/local/bin:/usr/bin:/bin')
    assert.match(invocation.env.httpsProxy, /^http:\/\/skiplec:[0-9a-f]{48}@127\.0\.0\.1:\d+$/)
    assert.equal(invocation.env.nodeUseEnvProxy, '1')
    assert.equal(invocation.credentialBefore, '{"claudeAiOauth":{"accessToken":"initial-token"}}')
    const bwrap = readBwrapEvents(bwrapLog)
    assert.equal(bwrap.length, 2, 'probe plus provider launch')
    assertSandboxArgs(bwrap[1].argv)
    const bwrapText = bwrap[1].argv.join(' ')
    const claudeConfigDir = path.join(os.homedir(), '.claude')
    const credentialSource = path.join(claudeConfigDir, '.credentials.json')
    assert.ok(!bwrapText.includes(claudeConfigDir), 'host Claude config directory is not mounted')
    assert.ok(!bwrapText.includes(credentialSource), 'host credential file is not mounted directly')
    assert.match(bwrapText, /--bind \S+\/skiplec-run-[^/]+\/provider \/run\/skiplec\/claude/)
    assert.ok(bwrapText.includes('--ro-bind ') && bwrapText.includes('/run/skiplec/proxy'))
    assert.ok(bwrapText.includes('--unshare-all') && bwrapText.includes('--unshare-net'))
    assert.ok(!bwrapText.includes('--share-net'))
    assert.equal(bwrap[1].env.HOME, '/home/skiplec')
    assert.equal(bwrap[1].env.ANTHROPIC_BASE_URL, null)
    assert.equal(registered.length, 1)
    assert.deepEqual(unregistered, registered)
    assert.ok(logs.some((entry) => entry.event === 'provider_init'))
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('claude: quota, rate limit, auth and max-turn error results map to explicit errors', async () => {
  const cases: Array<{ scenario: string; code: string; retryable: boolean; message?: RegExp }> = [
    {
      scenario: 'quota',
      code: 'provider_quota_exhausted',
      retryable: false,
      message: /Wait for the limit to reset or choose another model\.$/,
    },
    { scenario: 'rate', code: 'provider_rate_limited', retryable: true },
    {
      scenario: 'auth',
      code: 'provider_auth_error',
      retryable: false,
      message: /Sign in to Claude Code again on this computer, then retry\.$/,
    },
    {
      scenario: 'max_turns',
      code: 'provider_error',
      retryable: false,
      message: /maxTurns limit/,
    },
    {
      scenario: 'structured_retries',
      code: 'provider_error',
      retryable: false,
      message: /retry limit.*Failed to provide valid structured output after 5 attempts/s,
    },
  ]
  for (const entry of cases) {
    const { provider } = setup(entry.scenario)
    await assert.rejects(
      () => provider.run(runInput()),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, `${entry.scenario} should throw DaemonError`)
        assert.equal(error.code, entry.code, entry.scenario)
        assert.equal(error.retryable, entry.retryable, entry.scenario)
        if (entry.message) assert.match(error.message, entry.message, entry.scenario)
        return true
      },
    )
  }
})

test('claude: text-only prompts send one text block and keep the default max turns', async () => {
  const { provider, logFile } = setup('capture')
  const result = await provider.run(runInput({ prompt: 'hello claude' }))
  assert.equal(result.text, '{"answer":"capture"}')
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  const users = invocation.stdinMessages.filter((message: any) => message.type === 'user')
  assert.equal(users.length, 1)
  assert.equal(users[0].message.role, 'user')
  assert.deepEqual(users[0].message.content, [{ type: 'text', text: 'hello claude' }])
  assert.ok(invocation.argv.includes('--max-turns=1'))
  assert.ok(!invocation.argv.includes('--include-partial-messages'))
  assert.deepEqual(invocation.inputFiles, ['README.txt', 'prompt.txt'])
})

test('claude: images travel as base64 blocks before the text block without touching disk', async () => {
  const { provider, logFile } = setup('capture')
  const images = [
    { media_type: 'image/png' as const, data: 'aGVsbG8=' },
    { media_type: 'image/jpeg' as const, data: '/9j/4AAQ' },
  ]
  const result = await provider.run(runInput({ prompt: 'describe these', images }))
  assert.equal(result.text, '{"answer":"capture"}')
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  const users = invocation.stdinMessages.filter((message: any) => message.type === 'user')
  assert.equal(users.length, 1)
  assert.equal(users[0].message.role, 'user')
  assert.deepEqual(users[0].message.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQ' } },
    { type: 'text', text: 'describe these' },
  ])
  assert.deepEqual(invocation.inputFiles, ['README.txt', 'prompt.txt'])
  assert.ok(!invocation.argv.join(' ').includes('aGVsbG8='), 'image data stays out of process arguments')
})

test('claude: onText forwards main conversation text deltas and ignores thinking, tool input and subagents', async () => {
  const { provider, logFile } = setup('stream')
  const deltas: string[] = []
  const result = await provider.run(runInput({ prompt: 'hi', onText: (delta) => deltas.push(delta) }))
  assert.equal(result.text, 'Hello')
  assert.deepEqual(deltas, ['Hel', 'lo'])
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.ok(invocation.argv.includes('--include-partial-messages'))
})

const noteTool = {
  name: 'note_read',
  description: 'Read a note',
  input_schema: { type: 'object', properties: {} },
}

function walkFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkFiles(full))
    else files.push(full)
  }
  return files
}

test('claude: tools and session configure the Skiplec MCP server and save a credential-free snapshot', async () => {
  const { provider, stateDir, logFile } = setup('session')
  const result = await provider.run(
    runInput({
      tools: [noteTool],
      callTool: async () => ({ content: [{ type: 'text', text: 'note body' }] }),
      session: { id: 'sess-1' },
    }),
  )
  assert.equal(result.text, '{"answer":"session"}')
  assert.equal(result.harness_session_id, 'fake-session')

  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  const argv: string[] = invocation.argv
  assert.ok(!argv.includes('--no-session-persistence'), argv.join(' '))
  assert.ok(argv.includes('--allowedTools=mcp__skiplec__note_read'), argv.join(' '))
  const disallowed = argv.find((entry) => entry.startsWith('--disallowedTools=')) ?? ''
  for (const tool of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch']) {
    assert.ok(disallowed.includes(tool), `${tool} should stay disallowed`)
  }
  assert.ok(!disallowed.includes('mcp__*'), 'the Skiplec MCP server must not be blanket-disallowed')
  const mcpIndex = argv.indexOf('--mcp-config')
  assert.ok(mcpIndex >= 0, argv.join(' '))
  const mcpConfig = JSON.parse(argv[mcpIndex + 1])
  const server = mcpConfig.mcpServers.skiplec
  assert.equal(server.type, 'stdio')
  assert.equal(server.command, '/opt/skiplec-proxy/node')
  assert.equal(server.alwaysLoad, true)
  assert.ok(server.args.includes('/opt/skiplec-proxy/tools.mjs'))
  assert.ok(server.args.includes('/run/skiplec/proxy/tools.sock'))

  const snapshot = path.join(stateDir, 'sessions', 'sess-1')
  assert.ok(fs.existsSync(snapshot))
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, 'session.json'), 'utf8'))
  assert.equal(manifest.provider, 'claude')
  assert.equal(manifest.harness_session_id, 'fake-session')
  assert.ok(fs.existsSync(path.join(snapshot, 'provider', 'projects', 'workspace', 'fake-session.jsonl')))
  assert.ok(!walkFiles(snapshot).some((file) => path.basename(file) === '.credentials.json'))
})

test('claude: a resumed session passes --resume and keeps the previous CLAUDE_CONFIG_DIR files', async () => {
  const { provider, logFile } = setup('session')
  const first = await provider.run(runInput({ session: { id: 'sess-1' } }))
  assert.equal(first.harness_session_id, 'fake-session')
  const firstInvocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.equal(firstInvocation.markerBefore, null)

  const second = await provider.run(
    runInput({ prompt: 'continue', session: { id: 'sess-2', resume: 'sess-1' } }),
  )
  assert.equal(second.harness_session_id, 'fake-session')
  const secondInvocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.ok(secondInvocation.argv.includes('--resume=fake-session'), secondInvocation.argv.join(' '))
  assert.equal(secondInvocation.markerBefore, '{"turn":"one"}\n')
})

test('claude: resume failures map to session_not_found without a new snapshot', async () => {
  for (const scenario of ['resume_throw', 'resume_result']) {
    const { provider, stateDir } = setup(scenario)
    const first = await provider.run(runInput({ session: { id: 'sess-1' } }))
    assert.equal(first.harness_session_id, 'fake-session', scenario)
    await assert.rejects(
      () => provider.run(runInput({ prompt: 'again', session: { id: 'sess-2', resume: 'sess-1' } })),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, scenario)
        assert.equal(error.code, 'session_not_found', scenario)
        assert.equal(error.httpStatus, 404, scenario)
        assert.equal(error.message, 'The saved Claude Code session could not be loaded', scenario)
        return true
      },
    )
    assert.equal(fs.existsSync(path.join(stateDir, 'sessions', 'sess-2')), false, scenario)
    assert.equal(fs.existsSync(path.join(stateDir, 'sessions', 'sess-1')), true, scenario)
  }
})

test('claude: Skiplec tools are allowed while other tool permission requests are denied', async () => {
  const { provider, logFile } = setup('permission')
  const result = await provider.run(
    runInput({
      tools: [noteTool],
      callTool: async () => ({ content: [{ type: 'text', text: 'note body' }] }),
    }),
  )
  assert.equal(result.text, '{"answer":"permission"}')
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  const byTool = new Map<string, any>(
    invocation.permissionResponses.map((entry: any) => [entry.tool, entry.response]),
  )
  const denied = byTool.get('Bash')
  assert.ok(denied, 'the Bash permission request was answered')
  assert.equal(denied.subtype, 'success')
  assert.equal(denied.response.behavior, 'deny')
  assert.equal(denied.response.message, 'Skiplec daemon denies all tool permission requests.')
  const allowed = byTool.get('mcp__skiplec__note_read')
  assert.ok(allowed, 'the Skiplec tool permission request was answered')
  assert.equal(allowed.subtype, 'success')
  assert.equal(allowed.response.behavior, 'allow')
  assert.deepEqual(allowed.response.updatedInput, { id: 'n1' })
})

test('claude: a cancelled turn does not save a session snapshot', async () => {
  const { provider, stateDir, pidFile } = setup('hang')
  const controller = new AbortController()
  const run = provider.run(runInput({ signal: controller.signal, session: { id: 'sess-cancel' } }))
  run.catch(() => undefined)
  try {
    await waitFor(() => fs.existsSync(pidFile))
    controller.abort('timeout')
    await assert.rejects(
      () => run,
      (error: unknown) => error instanceof DaemonError && error.code === 'timeout',
    )
    assert.equal(fs.existsSync(path.join(stateDir, 'sessions', 'sess-cancel')), false)
  } finally {
    try {
      if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

test('claude: session max turns uses a user-facing message and saves no snapshot', async () => {
  const { provider, stateDir } = setup('max_turns')
  await assert.rejects(
    () => provider.run(runInput({ session: { id: 'sess-turns' } })),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'provider_error')
      assert.equal(
        error.message,
        'Claude Code used all of its tool turns before answering. Ask a narrower question, then retry.',
      )
      return true
    },
  )
  assert.equal(fs.existsSync(path.join(stateDir, 'sessions', 'sess-turns')), false)
})

test('claude: a failed session save omits harness_session_id but keeps the result', async () => {
  const { provider, stateDir } = setup('success')
  const result = await provider.run(runInput({ session: { id: 'bad session!' } }))
  assert.equal(result.text, '{"answer":"fake-claude"}')
  assert.equal(result.harness_session_id, undefined)
  assert.equal(fs.existsSync(path.join(stateDir, 'sessions', 'bad session!')), false)
})

test('claude: modes accept only default and plan', async () => {
  const { provider, logFile } = setup('success')
  const plan = await provider.run(runInput({ mode: 'plan' }))
  assert.equal(plan.text, '{"answer":"fake-claude"}')
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.ok(invocation.argv.includes('--permission-mode=plan'), invocation.argv.join(' '))
  await assert.rejects(
    () => provider.run(runInput({ mode: 'bypassPermissions' })),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'invalid_request')
      return true
    },
  )
})

test('claude: describe reports installation, sign-in, sandbox and probe statuses with native capabilities', async () => {
  const dir = tempDir('claude-status')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const { bwrapBin } = writeFakeBwrap(dir)
  const previousHome = process.env.HOME
  try {
    const notInstalled = new ClaudeProvider({
      claudeBin: path.join(dir, 'missing-claude'),
      codexBin: path.join(dir, 'codex'),
      stateDir,
      sandboxBin: bwrapBin,
    }).describe()
    assert.equal(notInstalled.id, 'claude')
    assert.equal(notInstalled.status.available, false)
    assert.equal(notInstalled.status.code, 'not_installed')
    assert.match(notInstalled.status.reason, /missing-claude/)
    assert.match(notInstalled.status.reason, /SKIPLEC_CLAUDE_BIN/)
    assert.deepEqual(notInstalled.capabilities, {
      images: true,
      structured_output: 'native',
      streaming: true,
      sessions: true,
    })

    const claudeBin = path.join(dir, 'fake-claude')
    fs.writeFileSync(
      claudeBin,
      fakeClaudeScript('success', path.join(dir, 'log'), path.join(dir, 'pid')),
      { mode: 0o755 },
    )
    const emptyHome = path.join(dir, 'empty-home')
    fs.mkdirSync(emptyHome, { recursive: true })
    process.env.HOME = emptyHome
    const notSignedIn = new ClaudeProvider({
      claudeBin,
      codexBin: path.join(dir, 'codex'),
      stateDir,
      sandboxBin: bwrapBin,
    }).describe()
    assert.equal(notSignedIn.status.available, false)
    assert.equal(notSignedIn.status.code, 'not_signed_in')
    assert.equal(
      notSignedIn.status.reason,
      'Claude Code is not signed in on this computer. Run `claude` in a terminal, sign in, then retry.',
    )

    const hostHome = path.join(dir, 'host-home')
    fs.mkdirSync(path.join(hostHome, '.claude'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(
      path.join(hostHome, '.claude', '.credentials.json'),
      '{"claudeAiOauth":{"accessToken":"x"}}',
      { mode: 0o600 },
    )
    process.env.HOME = hostHome
    const sandboxUnavailable = new ClaudeProvider({
      claudeBin,
      codexBin: path.join(dir, 'codex'),
      stateDir,
      sandboxBin: path.join(dir, 'missing-bwrap'),
    }).describe()
    assert.equal(sandboxUnavailable.status.available, false)
    assert.equal(sandboxUnavailable.status.code, 'sandbox_unavailable')
    assert.match(sandboxUnavailable.status.reason, /Sandbox executable/)

    const failingBwrap = path.join(dir, 'failing-bwrap')
    fs.writeFileSync(
      failingBwrap,
      `#!${process.execPath}\nprocess.stderr.write('probe refused')\nprocess.exit(1)\n`,
      { mode: 0o755 },
    )
    const probeFailed = new ClaudeProvider({
      claudeBin,
      codexBin: path.join(dir, 'codex'),
      stateDir,
      sandboxBin: failingBwrap,
    }).describe()
    assert.equal(probeFailed.status.available, false)
    assert.equal(probeFailed.status.code, 'probe_failed')
    assert.match(probeFailed.status.reason, /probe refused/)

    const available = new ClaudeProvider({
      claudeBin,
      codexBin: path.join(dir, 'codex'),
      stateDir,
      sandboxBin: bwrapBin,
    }).describe()
    assert.equal(available.status.available, true)
    assert.equal(available.status.code, '')
    assert.equal(available.status.reason, '')
    assert.deepEqual(available.capabilities, {
      images: true,
      structured_output: 'native',
      streaming: true,
      sessions: true,
    })
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})

test('claude: unreported token usage stays null', async () => {
  const { provider } = setup('no_usage')
  const result = await provider.run(runInput())
  assert.deepEqual(result.usage, {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    total_tokens: null,
  })
})

test('claude: abort kills the provider process tree and maps the abort reason', async () => {
  const { provider, pidFile } = setup('hang')
  const controller = new AbortController()
  const logs: Array<{ event: string; fields: any }> = []
  const registered: number[] = []
  const unregistered: number[] = []
  const run = provider.run(
    runInput({
      signal: controller.signal,
      registerChild: (pid) => registered.push(pid),
      unregisterChild: (pid) => unregistered.push(pid),
      log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
    }),
  )
  run.catch(() => undefined)
  try {
    await waitFor(() => fs.existsSync(pidFile))
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'))
    assert.equal(isPidAlive(childPid), true)
    assert.equal(registered.length, 1)
    controller.abort('timeout')
    await assert.rejects(
      () => run,
      (error: unknown) => error instanceof DaemonError && error.code === 'timeout' && error.httpStatus === 504,
    )
    await waitFor(() => !isPidAlive(childPid))
    await waitFor(() => unregistered.length === 1)
    assert.deepEqual(unregistered, registered)
  } finally {
    try {
      if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
})

test('claude: missing executable fails with provider_unavailable', async () => {
  const dir = tempDir('claude-missing')
  const provider = new ClaudeProvider({
    claudeBin: path.join(dir, 'missing-claude'),
    codexBin: path.join(dir, 'codex'),
    stateDir: dir,
  })
  await assert.rejects(
    () => provider.run(runInput()),
    (error: unknown) => error instanceof DaemonError && error.code === 'provider_unavailable' && error.httpStatus === 503,
  )
})

test('claude: unavailable sandbox refuses the provider without an unsandboxed fallback', async () => {
  const dir = tempDir('claude-sandbox-missing')
  const claudeBin = path.join(dir, 'fake-claude')
  fs.writeFileSync(claudeBin, fakeClaudeScript('success', path.join(dir, 'log'), path.join(dir, 'pid')), { mode: 0o755 })
  const provider = new ClaudeProvider({
    claudeBin,
    codexBin: path.join(dir, 'codex'),
    stateDir: dir,
    sandboxBin: path.join(dir, 'missing-bwrap'),
  })
  await assert.rejects(
    () => provider.run(runInput()),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_unavailable' &&
      /Sandbox executable is missing/.test(error.message),
  )
})

test('claude: a refreshed token in the run copy writes back atomically to the host file', async () => {
  const { provider, hostCredential } = setup('refresh')
  const logs: Array<{ event: string; fields: any }> = []
  const result = await provider.run(runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }))
  assert.deepEqual(result.structured_output, { answer: 'refreshed' })
  assert.equal(fs.readFileSync(hostCredential, 'utf8'), '{"claudeAiOauth":{"accessToken":"refreshed-token"}}')
  assert.equal(fs.statSync(hostCredential).mode & 0o777, 0o600)
  assert.ok(logs.some((entry) => entry.event === 'credential_refreshed' && entry.fields.provider === 'claude' && entry.fields.source === 'file'))
  assert.deepEqual(fs.readdirSync(path.dirname(hostCredential)).filter((name) => name.includes('skiplec-refresh')), [])
})

test('claude: a busy credential lock saves pending without overriding a successful run result', async () => {
  const { provider, config, hostCredential, stateDir, logFile } = setup('refresh')
  const pendingPath = pendingCredentialPath(stateDir, 'claude')
  const lockPath = `${hostCredential}.skiplec-refresh.lock`
  fs.writeFileSync(lockPath, 'busy-owner\n', { mode: 0o600 })
  config.credentialLockTimeoutMs = 40
  const logs: Array<{ event: string; fields: any }> = []
  const result = await provider.run(runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }))
  assert.deepEqual(result.structured_output, { answer: 'refreshed' })
  assert.equal(fs.readFileSync(hostCredential, 'utf8'), '{"claudeAiOauth":{"accessToken":"initial-token"}}')
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'busy-owner\n')
  const envelope = JSON.parse(fs.readFileSync(pendingPath, 'utf8'))
  assert.equal(
    Buffer.from(envelope.copy, 'base64').toString('utf8'),
    '{"claudeAiOauth":{"accessToken":"refreshed-token"}}',
  )
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.equal(fs.existsSync(invocation.cwd), false, 'the run directory is removed after pending is saved')
  assert.ok(logs.some((entry) => entry.event === 'credential_writeback_failed'))
  assert.ok(logs.some((entry) => entry.event === 'credential_writeback_pending' && entry.fields.path === pendingPath))
})

test('claude: a run exceeding the sandbox write limit is terminated and reported', { timeout: 5000 }, async () => {
  const { provider, config, pidFile, logFile } = setup('write_limit')
  config.runWriteLimitBytes = 1024
  config.runWriteLimitCheckIntervalMs = 20
  const logs: Array<{ event: string; fields: any }> = []
  const registered: number[] = []
  const unregistered: number[] = []
  await assert.rejects(
    () =>
      provider.run(
        runInput({
          registerChild: (pid) => registered.push(pid),
          unregisterChild: (pid) => unregistered.push(pid),
          log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
        }),
      ),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_error' &&
      /Sandbox write limit exceeded/.test(error.message),
  )
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'))
  await waitFor(() => !isPidAlive(childPid))
  await waitFor(() => unregistered.length === 1)
  assert.deepEqual(unregistered, registered)
  assert.ok(
    logs.some(
      (entry) =>
        entry.event === 'sandbox_write_limit_exceeded' &&
        entry.fields.provider === 'claude' &&
        entry.fields.limit_bytes === 1024 &&
        entry.fields.usage_bytes > 1024,
    ),
  )
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.equal(fs.existsSync(invocation.cwd), false, 'the run directory is removed after the limit breach')
})

test('claude: provider directory growth over its separate limit is terminated and reported', { timeout: 5000 }, async () => {
  const { provider, config, pidFile, logFile } = setup('write_provider_limit')
  config.runWriteLimitBytes = 1024 * 1024
  config.runProviderWriteLimitBytes = 8192
  config.runWriteLimitCheckIntervalMs = 20
  const logs: Array<{ event: string; fields: any }> = []
  await assert.rejects(
    () =>
      provider.run(
        runInput({
          log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
        }),
      ),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_error' &&
      /Sandbox write limit exceeded: provider directory \d+ bytes used \(limit 8192 bytes\)/.test(error.message),
  )
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'))
  await waitFor(() => !isPidAlive(childPid))
  assert.ok(
    logs.some(
      (entry) =>
        entry.event === 'sandbox_write_limit_exceeded' &&
        entry.fields.provider === 'claude' &&
        entry.fields.scope === 'provider' &&
        entry.fields.limit_bytes === 8192 &&
        entry.fields.usage_bytes > 8192,
    ),
  )
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.equal(fs.existsSync(invocation.cwd), false, 'the run directory is removed after the provider limit breach')
})

test('claude: a concurrent host credential change wins over the sandbox refresh', async () => {
  const { provider, hostCredential, pidFile } = setup('concurrent')
  const logs: Array<{ event: string; fields: any }> = []
  const run = provider.run(runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }))
  run.catch(() => undefined)
  await waitFor(() => fs.existsSync(`${pidFile}.ready`))
  fs.writeFileSync(hostCredential, '{"claudeAiOauth":{"accessToken":"host-launched-refresh"}}', { mode: 0o600 })
  fs.writeFileSync(`${pidFile}.release`, '1')
  const result = await run
  assert.deepEqual(result.structured_output, { answer: 'concurrent' })
  assert.equal(fs.readFileSync(hostCredential, 'utf8'), '{"claudeAiOauth":{"accessToken":"host-launched-refresh"}}')
  assert.ok(logs.some((entry) => entry.event === 'credential_writeback_skipped' && entry.fields.reason === 'host_changed'))
  assert.ok(!logs.some((entry) => entry.event === 'credential_refreshed'))
})

test('claude: an unchanged run copy leaves the host credential untouched', async () => {
  const { provider, hostCredential } = setup('unchanged')
  const logs: Array<{ event: string; fields: any }> = []
  const before = fs.statSync(hostCredential)
  const result = await provider.run(runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }))
  assert.deepEqual(result.structured_output, { answer: 'unchanged' })
  const afterStat = fs.statSync(hostCredential)
  assert.equal(fs.readFileSync(hostCredential, 'utf8'), '{"claudeAiOauth":{"accessToken":"initial-token"}}')
  assert.equal(afterStat.ino, before.ino)
  assert.equal(afterStat.mtimeMs, before.mtimeMs)
  assert.ok(!logs.some((entry) => entry.event === 'credential_refreshed' || entry.event === 'credential_writeback_skipped'))
})

test('claude: recovers a pending credential writeback before starting the next run', async () => {
  const { provider, hostCredential, stateDir, logFile } = setup('success')
  const pendingPath = pendingCredentialPath(stateDir, 'claude')
  const initial = Buffer.from('{"claudeAiOauth":{"accessToken":"initial-token"}}')
  const recovered = Buffer.from('{"claudeAiOauth":{"accessToken":"recovered-token"}}')
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      provider: 'claude',
      copy: recovered.toString('base64'),
      initialSource: initial.toString('base64'),
    }) + '\n',
    { mode: 0o600 },
  )
  const logs: Array<{ event: string; fields: any }> = []
  const result = await provider.run(runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }))
  assert.deepEqual(result.structured_output, { answer: 'fake-claude' })
  assert.equal(fs.readFileSync(hostCredential, 'utf8'), recovered.toString('utf8'))
  const invocation = JSON.parse(fs.readFileSync(logFile, 'utf8'))
  assert.equal(invocation.credentialBefore, recovered.toString('utf8'))
  assert.equal(fs.existsSync(pendingPath), false)
  assert.ok(logs.some((entry) => entry.event === 'credential_recovered' && entry.fields.path === pendingPath))
})
