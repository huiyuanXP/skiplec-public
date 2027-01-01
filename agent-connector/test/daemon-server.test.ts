import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { resolveConfig, type DaemonConfig } from '../src/config.js'
import { createProviders } from '../src/daemon.js'
import { ChildRegistry, isPidAlive } from '../src/process-tree.js'
import type { Logger } from '../src/log.js'
import { abortToError, DaemonError, type RunResponse } from '../src/protocol.js'
import {
  availableProviderStatus,
  describeProvider,
  NATIVE_PROVIDER_CAPABILITIES,
  type ProviderCapabilities,
  type ProviderDescriptor,
  type ProviderDescriptorBase,
  type ProviderExtends,
  type ProviderStatus,
} from '../src/providers/catalog.js'
import type { AgentProvider, ProviderResult, ProviderRunInput } from '../src/providers/types.js'
import { RunManager } from '../src/run-manager.js'
import { DaemonServer } from '../src/server.js'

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

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  throw new Error('condition was not met in time')
}

type Behavior = (input: ProviderRunInput) => Promise<ProviderResult>

interface FakeProviderOptions {
  label?: string
  extends?: ProviderExtends
  description?: string
  models?: ProviderDescriptorBase['models']
  modes?: ProviderDescriptorBase['modes']
  thinkingOptions?: ProviderDescriptorBase['thinking_options']
  status?: ProviderStatus
  capabilities?: ProviderCapabilities
}

class FakeProvider implements AgentProvider {
  calls: ProviderRunInput[] = []
  behavior: Behavior
  readonly status: ProviderStatus
  readonly capabilities: ProviderCapabilities
  readonly descriptorBase: ProviderDescriptorBase

  constructor(
    readonly name: string,
    behavior: Behavior,
    options: FakeProviderOptions = {},
  ) {
    this.behavior = behavior
    this.descriptorBase = {
      id: name,
      label: options.label ?? name,
      extends: options.extends ?? 'claude',
      ...(options.description ? { description: options.description } : {}),
      models: options.models ?? [],
      modes: options.modes ?? [],
      thinking_options: options.thinkingOptions ?? [],
    }
    this.status = options.status ?? availableProviderStatus()
    this.capabilities = options.capabilities ?? NATIVE_PROVIDER_CAPABILITIES
  }

  describe(): ProviderDescriptor {
    return describeProvider(this.descriptorBase, this.status, this.capabilities)
  }

  run(input: ProviderRunInput): Promise<ProviderResult> {
    this.calls.push(input)
    return this.behavior(input)
  }
}

function okResult(answer = 'ok'): ProviderResult {
  return {
    text: JSON.stringify({ answer }),
    structured_output: { answer },
    usage: { input_tokens: 3, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 5 },
    provider_meta: { fake: true },
  }
}

function hangingBehavior(input: ProviderRunInput): Promise<ProviderResult> {
  return new Promise<ProviderResult>((_, reject) => {
    input.signal.addEventListener('abort', () => reject(abortToError(input.signal.reason)), { once: true })
  })
}

interface Fixture {
  port: number
  credential: string
  config: DaemonConfig
  server: DaemonServer
  runManager: RunManager
  registry: ChildRegistry
  providers: Map<string, AgentProvider>
  events: Array<{ event: string; fields: Record<string, unknown> }>
  close(): Promise<void>
}

async function startFixture(
  providers: AgentProvider[],
  options: {
    maxConcurrency?: number
    maxBodyBytes?: number
    streamPingIntervalMs?: number
    resultTtlMs?: number
    useRealProviders?: boolean
    env?: Record<string, string>
  } = {},
): Promise<Fixture> {
  const dir = tempDir('server')
  const config = resolveConfig({
    SKIPLEC_DAEMON_STATE_DIR: dir,
    SKIPLEC_DAEMON_PORT: '0',
    SKIPLEC_DAEMON_LISTEN: '127.0.0.1',
    ...(options.maxConcurrency ? { SKIPLEC_DAEMON_MAX_CONCURRENCY: String(options.maxConcurrency) } : {}),
    ...(options.maxBodyBytes ? { SKIPLEC_DAEMON_MAX_BODY_BYTES: String(options.maxBodyBytes) } : {}),
    ...(options.env ?? {}),
  })
  config.port = 0
  config.maxConcurrency = options.maxConcurrency ?? 2
  config.maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024
  const credential = 'test-credential-value-for-tests'
  const registry = new ChildRegistry(config.childrenFile)
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log: Logger = (event, fields) => events.push({ event, fields: fields ?? {} })
  const providerList = options.useRealProviders ? [...createProviders(config).values()] : providers
  const providerMap = new Map<string, AgentProvider>()
  for (const provider of providerList) providerMap.set(provider.name, provider)
  const runManager = new RunManager({
    config,
    providers: providerMap,
    registry,
    log,
    ...(options.resultTtlMs !== undefined ? { resultTtlMs: options.resultTtlMs } : {}),
  })
  const server = new DaemonServer({
    config,
    credential,
    runManager,
    log,
    startedAt: new Date().toISOString(),
    workerPid: process.pid,
    providers: providerMap,
    hosts: ['127.0.0.1'],
    ...(options.streamPingIntervalMs ? { streamPingIntervalMs: options.streamPingIntervalMs } : {}),
  })
  const started = await server.start()
  return {
    port: started.port,
    credential,
    config,
    server,
    runManager,
    registry,
    providers: providerMap,
    events,
    async close() {
      await server.stop()
      await runManager.shutdown()
    },
  }
}

interface CallOptions {
  body?: unknown
  rawBody?: string
  credential?: string | null
  host?: string
  headers?: Record<string, string>
}

function call(
  fixture: Fixture,
  method: string,
  pathname: string,
  options: CallOptions = {},
): Promise<{ status: number; body: any }> {
  const payload = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body))
  const credential = options.credential === undefined ? fixture.credential : options.credential
  const headers: Record<string, string> = {
    Host: `${options.host ?? '127.0.0.1'}:${fixture.port}`,
    ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
    ...(payload !== undefined
      ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) }
      : {}),
    ...options.headers,
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: fixture.port, method, path: pathname, headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let body: unknown = undefined
          try {
            body = text ? JSON.parse(text) : undefined
          } catch {
            body = text
          }
          resolve({ status: res.statusCode ?? 0, body })
        })
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function runBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    protocol_version: 2,
    run_id: 'run-1',
    provider: 'claude',
    model: 'claude-haiku-5-5',
    prompt: 'hello',
    ...overrides,
  }
}

test('server: host whitelist, credential checks and health without provider probing', async () => {
  const provider = new FakeProvider('claude', async () => okResult(), {
    status: { available: false, code: 'not_signed_in', reason: 'Sign in first.' },
  })
  const fixture = await startFixture([provider])
  try {
    const wrongHost = await call(fixture, 'GET', '/v1/health', { host: 'evil.example' })
    assert.equal(wrongHost.status, 403)
    assert.equal(wrongHost.body.error.code, 'forbidden_host')

    const dockerHost = await call(fixture, 'GET', '/v1/health', { host: 'host.docker.internal' })
    assert.equal(dockerHost.status, 200)
    assert.equal(dockerHost.body.ok, true)
    assert.equal(dockerHost.body.protocol_version, 2)
    assert.equal(dockerHost.body.providers, undefined)
    assert.deepEqual(dockerHost.body.provider_catalog, [
      {
        id: 'claude',
        label: 'claude',
        extends: 'claude',
        models: [],
        modes: [],
        thinking_options: [],
        status: { available: false, code: 'not_signed_in', reason: 'Sign in first.' },
        capabilities: { images: true, structured_output: 'native', streaming: true, sessions: true },
      },
    ])

    const missingAuth = await call(fixture, 'GET', '/v1/health', { credential: null })
    assert.equal(missingAuth.status, 401)
    assert.equal(missingAuth.body.error.code, 'unauthorized')
    const wrongAuth = await call(fixture, 'GET', '/v1/health', { credential: 'wrong-value' })
    assert.equal(wrongAuth.status, 401)
    const headerAuth = await call(fixture, 'GET', '/v1/health', {
      credential: null,
      headers: { 'X-Skiplec-Daemon-Credential': fixture.credential },
    })
    assert.equal(headerAuth.status, 200)
    assert.equal(provider.calls.length, 0, 'health does not probe providers')
  } finally {
    await fixture.close()
  }
})

test('server: unauthenticated requests are rate limited per client address', async () => {
  const fixture = await startFixture([new FakeProvider('claude', async () => okResult())])
  try {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const failed = await call(fixture, 'GET', '/v1/health', { credential: 'wrong-value' })
      assert.equal(failed.status, 401)
    }
    const limited = await call(fixture, 'GET', '/v1/health')
    assert.equal(limited.status, 429)
    assert.equal(limited.body.error.code, 'rate_limited')
    assert.equal(limited.body.error.retryable, true)
    assert.ok(limited.body.error.details.retry_after_sec >= 1)
    assert.equal(fixture.events.some((entry) => entry.event === 'auth_rate_limited'), true)
  } finally {
    await fixture.close()
  }
})

test('server: handshake checks protocol version and reports client identity', async () => {
  const fixture = await startFixture([new FakeProvider('claude', async () => okResult())])
  try {
    const ok = await call(fixture, 'POST', '/v1/handshake', {
      body: {
        protocol_version: 2,
        client: { name: 'skiplec-test', title: 'Skiplec Test', version: '1.2.3' },
      },
    })
    assert.equal(ok.status, 200)
    assert.equal(ok.body.protocol_version, 2)
    assert.equal(ok.body.providers, undefined)
    assert.deepEqual(ok.body.limits, { max_concurrent_runs: 2, default_timeout_sec: 600 })
    assert.deepEqual(
      ok.body.provider_catalog.map((entry: ProviderDescriptor) => entry.id),
      ['claude'],
    )
    assert.deepEqual(
      ok.body.provider_catalog.map((entry: ProviderDescriptor) => Object.keys(entry)),
      [['id', 'label', 'extends', 'models', 'modes', 'thinking_options', 'status', 'capabilities']],
    )
    assert.deepEqual(ok.body.provider_catalog[0].status, { available: true, code: '', reason: '' })
    assert.deepEqual(ok.body.provider_catalog[0].capabilities, {
      images: true,
      structured_output: 'native',
      streaming: true,
      sessions: true,
    })
    assert.equal(fixture.events.some((entry) => entry.event === 'client_handshake'), true)

    const mismatch = await call(fixture, 'POST', '/v1/handshake', {
      body: { protocol_version: 99, client: { name: 'old-client', version: '0.9.0' } },
    })
    assert.equal(mismatch.status, 400)
    assert.equal(mismatch.body.error.code, 'protocol_version_mismatch')
    assert.deepEqual(mismatch.body.error.details, {
      daemon_protocol_version: 2,
      client_protocol_version: 99,
    })

    const invalid = await call(fixture, 'POST', '/v1/handshake', {
      body: { protocol_version: 2, client: { name: '', version: '1' } },
    })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.body.error.code, 'invalid_request')
  } finally {
    await fixture.close()
  }
})

test('server: handshake publishes custom ACP descriptors without command or env values', async () => {
  const dir = tempDir('providers')
  const providersFile = path.join(dir, 'providers.json')
  const secret = 'fixture-private-agent-value'
  fs.writeFileSync(
    providersFile,
    JSON.stringify({
      providers: {
        'my-agent': {
          extends: 'acp',
          label: 'My Agent',
          description: 'Custom ACP harness',
          command: ['my-agent-binary', 'acp'],
          env: { MY_AGENT_TOKEN: secret },
          models: [
            { id: 'model-a', label: 'Model A', thinkingOptions: [{ id: 'high', label: 'High' }] },
          ],
          modes: [{ id: 'default', label: 'Default' }],
          thinkingOptions: [{ id: 'high', label: 'High' }],
        },
      },
    }),
  )
  const fixture = await startFixture([], {
    useRealProviders: true,
    env: {
      SKIPLEC_DAEMON_PROVIDERS_FILE: providersFile,
      SKIPLEC_CLAUDE_BIN: path.join(dir, 'missing-claude'),
      SKIPLEC_CODEX_BIN: path.join(dir, 'missing-codex'),
      SKIPLEC_AGY_BIN: path.join(dir, 'missing-agy'),
    },
  })
  try {
    const response = await call(fixture, 'POST', '/v1/handshake', {
      body: { protocol_version: 2, client: { name: 'skiplec-test', version: '1.2.3' } },
    })
    assert.equal(response.status, 200)
    const serialized = JSON.stringify(response.body)
    assert.equal(serialized.includes(secret), false)
    assert.equal(serialized.includes('my-agent-binary'), false)
    assert.equal(serialized.includes('command'), false)
    assert.equal(serialized.includes('env'), false)
    assert.deepEqual(
      (response.body as { provider_catalog: ProviderDescriptor[] }).provider_catalog.map((entry) => entry.id),
      ['claude', 'codex', 'antigravity', 'my-agent'],
    )
    const catalog = (response.body as { provider_catalog: ProviderDescriptor[] }).provider_catalog
    const claude = catalog[0]
    assert.equal(claude.id, 'claude')
    assert.deepEqual(claude.status, {
      available: false,
      code: 'not_installed',
      reason: claude.status.reason,
    })
    assert.match(claude.status.reason, /SKIPLEC_CLAUDE_BIN/)
    const codex = catalog[1]
    assert.equal(codex.id, 'codex')
    assert.deepEqual(codex.status, {
      available: false,
      code: 'not_installed',
      reason: codex.status.reason,
    })
    assert.match(codex.status.reason, /SKIPLEC_CODEX_BIN/)
    const antigravity = catalog[2]
    assert.equal(antigravity.id, 'antigravity')
    assert.equal(antigravity.status.available, false)
    assert.equal(antigravity.status.code, 'not_installed')
    assert.match(antigravity.status.reason, /SKIPLEC_AGY_BIN/)
    assert.deepEqual(antigravity.capabilities, {
      images: false,
      structured_output: 'prompted',
      streaming: true,
      sessions: true,
    })
    const custom = catalog[3]
    assert.equal(custom.id, 'my-agent')
    assert.equal(custom.label, 'My Agent')
    assert.equal(custom.extends, 'acp')
    assert.equal(custom.description, 'Custom ACP harness')
    assert.deepEqual(custom.models, [
      { id: 'model-a', label: 'Model A', thinking_options: [{ id: 'high', label: 'High' }] },
    ])
    assert.deepEqual(custom.modes, [{ id: 'default', label: 'Default' }])
    assert.deepEqual(custom.thinking_options, [{ id: 'high', label: 'High' }])
    assert.equal(custom.status.available, false)
    assert.equal(custom.status.code, 'not_installed')
    assert.match(custom.status.reason, /providers\.json/)
    assert.deepEqual(custom.capabilities, {
      images: false,
      structured_output: 'prompted',
      streaming: true,
      sessions: true,
    })

    for (const provider of ['antigravity', 'my-agent']) {
      const rejected = await call(fixture, 'POST', '/v1/runs', {
        body: runBody({ provider, model: 'model-a', run_id: `run-${provider}` }),
      })
      assert.equal(rejected.status, 503)
      assert.equal(rejected.body.error.code, 'provider_unavailable')
    }
  } finally {
    await fixture.close()
  }
})

test('server: run returns structured output, usage, provider metadata and status history', async () => {
  const provider = new FakeProvider('claude', async (input) => {
    assert.equal(input.runId, 'run-structured')
    assert.equal(input.model, 'claude-haiku-5-5')
    assert.equal(input.prompt, 'hello')
    assert.equal(input.maxTurns, 1)
    assert.deepEqual(input.outputSchema, {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    })
    assert.deepEqual(input.systemPrompt, 'be useful')
    assert.equal(input.effort, 'low')
    return okResult('structured')
  })
  const fixture = await startFixture([provider])
  try {
    const response = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({
        run_id: 'run-structured',
        system_prompt: 'be useful',
        effort: 'low',
        output_schema: {
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
          additionalProperties: false,
        },
        client: { name: 'skiplec-test', version: '1.2.3' },
      }),
    })
    assert.equal(response.status, 200)
    const body = response.body as RunResponse
    assert.equal(body.run_id, 'run-structured')
    assert.equal(body.provider, 'claude')
    assert.equal(body.model, 'claude-haiku-5-5')
    assert.deepEqual(body.structured_output, { answer: 'structured' })
    assert.equal(body.text, JSON.stringify({ answer: 'structured' }))
    assert.equal(body.usage.total_tokens, 5)
    assert.equal(typeof body.duration_ms, 'number')
    assert.deepEqual(body.client_identity, { name: 'skiplec-test', version: '1.2.3' })
    assert.deepEqual(body.provider_meta, { fake: true })

    const status = await call(fixture, 'GET', '/v1/runs/run-structured')
    assert.equal(status.status, 200)
    assert.equal(status.body.status, 'completed')
    assert.equal(status.body.run_id, 'run-structured')

    const missing = await call(fixture, 'GET', '/v1/runs/no-such-run')
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'run_not_found')

    const events = fixture.events.map((entry) => entry.event)
    assert.ok(events.includes('run_started'))
    assert.ok(events.includes('run_completed'))
    assert.equal(provider.calls.length, 1)
  } finally {
    await fixture.close()
  }
})

test('server: provider failures keep explicit codes, retryable flags and HTTP statuses', async () => {
  const errors = [
    { code: 'provider_rate_limited', status: 429, retryable: true },
    { code: 'provider_quota_exhausted', status: 429, retryable: false },
    { code: 'provider_auth_error', status: 502, retryable: false },
    { code: 'provider_permission_denied', status: 502, retryable: false },
    { code: 'capability_unsupported', status: 400, retryable: false },
    { code: 'provider_unavailable', status: 503, retryable: false },
    { code: 'provider_error', status: 502, retryable: false },
  ] as const
  for (const entry of errors) {
    const provider = new FakeProvider('codex', async () => {
      throw new DaemonError(entry.code, `${entry.code} message`, { retryable: entry.retryable })
    })
    const fixture = await startFixture([provider])
    try {
      const response = await call(fixture, 'POST', '/v1/runs', {
        body: runBody({ provider: 'codex', model: 'gpt-5.6-luna', run_id: `fail-${entry.code}` }),
      })
      assert.equal(response.status, entry.status)
      assert.equal(response.body.error.code, entry.code)
      assert.equal(response.body.error.retryable, entry.retryable)
      const status = await call(fixture, 'GET', `/v1/runs/fail-${entry.code}`)
      assert.equal(status.body.status, 'failed')
      assert.equal(status.body.error.code, entry.code)
    } finally {
      await fixture.close()
    }
  }
})

test('server: unexpected provider exceptions are redacted provider_error responses', async () => {
  const provider = new FakeProvider('claude', async () => {
    throw new Error('boom api_key=secret-value')
  })
  const fixture = await startFixture([provider])
  try {
    const response = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-boom' }),
    })
    assert.equal(response.status, 502)
    assert.equal(response.body.error.code, 'provider_error')
    assert.equal(response.body.error.message.includes('secret-value'), false)
  } finally {
    await fixture.close()
  }
})

test('server: validates run requests, rejects malformed JSON and enforces body size', async () => {
  const fixture = await startFixture([new FakeProvider('claude', async () => okResult())], { maxBodyBytes: 1024 })
  try {
    const badJson = await call(fixture, 'POST', '/v1/runs', { rawBody: '{not json' })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.body.error.code, 'invalid_request')

    const oversized = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ prompt: 'x'.repeat(2000) }),
    })
    assert.equal(oversized.status, 413)
    assert.equal(oversized.body.error.code, 'payload_too_large')

    const invalidCases: Array<Record<string, unknown>> = [
      runBody({ protocol_version: 1 }),
      runBody({ provider: 'Bad_Id' }),
      runBody({ provider: '' }),
      runBody({ provider: 42 }),
      runBody({ stream: 'yes' }),
      runBody({ model: '' }),
      runBody({ prompt: 42 }),
      runBody({ output_schema: [] }),
      runBody({ timeout_sec: 0 }),
      runBody({ max_turns: 21 }),
      runBody({ run_id: 'bad id!' }),
      runBody({ client: { name: 'x' } }),
    ]
    for (const body of invalidCases) {
      const response = await call(fixture, 'POST', '/v1/runs', { body })
      assert.equal(response.status, 400, JSON.stringify(body))
      assert.ok(['invalid_request', 'protocol_version_mismatch'].includes(response.body.error.code))
    }
    const protocol = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ protocol_version: 1 }),
    })
    assert.equal(protocol.body.error.code, 'protocol_version_mismatch')

    const unknown = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ provider: 'ghost' }),
    })
    assert.equal(unknown.status, 400)
    assert.equal(unknown.body.error.code, 'invalid_request')
    assert.match(unknown.body.error.message, /Unknown provider "ghost"/)
    assert.match(unknown.body.error.message, /claude/)
    assert.deepEqual(unknown.body.error.details, { available_providers: ['claude'] })
    const notFound = await call(fixture, 'GET', '/v1/nope')
    assert.equal(notFound.status, 404)
    assert.equal(notFound.body.error.code, 'not_found')
  } finally {
    await fixture.close()
  }
})

test('server: duplicate active run and concurrency limit return explicit 409/429', async () => {
  const provider = new FakeProvider('claude', hangingBehavior)
  const fixture = await startFixture([provider], { maxConcurrency: 1 })
  try {
    const firstPromise = call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-active', timeout_sec: 30 }),
    })
    await waitFor(() => provider.calls.length === 1)
    const duplicate = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-active', timeout_sec: 30 }),
    })
    assert.equal(duplicate.status, 409)
    assert.equal(duplicate.body.error.code, 'duplicate_run')

    const limit = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-second', timeout_sec: 30 }),
    })
    assert.equal(limit.status, 429)
    assert.equal(limit.body.error.code, 'concurrency_limit')
    assert.equal(limit.body.error.retryable, true)

    const cancelled = await call(fixture, 'DELETE', '/v1/runs/run-active')
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.body.cancelled, true)
    const first = await firstPromise
    assert.equal(first.status, 499)
    assert.equal(first.body.error.code, 'cancelled')
    assert.equal(provider.calls[0].signal.aborted, true)
  } finally {
    await fixture.close()
  }
})

test('server: DELETE cancels an active run and reports unknown runs', async () => {
  const provider = new FakeProvider('claude', hangingBehavior)
  const fixture = await startFixture([provider])
  try {
    const runPromise = call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-cancel', timeout_sec: 30 }),
    })
    await waitFor(() => provider.calls.length === 1)
    const running = await call(fixture, 'GET', '/v1/runs/run-cancel')
    assert.equal(running.body.status, 'running')

    const cancelled = await call(fixture, 'DELETE', '/v1/runs/run-cancel')
    assert.equal(cancelled.status, 200)
    assert.deepEqual(cancelled.body, { run_id: 'run-cancel', cancelled: true, status: 'cancelled' })
    const runResponse = await runPromise
    assert.equal(runResponse.status, 499)
    assert.equal(runResponse.body.error.code, 'cancelled')
    assert.equal(provider.calls[0].signal.reason, 'cancelled')

    const after = await call(fixture, 'GET', '/v1/runs/run-cancel')
    assert.equal(after.body.status, 'cancelled')
    const missing = await call(fixture, 'DELETE', '/v1/runs/no-such-run')
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'run_not_found')
  } finally {
    await fixture.close()
  }
})

test('server: timeout aborts the provider and returns 504 with timed_out status', async () => {
  const provider = new FakeProvider('claude', hangingBehavior)
  const fixture = await startFixture([provider])
  try {
    const response = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-timeout', timeout_sec: 0.1 }),
    })
    assert.equal(response.status, 504)
    assert.equal(response.body.error.code, 'timeout')
    assert.equal(response.body.error.message, 'Run timed out in the Skiplec daemon')
    assert.equal(provider.calls[0].signal.aborted, true)
    assert.equal(provider.calls[0].signal.reason, 'timeout')
    const status = await call(fixture, 'GET', '/v1/runs/run-timeout')
    assert.equal(status.body.status, 'timed_out')
  } finally {
    await fixture.close()
  }
})

test('server: client disconnect cancels the active run', async () => {
  const provider = new FakeProvider('codex', hangingBehavior)
  const fixture = await startFixture([provider])
  try {
    const payload = JSON.stringify(runBody({ provider: 'codex', model: 'gpt-5.6-luna', run_id: 'run-disconnect' }))
    const req = http.request({
      host: '127.0.0.1',
      port: fixture.port,
      method: 'POST',
      path: '/v1/runs',
      headers: {
        Host: `127.0.0.1:${fixture.port}`,
        Authorization: `Bearer ${fixture.credential}`,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
      },
    })
    req.on('error', () => undefined)
    req.write(payload)
    req.end()
    await waitFor(() => provider.calls.length === 1)
    req.destroy()
    await waitFor(() => provider.calls[0].signal.aborted === true)
    assert.equal(provider.calls[0].signal.reason, 'client_disconnected')
    await waitFor(() => fixture.runManager.getStatus('run-disconnect')?.status === 'cancelled')
  } finally {
    await fixture.close()
  }
})

test('server: completed runs expose their result from GET until the result TTL expires', async () => {
  const provider = new FakeProvider('claude', async () => okResult('retained'))
  const fixture = await startFixture([provider])
  try {
    const plain = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-retain-json' }),
    })
    assert.equal(plain.status, 200)
    const plainStatus = await call(fixture, 'GET', '/v1/runs/run-retain-json')
    assert.equal(plainStatus.status, 200)
    assert.equal(plainStatus.body.status, 'completed')
    assert.deepEqual(plainStatus.body.result, plain.body)

    const streamed = await rawPost(fixture, runBody({ run_id: 'run-retain-stream', stream: true }))
    assert.equal(streamed.status, 200)
    const resultLine = parseLines(streamed.text).find((line) => line.type === 'result')
    assert.ok(resultLine)
    const streamResult = { ...resultLine }
    delete streamResult.type
    const streamStatus = await call(fixture, 'GET', '/v1/runs/run-retain-stream')
    assert.equal(streamStatus.status, 200)
    assert.equal(streamStatus.body.status, 'completed')
    assert.deepEqual(streamStatus.body.result, streamResult)
  } finally {
    await fixture.close()
  }

  const expiring = await startFixture([new FakeProvider('claude', async () => okResult('expiring'))], {
    resultTtlMs: 500,
  })
  try {
    const response = await call(expiring, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-retain-ttl' }),
    })
    assert.equal(response.status, 200)
    const before = await call(expiring, 'GET', '/v1/runs/run-retain-ttl')
    assert.deepEqual(before.body.result, response.body)
    await waitFor(() => expiring.runManager.getStatus('run-retain-ttl')?.result === undefined)
    const after = await call(expiring, 'GET', '/v1/runs/run-retain-ttl')
    assert.equal(after.status, 200)
    assert.equal(after.body.status, 'completed')
    assert.equal(after.body.result, undefined)
  } finally {
    await expiring.close()
  }
})


function rawPost(
  fixture: Fixture,
  body: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: fixture.port,
        method: 'POST',
        path: '/v1/runs',
        headers: {
          Host: `127.0.0.1:${fixture.port}`,
          Authorization: `Bearer ${fixture.credential}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function parseLines(text: string): Array<Record<string, unknown>> {
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

test('server: validates images and rejects images for providers without image capability', async () => {
  const provider = new FakeProvider('claude', async (input) => {
    assert.ok(input.images)
    return okResult('images')
  })
  const fixture = await startFixture([provider])
  const base64 = Buffer.from('png-bytes').toString('base64')
  try {
    const valid = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({
        run_id: 'run-images',
        images: [
          { media_type: 'image/png', data: base64 },
          { media_type: 'image/webp', data: base64 },
        ],
      }),
    })
    assert.equal(valid.status, 200)
    assert.equal(provider.calls[0].images?.length, 2)
    assert.deepEqual(provider.calls[0].images?.[0], { media_type: 'image/png', data: base64 })

    const atLimit = await call(fixture, 'POST', '/v1/runs', {
      body: runBody({
        run_id: 'run-images-limit',
        images: Array.from({ length: 20 }, () => ({ media_type: 'image/jpeg', data: base64 })),
      }),
    })
    assert.equal(atLimit.status, 200)
    assert.equal(provider.calls[1].images?.length, 20)

    const invalidCases: Array<[string, unknown]> = [
      ['not array', 'abc'],
      ['too many', Array.from({ length: 21 }, () => ({ media_type: 'image/png', data: base64 }))],
      ['unsupported media type', [{ media_type: 'image/bmp', data: base64 }]],
      ['missing media type', [{ data: base64 }]],
      ['non-base64 data', [{ media_type: 'image/png', data: 'not base64!' }]],
      ['unpadded base64', [{ media_type: 'image/png', data: 'abc' }]],
      ['empty data', [{ media_type: 'image/png', data: '' }]],
      ['entry not object', ['image']],
    ]
    for (const [name, images] of invalidCases) {
      const response = await call(fixture, 'POST', '/v1/runs', {
        body: runBody({ run_id: 'run-bad-images', images }),
      })
      assert.equal(response.status, 400, name)
      assert.equal(response.body.error.code, 'invalid_request', name)
    }
    assert.equal(provider.calls.length, 2)
  } finally {
    await fixture.close()
  }

  const textOnly = new FakeProvider('text-only', async () => okResult(), {
    label: 'Text Only',
    capabilities: { images: false, structured_output: 'prompted', streaming: false, sessions: false },
  })
  const second = await startFixture([textOnly])
  try {
    const rejected = await call(second, 'POST', '/v1/runs', {
      body: runBody({
        provider: 'text-only',
        run_id: 'run-no-images',
        images: [{ media_type: 'image/png', data: base64 }],
      }),
    })
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.error.code, 'capability_unsupported')
    assert.match(rejected.body.error.message, /Text Only/)
    assert.match(rejected.body.error.message, /text-only/)
    assert.match(rejected.body.error.message, /does not accept images/)
    assert.equal(textOnly.calls.length, 0)

    const plain = await call(second, 'POST', '/v1/runs', {
      body: runBody({ provider: 'text-only', run_id: 'run-text' }),
    })
    assert.equal(plain.status, 200)
  } finally {
    await second.close()
  }
})

test('server: streaming run returns NDJSON text deltas and the final result', async () => {
  const provider = new FakeProvider('claude', async (input) => {
    input.onText?.('Hel')
    input.onText?.('lo')
    return okResult('streamed')
  })
  const fixture = await startFixture([provider], { streamPingIntervalMs: 20 })
  try {
    const response = await rawPost(fixture, runBody({ run_id: 'run-stream', stream: true }))
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-type'], 'application/x-ndjson')
    assert.equal(response.headers['cache-control'], 'no-store')
    const lines = parseLines(response.text)
    assert.deepEqual(
      lines.filter((line) => line.type === 'text').map((line) => line.text),
      ['Hel', 'lo'],
    )
    for (const line of lines) {
      assert.ok(['text', 'ping', 'result'].includes(line.type as string), JSON.stringify(line))
    }
    const resultLine = lines.at(-1)
    assert.equal(resultLine?.type, 'result')
    assert.equal(lines.filter((line) => line.type === 'result').length, 1)
    const body = resultLine as unknown as { run_id: string; provider: string; text: string; usage: { total_tokens: number } }
    assert.equal(body.run_id, 'run-stream')
    assert.equal(body.provider, 'claude')
    assert.equal(body.text, JSON.stringify({ answer: 'streamed' }))
    assert.equal(body.usage.total_tokens, 5)
    assert.equal(fixture.events.some((entry) => entry.event === 'run_completed'), true)
  } finally {
    await fixture.close()
  }
})

test('server: streaming run emits pings while running and cancels with an error line', async () => {
  const provider = new FakeProvider('claude', hangingBehavior)
  const fixture = await startFixture([provider], { streamPingIntervalMs: 20 })
  try {
    const payload = JSON.stringify(runBody({ run_id: 'run-ping', stream: true, timeout_sec: 30 }))
    let cancelled = false
    const done = new Promise<{ status: number; headers: http.IncomingHttpHeaders; lines: Array<Record<string, unknown>> }>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: fixture.port,
            method: 'POST',
            path: '/v1/runs',
            headers: {
              Host: `127.0.0.1:${fixture.port}`,
              Authorization: `Bearer ${fixture.credential}`,
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload)),
            },
          },
          (res) => {
            let buffer = ''
            const lines: Array<Record<string, unknown>> = []
            res.on('data', (chunk: Buffer) => {
              buffer += chunk.toString('utf8')
              let newline = buffer.indexOf('\n')
              while (newline >= 0) {
                const line = buffer.slice(0, newline).trim()
                buffer = buffer.slice(newline + 1)
                if (line) lines.push(JSON.parse(line) as Record<string, unknown>)
                newline = buffer.indexOf('\n')
              }
              if (!cancelled && lines.filter((line) => line.type === 'ping').length >= 2) {
                cancelled = true
                void call(fixture, 'DELETE', '/v1/runs/run-ping').then((cancelledResponse) => {
                  assert.equal(cancelledResponse.status, 200)
                  assert.equal(cancelledResponse.body.cancelled, true)
                })
              }
            })
            res.on('end', () => {
              resolve({ status: res.statusCode ?? 0, headers: res.headers, lines })
            })
          },
        )
        req.on('error', reject)
        req.write(payload)
        req.end()
      },
    )
    const response = await done
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-type'], 'application/x-ndjson')
    assert.ok(response.lines.filter((line) => line.type === 'ping').length >= 2)
    assert.deepEqual(response.lines.at(-1), {
      type: 'error',
      error: { code: 'cancelled', message: 'Run was cancelled', retryable: false },
    })
  } finally {
    await fixture.close()
  }
})

test('server: streaming run reports a mid-run provider failure as an error line', async () => {
  const provider = new FakeProvider('codex', async (input) => {
    input.onText?.('partial')
    throw new DaemonError('provider_rate_limited', 'slow down', { retryable: true })
  })
  const fixture = await startFixture([provider])
  try {
    const response = await rawPost(
      fixture,
      runBody({ provider: 'codex', model: 'gpt-5.6-luna', run_id: 'run-stream-fail', stream: true }),
    )
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-type'], 'application/x-ndjson')
    const lines = parseLines(response.text)
    assert.deepEqual(
      lines.filter((line) => line.type === 'text' || line.type === 'error'),
      [
        { type: 'text', text: 'partial' },
        {
          type: 'error',
          error: { code: 'provider_rate_limited', message: 'slow down', retryable: true },
        },
      ],
    )
    assert.equal(lines.at(-1)?.type, 'error')
    const status = await call(fixture, 'GET', '/v1/runs/run-stream-fail')
    assert.equal(status.body.status, 'failed')
    assert.equal(status.body.error.code, 'provider_rate_limited')
  } finally {
    await fixture.close()
  }
})

test('server: streaming request validation and pre-start errors stay plain JSON HTTP', async () => {
  const provider = new FakeProvider('claude', hangingBehavior)
  const fixture = await startFixture([provider], { maxConcurrency: 1 })
  try {
    const invalid = await rawPost(fixture, runBody({ run_id: 'run-stream-invalid', stream: true, provider: 'Bad_Id' }))
    assert.equal(invalid.status, 400)
    assert.match(String(invalid.headers['content-type']), /application\/json/)
    assert.equal(JSON.parse(invalid.text).error.code, 'invalid_request')

    const firstRun = call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-stream-active', timeout_sec: 30 }),
    })
    await waitFor(() => provider.calls.length === 1)
    const duplicate = await rawPost(
      fixture,
      runBody({ run_id: 'run-stream-active', stream: true, timeout_sec: 30 }),
    )
    assert.equal(duplicate.status, 409)
    assert.match(String(duplicate.headers['content-type']), /application\/json/)
    assert.equal(JSON.parse(duplicate.text).error.code, 'duplicate_run')
    const limit = await rawPost(fixture, runBody({ run_id: 'run-stream-second', stream: true, timeout_sec: 30 }))
    assert.equal(limit.status, 429)
    assert.match(String(limit.headers['content-type']), /application\/json/)
    assert.equal(JSON.parse(limit.text).error.code, 'concurrency_limit')

    await call(fixture, 'DELETE', '/v1/runs/run-stream-active')
    const first = await firstRun
    assert.equal(first.status, 499)
    assert.equal(first.body.error.code, 'cancelled')
  } finally {
    await fixture.close()
  }
})

test(
  'server: client disconnect during a streaming run cancels it and terminates the provider child',
  { timeout: 10_000 },
  async () => {
    const dir = tempDir('stream-disconnect-child')
    const script = path.join(dir, 'sleep.mjs')
    fs.writeFileSync(
      script,
      "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000)",
    )
    const pidFile = path.join(dir, 'child.pid')
    const provider = new FakeProvider('claude', (input) => {
      const child = spawn(process.execPath, [script, pidFile], { detached: true, stdio: 'ignore' })
      if (child.pid) input.registerChild(child.pid)
      return new Promise<ProviderResult>((_, reject) => {
        input.signal.addEventListener('abort', () => reject(abortToError(input.signal.reason)), { once: true })
      })
    })
    const fixture = await startFixture([provider])
    try {
      const payload = JSON.stringify(runBody({ run_id: 'run-stream-disconnect', stream: true, timeout_sec: 30 }))
      const req = http.request({
        host: '127.0.0.1',
        port: fixture.port,
        method: 'POST',
        path: '/v1/runs',
        headers: {
          Host: `127.0.0.1:${fixture.port}`,
          Authorization: `Bearer ${fixture.credential}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        },
      })
      req.on('error', () => undefined)
      req.on('response', (res) => {
        res.on('data', () => undefined)
        res.on('error', () => undefined)
      })
      req.write(payload)
      req.end()
      await waitFor(() => fs.existsSync(pidFile))
      const childPid = Number(fs.readFileSync(pidFile, 'utf8'))
      assert.equal(isPidAlive(childPid), true)
      req.destroy()
      await waitFor(() => provider.calls.length === 1 && provider.calls[0].signal.aborted)
      assert.equal(provider.calls[0].signal.reason, 'client_disconnected')
      await waitFor(() => !isPidAlive(childPid))
      await waitFor(() => fixture.runManager.getStatus('run-stream-disconnect')?.status === 'cancelled')
    } finally {
      await fixture.close()
    }
  },
)

function rawStream(
  fixture: Fixture,
  body: unknown,
  onLine?: (line: Record<string, unknown>) => void,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; lines: Array<Record<string, unknown>> }> {
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: fixture.port,
        method: 'POST',
        path: '/v1/runs',
        headers: {
          Host: `127.0.0.1:${fixture.port}`,
          Authorization: `Bearer ${fixture.credential}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        let buffer = ''
        const lines: Array<Record<string, unknown>> = []
        res.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8')
          let newline = buffer.indexOf('\n')
          while (newline >= 0) {
            const text = buffer.slice(0, newline).trim()
            buffer = buffer.slice(newline + 1)
            if (text) {
              const line = JSON.parse(text) as Record<string, unknown>
              lines.push(line)
              onLine?.(line)
            }
            newline = buffer.indexOf('\n')
          }
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, lines })
        })
      },
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

test('server: streaming tool call reaches the client and its result resumes the run', async () => {
  const tool = {
    name: 'note_read',
    description: 'Read a note',
    input_schema: { type: 'object', properties: { note_id: { type: 'string' } } },
  }
  const provider = new FakeProvider('claude', async (input) => {
    assert.ok(input.callTool)
    assert.deepEqual(input.tools, [tool])
    const result = await input.callTool('note_read', { note_id: 'n1' })
    assert.equal(result.is_error, undefined)
    const content = result.content[0]
    assert.equal(content.type, 'text')
    return okResult(`tool=${content.type === 'text' ? content.text : ''}`)
  })
  const fixture = await startFixture([provider])
  try {
    let toolCallLine: Record<string, unknown> | undefined
    let followUps = Promise.resolve()
    const response = await rawStream(
      fixture,
      runBody({ run_id: 'run-tool', stream: true, tools: [tool] }),
      (line) => {
        if (line.type !== 'tool_call') return
        toolCallLine = line
        followUps = followUps.then(async () => {
          const first = await call(fixture, 'POST', '/v1/runs/run-tool/tool-results', {
            body: {
              call_id: line.call_id,
              content: [{ type: 'text', text: 'note-body' }],
            },
          })
          assert.equal(first.status, 200)
          assert.deepEqual(first.body, { ok: true })
          const second = await call(fixture, 'POST', '/v1/runs/run-tool/tool-results', {
            body: {
              call_id: line.call_id,
              content: [{ type: 'text', text: 'note-body' }],
            },
          })
          assert.equal(second.status, 404)
          assert.equal(second.body.error.code, 'run_not_found')
        })
      },
    )
    assert.equal(response.status, 200)
    assert.ok(toolCallLine)
    assert.equal(toolCallLine.name, 'note_read')
    assert.deepEqual(toolCallLine.arguments, { note_id: 'n1' })
    assert.equal(typeof toolCallLine.call_id, 'string')
    assert.equal(
      response.lines.filter((line) => line.type === 'tool_call').length,
      1,
    )
    const resultLine = response.lines.at(-1)
    assert.equal(resultLine?.type, 'result')
    assert.match(String(resultLine?.text), /note-body/)
    await followUps
  } finally {
    await fixture.close()
  }
})

test('server: cancelling a run while it waits for a tool result rejects the callTool promise', async () => {
  let callToolError: unknown
  const provider = new FakeProvider('claude', async (input) => {
    try {
      await input.callTool!('note_read', {})
    } catch (error) {
      callToolError = error
      throw error
    }
    return okResult('unreachable')
  })
  const fixture = await startFixture([provider])
  try {
    let requestCancel: Promise<void> | undefined
    const response = await rawStream(
      fixture,
      runBody({
        run_id: 'run-tool-cancel',
        stream: true,
        tools: [{ name: 'note_read', description: 'Read a note', input_schema: { type: 'object' } }],
      }),
      (line) => {
        if (line.type !== 'tool_call' || requestCancel) return
        requestCancel = call(fixture, 'DELETE', '/v1/runs/run-tool-cancel').then((res) => {
          assert.equal(res.status, 200)
          assert.equal(res.body.cancelled, true)
        })
      },
    )
    assert.ok(requestCancel)
    await requestCancel
    assert.equal(response.lines.at(-1)?.type, 'error')
    assert.deepEqual((response.lines.at(-1)?.error as { code: string }).code, 'cancelled')
    await waitFor(() => callToolError !== undefined)
    assert.ok(callToolError instanceof DaemonError)
    assert.equal(callToolError.code, 'cancelled')
    const status = await call(fixture, 'GET', '/v1/runs/run-tool-cancel')
    assert.equal(status.body.status, 'cancelled')
  } finally {
    await fixture.close()
  }
})

test('server: rejects tool and session validation errors with 400', async () => {
  const fixture = await startFixture([new FakeProvider('claude', async () => okResult())])
  try {
    const tool = { name: 'note_read', description: 'Read a note', input_schema: { type: 'object' } }
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['non-stream tools', { tools: [tool] }],
      ['stream false tools', { stream: false, tools: [tool] }],
      ['duplicate tool names', { stream: true, tools: [tool, tool] }],
      ['invalid tool name', { stream: true, tools: [{ ...tool, name: 'bad name!' }] }],
      [
        'too many tools',
        {
          stream: true,
          tools: Array.from({ length: 65 }, (_, index) => ({ ...tool, name: `tool_${index}` })),
        },
      ],
      ['tool description not string', { stream: true, tools: [{ ...tool, description: 42 }] }],
      ['tool input_schema not object', { stream: true, tools: [{ ...tool, input_schema: [] }] }],
      ['tools not array', { stream: true, tools: tool }],
      ['invalid session id', { stream: true, session: { id: 'bad id!' } }],
      ['missing session id', { stream: true, session: {} }],
      ['session not object', { stream: true, session: 'sess' }],
      ['invalid session resume', { stream: true, session: { id: 'sess-1', resume: 'bad id!' } }],
    ]
    for (const [name, overrides] of invalidCases) {
      const response = await call(fixture, 'POST', '/v1/runs', {
        body: runBody({ run_id: 'run-bad-tools', ...overrides }),
      })
      assert.equal(response.status, 400, name)
      assert.equal(response.body.error.code, 'invalid_request', name)
    }
  } finally {
    await fixture.close()
  }
})

test('server: session and mode pass to the provider and the result line reports the saved session', async () => {
  const provider = new FakeProvider('claude', async (input) => {
    assert.equal(input.mode, 'plan')
    assert.deepEqual(input.session, { id: 'sess-1', resume: 'harness-prev' })
    return { ...okResult('session'), harness_session_id: 'harness-123' }
  })
  const fixture = await startFixture([provider])
  try {
    const response = await rawStream(
      fixture,
      runBody({
        run_id: 'run-session',
        stream: true,
        mode: 'plan',
        session: { id: 'sess-1', resume: 'harness-prev' },
      }),
    )
    assert.equal(response.status, 200)
    const resultLine = response.lines.at(-1)
    assert.equal(resultLine?.type, 'result')
    assert.deepEqual(resultLine?.session, { id: 'sess-1', harness_session_id: 'harness-123' })
  } finally {
    await fixture.close()
  }
})

test('server: shutdown cancels active runs and reaps recorded child groups', async () => {
  const provider = new FakeProvider('claude', hangingBehavior)
  const fixture = await startFixture([provider])
  const dir = tempDir('shutdown-child')
  const script = path.join(dir, 'sleep.mjs')
  fs.writeFileSync(script, "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], String(process.pid)); setInterval(()=>{}, 1000)")
  const pidFile = path.join(dir, 'pid')
  const child = spawn(process.execPath, [script, pidFile], { detached: true, stdio: 'ignore' })
  try {
    await waitFor(() => fs.existsSync(pidFile))
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'))
    fixture.registry.add(childPid)

    const runPromise = call(fixture, 'POST', '/v1/runs', {
      body: runBody({ run_id: 'run-shutdown', timeout_sec: 30 }),
    })
    await waitFor(() => provider.calls.length === 1)
    await fixture.server.stop(() => fixture.runManager.shutdown())
    const response = await runPromise
    assert.equal(response.status, 499)
    assert.equal(response.body.error.code, 'cancelled')
    assert.equal(provider.calls[0].signal.reason, 'shutdown')
    await waitFor(() => !isPidAlive(childPid))
    assert.deepEqual(fixture.registry.snapshot(), [])
  } finally {
    try {
      process.kill(-(child.pid as number), 'SIGKILL')
    } catch {
      // Already gone.
    }
    await fixture.close()
  }
})
