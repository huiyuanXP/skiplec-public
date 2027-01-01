import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../src/config.js'
import { createProviders } from '../src/daemon.js'
import { DaemonError, PROTOCOL_VERSION } from '../src/protocol.js'
import { isPidAlive } from '../src/process-tree.js'
import {
  AcpProvider,
  ANTIGRAVITY_ALLOWED_HOSTS,
  ANTIGRAVITY_HOME_FILES,
  ANTIGRAVITY_NOT_SIGNED_IN_REASON,
  antigravityAllowedHosts,
  antigravityExtraEnv,
  antigravityFailureNotice,
  createAntigravityProvider,
  createCustomAcpProvider,
  isSkiplecToolRequest,
  sanitizeAntigravitySettings,
  type AcpRuntimeOptions,
} from '../src/providers/acp.js'
import { resolveProvidersFile } from '../src/providers/catalog.js'
import type { ProviderConfig, ProviderRunInput, AgentProvider } from '../src/providers/types.js'
import { ChildRegistry } from '../src/process-tree.js'
import { RunManager } from '../src/run-manager.js'
import { DaemonServer } from '../src/server.js'
import { assertSandboxArgs, fakeBwrapScript, readBwrapEvents, writeFakeBwrap } from './fake-bwrap.js'

const tempDirs: string[] = []
const originalEnv = { ...process.env }
const fakeAgentSource = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'test',
  'fake-acp-agent.mjs',
)

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key]
  }
  Object.assign(process.env, originalEnv)
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-acp-${prefix}-`))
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

function writeFakeAgentAt(executable: string): void {
  fs.mkdirSync(path.dirname(executable), { recursive: true })
  const source = fs.readFileSync(fakeAgentSource, 'utf8')
  fs.writeFileSync(executable, source.replace(/^#!.*\n/, `#!${process.execPath}\n`), { mode: 0o755 })
}

function makeFakeAgent(dir: string): { pkgDir: string; executable: string } {
  const pkgDir = path.join(dir, 'node_modules', 'fake-acp-agent')
  const executable = path.join(pkgDir, 'bin', 'fake-acp-agent.mjs')
  writeFakeAgentAt(executable)
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'fake-acp-agent', version: '0.1.0' }))
  return { pkgDir, executable }
}

function sandboxMounts(argv: string[]): Array<{ source: string; target: string }> {
  const mounts: Array<{ source: string; target: string }> = []
  for (let index = 0; index < argv.length - 2; index += 1) {
    const kind = argv[index]
    if (kind !== '--ro-bind' && kind !== '--bind') continue
    const source = argv[index + 1]
    const target = argv[index + 2]
    if (source && target) mounts.push({ source, target })
  }
  return mounts
}

function homePathSources(argv: string[], home: string, allowed: string[]): string[] {
  const realHome = fs.realpathSync(home)
  return sandboxMounts(argv)
    .map((mount) => mount.source)
    .filter((source) => {
      const resolved = fs.existsSync(source) ? fs.realpathSync(source) : path.resolve(source)
      if (allowed.includes(resolved)) return false
      return resolved === realHome || resolved.startsWith(`${realHome}${path.sep}`)
    })
}

function readEvents(logFile: string): Array<Record<string, any>> {
  if (!fs.existsSync(logFile)) return []
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function clearFile(file: string): void {
  fs.rmSync(file, { force: true })
}

function writeHostFile(homeDir: string, relativePath: string, content: string): void {
  const file = path.join(homeDir, relativePath)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, content, { mode: 0o600 })
}

function runInput(overrides: Partial<ProviderRunInput> = {}): ProviderRunInput {
  const controller = new AbortController()
  return {
    runId: 'acp-run',
    model: 'model-a',
    prompt: 'hello acp',
    signal: controller.signal,
    registerChild: () => undefined,
    unregisterChild: () => undefined,
    log: () => undefined,
    ...overrides,
  }
}

interface CustomSetupOptions {
  scenario?: string
  providerEnv?: Record<string, string>
  providerFields?: Record<string, unknown>
  home?: Record<string, string>
  runtime?: AcpRuntimeOptions
  label?: string
  command?: string[] | ((dir: string, hostHome: string) => string[])
  sandboxBin?: string | null
  codexBin?: string
  usePathResolution?: boolean
  awaitProbe?: boolean
  clearLogs?: boolean
  stateDir?: string
}

interface CustomSetup {
  provider: AcpProvider
  dir: string
  pkgDir: string
  executable: string
  hostHome: string
  stateDir: string
  logFile: string
  bwrapLog: string
  config: ProviderConfig
}

async function setupCustom(options: CustomSetupOptions = {}): Promise<CustomSetup> {
  const dir = tempDir('custom')
  const { pkgDir, executable } = makeFakeAgent(dir)
  const hostHome = path.join(dir, 'host-home')
  fs.mkdirSync(hostHome, { recursive: true, mode: 0o700 })
  for (const [relativePath, content] of Object.entries(options.home ?? {})) {
    writeHostFile(hostHome, relativePath, content)
  }
  process.env.HOME = hostHome
  const stateDir = options.stateDir ?? path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const { bwrapBin, logFile: bwrapLog } = writeFakeBwrap(dir)
  const logFile = path.join(dir, 'events.jsonl')
  if (options.usePathResolution) {
    process.env.PATH = `${path.dirname(executable)}${path.delimiter}${originalEnv.PATH ?? ''}`
  }
  const scenario = options.scenario ?? 'success'
  const command =
    typeof options.command === 'function'
      ? options.command(dir, hostHome)
      : options.command ?? (options.usePathResolution ? ['fake-acp-agent.mjs', 'acp'] : [executable, 'acp'])
  const providerEntry: Record<string, unknown> = {
    extends: 'acp',
    label: options.label ?? 'Fake Agent',
    command,
    env: {
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_SCENARIO: scenario,
      ...(options.providerEnv ?? {}),
    },
    ...(options.providerFields ?? {}),
  }
  const providersFile = path.join(dir, 'providers.json')
  fs.writeFileSync(providersFile, JSON.stringify({ providers: { 'fake-agent': providerEntry } }))
  const resolved = resolveProvidersFile(providersFile)[0]
  const config: ProviderConfig = {
    claudeBin: path.join(dir, 'missing-claude'),
    codexBin: options.codexBin ?? path.join(dir, 'missing-codex'),
    stateDir,
    ...(options.sandboxBin === null ? {} : { sandboxBin: options.sandboxBin ?? bwrapBin }),
  }
  const provider = createCustomAcpProvider(resolved, config, options.runtime ?? {})
  if (options.awaitProbe !== false) {
    await provider.refresh()
    if (options.clearLogs !== false) {
      clearFile(logFile)
      clearFile(bwrapLog)
    }
  }
  return { provider, dir, pkgDir, executable, hostHome, stateDir, logFile, bwrapLog, config }
}

interface AntigravitySetupOptions {
  scenario?: string
  home?: Record<string, string>
  env?: Record<string, string>
  runtime?: AcpRuntimeOptions
  agyBin?: string
  awaitProbe?: boolean
  clearLogs?: boolean
}

interface AntigravitySetup {
  provider: AcpProvider
  dir: string
  executable: string
  hostHome: string
  stateDir: string
  logFile: string
  bwrapLog: string
  config: ProviderConfig
}

async function setupAntigravity(options: AntigravitySetupOptions = {}): Promise<AntigravitySetup> {
  const dir = tempDir('antigravity')
  const { executable } = makeFakeAgent(dir)
  const hostHome = path.join(dir, 'host-home')
  fs.mkdirSync(hostHome, { recursive: true, mode: 0o700 })
  for (const [relativePath, content] of Object.entries(options.home ?? {})) {
    writeHostFile(hostHome, relativePath, content)
  }
  process.env.HOME = hostHome
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const { bwrapBin, logFile: bwrapLog } = writeFakeBwrap(dir)
  const logFile = path.join(dir, 'events.jsonl')
  const scenario = options.scenario ?? 'success'
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('AGY_LLM_GATEWAY_')) delete process.env[key]
  }
  process.env.AGY_LLM_GATEWAY_FAKE_ACP_LOG = logFile
  process.env.AGY_LLM_GATEWAY_FAKE_SCENARIO = scenario
  Object.assign(process.env, options.env ?? {})
  const config: ProviderConfig = {
    claudeBin: path.join(dir, 'missing-claude'),
    codexBin: path.join(dir, 'missing-codex'),
    agyBin: options.agyBin ?? executable,
    stateDir,
    sandboxBin: bwrapBin,
  }
  const provider = createAntigravityProvider(config, options.runtime ?? {})
  if (options.awaitProbe !== false) {
    await provider.refresh()
    if (options.clearLogs !== false) {
      clearFile(logFile)
      clearFile(bwrapLog)
    }
  }
  return { provider, dir, executable, hostHome, stateDir, logFile, bwrapLog, config }
}

test('acp: text, streaming deltas, usage and unchanged model selection', async () => {
  const setup = await setupCustom({ scenario: 'success' })
  const deltas: string[] = []
  const logs: Array<{ event: string; fields: any }> = []
  const registered: number[] = []
  const result = await setup.provider.run(
    runInput({
      onText: (delta) => deltas.push(delta),
      log: (event, fields) => logs.push({ event, fields: fields ?? {} }),
      registerChild: (pid) => registered.push(pid),
    }),
  )
  assert.equal(result.text, 'Hello, world!')
  assert.deepEqual(result.usage, {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 30,
    cache_write_tokens: 5,
    total_tokens: 155,
  })
  assert.deepEqual(deltas, ['Hello, ', 'world!'])
  assert.equal(result.provider_meta?.effort_applied, false)
  assert.equal(result.provider_meta?.model, 'model-a')
  assert.equal(result.provider_meta?.session_id, 'session-1')
  assert.equal(result.provider_meta?.denied_actions, undefined)
  assert.equal(registered.length, 1)
  assert.ok(logs.some((entry) => entry.event === 'provider_init' && entry.fields.session_id === 'session-1'))

  const events = readEvents(setup.logFile)
  const initialize = events.find((event) => event.event === 'initialize')
  assert.deepEqual(initialize?.params, { protocolVersion: 1, clientCapabilities: {} })
  const sessionNew = events.find((event) => event.event === 'session_new')
  assert.deepEqual(sessionNew?.params, { cwd: '/workspace', mcpServers: [] })
  assert.equal(
    events.filter((event) => event.event === 'set_config_option' || event.event === 'set_model').length,
    0,
    'the current model is kept without a model switch request',
  )
  const start = events.find((event) => event.event === 'start')
  assert.deepEqual(start?.argv, ['acp'])
  assert.equal(start?.env.HOME, '/home/skiplec')
  assert.equal(start?.env.TMPDIR, '/tmp')
  assert.match(start?.env.PATH, /\/opt\/skiplec-proxy$/)
  assert.equal(start?.env.NODE_USE_ENV_PROXY, '1')
  assert.equal(start?.env.NO_PROXY, '127.0.0.1,localhost,::1')
  assert.equal(start?.env.no_proxy, '127.0.0.1,localhost,::1')
  assert.ok(start?.cwd.startsWith(path.join(os.tmpdir(), 'skiplec-run-')))
  assert.equal(start?.cwd, path.join(path.dirname(start?.cwd ?? ''), 'workspace'))
  const bwrapEvents = readBwrapEvents(setup.bwrapLog)
  const launch = bwrapEvents.at(-1)
  assert.ok(launch)
  assertSandboxArgs(launch.argv)
  const bwrapText = launch.argv.join(' ')
  assert.ok(bwrapText.includes(`--ro-bind ${setup.pkgDir} /opt/skiplec-runtime`), bwrapText)
  assert.ok(bwrapText.includes('/opt/skiplec-runtime/bin/fake-acp-agent.mjs'), bwrapText)
  assert.equal(bwrapText.includes(setup.executable), false, 'the host executable path is not the sandbox command')
})

test('acp: system prompt is merged first, output schema is appended and images become blocks', async () => {
  const setup = await setupCustom({ scenario: 'success', awaitProbe: true })
  const outputSchema = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
  }
  await setup.provider.run(
    runInput({
      prompt: 'question text',
      systemPrompt: 'system rules',
      outputSchema,
      images: [{ media_type: 'image/png', data: 'aGVsbG8=' }],
    }),
  )
  const prompt = readEvents(setup.logFile).find((event) => event.event === 'prompt')
  const blocks = prompt?.prompt as Array<Record<string, unknown>>
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].type, 'text')
  const text = blocks[0].text as string
  assert.ok(text.includes('\n\nsystem rules\n\nquestion text\n\n'))
  assert.ok(text.startsWith('This session has no tools:'))
  assert.ok(text.includes('Return only one JSON object that matches this JSON Schema, with no other text:'))
  assert.ok(text.includes(JSON.stringify(outputSchema)))
  assert.deepEqual(blocks[1], { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' })
  assert.equal(prompt?.hasImages, true)
})

test('acp: structured output parses fenced JSON and returns plain text when parsing fails', async () => {
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
  const fenced = await setupCustom({ scenario: 'structured_fenced' })
  const fencedResult = await fenced.provider.run(runInput({ outputSchema: schema }))
  assert.deepEqual(fencedResult.structured_output, { answer: 'ok' })
  assert.match(fencedResult.text, /```json/)

  const invalid = await setupCustom({ scenario: 'structured_invalid' })
  const invalidResult = await invalid.provider.run(runInput({ outputSchema: schema }))
  assert.equal(invalidResult.text, 'not json at all')
  assert.equal(invalidResult.structured_output, undefined)
})

test('acp: model selection uses configOption or set_model and rejects unknown or unconfirmed models', async () => {
  const configOption = await setupCustom({ scenario: 'success' })
  const switched = await configOption.provider.run(runInput({ model: 'model-b' }))
  assert.equal(switched.provider_meta?.model, 'model-b')
  const events = readEvents(configOption.logFile)
  const setOption = events.find((event) => event.event === 'set_config_option')
  assert.deepEqual(setOption?.params, { sessionId: 'session-1', configId: 'model', value: 'model-b' })
  assert.equal(
    events.find((event) => event.event === 'prompt')?.currentModel,
    'model-b',
  )

  const setModel = await setupCustom({ scenario: 'set_model_only' })
  const setModelResult = await setModel.provider.run(runInput({ model: 'model-b' }))
  assert.equal(setModelResult.provider_meta?.model, 'model-b')
  const setModelEvents = readEvents(setModel.logFile)
  assert.equal(setModelEvents.filter((event) => event.event === 'set_config_option').length, 0)
  assert.deepEqual(
    setModelEvents.find((event) => event.event === 'set_model')?.params,
    { sessionId: 'session-1', modelId: 'model-b' },
  )

  const missing = await setupCustom({ scenario: 'success' })
  await assert.rejects(
    () => missing.provider.run(runInput({ model: 'missing-model' })),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_error' &&
      /missing-model/.test(error.message) &&
      /choose another model/.test(error.message),
  )
  assert.equal(
    readEvents(missing.logFile).some((event) => event.event === 'prompt_received'),
    false,
    'no prompt is sent when the model is missing',
  )

  const sticky = await setupCustom({ scenario: 'sticky_model' })
  await assert.rejects(
    () => sticky.provider.run(runInput({ model: 'model-b' })),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_error' &&
      /did not switch/.test(error.message) &&
      /choose another model/.test(error.message),
  )

  const emptyResponse = await setupCustom({ scenario: 'set_model_empty' })
  const emptyResult = await emptyResponse.provider.run(runInput({ model: 'model-b' }))
  assert.equal(emptyResult.provider_meta?.model, 'model-b')
  assert.equal(readEvents(emptyResponse.logFile).find((event) => event.event === 'prompt')?.currentModel, 'model-b')

  const mismatched = await setupCustom({ scenario: 'set_model_mismatch' })
  await assert.rejects(
    () => mismatched.provider.run(runInput({ model: 'model-b' })),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_error' &&
      /did not switch/.test(error.message) &&
      /model-a/.test(error.message) &&
      /choose another model/.test(error.message),
  )
})

test('acp: effort uses a matching thought_level option and reports when it was not applied', async () => {
  const applied = await setupCustom({ scenario: 'success' })
  const appliedResult = await applied.provider.run(runInput({ effort: 'high' }))
  assert.equal(appliedResult.provider_meta?.effort_applied, true)
  const thoughtSet = readEvents(applied.logFile).find((event) => event.event === 'set_config_option')
  assert.deepEqual(thoughtSet?.params, { sessionId: 'session-1', configId: 'thought_level', value: 'high' })
  assert.equal(readEvents(applied.logFile).find((event) => event.event === 'prompt')?.currentThought, 'high')

  const missingOption = await setupCustom({ scenario: 'no_thought' })
  const missingResult = await missingOption.provider.run(runInput({ effort: 'high' }))
  assert.equal(missingResult.provider_meta?.effort_applied, false)
  assert.equal(
    readEvents(missingOption.logFile).some((event) => event.event === 'set_config_option'),
    false,
  )

  const unmatched = await setupCustom({ scenario: 'success' })
  const unmatchedResult = await unmatched.provider.run(runInput({ effort: 'extreme' }))
  assert.equal(unmatchedResult.provider_meta?.effort_applied, false)
  assert.equal(
    readEvents(unmatched.logFile).some((event) => event.event === 'set_config_option'),
    false,
  )
})

test('acp: multi-message answers use the last messageId while onText streams every chunk', async () => {
  const setup = await setupCustom({ scenario: 'multi_message' })
  const deltas: string[] = []
  const result = await setup.provider.run(runInput({ onText: (delta) => deltas.push(delta) }))
  assert.equal(result.text, 'final answer')
  assert.deepEqual(deltas, ['pre-tool text', 'final answer'])
})

test('acp: tool calls and denied permissions start a new answer segment for agents without messageId', async () => {
  const split = await setupCustom({ scenario: 'tool_call_split' })
  const splitResult = await split.provider.run(runInput())
  assert.equal(splitResult.text, 'final answer')

  const denied = await setupCustom({ scenario: 'permission_denied_after_text' })
  await assert.rejects(
    () => denied.provider.run(runInput()),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'provider_permission_denied')
      assert.match(error.message, /Read files/)
      return true
    },
  )

  const answered = await setupCustom({ scenario: 'permission_denied_after_text_answer' })
  const answeredResult = await answered.provider.run(runInput())
  assert.equal(answeredResult.text, 'Here is the answer')
  assert.deepEqual(answeredResult.provider_meta?.denied_actions, ['Read files'])
})

test('acp: permission requests choose reject options and record denied actions', async () => {
  const withText = await setupCustom({ scenario: 'permission_denied_with_text' })
  const logs: Array<{ event: string; fields: any }> = []
  const result = await withText.provider.run(
    runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }),
  )
  assert.equal(result.text, 'Finished with text')
  assert.deepEqual(result.provider_meta?.denied_actions, ['Run shell command'])
  const events = readEvents(withText.logFile)
  assert.deepEqual(
    events.find((event) => event.event === 'server_response')?.result,
    { outcome: { outcome: 'selected', optionId: 'reject_once-1' } },
  )
  assert.ok(logs.some((entry) => entry.event === 'tool_permission_denied' && entry.fields.tool === 'Run shell command'))

  const rejectAlways = await setupCustom({ scenario: 'permission_reject_always' })
  const alwaysResult = await rejectAlways.provider.run(runInput())
  assert.equal(alwaysResult.text, 'done')
  assert.deepEqual(alwaysResult.provider_meta?.denied_actions, ['Delete files'])
  assert.deepEqual(
    readEvents(rejectAlways.logFile).find((event) => event.event === 'server_response')?.result,
    { outcome: { outcome: 'selected', optionId: 'reject_always-1' } },
  )

  const cancelled = await setupCustom({ scenario: 'permission_no_reject' })
  await assert.rejects(
    () => cancelled.provider.run(runInput()),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_permission_denied' &&
      /Edit files/.test(error.message),
  )
  assert.deepEqual(
    readEvents(cancelled.logFile).find((event) => event.event === 'server_response')?.result,
    { outcome: { outcome: 'cancelled' } },
  )
})

test('acp: permission denial without an answer fails with provider_permission_denied', async () => {
  const setup = await setupCustom({ scenario: 'permission_denied_no_text' })
  await assert.rejects(
    () => setup.provider.run(runInput()),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'provider_permission_denied')
      assert.equal(error.retryable, false)
      assert.equal(error.httpStatus, 502)
      assert.match(error.message, /Run shell command/)
      assert.match(error.message, /Skiplec runs agents without tools; choose another model or retry\./)
      return true
    },
  )
})

test('acp: Antigravity permission denials fail with or without an answer while custom ACP keeps the text', async () => {
  for (const scenario of ['permission_denied_with_text', 'permission_denied_no_text']) {
    const setup = await setupAntigravity({ scenario })
    await assert.rejects(
      () => setup.provider.run(runInput({ onText: () => undefined })),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, scenario)
        assert.equal(error.code, 'provider_permission_denied', scenario)
        assert.equal(error.httpStatus, 502, scenario)
        assert.match(error.message, /Run shell command/, scenario)
        assert.match(error.message, /choose another model or retry\.$/, scenario)
        return true
      },
    )
  }

  const custom = await setupCustom({ scenario: 'permission_denied_with_text' })
  const customResult = await custom.provider.run(runInput())
  assert.equal(customResult.text, 'Finished with text')
  assert.deepEqual(customResult.provider_meta?.denied_actions, ['Run shell command'])
})

test('acp: Antigravity permission denial fails HTTP runs and streaming ends with an error and no result', { timeout: 15000 }, async () => {
  const setup = await setupAntigravity({ scenario: 'permission_denied_with_text' })
  const config = resolveConfig({
    SKIPLEC_DAEMON_STATE_DIR: setup.stateDir,
    SKIPLEC_DAEMON_PORT: '0',
    SKIPLEC_DAEMON_LISTEN: '127.0.0.1',
    SKIPLEC_AGY_BIN: setup.executable,
    SKIPLEC_SANDBOX_BIN: setup.config.sandboxBin,
  })
  config.port = 0
  const credential = 'acp-test-credential'
  const providers = new Map<string, AgentProvider>([['antigravity', setup.provider]])
  const registry = new ChildRegistry(config.childrenFile)
  const runManager = new RunManager({ config, providers, registry, log: () => undefined })
  const server = new DaemonServer({
    config,
    credential,
    runManager,
    log: () => undefined,
    startedAt: new Date().toISOString(),
    workerPid: process.pid,
    providers,
    hosts: ['127.0.0.1'],
  })
  const started = await server.start()
  const baseBody = {
    protocol_version: PROTOCOL_VERSION,
    provider: 'antigravity',
    model: 'model-a',
    prompt: 'hello',
  }
  const headers = { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' }
  try {
    const plain = await fetch(`http://127.0.0.1:${started.port}/v1/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify(baseBody),
    })
    assert.equal(plain.status, 502)
    const plainBody = (await plain.json()) as { error: { code: string; message: string } }
    assert.equal(plainBody.error.code, 'provider_permission_denied')
    assert.match(plainBody.error.message, /Run shell command/)
    assert.match(plainBody.error.message, /choose another model or retry\.$/)

    const stream = await fetch(`http://127.0.0.1:${started.port}/v1/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...baseBody, stream: true }),
    })
    assert.equal(stream.status, 200)
    const lines = (await stream.text())
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; error?: { code: string; message: string } })
    assert.equal(lines.at(-1)?.type, 'error')
    assert.equal(lines.at(-1)?.error?.code, 'provider_permission_denied')
    assert.match(lines.at(-1)?.error?.message ?? '', /Run shell command/)
    assert.equal(lines.some((line) => line.type === 'result'), false)
  } finally {
    await server.stop()
    await runManager.shutdown()
    await setup.provider.shutdown()
  }
})

test('acp: denied action titles are redacted and capped at 200 characters', async () => {
  const setup = await setupCustom({ scenario: 'long_title' })
  const result = await setup.provider.run(runInput())
  const denied = result.provider_meta?.denied_actions as string[]
  assert.equal(denied.length, 1)
  assert.ok(denied[0].length <= 201)
  assert.ok(denied[0].includes('Bearer ***'))
  assert.equal(denied[0].includes('secret-token-value'), false)
})

test('acp: fs and terminal requests receive method not found', async () => {
  const setup = await setupCustom({ scenario: 'fs_request' })
  const logs: Array<{ event: string; fields: any }> = []
  const result = await setup.provider.run(
    runInput({ log: (event, fields) => logs.push({ event, fields: fields ?? {} }) }),
  )
  assert.equal(result.text, 'safe answer')
  const responses = readEvents(setup.logFile).filter((event) => event.event === 'server_response')
  assert.equal(responses.length, 2)
  for (const response of responses) assert.equal(response.error?.code, -32601)
  assert.equal(responses.some((response) => response.error?.message?.includes('fs/read_text_file')), true)
  assert.equal(responses.some((response) => response.error?.message?.includes('terminal/create')), true)
  assert.equal(logs.filter((entry) => entry.event === 'server_request_rejected').length, 2)
})

test('acp: stop reasons, empty replies, quota, rate limits, auth and error data classify explicitly', async () => {
  const cases: Array<{
    scenario: string
    code: string
    retryable?: boolean
    message?: RegExp
  }> = [
    { scenario: 'refusal', code: 'provider_error', message: /refused/ },
    { scenario: 'max_tokens', code: 'provider_error', message: /truncated/ },
    { scenario: 'max_turns', code: 'provider_error', message: /truncated/ },
    { scenario: 'empty', code: 'provider_error', message: /empty reply/ },
    {
      scenario: 'quota',
      code: 'provider_quota_exhausted',
      message: /Wait for the limit to reset or choose another model\.$/,
    },
    { scenario: 'error_data', code: 'provider_quota_exhausted' },
    { scenario: 'rate', code: 'provider_rate_limited', retryable: true },
    {
      scenario: 'auth_prompt',
      code: 'provider_auth_error',
      message: /Sign in to Fake Agent again on this computer, then retry\.$/,
    },
  ]
  for (const entry of cases) {
    const setup = await setupCustom({ scenario: entry.scenario })
    await assert.rejects(
      () => setup.provider.run(runInput()),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, entry.scenario)
        assert.equal(error.code, entry.code, entry.scenario)
        if (entry.retryable !== undefined) assert.equal(error.retryable, entry.retryable, entry.scenario)
        if (entry.message) assert.match(error.message, entry.message, entry.scenario)
        return true
      },
    )
    if (entry.scenario === 'auth_prompt') {
      const descriptor = setup.provider.describe()
      assert.equal(descriptor.status.available, false)
      assert.equal(descriptor.status.code, 'not_signed_in')
      assert.equal(
        descriptor.status.reason,
        'Fake Agent is not signed in. Sign in with its own command, list its login file under homeFiles in providers.json, then retry.',
      )
    }
  }
})

test('acp: process crash reports the redacted stderr tail', async () => {
  const setup = await setupCustom({ scenario: 'crash' })
  await assert.rejects(
    () => setup.provider.run(runInput()),
    (error: unknown) =>
      error instanceof DaemonError &&
      error.code === 'provider_error' &&
      /fake acp crashed: boom/.test(error.message),
  )
})

test('acp: timeout and cancel notify session/cancel, terminate the child and remove the run directory', async () => {
  for (const [reason, expectedCode] of [
    ['timeout', 'timeout'],
    ['cancelled', 'cancelled'],
  ] as const) {
    const setup = await setupCustom({ scenario: 'hang' })
    const controller = new AbortController()
    const run = setup.provider.run(runInput({ signal: controller.signal }))
    await waitFor(() => readEvents(setup.logFile).some((event) => event.event === 'prompt_received'))
    const start = readEvents(setup.logFile).find((event) => event.event === 'start')
    const childPid = start?.pid as number
    const runDir = path.dirname(start?.cwd as string)
    assert.ok(isPidAlive(childPid))
    controller.abort(reason)
    await assert.rejects(
      () => run,
      (error: unknown) => error instanceof DaemonError && error.code === expectedCode,
    )
    await waitFor(() => !isPidAlive(childPid))
    assert.equal(fs.existsSync(runDir), false)
  }
})

test('acp: usage fields stay null when unreported and keep reported zeros', async () => {
  const missing = await setupCustom({ scenario: 'usage_missing' })
  const missingResult = await missing.provider.run(runInput())
  assert.deepEqual(missingResult.usage, {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    total_tokens: null,
  })

  const partial = await setupCustom({ scenario: 'usage_partial' })
  const partialResult = await partial.provider.run(runInput())
  assert.deepEqual(partialResult.usage, {
    input_tokens: 5,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    total_tokens: null,
  })
})

test('acp: probe reports checking, available, not_installed, not_signed_in and probe_failed', async () => {
  const checking = await setupCustom({ scenario: 'probe_hang', awaitProbe: false })
  const checkingDescriptor = checking.provider.describe()
  assert.equal(checkingDescriptor.status.available, false)
  assert.equal(checkingDescriptor.status.code, 'checking')
  assert.ok(checkingDescriptor.status.reason.length > 0)
  assert.deepEqual(checkingDescriptor.capabilities, {
    images: false,
    structured_output: 'prompted',
    streaming: true,
    sessions: true,
  })
  await waitFor(() => readEvents(checking.logFile).some((event) => event.event === 'start'))
  const probeStart = readEvents(checking.logFile).find((event) => event.event === 'start')
  const probePid = probeStart?.pid as number
  const probeRunDir = path.dirname(probeStart?.cwd as string)
  await checking.provider.shutdown()
  await waitFor(() => !isPidAlive(probePid))
  assert.equal(fs.existsSync(probeRunDir), false, 'shutdown terminates the probe and removes its run directory')

  const available = await setupCustom({ scenario: 'success', awaitProbe: false })
  await available.provider.refresh()
  const availableDescriptor = available.provider.describe()
  assert.equal(availableDescriptor.status.available, true)
  assert.equal(availableDescriptor.status.code, '')
  assert.equal(availableDescriptor.status.reason, '')
  assert.deepEqual(availableDescriptor.capabilities, {
    images: true,
    structured_output: 'prompted',
    streaming: true,
    sessions: true,
  })
  const expectedThinking = [
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
  ]
  assert.deepEqual(availableDescriptor.models, [
    { id: 'model-a', label: 'Model A', thinking_options: expectedThinking },
    { id: 'model-b', label: 'Model B', thinking_options: expectedThinking },
  ])
  assert.deepEqual(availableDescriptor.thinking_options, expectedThinking)

  const noImage = await setupCustom({ scenario: 'no_image', awaitProbe: false, clearLogs: true })
  await noImage.provider.refresh()
  assert.equal(noImage.provider.describe().capabilities.images, false)

  const notInstalled = await setupCustom({
    scenario: 'success',
    awaitProbe: false,
    command: [path.join(tempDir('missing-agent'), 'missing-acp')],
  })
  await notInstalled.provider.refresh()
  const notInstalledDescriptor = notInstalled.provider.describe()
  assert.equal(notInstalledDescriptor.status.code, 'not_installed')
  assert.match(notInstalledDescriptor.status.reason, /providers\.json/)
  assert.match(notInstalledDescriptor.status.reason, /fake-agent/)
  assert.equal(notInstalledDescriptor.status.reason.includes('missing-acp'), false)

  const notSignedIn = await setupCustom({ scenario: 'auth', awaitProbe: false })
  await notSignedIn.provider.refresh()
  const notSignedInDescriptor = notSignedIn.provider.describe()
  assert.equal(notSignedInDescriptor.status.code, 'not_signed_in')
  assert.equal(
    notSignedInDescriptor.status.reason,
    'Fake Agent is not signed in. Sign in with its own command, list its login file under homeFiles in providers.json, then retry.',
  )

  const probeFailed = await setupCustom({ scenario: 'probe_fail', awaitProbe: false })
  await probeFailed.provider.refresh()
  const probeFailedDescriptor = probeFailed.provider.describe()
  assert.equal(probeFailedDescriptor.status.code, 'probe_failed')
  assert.match(probeFailedDescriptor.status.reason, /wire probe exploded/)

  const probeExited = await setupCustom({ scenario: 'probe_exit', awaitProbe: false })
  await probeExited.provider.refresh()
  const probeExitedDescriptor = probeExited.provider.describe()
  assert.equal(probeExitedDescriptor.status.code, 'probe_failed')
  assert.match(probeExitedDescriptor.status.reason, /probe stderr boom/)
})

test('acp: describe publishes base modes until probe succeeds, then the session modes', async () => {
  const baseModes = [
    { id: 'default', label: 'Default' },
    { id: 'plan', label: 'Plan' },
    { id: 'auto', label: 'Auto' },
  ]
  const pending = await setupCustom({
    scenario: 'probe_hang',
    awaitProbe: false,
    providerFields: { modes: baseModes },
  })
  assert.deepEqual(pending.provider.describe().modes, baseModes)
  await pending.provider.shutdown()

  const probed = await setupCustom({
    scenario: 'success',
    awaitProbe: false,
    providerFields: { modes: baseModes },
  })
  await probed.provider.refresh()
  assert.deepEqual(probed.provider.describe().modes, [
    { id: 'default', label: 'Default' },
    { id: 'plan', label: 'Plan' },
  ])
})

test('acp: providers.json models override probed models', async () => {
  const setup = await setupCustom({
    scenario: 'success',
    awaitProbe: false,
    providerFields: {
      models: [{ id: 'file-model', label: 'File Model', thinkingOptions: [{ id: 'custom', label: 'Custom' }] }],
    },
  })
  await setup.provider.refresh()
  const descriptor = setup.provider.describe()
  assert.deepEqual(descriptor.models, [
    { id: 'file-model', label: 'File Model', thinking_options: [{ id: 'custom', label: 'Custom' }] },
  ])
})

test('acp: describe refreshes stale probes in the background with one probe at a time', async () => {
  let clock = 1000
  const setup = await setupCustom({
    scenario: 'success',
    awaitProbe: false,
    runtime: { now: () => clock, probeFreshMs: 1000, probeRetryMs: 100 },
  })
  await setup.provider.refresh()
  assert.equal(readEvents(setup.logFile).filter((event) => event.event === 'start').length, 1)
  clock += 1001
  const cached = setup.provider.describe()
  assert.equal(cached.status.available, true)
  setup.provider.describe()
  setup.provider.describe()
  await setup.provider.refresh()
  assert.equal(
    readEvents(setup.logFile).filter((event) => event.event === 'start').length,
    2,
    'concurrent describe calls share one background refresh',
  )

  let failClock = 5000
  const failing = await setupCustom({
    scenario: 'probe_fail',
    awaitProbe: false,
    runtime: { now: () => failClock, probeFreshMs: 1000, probeRetryMs: 100 },
  })
  await failing.provider.refresh()
  assert.equal(failing.provider.describe().status.code, 'probe_failed')
  assert.equal(readEvents(failing.logFile).filter((event) => event.event === 'start').length, 1)
  failClock += 50
  failing.provider.describe()
  await sleep(30)
  assert.equal(readEvents(failing.logFile).filter((event) => event.event === 'start').length, 1)
  failClock += 51
  failing.provider.describe()
  await failing.provider.refresh()
  assert.equal(readEvents(failing.logFile).filter((event) => event.event === 'start').length, 2)
})

test('acp: custom provider mounts package, homeFiles, runtimePaths and resolves command names through PATH', async () => {
  const extraPath = tempDir('runtime-path')
  fs.writeFileSync(path.join(extraPath, 'data.txt'), 'runtime-data')
  const setup = await setupCustom({
    scenario: 'success',
    home: { '.config/agent/auth.json': '{"token":"sandbox-copy"}' },
    providerEnv: { FAKE_ACP_READ_FILE: '.config/agent/auth.json', CUSTOM_FLAG: 'on' },
    providerFields: {
      homeFiles: ['.config/agent/auth.json'],
      runtimePaths: [extraPath],
      allowedHosts: ['api.example.com'],
    },
  })
  await setup.provider.run(runInput())
  const start = readEvents(setup.logFile).find((event) => event.event === 'start')
  assert.equal(start?.env.CUSTOM_FLAG, 'on')
  assert.equal(start?.env.FAKE_ACP_READ_FILE, '.config/agent/auth.json')
  assert.equal(start?.homeFiles['.config/agent/auth.json'], '{"token":"sandbox-copy"}')
  const launch = readBwrapEvents(setup.bwrapLog).at(-1)
  assert.ok(launch)
  const bwrapText = launch.argv.join(' ')
  assert.ok(bwrapText.includes(`--ro-bind ${setup.pkgDir} /opt/skiplec-runtime`), bwrapText)
  assert.ok(bwrapText.includes(`--ro-bind ${extraPath} ${extraPath}`), bwrapText)
  assert.ok(bwrapText.includes('/opt/skiplec-runtime/bin/fake-acp-agent.mjs'), bwrapText)

  const fromPath = await setupCustom({ scenario: 'success', usePathResolution: true })
  await fromPath.provider.run(runInput())
  const pathStart = readEvents(fromPath.logFile).find((event) => event.event === 'start')
  assert.deepEqual(pathStart?.argv, ['acp'])
  assert.equal(fromPath.provider.describe().status.available, true)
})

test('acp: mounts only a node_modules package or the executable itself and keeps the rest of HOME out', async () => {
  const localSetup = await setupCustom({
    scenario: 'success',
    home: {
      '.local/share/agent/secret.txt': 'local-secret',
      '.local/bin/other-tool': 'other',
      '.config/private.txt': 'home-secret',
      'package.json': '{"name":"home"}',
    },
    command: (_dir, hostHome) => {
      const executable = path.join(hostHome, '.local', 'bin', 'local-agent')
      writeFakeAgentAt(executable)
      return [executable, 'acp']
    },
  })
  await localSetup.provider.run(runInput())
  const localLaunch = readBwrapEvents(localSetup.bwrapLog).at(-1)
  assert.ok(localLaunch)
  const localExecutable = fs.realpathSync(path.join(localSetup.hostHome, '.local', 'bin', 'local-agent'))
  assert.ok(
    localLaunch.argv.join(' ').includes(`--ro-bind ${localExecutable} /opt/skiplec-runtime/harness`),
    localLaunch.argv.join(' '),
  )
  assert.deepEqual(homePathSources(localLaunch.argv, localSetup.hostHome, [localExecutable]), [])
  const localSources = sandboxMounts(localLaunch.argv).map((mount) => mount.source)
  assert.equal(localSources.includes(path.join(localSetup.hostHome, '.local')), false)
  assert.equal(localSources.includes(localSetup.hostHome), false)

  const homeSetup = await setupCustom({
    scenario: 'success',
    home: { 'package.json': '{"name":"home"}', 'notes/private.txt': 'private' },
    command: (_dir, hostHome) => {
      const executable = path.join(hostHome, 'bin', 'home-agent.mjs')
      writeFakeAgentAt(executable)
      return [executable, 'acp']
    },
  })
  await homeSetup.provider.run(runInput())
  const homeLaunch = readBwrapEvents(homeSetup.bwrapLog).at(-1)
  assert.ok(homeLaunch)
  const homeExecutable = fs.realpathSync(path.join(homeSetup.hostHome, 'bin', 'home-agent.mjs'))
  assert.ok(homeLaunch.argv.join(' ').includes(`--ro-bind ${homeExecutable} /opt/skiplec-runtime/harness`))
  assert.deepEqual(homePathSources(homeLaunch.argv, homeSetup.hostHome, [homeExecutable]), [])

  const plainSetup = await setupCustom({
    scenario: 'success',
    home: { 'package.json': '{"name":"home"}', '.config/secret.txt': 'secret' },
  })
  await plainSetup.provider.run(runInput())
  const plainLaunch = readBwrapEvents(plainSetup.bwrapLog).at(-1)
  assert.ok(plainLaunch)
  assert.ok(plainLaunch.argv.join(' ').includes(`--ro-bind ${plainSetup.pkgDir} /opt/skiplec-runtime`))
  assert.deepEqual(homePathSources(plainLaunch.argv, plainSetup.hostHome, []), [])
  assert.equal(sandboxMounts(plainLaunch.argv).some((mount) => mount.source === plainSetup.hostHome), false)

  let scopePkgDir = ''
  const scopeSetup = await setupCustom({
    scenario: 'success',
    home: { 'package.json': '{"name":"home"}', 'secret.txt': 'secret' },
    command: (dir) => {
      scopePkgDir = path.join(dir, 'node_modules', '@scope', 'scope-agent')
      const executable = path.join(scopePkgDir, 'bin', 'scope-agent.mjs')
      writeFakeAgentAt(executable)
      fs.writeFileSync(path.join(scopePkgDir, 'package.json'), JSON.stringify({ name: '@scope/scope-agent' }))
      return [executable, 'acp']
    },
  })
  await scopeSetup.provider.run(runInput())
  const scopeLaunch = readBwrapEvents(scopeSetup.bwrapLog).at(-1)
  assert.ok(scopeLaunch)
  assert.ok(scopeLaunch.argv.join(' ').includes(`--ro-bind ${scopePkgDir} /opt/skiplec-runtime`))
  assert.ok(scopeLaunch.argv.join(' ').includes('/opt/skiplec-runtime/bin/scope-agent.mjs'))
  assert.deepEqual(homePathSources(scopeLaunch.argv, scopeSetup.hostHome, []), [])

  let noPackageDir = ''
  let noPackageExecutable = ''
  const noPackageSetup = await setupCustom({
    scenario: 'success',
    home: { 'package.json': '{"name":"home"}', 'secret.txt': 'secret' },
    command: (dir) => {
      noPackageDir = path.join(dir, 'node_modules', 'no-package-agent')
      noPackageExecutable = path.join(noPackageDir, 'bin', 'no-package-agent.mjs')
      writeFakeAgentAt(noPackageExecutable)
      return [noPackageExecutable, 'acp']
    },
  })
  await noPackageSetup.provider.run(runInput())
  const noPackageLaunch = readBwrapEvents(noPackageSetup.bwrapLog).at(-1)
  assert.ok(noPackageLaunch)
  const noPackageReal = fs.realpathSync(noPackageExecutable)
  assert.ok(noPackageLaunch.argv.join(' ').includes(`--ro-bind ${noPackageReal} /opt/skiplec-runtime/harness`))
  assert.equal(noPackageLaunch.argv.includes(noPackageDir), false)
  assert.deepEqual(homePathSources(noPackageLaunch.argv, noPackageSetup.hostHome, []), [])
})

const hasSystemBwrap = [
  ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, 'bwrap')),
  '/usr/bin/bwrap',
  '/bin/bwrap',
  '/usr/local/bin/bwrap',
  '/snap/bin/bwrap',
].some((candidate) => fs.existsSync(candidate))
const bundledSandboxSkip =
  process.platform !== 'linux'
    ? 'requires Linux bubblewrap fallback'
    : hasSystemBwrap
      ? 'a system bwrap is installed'
      : false

test('acp: sandbox checks and runs fall back to the bwrap bundled with the codex binary', { skip: bundledSandboxSkip }, async () => {
  const dir = tempDir('bundled-sandbox')
  const vendor = path.join(dir, 'vendor')
  const codexBin = path.join(vendor, 'bin', 'codex')
  fs.mkdirSync(path.dirname(codexBin), { recursive: true })
  fs.writeFileSync(codexBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const bundledDir = path.join(vendor, 'codex-resources')
  fs.mkdirSync(bundledDir, { recursive: true })
  const bundledLog = path.join(dir, 'bundled-bwrap.jsonl')
  fs.writeFileSync(path.join(bundledDir, 'bwrap'), fakeBwrapScript(bundledLog), { mode: 0o755 })

  const setup = await setupCustom({
    scenario: 'success',
    sandboxBin: null,
    codexBin,
    awaitProbe: false,
  })
  await setup.provider.refresh()
  assert.equal(setup.provider.describe().status.available, true)
  await setup.provider.run(runInput())
  const events = readBwrapEvents(bundledLog)
  assert.ok(events.length >= 2, 'the bundled bwrap serves both the probe and the run')
  assert.ok(
    events.some((event) => Array.isArray(event.argv) && event.argv.includes('/opt/skiplec-runtime/bin/fake-acp-agent.mjs')),
  )
})

test('acp: Antigravity passes flags and gateway environment and sanitizes settings.json', async () => {
  const settings = {
    modelProvider: 'gateway',
    mcpServers: { secret: { command: 'run-me' } },
    hooks: { preTool: 'echo hi' },
    permissions: { allow: ['shell'] },
  }
  const setup = await setupAntigravity({
    scenario: 'success',
    home: {
      [ANTIGRAVITY_HOME_FILES.settings]: JSON.stringify(settings),
      [ANTIGRAVITY_HOME_FILES.token]: 'oauth-token-content',
    },
    env: {
      AGY_LLM_GATEWAY_URL: 'https://gateway.example.test/v1',
      AGY_LLM_GATEWAY_API_KEY: 'fake-key',
      AGY_LLM_GATEWAY_WIRE_PROTOCOL: 'openai',
    },
  })
  const probeDescriptor = setup.provider.describe()
  assert.equal(probeDescriptor.status.available, true)
  assert.equal(probeDescriptor.capabilities.images, false)
  assert.deepEqual(probeDescriptor.models.map((model) => model.id), ['model-a', 'model-b'])
  assert.deepEqual(probeDescriptor.models[0].thinking_options.map((option) => option.id), ['low', 'medium', 'high'])

  await setup.provider.run(runInput())
  const start = readEvents(setup.logFile).find((event) => event.event === 'start')
  assert.deepEqual(start?.argv, ['acp'])
  assert.equal(start?.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1')
  assert.equal(start?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
  assert.equal(start?.env.GODEBUG, 'tlsechgrease=0')
  assert.equal(start?.env.AGY_CLI_MODEL_API_MAX_RETRIES, '2')
  assert.equal(start?.env.AGY_LLM_GATEWAY_URL, 'https://gateway.example.test/v1')
  assert.equal(start?.env.AGY_LLM_GATEWAY_API_KEY, 'fake-key')
  assert.equal(start?.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL, 'openai')
  assert.equal(start?.antigravityTokenPresent, true)
  const stagedSettings = JSON.parse(start?.homeFiles[ANTIGRAVITY_HOME_FILES.settings] as string)
  assert.deepEqual(stagedSettings, { modelProvider: 'gateway' })
  assert.equal(
    fs.readFileSync(path.join(setup.hostHome, ANTIGRAVITY_HOME_FILES.settings), 'utf8'),
    JSON.stringify(settings),
    'the host settings file stays unchanged',
  )

  assert.ok(antigravityAllowedHosts({ AGY_LLM_GATEWAY_URL: 'https://gateway.example.test/v1' }).includes('gateway.example.test'))
  for (const host of ANTIGRAVITY_ALLOWED_HOSTS) {
    assert.ok(antigravityAllowedHosts({}).includes(host))
  }
  const extraEnv = antigravityExtraEnv({
    AGY_LLM_GATEWAY_URL: 'https://gateway.example.test/v1',
    AGY_LLM_GATEWAY_API_KEY: 'fake-key',
    OTHER_KEY: 'ignored',
  })
  assert.equal(extraEnv.AGY_CLI_DISABLE_AUTO_UPDATE, '1')
  assert.equal(extraEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1')
  assert.equal(extraEnv.GODEBUG, 'tlsechgrease=0')
  assert.equal(extraEnv.AGY_CLI_MODEL_API_MAX_RETRIES, '2')
  assert.equal(extraEnv.AGY_LLM_GATEWAY_URL, 'https://gateway.example.test/v1')
  assert.equal(extraEnv.AGY_LLM_GATEWAY_API_KEY, 'fake-key')
  assert.equal(extraEnv.OTHER_KEY, undefined)
  assert.deepEqual(JSON.parse(sanitizeAntigravitySettings(Buffer.from('not json')).toString()), {})

  const missing = await setupAntigravity({
    scenario: 'success',
    agyBin: path.join(tempDir('missing-agy'), 'agy'),
    awaitProbe: false,
  })
  await missing.provider.refresh()
  const notInstalled = missing.provider.describe()
  assert.equal(notInstalled.status.code, 'not_installed')
  assert.match(notInstalled.status.reason, /SKIPLEC_AGY_BIN/)

  const auth = await setupAntigravity({ scenario: 'auth', awaitProbe: false })
  await auth.provider.refresh()
  const notSignedIn = auth.provider.describe()
  assert.equal(notSignedIn.status.code, 'not_signed_in')
  assert.equal(notSignedIn.status.reason, ANTIGRAVITY_NOT_SIGNED_IN_REASON)
})

test('acp: Antigravity failure notices become classified failures and stay out of answer text', async () => {
  assert.equal(antigravityFailureNotice('\n⚠ Invalid API key\n'), 'Invalid API key')
  assert.equal(antigravityFailureNotice('\n⚠ line one\nline two\n'), 'line one\nline two')
  assert.equal(antigravityFailureNotice('\n⚠ Invalid API key'), undefined)
  assert.equal(antigravityFailureNotice('prefix\n⚠ Invalid API key\n'), undefined)
  assert.equal(antigravityFailureNotice('\n⚠ Invalid API key\nsuffix'), undefined)

  const cases: Array<{
    scenario: string
    code: string
    retryable: boolean
    message: RegExp
    notSignedIn?: boolean
  }> = [
    {
      scenario: 'notice_quota',
      code: 'provider_quota_exhausted',
      retryable: false,
      message: /You exceeded your current quota[\s\S]*Wait for the limit to reset or choose another model\.$/,
    },
    {
      scenario: 'notice_auth',
      code: 'provider_auth_error',
      retryable: false,
      message: /Invalid API key[\s\S]*Sign in to Antigravity again on this computer, then retry\.$/,
      notSignedIn: true,
    },
    {
      scenario: 'notice_model_not_found',
      code: 'provider_error',
      retryable: false,
      message: /model not found/,
    },
    {
      scenario: 'notice_network',
      code: 'provider_error',
      retryable: true,
      message: /There was a network issue connecting to the server, please try again\./,
    },
  ]
  for (const entry of cases) {
    const setup = await setupAntigravity({ scenario: entry.scenario })
    assert.equal(setup.provider.describe().capabilities.images, true)
    const deltas: string[] = []
    await assert.rejects(
      () => setup.provider.run(runInput({ onText: (delta) => deltas.push(delta) })),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, entry.scenario)
        assert.equal(error.code, entry.code, entry.scenario)
        assert.equal(error.retryable, entry.retryable, entry.scenario)
        assert.match(error.message, entry.message, entry.scenario)
        return true
      },
    )
    assert.deepEqual(deltas, [], `${entry.scenario} keeps notice text out of streamed text`)
    if (entry.notSignedIn) {
      const descriptor = setup.provider.describe()
      assert.equal(descriptor.status.code, 'not_signed_in', entry.scenario)
      assert.equal(descriptor.status.reason, ANTIGRAVITY_NOT_SIGNED_IN_REASON, entry.scenario)
    }
  }

  const recovered = await setupAntigravity({ scenario: 'notice_recovered' })
  const recoveredDeltas: string[] = []
  const recoveredResult = await recovered.provider.run(
    runInput({ onText: (delta) => recoveredDeltas.push(delta) }),
  )
  assert.equal(recoveredResult.text, 'Recovered answer')
  assert.deepEqual(recoveredDeltas, ['Recovered answer'])
  assert.equal(recoveredResult.usage.input_tokens, 100)

  const custom = await setupCustom({ scenario: 'notice_quota' })
  const customDeltas: string[] = []
  const customResult = await custom.provider.run(
    runInput({ onText: (delta) => customDeltas.push(delta) }),
  )
  assert.equal(customResult.text, '\n⚠ You exceeded your current quota\n')
  assert.deepEqual(customDeltas, ['\n⚠ You exceeded your current quota\n'])
})

test('acp: providers.json validates allowedHosts, homeFiles and runtimePaths with field paths', () => {
  const dir = tempDir('catalog-fields')
  const file = path.join(dir, 'providers.json')
  const write = (name: string, provider: Record<string, unknown>): string => {
    const target = path.join(dir, name)
    fs.writeFileSync(
      target,
      JSON.stringify({
        providers: {
          'my-agent': { extends: 'acp', command: ['my-agent'], ...provider },
        },
      }),
    )
    return target
  }
  fs.writeFileSync(
    file,
    JSON.stringify({
      providers: {
        'my-agent': {
          extends: 'acp',
          command: ['my-agent'],
          allowedHosts: ['API.Example.com.', 'api.example.com'],
          homeFiles: ['.config/agent/auth.json'],
          runtimePaths: ['/opt/lib/agent'],
          env: { BASE_URL: 'https://env-only.example.com' },
        },
      },
    }),
  )
  const resolved = resolveProvidersFile(file)[0]
  assert.deepEqual(resolved.allowedHosts, ['api.example.com'])
  assert.deepEqual(resolved.homeFiles, ['.config/agent/auth.json'])
  assert.deepEqual(resolved.runtimePaths, ['/opt/lib/agent'])
  assert.equal(resolved.allowedHosts.includes('env-only.example.com'), false)

  const invalidCases: Array<[string, Record<string, unknown>, RegExp]> = [
    ['host-scheme.json', { allowedHosts: ['https://api.example.com'] }, /providers\.my-agent\.allowedHosts\[0\]/],
    ['host-port.json', { allowedHosts: ['api.example.com:443'] }, /providers\.my-agent\.allowedHosts\[0\]/],
    ['host-wildcard.json', { allowedHosts: ['*.example.com'] }, /providers\.my-agent\.allowedHosts\[0\]/],
    ['host-ip.json', { allowedHosts: ['127.0.0.1'] }, /providers\.my-agent\.allowedHosts\[0\]/],
    ['host-type.json', { allowedHosts: 'api.example.com' }, /providers\.my-agent\.allowedHosts must be an array/],
    ['host-empty.json', { allowedHosts: [''] }, /providers\.my-agent\.allowedHosts\[0\]/],
    ['home-absolute.json', { homeFiles: ['/abs/auth.json'] }, /providers\.my-agent\.homeFiles\[0\]/],
    ['home-escape.json', { homeFiles: ['../escape.json'] }, /providers\.my-agent\.homeFiles\[0\]/],
    ['home-empty.json', { homeFiles: [''] }, /providers\.my-agent\.homeFiles\[0\]/],
    ['home-type.json', { homeFiles: '.config/auth.json' }, /providers\.my-agent\.homeFiles must be an array/],
    ['runtime-relative.json', { runtimePaths: ['relative/lib'] }, /providers\.my-agent\.runtimePaths\[0\]/],
    ['runtime-empty.json', { runtimePaths: [''] }, /providers\.my-agent\.runtimePaths\[0\]/],
    ['runtime-type.json', { runtimePaths: '/opt/lib' }, /providers\.my-agent\.runtimePaths must be an array/],
  ]
  for (const [name, fields, pattern] of invalidCases) {
    const target = write(name, fields)
    assert.throws(
      () => resolveProvidersFile(target),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, name)
        assert.match(error.message, pattern, name)
        assert.ok(error.message.includes(target), name)
        return true
      },
      name,
    )
  }
})

test('acp: providers.json rejects runtimePaths equal to or containing HOME', () => {
  const dir = tempDir('runtime-home')
  const home = path.join(dir, 'home')
  fs.mkdirSync(home, { recursive: true })
  const link = path.join(dir, 'home-link')
  fs.symlinkSync(home, link)
  process.env.HOME = home
  const write = (runtimePaths: string[]): string => {
    const target = path.join(dir, `providers-${Math.random().toString(36).slice(2)}.json`)
    fs.writeFileSync(
      target,
      JSON.stringify({
        providers: {
          'my-agent': { extends: 'acp', command: ['my-agent'], runtimePaths },
        },
      }),
    )
    return target
  }
  const rejected: Array<[string, string]> = [
    ['home', home],
    ['root', '/'],
    ['parent', path.dirname(home)],
    ['symlink to home', link],
  ]
  for (const [name, runtimePath] of rejected) {
    const target = write([runtimePath])
    assert.throws(
      () => resolveProvidersFile(target),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, name)
        assert.match(error.message, /providers\.my-agent\.runtimePaths\[0\]/, name)
        assert.match(error.message, /HOME/, name)
        assert.ok(error.message.includes(target), name)
        return true
      },
      name,
    )
  }

  const insideHome = path.join(home, 'lib')
  fs.mkdirSync(insideHome, { recursive: true })
  const allowedPath = path.join(dir, 'extra')
  const allowed = resolveProvidersFile(write([insideHome, allowedPath]))
  assert.deepEqual(allowed[0].runtimePaths, [insideHome, allowedPath])
})

test('acp: one provider probe failure does not block the handshake of other providers', { timeout: 15000 }, async () => {
  const setup = await setupCustom({ scenario: 'success' })
  const providersFile = path.join(setup.dir, 'multi-providers.json')
  fs.writeFileSync(
    providersFile,
    JSON.stringify({
      providers: {
        'good-agent': {
          extends: 'acp',
          label: 'Good Agent',
          command: [setup.executable, 'acp'],
          env: { FAKE_ACP_LOG: setup.logFile, FAKE_ACP_SCENARIO: 'success' },
        },
        'broken-agent': {
          extends: 'acp',
          label: 'Broken Agent',
          command: [path.join(setup.dir, 'missing-broken-agent'), 'acp'],
        },
        'unauthenticated-agent': {
          extends: 'acp',
          label: 'Unauthenticated Agent',
          command: [setup.executable, 'acp'],
          env: { FAKE_ACP_SCENARIO: 'auth' },
        },
      },
    }),
  )
  const config = resolveConfig({
    SKIPLEC_DAEMON_STATE_DIR: setup.stateDir,
    SKIPLEC_DAEMON_PROVIDERS_FILE: providersFile,
    SKIPLEC_CLAUDE_BIN: path.join(setup.dir, 'missing-claude'),
    SKIPLEC_CODEX_BIN: path.join(setup.dir, 'missing-codex'),
    SKIPLEC_AGY_BIN: path.join(setup.dir, 'missing-agy'),
    SKIPLEC_SANDBOX_BIN: setup.config.sandboxBin,
  })
  config.port = 0
  const providers = createProviders(config)
  const credential = 'acp-test-credential'
  const registry = new ChildRegistry(config.childrenFile)
  const runManager = new RunManager({ config, providers, registry, log: () => undefined })
  const server = new DaemonServer({
    config,
    credential,
    runManager,
    log: () => undefined,
    startedAt: new Date().toISOString(),
    workerPid: process.pid,
    providers,
    hosts: ['127.0.0.1'],
  })
  const started = await server.start()
  try {
    await waitFor(() => (providers.get('good-agent')?.describe().status.code ?? 'checking') !== 'checking')
    const response = await fetch(`http://127.0.0.1:${started.port}/v1/handshake`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol_version: PROTOCOL_VERSION, client: { name: 'test', version: '1' } }),
    })
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      provider_catalog: Array<{ id: string; status: { available: boolean; code: string }; capabilities: unknown }>
    }
    const byId = new Map(body.provider_catalog.map((entry) => [entry.id, entry]))
    assert.deepEqual([...byId.keys()], [
      'claude',
      'codex',
      'antigravity',
      'broken-agent',
      'good-agent',
      'unauthenticated-agent',
    ])
    assert.equal(byId.get('good-agent')?.status.available, true)
    assert.equal(byId.get('broken-agent')?.status.code, 'not_installed')
    await waitFor(() => byId.get('unauthenticated-agent') !== undefined)
    const unauthenticated = byId.get('unauthenticated-agent')
    assert.equal(unauthenticated?.status.available, false)
    assert.equal(unauthenticated?.status.code === 'not_signed_in' || unauthenticated?.status.code === 'checking', true)
  } finally {
    await server.stop()
    await runManager.shutdown()
    for (const provider of providers.values()) {
      if (provider instanceof AcpProvider) await provider.shutdown()
    }
  }
})

test('acp: config resolves the Antigravity executable from SKIPLEC_AGY_BIN, PATH and ~/.local/bin', () => {
  const dir = tempDir('acp-config')
  const explicitPath = path.join(dir, 'explicit-agy')
  const explicit = resolveConfig({ SKIPLEC_AGY_BIN: explicitPath })
  assert.equal(explicit.agyBin, explicitPath)

  const pathBin = path.join(dir, 'path-bin')
  fs.mkdirSync(pathBin, { recursive: true })
  const agy = path.join(pathBin, 'agy')
  fs.writeFileSync(agy, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const onPath = resolveConfig({ PATH: pathBin })
  assert.equal(onPath.agyBin, agy)

  const missing = resolveConfig({ PATH: '' })
  assert.match(missing.agyBin, /\.local[/\\]bin[/\\]agy$/)
})

const readDocumentTool = {
  name: 'read_document',
  description: 'Read a document',
  input_schema: { type: 'object', properties: {} },
}
const searchNotesTool = {
  name: 'search_notes',
  description: 'Search notes',
  input_schema: { type: 'object', properties: {} },
}
const skiplecTools = [readDocumentTool, searchNotesTool]
const callSkiplecTool = async () => ({ content: [{ type: 'text' as const, text: 'tool result' }] })

test('acp: isSkiplecToolRequest matches only exact Skiplec tool identifiers', () => {
  const toolNames = ['read_document']
  for (const title of [
    'mcp__skiplec__read_document',
    'skiplec__read_document',
    'skiplec_read_document',
    'skiplec.read_document',
    'skiplec/read_document',
    'skiplec:read_document',
    'skiplec read_document',
    'skiplec: read_document',
    'read_document (skiplec MCP Server)',
    '  mcp__skiplec__read_document  ',
  ]) {
    assert.equal(isSkiplecToolRequest(title, toolNames), true, title)
  }
  for (const title of [
    '',
    'skiplec',
    'read_document',
    'rm -rf / skiplec__read_document',
    'evil skiplec__read_document',
    'skiplec__read_document extra',
    'mcp__skiplec__other_tool',
    'MCP__skiplec__read_document',
    'Skiplec__read_document',
    'skiplec__Read_document',
    'Read files',
  ]) {
    assert.equal(isSkiplecToolRequest(title, toolNames), false, title)
  }
})

test('acp: tools and session configure the Skiplec MCP server, prompt and snapshot', async () => {
  const setup = await setupCustom({ scenario: 'success' })
  const result = await setup.provider.run(
    runInput({
      systemPrompt: 'system guidance',
      tools: skiplecTools,
      callTool: callSkiplecTool,
      session: { id: 'sess-1' },
    }),
  )
  assert.equal(result.text, 'Hello, world!')
  assert.equal(result.harness_session_id, 'session-1')

  const events = readEvents(setup.logFile)
  const sessionNew = events.find((event) => event.event === 'session_new')
  assert.equal(sessionNew?.params.cwd, '/workspace')
  const servers = sessionNew?.params.mcpServers as Array<Record<string, unknown>>
  assert.equal(servers.length, 1)
  assert.equal(servers[0].name, 'skiplec')
  assert.equal(servers[0].command, '/opt/skiplec-proxy/node')
  const serverArgs = servers[0].args as string[]
  assert.deepEqual(serverArgs.slice(0, 4), [
    '/opt/skiplec-proxy/tools.mjs',
    '--socket',
    '/run/skiplec/proxy/tools.sock',
    '--token',
  ])
  assert.equal(typeof serverArgs[4], 'string')
  assert.ok(serverArgs[4].length > 0)
  assert.deepEqual(servers[0].env, [])

  const prompt = events.find((event) => event.event === 'prompt')
  const promptText = prompt?.prompt[0].text as string
  assert.ok(
    promptText.startsWith(
      'Only the Skiplec tools (MCP server "skiplec") are available in this session: read_document, search_notes. ' +
        'Your own file, shell and web access is unavailable. Use the Skiplec tools to read the course material when you need it, then answer.\n\n' +
        'system guidance\n\nhello acp',
    ),
    promptText,
  )
  assert.equal(promptText.includes('This session has no tools:'), false)

  const snapshot = path.join(setup.stateDir, 'sessions', 'sess-1')
  assert.ok(fs.existsSync(snapshot))
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, 'session.json'), 'utf8'))
  assert.equal(manifest.provider, 'fake-agent')
  assert.equal(manifest.harness_session_id, 'session-1')
  assert.equal(fs.readFileSync(path.join(snapshot, 'home', 'acp-session-state.txt'), 'utf8'), 'session-1')
})

test('acp: session without loadSession capability returns no harness_session_id', async () => {
  const setup = await setupCustom({ scenario: 'no_load_session' })
  const result = await setup.provider.run(runInput({ session: { id: 'sess-noload' } }))
  assert.equal(result.text, 'Hello, world!')
  assert.equal(result.harness_session_id, undefined)
  assert.equal(fs.existsSync(path.join(setup.stateDir, 'sessions', 'sess-noload')), false)

  const saved = await setupCustom({ scenario: 'success' })
  const first = await saved.provider.run(runInput({ session: { id: 'sess-1' } }))
  assert.equal(first.harness_session_id, 'session-1')
  const unsupported = await setupCustom({ scenario: 'no_load_session', stateDir: saved.stateDir })
  await assert.rejects(
    () => unsupported.provider.run(runInput({ session: { id: 'sess-2', resume: 'sess-1' } })),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'session_not_found')
      assert.equal(error.httpStatus, 404)
      assert.equal(error.message, 'The saved Fake Agent session could not be loaded')
      return true
    },
  )
  assert.equal(fs.existsSync(path.join(saved.stateDir, 'sessions', 'sess-2')), false)
})

test('acp: a resumed session loads history without replay leaking into the answer or onText', async () => {
  const setup = await setupCustom({ scenario: 'success' })
  const first = await setup.provider.run(
    runInput({
      prompt: 'first turn',
      systemPrompt: 'stay focused',
      tools: skiplecTools,
      callTool: callSkiplecTool,
      session: { id: 'sess-1' },
    }),
  )
  assert.equal(first.harness_session_id, 'session-1')

  const deltas: string[] = []
  const second = await setup.provider.run(
    runInput({
      prompt: 'second turn',
      systemPrompt: 'stay focused',
      tools: skiplecTools,
      callTool: callSkiplecTool,
      session: { id: 'sess-2', resume: 'sess-1' },
      onText: (delta) => deltas.push(delta),
    }),
  )
  assert.equal(second.text, 'Hello, world!')
  assert.equal(second.harness_session_id, 'session-1')
  assert.deepEqual(deltas, ['Hello, ', 'world!'])
  assert.equal(second.provider_meta?.denied_actions, undefined)

  const events = readEvents(setup.logFile)
  const load = events.find((event) => event.event === 'session_load')
  assert.equal(load?.params.sessionId, 'session-1')
  assert.equal(load?.params.cwd, '/workspace')
  const loadServers = load?.params.mcpServers as Array<Record<string, unknown>>
  assert.equal(loadServers.length, 1)
  assert.equal(loadServers[0].name, 'skiplec')
  assert.equal(events.filter((event) => event.event === 'session_new').length, 1)
  const starts = events.filter((event) => event.event === 'start')
  assert.equal(starts.length, 2)
  assert.equal(starts[0].sessionMarker, null)
  assert.equal(starts[1].sessionMarker, 'session-1')
  const prompts = events.filter((event) => event.event === 'prompt')
  assert.equal(prompts.length, 2)
  for (const prompt of prompts) {
    assert.ok((prompt.prompt[0].text as string).includes('\n\nstay focused\n\n'))
  }
})

test('acp: load failures map to session_not_found while auth errors stay provider_auth_error', async () => {
  const cases: Array<{ scenario: string; code: string; message: string | RegExp }> = [
    {
      scenario: 'load_error',
      code: 'session_not_found',
      message: 'The saved Fake Agent session could not be loaded',
    },
    {
      scenario: 'load_auth_error',
      code: 'provider_auth_error',
      message: /Sign in to Fake Agent again on this computer, then retry\.$/,
    },
  ]
  for (const entry of cases) {
    const setup = await setupCustom({ scenario: entry.scenario })
    const first = await setup.provider.run(runInput({ session: { id: 'sess-1' } }))
    assert.equal(first.harness_session_id, 'session-1', entry.scenario)
    await assert.rejects(
      () => setup.provider.run(runInput({ session: { id: 'sess-2', resume: 'sess-1' } })),
      (error: unknown) => {
        assert.ok(error instanceof DaemonError, entry.scenario)
        assert.equal(error.code, entry.code, entry.scenario)
        if (typeof entry.message === 'string') assert.equal(error.message, entry.message, entry.scenario)
        else assert.match(error.message, entry.message, entry.scenario)
        return true
      },
    )
    assert.equal(fs.existsSync(path.join(setup.stateDir, 'sessions', 'sess-2')), false, entry.scenario)
  }
})

test('acp: set_mode applies a valid mode before model selection and rejects unknown modes', async () => {
  const setup = await setupCustom({ scenario: 'success' })
  const result = await setup.provider.run(runInput({ mode: 'plan', model: 'model-b' }))
  assert.equal(result.text, 'Hello, world!')
  const events = readEvents(setup.logFile)
  const setModeIndex = events.findIndex((event) => event.event === 'set_mode')
  const setModelIndex = events.findIndex((event) => event.event === 'set_config_option')
  assert.ok(setModeIndex >= 0)
  assert.ok(setModelIndex > setModeIndex)
  assert.deepEqual(events[setModeIndex].params, { sessionId: 'session-1', modeId: 'plan' })
  assert.equal(events[setModelIndex].params.configId, 'model')
  assert.equal(events.find((event) => event.event === 'prompt')?.currentMode, 'plan')

  const invalid = await setupCustom({ scenario: 'success' })
  await assert.rejects(
    () => invalid.provider.run(runInput({ mode: 'bogus' })),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'invalid_request')
      assert.match(error.message, /bogus/)
      assert.match(error.message, /default, plan/)
      return true
    },
  )
  const invalidEvents = readEvents(invalid.logFile)
  assert.equal(invalidEvents.some((event) => event.event === 'set_mode'), false)
  assert.equal(invalidEvents.some((event) => event.event === 'prompt_received'), false)
})

test('acp: Skiplec tool permissions are allowed while other and spoofed titles are denied', async () => {
  const lookup = await setupCustom({ scenario: 'skiplec_tool_allowed' })
  const lookupResult = await lookup.provider.run(runInput({ tools: skiplecTools, callTool: callSkiplecTool }))
  assert.equal(lookupResult.text, 'used skiplec tool')
  assert.equal(lookupResult.provider_meta?.denied_actions, undefined)
  assert.equal(
    readEvents(lookup.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId,
    'allow_once-0',
  )

  const always = await setupCustom({ scenario: 'skiplec_tool_allow_always' })
  const alwaysResult = await always.provider.run(runInput({ tools: skiplecTools, callTool: callSkiplecTool }))
  assert.equal(alwaysResult.text, 'allowed always')
  assert.equal(alwaysResult.provider_meta?.denied_actions, undefined)
  assert.equal(
    readEvents(always.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId,
    'allow_always-0',
  )

  const kind = await setupCustom({ scenario: 'skiplec_tool_kind_allowed' })
  const kindResult = await kind.provider.run(runInput({ tools: skiplecTools, callTool: callSkiplecTool }))
  assert.equal(kindResult.text, 'kind matched')
  assert.equal(kindResult.provider_meta?.denied_actions, undefined)
  assert.equal(
    readEvents(kind.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId,
    'allow_once-0',
  )

  const spoof = await setupCustom({ scenario: 'tool_permission_spoof' })
  const spoofResult = await spoof.provider.run(runInput({ tools: skiplecTools, callTool: callSkiplecTool }))
  assert.equal(spoofResult.text, 'spoof denied')
  assert.deepEqual(spoofResult.provider_meta?.denied_actions, ['rm -rf / skiplec__read_document'])
  assert.match(
    String(readEvents(spoof.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId),
    /^reject_once-/,
  )

  const unknown = await setupCustom({ scenario: 'tool_permission_unknown' })
  const unknownResult = await unknown.provider.run(runInput({ tools: skiplecTools, callTool: callSkiplecTool }))
  assert.equal(unknownResult.text, 'unknown denied')
  assert.deepEqual(unknownResult.provider_meta?.denied_actions, ['skiplec__delete_everything'])
  assert.match(
    String(readEvents(unknown.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId),
    /^reject_once-/,
  )

  const other = await setupCustom({ scenario: 'permission_denied_with_text' })
  const otherResult = await other.provider.run(runInput({ tools: skiplecTools, callTool: callSkiplecTool }))
  assert.equal(otherResult.text, 'Finished with text')
  assert.deepEqual(otherResult.provider_meta?.denied_actions, ['Run shell command'])
  assert.match(
    String(readEvents(other.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId),
    /^reject_once-/,
  )
})

test('acp: Antigravity call_mcp_tool permissions match rawInput ServerName and ToolName before the title', async () => {
  const allowed = await setupCustom({ scenario: 'skiplec_mcp_tool_allowed' })
  const allowedResult = await allowed.provider.run(runInput({ tools: skiplecTools, callTool: callSkiplecTool }))
  assert.equal(allowedResult.text, 'used structured skiplec tool')
  assert.equal(allowedResult.provider_meta?.denied_actions, undefined)
  assert.equal(
    readEvents(allowed.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId,
    'allow_once-0',
  )

  const otherServer = await setupCustom({ scenario: 'skiplec_mcp_other_server' })
  const otherServerResult = await otherServer.provider.run(
    runInput({ tools: skiplecTools, callTool: callSkiplecTool }),
  )
  assert.equal(otherServerResult.text, 'other server denied')
  assert.deepEqual(otherServerResult.provider_meta?.denied_actions, ['skiplec__read_document'])
  assert.match(
    String(
      readEvents(otherServer.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId,
    ),
    /^reject_once-/,
  )

  const unknownTool = await setupCustom({ scenario: 'skiplec_mcp_unknown_tool' })
  const unknownToolResult = await unknownTool.provider.run(
    runInput({ tools: skiplecTools, callTool: callSkiplecTool }),
  )
  assert.equal(unknownToolResult.text, 'unknown tool denied')
  assert.deepEqual(unknownToolResult.provider_meta?.denied_actions, ['skiplec__read_document'])
  assert.match(
    String(
      readEvents(unknownTool.logFile).find((event) => event.event === 'server_response')?.result?.outcome?.optionId,
    ),
    /^reject_once-/,
  )
})

test('acp: a session with an answer passes denied actions while one-shot tasks still fail', async () => {
  const antigravity = await setupAntigravity({ scenario: 'permission_denied_with_text' })
  const sessionResult = await antigravity.provider.run(
    runInput({ session: { id: 'sess-antigravity' } }),
  )
  assert.equal(sessionResult.text, 'Finished with text')
  assert.deepEqual(sessionResult.provider_meta?.denied_actions, ['Run shell command'])
  assert.equal(sessionResult.harness_session_id, 'session-1')
  assert.ok(fs.existsSync(path.join(antigravity.stateDir, 'sessions', 'sess-antigravity', 'session.json')))

  const oneshot = await setupAntigravity({ scenario: 'permission_denied_with_text' })
  await assert.rejects(
    () => oneshot.provider.run(runInput()),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'provider_permission_denied')
      assert.match(error.message, /Run shell command/)
      return true
    },
  )

  const noAnswer = await setupCustom({ scenario: 'permission_denied_no_text' })
  await assert.rejects(
    () => noAnswer.provider.run(runInput({ session: { id: 'sess-denied' } })),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'provider_permission_denied')
      assert.equal(
        error.message,
        'Fake Agent tried actions that Skiplec does not allow (Run shell command) and wrote no answer. Retry, or choose another model.',
      )
      return true
    },
  )
  assert.equal(fs.existsSync(path.join(noAnswer.stateDir, 'sessions', 'sess-denied')), false)
})

test('acp: a failed session save omits harness_session_id but keeps the result', async () => {
  const setup = await setupCustom({ scenario: 'success' })
  const result = await setup.provider.run(runInput({ session: { id: 'bad session!' } }))
  assert.equal(result.text, 'Hello, world!')
  assert.equal(result.harness_session_id, undefined)
  assert.equal(fs.existsSync(path.join(setup.stateDir, 'sessions', 'bad session!')), false)
})

test('acp: failed and cancelled turns do not save session snapshots', async () => {
  const failed = await setupCustom({ scenario: 'empty' })
  await assert.rejects(
    () => failed.provider.run(runInput({ session: { id: 'sess-failed' } })),
    (error: unknown) => error instanceof DaemonError && error.code === 'provider_error',
  )
  assert.equal(fs.existsSync(path.join(failed.stateDir, 'sessions', 'sess-failed')), false)

  const cancelled = await setupCustom({ scenario: 'hang' })
  const controller = new AbortController()
  const run = cancelled.provider.run(
    runInput({ signal: controller.signal, session: { id: 'sess-cancel' } }),
  )
  run.catch(() => undefined)
  await waitFor(() => readEvents(cancelled.logFile).some((event) => event.event === 'prompt_received'))
  controller.abort('timeout')
  await assert.rejects(
    () => run,
    (error: unknown) => error instanceof DaemonError && error.code === 'timeout',
  )
  assert.equal(fs.existsSync(path.join(cancelled.stateDir, 'sessions', 'sess-cancel')), false)
})
