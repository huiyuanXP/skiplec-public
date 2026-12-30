import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { DaemonError } from '../src/protocol.js'
import { CodexProvider } from '../src/providers/codex.js'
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

function fakeCodexScript(scenario: string, logFile: string): string {
  return `#!${process.execPath}
import fs from 'node:fs'
import readline from 'node:readline'

const scenario = ${JSON.stringify(scenario)}
const logFile = ${JSON.stringify(logFile)}
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + '\\n')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
const threadId = 'thread-1'
let turnId = 'turn-1'
let pendingServerRequest = null
let finishAfterResponse = false

let credentialBefore = null
try { credentialBefore = fs.readFileSync(process.env.CODEX_HOME + '/auth.json', 'utf8') } catch {}
log({
  event: 'start',
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  codexHome: process.env.CODEX_HOME,
  codexHomeOriginal: process.env.FAKE_SANDBOX_CODEX_HOME ?? null,
  claudecode: process.env.CLAUDECODE,
  claudeEntrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? null,
  keepMe: process.env.KEEP_ME ?? null,
  home: process.env.HOME ?? null,
  tmpdir: process.env.TMPDIR ?? null,
  path: process.env.PATH ?? null,
  httpsProxy: process.env.HTTPS_PROXY ?? null,
  nodeUseEnvProxy: process.env.NODE_USE_ENV_PROXY ?? null,
  credentialBefore,
})

function finishSuccess(text = JSON.stringify({ answer: 'fake', nested: { count: 2 } })) {
  send({ method: 'item/completed', params: { threadId, item: { type: 'agentMessage', id: 'msg-1', text } } })
  send({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      tokenUsage: { last: { inputTokens: 20, cachedInputTokens: 4, cacheWriteInputTokens: 2, outputTokens: 6, totalTokens: 30 } },
    },
  })
  send({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', text }] } },
  })
  setTimeout(() => process.exit(0), 2000)
}

function failTurn(status, error) {
  send({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status, error } },
  })
  setTimeout(() => process.exit(0), 2000)
}

const serverRequests = [
  { id: 900, method: 'item/commandExecution/requestApproval', params: { command: 'cat /tmp/secret.txt' } },
  { id: 901, method: 'execCommandApproval', params: { command: 'touch /tmp/shell-ran' } },
  { id: 902, method: 'mcpServer/elicitation/request', params: { message: 'provide secret' } },
  { id: 903, method: 'item/tool/requestUserInput', params: { question: 'type a secret' } },
  { id: 904, method: 'account/chatgptAuthTokens/refresh', params: {} },
]

function startScenario() {
  if (scenario === 'success') return finishSuccess()
  if (scenario === 'plaintext') return finishSuccess('not json')
  if (scenario === 'delta') {
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: '{"answer":' } })
    send({ method: 'item/agentMessage/delta', params: { threadId, delta: '"delta"}' } })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    return setTimeout(() => process.exit(0), 2000)
  }
  if (scenario === 'empty') {
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
    return setTimeout(() => process.exit(0), 2000)
  }
  if (scenario === 'rate429') {
    return failTurn('failed', { message: 'rate limit exceeded', codexErrorInfo: 'rateLimitExceeded' })
  }
  if (scenario === 'rateHttp') {
    send({
      method: 'error',
      params: { threadId, error: { message: 'http 429', codexErrorInfo: { response: { httpStatusCode: 429 } } }, willRetry: false },
    })
    return failTurn('failed', { message: 'failed', codexErrorInfo: { response: { httpStatusCode: 429 } } })
  }
  if (scenario === 'quota') {
    return failTurn('failed', { message: 'usage limit exceeded', codexErrorInfo: 'usageLimitExceeded' })
  }
  if (scenario === 'quotaNested') {
    return failTurn('failed', {
      message: 'spend limit reached',
      codexErrorInfo: { response: { apiKeySpendLimitExceeded: {} } },
    })
  }
  if (scenario === 'auth') {
    return failTurn('failed', { message: 'not logged in', codexErrorInfo: 'unauthorized' })
  }
  if (scenario === 'genericFailure') {
    return failTurn('failed', { message: 'model exploded' })
  }
  if (scenario === 'refresh') {
    fs.writeFileSync(process.env.CODEX_HOME + '/auth.json', '{"tokens":{"access_token":"codex-refreshed"}}', { mode: 0o600 })
    return finishSuccess()
  }
  if (scenario === 'requests') {
    pendingServerRequest = serverRequests[0]
    send(pendingServerRequest)
    return
  }
  if (scenario === 'write_limit') {
    fs.writeFileSync(process.cwd() + '/large.bin', Buffer.alloc(4096, 0x61))
    return
  }
  if (scenario === 'write_provider_limit') {
    fs.writeFileSync(process.env.CODEX_HOME + '/provider-large.bin', Buffer.alloc(8192, 0x61))
    return
  }
  finishSuccess()
}

function nextServerRequest() {
  const index = serverRequests.findIndex((request) => request.id === pendingServerRequest?.id)
  if (index < 0 || index + 1 >= serverRequests.length) {
    finishSuccess()
    return
  }
  pendingServerRequest = serverRequests[index + 1]
  send(pendingServerRequest)
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message.id !== undefined && message.method === undefined && (('result' in message) || ('error' in message))) {
    log({ event: 'server_response', id: message.id, result: message.result, error: message.error })
    if (pendingServerRequest && message.id === pendingServerRequest.id) {
      nextServerRequest()
    }
    return
  }
  if (message.method === 'initialize') {
    send({ id: message.id, result: { userAgent: 'fake-codex/0.178.0' } })
    return
  }
  if (message.method === 'initialized') return
  if (message.method === 'thread/start') {
    log({ event: 'thread_start', params: message.params })
    send({
      id: message.id,
      result: {
        thread: { id: threadId },
        approvalPolicy: message.params.approvalPolicy,
        approvalsReviewer: message.params.approvalsReviewer,
        activePermissionProfile: message.params.permissions,
        instructionSources: [],
        model: message.params.model,
      },
    })
    return
  }
  if (message.method === 'turn/start') {
    log({ event: 'turn_start', params: message.params })
    turnId = 'turn-1'
    send({ id: message.id, result: { turn: { id: turnId } } })
    setTimeout(startScenario, 10)
    return
  }
})
setTimeout(() => process.exit(2), 30000)
`
}

function setup(scenario: string): {
  provider: CodexProvider
  config: ProviderConfig
  dir: string
  stateDir: string
  hostCredential: string
  logFile: string
  bwrapLog: string
} {
  const dir = tempDir('codex')
  const codexBin = path.join(dir, 'fake-codex')
  const logFile = path.join(dir, 'events.jsonl')
  fs.writeFileSync(codexBin, fakeCodexScript(scenario, logFile), { mode: 0o755 })
  const hostHome = path.join(dir, 'host-home')
  fs.mkdirSync(path.join(hostHome, '.codex'), { recursive: true, mode: 0o700 })
  const hostCredential = path.join(hostHome, '.codex', 'auth.json')
  fs.writeFileSync(hostCredential, '{"tokens":{"access_token":"codex-initial"}}', { mode: 0o600 })
  process.env.HOME = hostHome
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const { bwrapBin, logFile: bwrapLog } = writeFakeBwrap(dir)
  const config: ProviderConfig = {
    claudeBin: path.join(dir, 'missing-claude'),
    codexBin,
    stateDir,
    sandboxBin: bwrapBin,
  }
  return { provider: new CodexProvider(config), config, dir, stateDir, hostCredential, logFile, bwrapLog }
}

function readEvents(logFile: string): Array<Record<string, any>> {
  if (!fs.existsSync(logFile)) return []
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function runInput(overrides: Partial<ProviderRunInput> = {}): ProviderRunInput {
  const controller = new AbortController()
  return {
    runId: 'codex-run',
    model: 'gpt-5.6-luna',
    prompt: 'hello codex',
    signal: controller.signal,
    registerChild: () => undefined,
    unregisterChild: () => undefined,
    log: () => undefined,
    ...overrides,
  }
}

test('codex: success returns structured output, usage, metadata and clean spawn config', async () => {
  const { provider, logFile, bwrapLog } = setup('success')
  const registered: number[] = []
  const logs: Array<{ event: string; fields: any }> = []
  const originalClaudecode = process.env.CLAUDECODE
  const originalEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
  const originalAnthropicBaseUrl = process.env.ANTHROPIC_BASE_URL
  const originalKeepMe = process.env.KEEP_ME
  process.env.CLAUDECODE = 'nested-session'
  process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk'
  process.env.ANTHROPIC_BASE_URL = 'http://keep-user-config'
  process.env.KEEP_ME = 'yes'
  try {
    const result = await provider.run(
      runInput({
        systemPrompt: 'follow these instructions',
        effort: 'low',
        outputSchema: {
          type: 'object',
          properties: { answer: { type: 'string' }, nested: { type: 'object', properties: { count: { type: 'integer' } } } },
          required: ['answer', 'nested'],
        },
        registerChild: (pid) => registered.push(pid),
        log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
      }),
    )
    assert.equal(result.text, JSON.stringify({ answer: 'fake', nested: { count: 2 } }))
    assert.deepEqual(result.structured_output, { answer: 'fake', nested: { count: 2 } })
    assert.deepEqual(result.usage, {
      input_tokens: 14,
      output_tokens: 6,
      cache_read_tokens: 4,
      cache_write_tokens: 2,
      total_tokens: 30,
    })
    assert.equal(result.provider_meta?.approval_policy, 'on-request')
    assert.equal(result.provider_meta?.approvals_reviewer, 'user')
    assert.equal(result.provider_meta?.permissions, 'skiplec-outline')
    assert.deepEqual(result.provider_meta?.instruction_sources, [])
    assert.equal(result.provider_meta?.thread_id, 'thread-1')
    assert.equal(result.provider_meta?.turn_id, 'turn-1')
    assert.equal(result.provider_meta?.model, 'gpt-5.6-luna')
    assert.equal(registered.length, 1)

    const events = readEvents(logFile)
    const start = events.find((event) => event.event === 'start')
    assert.ok(start?.argv.includes('app-server'))
    assert.ok(start?.argv.includes('skills.include_instructions=false'))
    assert.ok(start?.argv.includes('--disable') && start?.argv.includes('shell_tool'))
    assert.ok(start?.argv.includes('permissions.skiplec-outline.extends=":read-only"'))
    assert.ok(start?.argv.includes('permissions.skiplec-outline.filesystem={"/"="deny"}'))
    assert.ok(start?.cwd.startsWith(path.join(os.tmpdir(), 'skiplec-run-')), start?.cwd)
    assert.equal(start?.cwd, path.join(path.dirname(start?.cwd ?? ''), 'workspace'))
    assert.equal(start?.codexHomeOriginal, '/run/skiplec/codex')
    assert.equal(start?.claudecode, undefined)
    assert.equal(start?.claudeEntrypoint, undefined)
    assert.equal(start?.anthropicBaseUrl, null)
    assert.equal(start?.keepMe, null)
    assert.equal(start?.home, '/home/skiplec')
    assert.equal(start?.tmpdir, '/tmp')
    assert.equal(start?.path, '/usr/local/bin:/usr/bin:/bin')
    assert.match(start?.httpsProxy, /^http:\/\/skiplec:[0-9a-f]{48}@127\.0\.0\.1:\d+$/)
    assert.equal(start?.nodeUseEnvProxy, '1')
    assert.equal(start?.credentialBefore, '{"tokens":{"access_token":"codex-initial"}}')
    const bwrap = readBwrapEvents(bwrapLog)
    assert.equal(bwrap.length, 2, 'probe plus provider launch')
    assertSandboxArgs(bwrap[1].argv)
    const bwrapText = bwrap[1].argv.join(' ')
    const hostCodexDir = path.join(os.homedir(), '.codex')
    assert.ok(!bwrapText.includes(hostCodexDir), 'host Codex directory is not mounted')
    assert.match(bwrapText, /--bind \S+\/skiplec-run-[^/]+\/provider \/run\/skiplec\/codex/)
    assert.ok(bwrapText.includes('--ro-bind ') && bwrapText.includes('/run/skiplec/proxy'))
    assert.ok(bwrapText.includes('--unshare-all') && bwrapText.includes('--unshare-net'))
    assert.ok(!bwrapText.includes('--share-net'))
    assert.ok(bwrapText.includes('codex-resources') || bwrapText.includes('codex'), 'harness runtime is mounted')
    assert.equal(bwrap[1].env.ANTHROPIC_BASE_URL, null)
    assert.equal(bwrap[1].env.KEEP_ME, null)
    assert.equal(bwrap[1].env.HTTPS_PROXY, null, 'the outside host process environment has no proxy URL')
    const threadStart = events.find((event) => event.event === 'thread_start')
    assert.equal(threadStart?.params.model, 'gpt-5.6-luna')
    assert.equal(threadStart?.params.cwd, '/workspace')
    assert.equal(threadStart?.params.approvalPolicy, 'on-request')
    assert.equal(threadStart?.params.approvalsReviewer, 'user')
    assert.equal(threadStart?.params.permissions, 'skiplec-outline')
    assert.equal(threadStart?.params.sandbox, undefined)
    assert.equal(threadStart?.params.ephemeral, true)
    assert.equal(threadStart?.params.developerInstructions, 'follow these instructions')
    const turnStart = events.find((event) => event.event === 'turn_start')
    assert.equal(turnStart?.params.threadId, 'thread-1')
    assert.equal(turnStart?.params.model, 'gpt-5.6-luna')
    assert.equal(turnStart?.params.effort, 'low')
    assert.deepEqual(turnStart?.params.input, [{ type: 'text', text: 'hello codex' }])
    assert.equal(turnStart?.params.outputSchema.additionalProperties, false)
    assert.deepEqual(turnStart?.params.outputSchema.properties.nested.required, ['count'])
    assert.equal(turnStart?.params.outputSchema.properties.nested.additionalProperties, false)
    assert.ok(logs.some((entry) => entry.event === 'provider_init'))
  } finally {
    if (originalClaudecode === undefined) delete process.env.CLAUDECODE
    else process.env.CLAUDECODE = originalClaudecode
    if (originalEntrypoint === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT
    else process.env.CLAUDE_CODE_ENTRYPOINT = originalEntrypoint
    if (originalAnthropicBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL
    else process.env.ANTHROPIC_BASE_URL = originalAnthropicBaseUrl
    if (originalKeepMe === undefined) delete process.env.KEEP_ME
    else process.env.KEEP_ME = originalKeepMe
  }
})

test('codex: images are appended to the turn input as data URL image items', async () => {
  const { provider, logFile } = setup('success')
  const result = await provider.run(
    runInput({
      images: [
        { media_type: 'image/png', data: 'aGVsbG8=' },
        { media_type: 'image/jpeg', data: '/9j/4AAQ' },
      ],
    }),
  )
  assert.equal(result.text, JSON.stringify({ answer: 'fake', nested: { count: 2 } }))
  const events = readEvents(logFile)
  const turnStart = events.find((event) => event.event === 'turn_start')
  assert.deepEqual(turnStart?.params.input, [
    { type: 'text', text: 'hello codex' },
    { type: 'image', url: 'data:image/png;base64,aGVsbG8=' },
    { type: 'image', url: 'data:image/jpeg;base64,/9j/4AAQ' },
  ])
})

test('codex: all approval and interactive server requests are denied in one place', async () => {
  const { provider, logFile } = setup('requests')
  const logs: Array<{ event: string; fields: any }> = []
  const result = await provider.run(
    runInput({
      outputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false },
      log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
    }),
  )
  assert.deepEqual(result.structured_output, { answer: 'fake', nested: { count: 2 } })
  const events = readEvents(logFile)
  const responses = events.filter((event) => event.event === 'server_response')
  const byId = (id: number) => responses.find((event) => event.id === id)
  assert.deepEqual(byId(900)?.result, { decision: 'decline' })
  assert.deepEqual(byId(901)?.result, { decision: { denied: { rejection: 'Skiplec daemon denies all approval requests.' } } })
  assert.deepEqual(byId(902)?.result, { action: 'decline', content: null })
  assert.equal(byId(903)?.error?.code, -32001)
  assert.equal(byId(904)?.error?.code, -32001)
  assert.equal(logs.filter((entry) => entry.event === 'tool_permission_denied').length, 4)
  assert.ok(logs.some((entry) => entry.event === 'server_request_rejected' && entry.fields.method === 'account/chatgptAuthTokens/refresh'))
})

test('codex: quota, 429 and auth failures map to explicit daemon errors', async () => {
  const cases: Array<{ scenario: string; code: string; retryable: boolean; message?: RegExp }> = [
    {
      scenario: 'quota',
      code: 'provider_quota_exhausted',
      retryable: false,
      message: /Wait for the limit to reset or choose another model\.$/,
    },
    {
      scenario: 'quotaNested',
      code: 'provider_quota_exhausted',
      retryable: false,
      message: /Wait for the limit to reset or choose another model\.$/,
    },
    { scenario: 'rate429', code: 'provider_rate_limited', retryable: true },
    { scenario: 'rateHttp', code: 'provider_rate_limited', retryable: true },
    {
      scenario: 'auth',
      code: 'provider_auth_error',
      retryable: false,
      message: /Sign in to Codex again on this computer, then retry\.$/,
    },
    { scenario: 'genericFailure', code: 'provider_error', retryable: false },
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

test('codex: describe reports installation, sign-in, sandbox and probe statuses with native capabilities', async () => {
  const dir = tempDir('codex-status')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const { bwrapBin } = writeFakeBwrap(dir)
  const previousHome = process.env.HOME
  try {
    const notInstalled = new CodexProvider({
      claudeBin: path.join(dir, 'claude'),
      codexBin: path.join(dir, 'missing-codex'),
      stateDir,
      sandboxBin: bwrapBin,
    }).describe()
    assert.equal(notInstalled.id, 'codex')
    assert.equal(notInstalled.status.available, false)
    assert.equal(notInstalled.status.code, 'not_installed')
    assert.match(notInstalled.status.reason, /missing-codex/)
    assert.match(notInstalled.status.reason, /SKIPLEC_CODEX_BIN/)
    assert.deepEqual(notInstalled.capabilities, {
      images: true,
      structured_output: 'native',
      streaming: true,
    })

    const codexBin = path.join(dir, 'fake-codex')
    fs.writeFileSync(codexBin, fakeCodexScript('success', path.join(dir, 'events.jsonl')), { mode: 0o755 })
    const emptyHome = path.join(dir, 'empty-home')
    fs.mkdirSync(emptyHome, { recursive: true })
    process.env.HOME = emptyHome
    const notSignedIn = new CodexProvider({
      claudeBin: path.join(dir, 'claude'),
      codexBin,
      stateDir,
      sandboxBin: bwrapBin,
    }).describe()
    assert.equal(notSignedIn.status.available, false)
    assert.equal(notSignedIn.status.code, 'not_signed_in')
    assert.equal(
      notSignedIn.status.reason,
      'Codex is not signed in on this computer. Run `codex` in a terminal, sign in, then retry.',
    )

    const hostHome = path.join(dir, 'host-home')
    fs.mkdirSync(path.join(hostHome, '.codex'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(hostHome, '.codex', 'auth.json'), '{"tokens":{"access_token":"x"}}', {
      mode: 0o600,
    })
    process.env.HOME = hostHome
    const sandboxUnavailable = new CodexProvider({
      claudeBin: path.join(dir, 'claude'),
      codexBin,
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
    const probeFailed = new CodexProvider({
      claudeBin: path.join(dir, 'claude'),
      codexBin,
      stateDir,
      sandboxBin: failingBwrap,
    }).describe()
    assert.equal(probeFailed.status.available, false)
    assert.equal(probeFailed.status.code, 'probe_failed')
    assert.match(probeFailed.status.reason, /probe refused/)

    const available = new CodexProvider({
      claudeBin: path.join(dir, 'claude'),
      codexBin,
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
    })
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
})

test('codex: plain text, delta-only and empty responses are reported accurately', async () => {
  const plain = setup('plaintext')
  const plainResult = await plain.provider.run(
    runInput({ outputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false } }),
  )
  assert.equal(plainResult.text, 'not json')
  assert.equal(plainResult.structured_output, undefined)

  const delta = setup('delta')
  const deltas: string[] = []
  const deltaResult = await delta.provider.run(runInput({ onText: (chunk) => deltas.push(chunk) }))
  assert.equal(deltaResult.text, '{"answer":"delta"}')
  assert.deepEqual(deltas, ['{"answer":', '"delta"}'])
  assert.deepEqual(deltaResult.usage, {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    total_tokens: null,
  })

  const empty = setup('empty')
  await assert.rejects(
    () => empty.provider.run(runInput()),
    (error: unknown) => error instanceof DaemonError && error.code === 'provider_error' && /empty final message/.test(error.message),
  )
})

test('codex: missing executable fails with provider_unavailable', async () => {
  const dir = tempDir('codex-missing')
  const provider = new CodexProvider({
    claudeBin: path.join(dir, 'claude'),
    codexBin: path.join(dir, 'missing-codex'),
    stateDir: dir,
  })
  await assert.rejects(
    () => provider.run(runInput()),
    (error: unknown) => error instanceof DaemonError && error.code === 'provider_unavailable' && error.httpStatus === 503,
  )
})

test('codex: unavailable sandbox refuses the provider without an unsandboxed fallback', async () => {
  const dir = tempDir('codex-sandbox-missing')
  const codexBin = path.join(dir, 'fake-codex')
  fs.writeFileSync(codexBin, fakeCodexScript('success', path.join(dir, 'events.jsonl')), { mode: 0o755 })
  const provider = new CodexProvider({
    claudeBin: path.join(dir, 'claude'),
    codexBin,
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


test('codex: a run exceeding the sandbox write limit is terminated and reported', { timeout: 5000 }, async () => {
  const { provider, config, logFile } = setup('write_limit')
  config.runWriteLimitBytes = 1024
  config.runWriteLimitCheckIntervalMs = 20
  const logs: Array<{ event: string; fields: any }> = []
  await assert.rejects(
    () => provider.run(runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) })),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_error' &&
      /Sandbox write limit exceeded/.test(error.message),
  )
  assert.ok(
    logs.some(
      (entry) =>
        entry.event === 'sandbox_write_limit_exceeded' &&
        entry.fields.provider === 'codex' &&
        entry.fields.limit_bytes === 1024 &&
        entry.fields.usage_bytes > 1024,
    ),
  )
  const start = readEvents(logFile).find((event) => event.event === 'start')
  assert.equal(fs.existsSync(start?.cwd), false, 'the run directory is removed after the limit breach')
})

test('codex: provider directory growth over its separate limit is terminated and reported', { timeout: 5000 }, async () => {
  const { provider, config, logFile } = setup('write_provider_limit')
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
  assert.ok(
    logs.some(
      (entry) =>
        entry.event === 'sandbox_write_limit_exceeded' &&
        entry.fields.provider === 'codex' &&
        entry.fields.scope === 'provider' &&
        entry.fields.limit_bytes === 8192 &&
        entry.fields.usage_bytes > 8192,
    ),
  )
  const start = readEvents(logFile).find((event) => event.event === 'start')
  assert.equal(fs.existsSync(start?.cwd), false, 'the run directory is removed after the provider limit breach')
})

test('codex: a refreshed auth file in the run copy writes back to the host login file', async () => {
  const { provider, hostCredential } = setup('refresh')
  const logs: Array<{ event: string; fields: any }> = []
  const result = await provider.run(
    runInput({
      outputSchema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false },
      log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
    }),
  )
  assert.deepEqual(result.structured_output, { answer: 'fake', nested: { count: 2 } })
  assert.equal(fs.readFileSync(hostCredential, 'utf8'), '{"tokens":{"access_token":"codex-refreshed"}}')
  assert.equal(fs.statSync(hostCredential).mode & 0o777, 0o600)
  assert.ok(logs.some((entry) => entry.event === 'credential_refreshed' && entry.fields.provider === 'codex'))
})
