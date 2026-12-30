import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

import { resolveConfig, DEFAULT_MAX_CONCURRENCY, DEFAULT_PORT, DEFAULT_TIMEOUT_SEC } from '../src/config.js'
import { pendingCredentialPath, type CredentialSource } from '../src/credential-sync.js'
import { ensureCredential, readCredential } from '../src/credentials.js'
import { createLogger, redactText } from '../src/log.js'
import {
  HARNESS_HOME_MIGRATION_MARKER,
  LAYOUT_MIGRATION_MARKER,
  migrateLegacyDaemonLayout,
  migrateLegacyHarnessHomes,
} from '../src/migration.js'
import { isAllowedHost } from '../src/server.js'
import {
  abortToError,
  checkProtocolVersion,
  credentialsMatch,
  DaemonError,
  errorPayload,
  PROTOCOL_VERSION,
} from '../src/protocol.js'
import { createProviders } from '../src/daemon.js'
import { buildProviderCatalog, resolveProvidersFile } from '../src/providers/catalog.js'
import { CLAUDE_DISALLOWED_TOOLS } from '../src/providers/claude.js'
import { normalizeCodexOutputSchema } from '../src/providers/codex.js'
import {
  buildProviderEnv,
  createProviderSandbox,
  DEFAULT_RUN_PROVIDER_WRITE_LIMIT_BYTES,
  DEFAULT_RUN_WRITE_LIMIT_BYTES,
  directoryWriteUsage,
  denyToolPermission,
  MACOS_MACH_SERVICES,
  MACOS_SANDBOX_PATH,
  macosSandboxProfile,
  macRuntimePaths,
  resolveSandboxBinary,
  SANDBOX_ENV_ALLOWLIST,
  SANDBOX_PATH,
  SANDBOX_TMPFS_SIZE_BYTES,
  TOOL_PERMISSION_DENIED_MESSAGE,
} from '../src/policy.js'
import { classifyProviderFailure, withNextStep } from '../src/providers/errors.js'
import { makeUsage, type ProviderRunInput } from '../src/providers/types.js'
import { readPidFile, readStateFile, removeFileIfExists, writePidFile, writeStateFile } from '../src/state.js'
import { assertSandboxArgs, writeFakeBwrap } from './fake-bwrap.js'

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-ac-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

test('credentials: creates a 0600 credential once and reuses it', () => {
  const dir = tempDir('cred')
  const file = path.join(dir, 'nested', 'daemon-credential')
  const first = ensureCredential(file)
  assert.match(first, /^[A-Za-z0-9_-]{40,}$/)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700)
  assert.equal(ensureCredential(file), first)
  assert.equal(readCredential(file), first)
})

test('credentials: fixes loose permissions and rejects short or missing files', () => {
  const dir = tempDir('cred-short')
  const looseDir = path.join(dir, 'credential')
  fs.mkdirSync(looseDir, { mode: 0o755 })
  const file = path.join(looseDir, 'daemon-credential')
  fs.writeFileSync(file, 'long-enough-credential-value\n', { mode: 0o644 })
  assert.equal(ensureCredential(file), 'long-enough-credential-value')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(looseDir).mode & 0o777, 0o700)

  const shortFile = path.join(dir, 'short')
  fs.writeFileSync(shortFile, 'abc\n', { mode: 0o600 })
  assert.throws(() => ensureCredential(shortFile), (error: unknown) => {
    return error instanceof DaemonError && error.code === 'internal'
  })

  assert.throws(() => readCredential(path.join(dir, 'missing')), (error: unknown) => {
    return error instanceof DaemonError && error.code === 'unauthorized' && /missing/.test(error.message)
  })
  const emptyFile = path.join(dir, 'empty')
  fs.writeFileSync(emptyFile, '\n', { mode: 0o600 })
  assert.throws(() => readCredential(emptyFile), (error: unknown) => {
    return error instanceof DaemonError && error.code === 'unauthorized'
  })
})

test('credentials: constant-time comparison handles matching, differing and empty values', () => {
  assert.equal(credentialsMatch('secret-value', 'secret-value'), true)
  assert.equal(credentialsMatch('secret-value', 'secret-value2'), false)
  assert.equal(credentialsMatch('secret-value', ''), false)
})

test('migration: moves the legacy credential, removes empty-cwd and records a one-time marker', () => {
  const dir = tempDir('migrate')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { mode: 0o755 })
  const legacyCredential = path.join(stateDir, 'daemon-credential')
  fs.writeFileSync(legacyCredential, 'legacy-credential-value-123456\n', { mode: 0o644 })
  const legacyEmptyCwd = path.join(stateDir, 'empty-cwd')
  fs.mkdirSync(legacyEmptyCwd, { recursive: true })
  fs.writeFileSync(path.join(legacyEmptyCwd, 'leftover.txt'), 'old run data')

  const result = migrateLegacyDaemonLayout({
    stateDir,
    credentialFile: path.join(stateDir, 'credential', 'daemon-credential'),
  })
  assert.deepEqual(result, { migrated: true, credentialMoved: true, removedEmptyCwd: true })
  const migratedCredential = path.join(stateDir, 'credential', 'daemon-credential')
  assert.equal(fs.readFileSync(migratedCredential, 'utf8').trim(), 'legacy-credential-value-123456')
  assert.equal(fs.statSync(migratedCredential).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.dirname(migratedCredential)).mode & 0o777, 0o700)
  assert.equal(fs.existsSync(legacyCredential), false)
  assert.equal(fs.existsSync(legacyEmptyCwd), false)
  const marker = path.join(stateDir, LAYOUT_MIGRATION_MARKER)
  assert.equal(fs.statSync(marker).mode & 0o777, 0o600)
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).version, 2)

  fs.writeFileSync(legacyCredential, 'later-competing-credential-987654\n', { mode: 0o600 })
  fs.mkdirSync(legacyEmptyCwd, { recursive: true })
  const again = migrateLegacyDaemonLayout({
    stateDir,
    credentialFile: path.join(stateDir, 'credential', 'daemon-credential'),
  })
  assert.deepEqual(again, { migrated: false, credentialMoved: false, removedEmptyCwd: false })
  assert.equal(fs.readFileSync(legacyCredential, 'utf8').trim(), 'later-competing-credential-987654')
  assert.equal(fs.existsSync(legacyEmptyCwd), true)
  assert.equal(fs.readFileSync(migratedCredential, 'utf8').trim(), 'legacy-credential-value-123456')
})

test('migration: keeps an existing credential target and removes the legacy file', () => {
  const dir = tempDir('migrate-existing')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const legacyCredential = path.join(stateDir, 'daemon-credential')
  fs.writeFileSync(legacyCredential, 'legacy-credential-value-123456\n', { mode: 0o600 })
  const target = path.join(stateDir, 'credential', 'daemon-credential')
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  fs.writeFileSync(target, 'current-credential-value-abcdef\n', { mode: 0o600 })

  const result = migrateLegacyDaemonLayout({ stateDir, credentialFile: target })
  assert.deepEqual(result, { migrated: true, credentialMoved: false, removedEmptyCwd: false })
  assert.equal(fs.readFileSync(target, 'utf8').trim(), 'current-credential-value-abcdef')
  assert.equal(fs.existsSync(legacyCredential), false)
})

test('migration: rejects an invalid legacy credential while no valid target exists', () => {
  const dir = tempDir('migrate-invalid')
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const legacyCredential = path.join(stateDir, 'daemon-credential')
  fs.writeFileSync(legacyCredential, 'short\n', { mode: 0o600 })
  assert.throws(
    () => migrateLegacyDaemonLayout({ stateDir, credentialFile: path.join(stateDir, 'credential', 'daemon-credential') }),
    (error: unknown) => error instanceof DaemonError && error.code === 'internal' && /empty or too short/.test(error.message),
  )
  assert.equal(fs.existsSync(path.join(stateDir, LAYOUT_MIGRATION_MARKER)), false)
})

test('migration: removes legacy harness home symlink directories once with a v3 marker', () => {
  const dir = tempDir('migrate-homes')
  const stateDir = path.join(dir, 'state')
  const claudeHome = path.join(stateDir, 'claude-home')
  const codexHome = path.join(stateDir, 'codex-home')
  fs.mkdirSync(claudeHome, { recursive: true })
  fs.mkdirSync(codexHome, { recursive: true })
  fs.symlinkSync('/host/credentials.json', path.join(claudeHome, '.credentials.json'))
  fs.symlinkSync('/host/auth.json', path.join(codexHome, 'auth.json'))

  assert.deepEqual(migrateLegacyHarnessHomes(stateDir), {
    migrated: true,
    removedClaudeHome: true,
    removedCodexHome: true,
  })
  assert.equal(fs.existsSync(claudeHome), false)
  assert.equal(fs.existsSync(codexHome), false)
  const marker = path.join(stateDir, HARNESS_HOME_MIGRATION_MARKER)
  assert.equal(fs.statSync(marker).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), {
    version: 3,
    provider_credentials: 'per-run-copy',
  })

  fs.mkdirSync(claudeHome, { recursive: true })
  assert.deepEqual(migrateLegacyHarnessHomes(stateDir), {
    migrated: false,
    removedClaudeHome: false,
    removedCodexHome: false,
  })
  assert.equal(fs.existsSync(claudeHome), true)
})

test('protocol: version mismatch reports both versions and HTTP 400', () => {
  assert.equal(checkProtocolVersion(PROTOCOL_VERSION, 'Handshake'), PROTOCOL_VERSION)
  assert.throws(
    () => checkProtocolVersion(99, 'Handshake'),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.code, 'protocol_version_mismatch')
      assert.equal(error.httpStatus, 400)
      assert.deepEqual(error.details, {
        daemon_protocol_version: PROTOCOL_VERSION,
        client_protocol_version: 99,
      })
      assert.match(error.message, /Protocol version mismatch/)
      return true
    },
  )
  assert.throws(
    () => checkProtocolVersion('1', 'Run request'),
    (error: unknown) => error instanceof DaemonError && error.code === 'invalid_request',
  )
})

test('protocol: abort reasons map to explicit daemon errors', () => {
  assert.equal(abortToError('timeout').code, 'timeout')
  assert.equal(abortToError('timeout').httpStatus, 504)
  assert.equal(abortToError('shutdown').code, 'cancelled')
  assert.match(abortToError('shutdown').message, /shut down/)
  assert.match(abortToError('client_disconnected').message, /disconnected/)
  assert.equal(abortToError('cancelled').code, 'cancelled')
  const original = new DaemonError('provider_rate_limited', '429')
  assert.equal(abortToError(original), original)
})

test('protocol: errorPayload uses error statuses and falls back to 500', () => {
  const rate = errorPayload(new DaemonError('provider_rate_limited', 'slow down', { retryable: true }))
  assert.equal(rate.status, 429)
  assert.deepEqual(rate.body.error, {
    code: 'provider_rate_limited',
    message: 'slow down',
    retryable: true,
  })
  const unknown = errorPayload(new Error('boom'))
  assert.equal(unknown.status, 500)
  assert.equal((unknown.body.error as { code: string }).code, 'internal')
  assert.equal(new DaemonError('provider_quota_exhausted', 'limit').httpStatus, 429)
  assert.equal(new DaemonError('provider_quota_exhausted', 'limit').retryable, false)
  assert.equal(new DaemonError('provider_permission_denied', 'denied').httpStatus, 502)
  assert.equal(new DaemonError('capability_unsupported', 'images').httpStatus, 400)
})

test('usage: unreported token counts stay null and known totals are summed or kept', () => {
  const usage = makeUsage({ input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, cache_write_tokens: 1 })
  assert.deepEqual(usage, {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 2,
    cache_write_tokens: 1,
    total_tokens: 18,
  })
  const rawTotal = makeUsage({
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 99,
  })
  assert.equal(rawTotal.total_tokens, 99)

  const reportedZero = makeUsage({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 })
  assert.deepEqual(reportedZero, {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    total_tokens: 0,
  })

  const partial = makeUsage({ input_tokens: 10, output_tokens: 5 })
  assert.deepEqual(partial, {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_tokens: null,
    cache_write_tokens: null,
    total_tokens: null,
  })

  const nonNumeric = makeUsage({
    input_tokens: 'ten' as unknown as number,
    output_tokens: Number.NaN,
    cache_read_tokens: 2,
    cache_write_tokens: 1,
  })
  assert.deepEqual(nonNumeric, {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: 2,
    cache_write_tokens: 1,
    total_tokens: null,
  })
  assert.deepEqual(makeUsage({}), {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    total_tokens: null,
  })
})

test('provider errors: quota, rate limit, authentication and generic failures classify with next steps', () => {
  const quotaMessages = [
    'You have hit your limit',
    'usage limit reached',
    'session limit reached',
    'weekly limit reached',
    'quota exceeded',
    'out of credits',
    'insufficient balance',
  ]
  for (const message of quotaMessages) {
    const error = classifyProviderFailure('Claude Code', message)
    assert.equal(error.code, 'provider_quota_exhausted', message)
    assert.equal(error.retryable, false, message)
    assert.equal(error.httpStatus, 429, message)
    assert.match(error.message, /Wait for the limit to reset or choose another model\./)
  }
  for (const code of ['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'gatewaySpendLimitExceeded']) {
    const error = classifyProviderFailure('Codex', 'failed', { codes: [code] })
    assert.equal(error.code, 'provider_quota_exhausted', code)
  }

  const rateStatus = classifyProviderFailure('Claude Code', 'failed', { status: 429 })
  assert.equal(rateStatus.code, 'provider_rate_limited')
  assert.equal(rateStatus.retryable, true)
  assert.equal(rateStatus.httpStatus, 429)
  for (const message of ['rate limit exceeded', 'too many requests', 'server overloaded']) {
    const error = classifyProviderFailure('Claude Code', message)
    assert.equal(error.code, 'provider_rate_limited', message)
    assert.equal(error.retryable, true, message)
  }
  for (const code of ['rateLimitExceeded', 'serverOverloaded']) {
    const error = classifyProviderFailure('Codex', 'failed', { codes: [code] })
    assert.equal(error.code, 'provider_rate_limited', code)
    assert.equal(error.retryable, true, code)
  }

  const authStatus = classifyProviderFailure('Claude Code', 'failed', { status: 401 })
  assert.equal(authStatus.code, 'provider_auth_error')
  assert.equal(authStatus.httpStatus, 502)
  assert.match(authStatus.message, /Sign in to Claude Code again on this computer, then retry\./)
  const authForbidden = classifyProviderFailure('Codex', 'failed', { status: 403 })
  assert.equal(authForbidden.code, 'provider_auth_error')
  for (const message of ['not logged in', 'invalid api key', 'authentication failed']) {
    const error = classifyProviderFailure('Codex', message)
    assert.equal(error.code, 'provider_auth_error', message)
    assert.match(error.message, /Sign in to Codex again on this computer, then retry\./)
  }
  const authCode = classifyProviderFailure('Codex', 'failed', { codes: ['unauthorized'] })
  assert.equal(authCode.code, 'provider_auth_error')

  const generic = classifyProviderFailure('Claude Code', 'model exploded with api_key=secret-value')
  assert.equal(generic.code, 'provider_error')
  assert.equal(generic.httpStatus, 502)
  assert.equal(generic.retryable, false)
  assert.equal(generic.message.includes('secret-value'), false)
})

test('provider errors: the reason and next step stay separate sentences', () => {
  assert.equal(withNextStep('usage limit exceeded', 'Wait for the limit to reset.'), 'usage limit exceeded. Wait for the limit to reset.')
  assert.equal(withNextStep('usage limit exceeded.', 'Wait for the limit to reset.'), 'usage limit exceeded. Wait for the limit to reset.')
  for (const ending of ['!', '?', '。', '！', '？']) {
    assert.equal(withNextStep(`reason${ending}`, 'Next step.'), `reason${ending} Next step.`)
  }
  assert.equal(withNextStep('reason  ', 'Next step.'), 'reason. Next step.')
  assert.equal(withNextStep('', 'Next step.'), 'Next step.')

  assert.equal(
    classifyProviderFailure('Codex', 'usage limit exceeded').message,
    'usage limit exceeded. Wait for the limit to reset or choose another model.',
  )
  assert.equal(
    classifyProviderFailure('Antigravity', 'Invalid API key').message,
    'Invalid API key. Sign in to Antigravity again on this computer, then retry.',
  )
  assert.equal(
    classifyProviderFailure('Antigravity', 'Invalid API key.').message,
    'Invalid API key. Sign in to Antigravity again on this computer, then retry.',
  )
})

test('config: resolves defaults and explicit daemon environment', () => {
  const defaults = resolveConfig({ HOME: '/tmp/home', PATH: '/usr/bin' })
  assert.equal(defaults.port, DEFAULT_PORT)
  assert.equal(defaults.maxConcurrency, DEFAULT_MAX_CONCURRENCY)
  assert.equal(defaults.defaultTimeoutSec, DEFAULT_TIMEOUT_SEC)
  assert.equal(defaults.runWriteLimitBytes, DEFAULT_RUN_WRITE_LIMIT_BYTES)
  assert.equal(defaults.runProviderWriteLimitBytes, DEFAULT_RUN_PROVIDER_WRITE_LIMIT_BYTES)
  assert.equal(defaults.providersFile, path.join(defaults.stateDir, 'providers.json'))
  assert.deepEqual(defaults.listenHosts, ['127.0.0.1'])

  const dir = tempDir('config')
  const explicit = resolveConfig({
    SKIPLEC_DAEMON_STATE_DIR: dir,
    SKIPLEC_DAEMON_PORT: '18001',
    SKIPLEC_DAEMON_LISTEN: '127.0.0.1, 172.17.0.1,127.0.0.1',
    SKIPLEC_DAEMON_MAX_CONCURRENCY: '4',
    SKIPLEC_DAEMON_TIMEOUT_SEC: '30',
    SKIPLEC_DAEMON_MAX_BODY_BYTES: '2048',
    SKIPLEC_DAEMON_RUN_WRITE_LIMIT_BYTES: '4096',
    SKIPLEC_DAEMON_RUN_PROVIDER_WRITE_LIMIT_BYTES: '8192',
    SKIPLEC_DAEMON_PROVIDERS_FILE: path.join(dir, 'custom-providers.json'),
    SKIPLEC_CLAUDE_BIN: path.join(dir, 'claude'),
    SKIPLEC_CODEX_BIN: path.join(dir, 'codex'),
    SKIPLEC_SANDBOX_BIN: path.join(dir, 'sanitizer'),
  })
  assert.equal(explicit.stateDir, dir)
  assert.equal(explicit.credentialFile, path.join(dir, 'credential', 'daemon-credential'))
  assert.equal(path.dirname(explicit.credentialFile), path.join(dir, 'credential'))
  assert.equal(explicit.port, 18001)
  assert.deepEqual(explicit.listenHosts, ['127.0.0.1', '172.17.0.1'])
  assert.equal(explicit.maxConcurrency, 4)
  assert.equal(explicit.defaultTimeoutSec, 30)
  assert.equal(explicit.maxBodyBytes, 2048)
  assert.equal(explicit.runWriteLimitBytes, 4096)
  assert.equal(explicit.runProviderWriteLimitBytes, 8192)
  assert.equal(explicit.providersFile, path.join(dir, 'custom-providers.json'))
  assert.equal(explicit.claudeBin, path.join(dir, 'claude'))
  assert.equal(explicit.codexBin, path.join(dir, 'codex'))
  assert.equal(explicit.sandboxBin, path.join(dir, 'sanitizer'))

  const invalid = resolveConfig({ SKIPLEC_DAEMON_PORT: '70000', SKIPLEC_DAEMON_MAX_CONCURRENCY: '0' })
  assert.equal(invalid.port, DEFAULT_PORT)
  assert.equal(invalid.maxConcurrency, DEFAULT_MAX_CONCURRENCY)
})

test('provider catalog: lists built-in descriptors when no providers file exists', () => {
  const dir = tempDir('catalog-builtins')
  const catalog = buildProviderCatalog(path.join(dir, 'missing-providers.json'))
  assert.deepEqual(catalog.map((entry) => entry.id), ['claude', 'codex', 'antigravity'])
  const levels = [
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'xhigh', label: 'Extra high' },
    { id: 'max', label: 'Max' },
  ]
  const { models, ...claude } = catalog[0]
  assert.deepEqual(claude, {
    id: 'claude',
    label: 'Claude Code',
    extends: 'claude',
    modes: [
      { id: 'default', label: 'Default' },
      { id: 'plan', label: 'Plan' },
    ],
    thinking_options: levels,
  })
  for (const entry of [...models, ...catalog[1].models]) {
    assert.ok(entry.id && entry.label)
    assert.deepEqual(entry.thinking_options, levels)
  }
  assert.deepEqual(catalog[1].modes, [
    { id: 'read-only', label: 'Read only' },
    { id: 'workspace-write', label: 'Workspace write' },
    { id: 'danger-full-access', label: 'Full access' },
  ])
  assert.deepEqual(catalog[2].models, [])
  assert.deepEqual(catalog[2].thinking_options, levels)
  assert.deepEqual(catalog[2].modes.map((entry) => entry.id), ['default', 'plan', 'accept-edits', 'auto'])
  assert.equal(JSON.stringify(catalog).includes('command'), false)
  assert.equal(JSON.stringify(catalog).includes('env'), false)
  assert.deepEqual(buildProviderCatalog(), catalog)
})

test('provider catalog: resolves custom ACP providers, dedupes options and keeps command/env local', () => {
  const dir = tempDir('catalog-custom')
  const file = path.join(dir, 'providers.json')
  const secret = 'custom-provider-env-secret'
  fs.writeFileSync(
    file,
    JSON.stringify({
      providers: {
        'zeta-agent': {
          extends: 'acp',
          command: 'zeta-binary',
          env: { ZETA_TOKEN: secret },
          models: [{ id: 'zeta-model' }],
        },
        'alpha-agent': {
          extends: 'acp',
          label: 'Alpha Agent',
          description: 'Alpha ACP provider',
          command: ['alpha-binary', '--acp'],
          env: { ALPHA_TOKEN: 'alpha-secret' },
          models: [
            {
              id: 'alpha-model',
              label: 'Alpha Model',
              thinkingOptions: [
                { id: 'high', label: 'High' },
                { id: 'high', label: 'Duplicate High' },
                { id: 'low' },
              ],
            },
          ],
          modes: [
            { id: 'default' },
            { id: 'default', label: 'Duplicate' },
            { id: 'plan', label: 'Plan' },
          ],
          thinkingOptions: [{ id: 'medium', label: 'Medium' }, { id: 'medium' }],
        },
      },
    }),
  )
  const catalog = buildProviderCatalog(file)
  assert.deepEqual(catalog.map((entry) => entry.id), [
    'claude',
    'codex',
    'antigravity',
    'alpha-agent',
    'zeta-agent',
  ])
  assert.deepEqual(catalog[3], {
    id: 'alpha-agent',
    label: 'Alpha Agent',
    extends: 'acp',
    description: 'Alpha ACP provider',
    models: [
      {
        id: 'alpha-model',
        label: 'Alpha Model',
        thinking_options: [
          { id: 'high', label: 'High' },
          { id: 'low', label: 'low' },
        ],
      },
    ],
    modes: [
      { id: 'default', label: 'default' },
      { id: 'plan', label: 'Plan' },
    ],
    thinking_options: [{ id: 'medium', label: 'Medium' }],
  })
  assert.deepEqual(catalog[4], {
    id: 'zeta-agent',
    label: 'zeta-agent',
    extends: 'acp',
    models: [{ id: 'zeta-model', label: 'zeta-model', thinking_options: [] }],
    modes: [],
    thinking_options: [],
  })
  const serialized = JSON.stringify(catalog)
  assert.equal(serialized.includes(secret), false)
  assert.equal(serialized.includes('alpha-binary'), false)
  assert.equal(serialized.includes('zeta-binary'), false)
  assert.equal(serialized.includes('command'), false)
  assert.equal(serialized.includes('env'), false)

  const resolved = resolveProvidersFile(file)
  const alpha = resolved.find((entry) => entry.descriptor.id === 'alpha-agent')
  assert.deepEqual(alpha?.command, ['alpha-binary', '--acp'])
  assert.deepEqual(alpha?.env, { ALPHA_TOKEN: 'alpha-secret' })
  const zeta = resolved.find((entry) => entry.descriptor.id === 'zeta-agent')
  assert.deepEqual(zeta?.command, ['zeta-binary'])
  assert.deepEqual(zeta?.env, { ZETA_TOKEN: secret })
})

test('provider catalog: rejects invalid providers files with errors that hide env values', () => {
  const dir = tempDir('catalog-invalid')
  const write = (name: string, content: string): string => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, content)
    return file
  }
  const provider = (extra: Record<string, unknown>): string =>
    JSON.stringify({
      providers: {
        'my-agent': { extends: 'acp', command: ['my-agent'], ...extra },
      },
    })

  assert.throws(
    () => buildProviderCatalog(write('extends.json', provider({ extends: 'codex' }))),
    (error: unknown) => error instanceof DaemonError && error.code === 'internal' && /extends must be "acp"/.test(error.message),
  )
  assert.throws(
    () =>
      buildProviderCatalog(
        write(
          'no-command.json',
          JSON.stringify({ providers: { 'my-agent': { extends: 'acp' } } }),
        ),
      ),
    (error: unknown) => error instanceof DaemonError && /command must be/.test(error.message),
  )
  assert.throws(
    () => buildProviderCatalog(write('empty-command.json', provider({ command: [] }))),
    (error: unknown) => error instanceof DaemonError && /command must be/.test(error.message),
  )
  assert.throws(
    () => buildProviderCatalog(write('blank-command.json', provider({ command: [''] }))),
    (error: unknown) => error instanceof DaemonError && /command\[0\] must be/.test(error.message),
  )
  assert.throws(
    () =>
      buildProviderCatalog(
        write(
          'reserved.json',
          JSON.stringify({ providers: { claude: { extends: 'acp', command: 'x' } } }),
        ),
      ),
    (error: unknown) => error instanceof DaemonError && /reserved/.test(error.message),
  )
  assert.throws(
    () =>
      buildProviderCatalog(
        write(
          'bad-id.json',
          JSON.stringify({ providers: { Bad_Id: { extends: 'acp', command: 'x' } } }),
        ),
      ),
    (error: unknown) => error instanceof DaemonError && /Provider ids must match/.test(error.message),
  )
  assert.throws(
    () =>
      buildProviderCatalog(
        write(
          'duplicate-model.json',
          provider({ models: [{ id: 'model-a' }, { id: 'model-a' }] }),
        ),
      ),
    (error: unknown) => error instanceof DaemonError && /duplicates model id/.test(error.message),
  )
  const envSecret = 'env-secret-must-not-leak'
  assert.throws(
    () =>
      buildProviderCatalog(
        write('bad-env.json', provider({ env: { MY_AGENT_TOKEN: { leaked: envSecret } } })),
      ),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.match(error.message, /providers\.my-agent\.env\.MY_AGENT_TOKEN must be a string/)
      assert.equal(error.message.includes(envSecret), false)
      return true
    },
  )
  const jsonSecret = 'json-secret-must-not-leak'
  assert.throws(
    () =>
      buildProviderCatalog(
        write(
          'bad-json.json',
          `{"providers":{"my-agent":{"extends":"acp","command":"x","env":{"TOKEN":"${jsonSecret}"}}`,
        ),
      ),
    (error: unknown) => {
      assert.ok(error instanceof DaemonError)
      assert.match(error.message, /not valid JSON/)
      assert.equal(error.message.includes(jsonSecret), false)
      return true
    },
  )
})

test('provider registry: createProviders runs built-ins first, then custom ACP providers by id', async () => {
  const dir = tempDir('create-providers')
  const file = path.join(dir, 'providers.json')
  const secret = 'custom-provider-secret-value'
  fs.writeFileSync(
    file,
    JSON.stringify({
      providers: {
        'zeta-agent': { extends: 'acp', command: 'zeta-binary', env: { ZETA_TOKEN: secret } },
        'alpha-agent': {
          extends: 'acp',
          label: 'Alpha Agent',
          command: ['alpha-binary'],
          models: [{ id: 'model-a' }],
        },
      },
    }),
  )
  const config = resolveConfig({
    SKIPLEC_DAEMON_STATE_DIR: dir,
    SKIPLEC_DAEMON_PROVIDERS_FILE: file,
    SKIPLEC_CLAUDE_BIN: path.join(dir, 'missing-claude'),
    SKIPLEC_CODEX_BIN: path.join(dir, 'missing-codex'),
    SKIPLEC_AGY_BIN: path.join(dir, 'missing-agy'),
  })
  const providers = createProviders(config)
  assert.deepEqual([...providers.keys()], ['claude', 'codex', 'antigravity', 'alpha-agent', 'zeta-agent'])
  const catalog = [...providers.values()].map((provider) => provider.describe())
  assert.deepEqual(
    catalog.map((entry) => entry.id),
    ['claude', 'codex', 'antigravity', 'alpha-agent', 'zeta-agent'],
  )
  for (const entry of catalog) {
    assert.equal(typeof entry.status.available, 'boolean')
    assert.equal(typeof entry.status.code, 'string')
    assert.equal(typeof entry.status.reason, 'string')
    assert.equal(typeof entry.capabilities.images, 'boolean')
    assert.equal(typeof entry.capabilities.streaming, 'boolean')
    assert.ok(['native', 'prompted'].includes(entry.capabilities.structured_output))
  }
  const claude = providers.get('claude')?.describe()
  assert.equal(claude?.status.available, false)
  assert.equal(claude?.status.code, 'not_installed')
  assert.match(claude?.status.reason ?? '', /missing-claude/)
  assert.match(claude?.status.reason ?? '', /SKIPLEC_CLAUDE_BIN/)
  assert.deepEqual(claude?.capabilities, { images: true, structured_output: 'native', streaming: true })

  const antigravity = providers.get('antigravity')
  assert.ok(antigravity)
  const descriptor = antigravity.describe()
  assert.equal(descriptor.status.available, false)
  assert.equal(descriptor.status.code, 'checking')
  assert.ok(descriptor.status.reason.length > 0)
  assert.deepEqual(descriptor.capabilities, { images: false, structured_output: 'prompted', streaming: true })
  await assert.rejects(
    () => antigravity.run({} as ProviderRunInput),
    (error: unknown) => error instanceof DaemonError && error.code === 'provider_unavailable',
  )
  const custom = providers.get('alpha-agent')?.describe()
  assert.equal(custom?.label, 'Alpha Agent')
  assert.equal(custom?.status.code, 'not_installed')
  assert.match(custom?.status.reason ?? '', /providers\.json/)
  const serialized = JSON.stringify(catalog)
  assert.equal(serialized.includes(secret), false)
  assert.equal(serialized.includes('alpha-binary'), false)
  assert.equal(serialized.includes('command'), false)
  assert.equal(serialized.includes('env'), false)
})

test('state: writes secret files with mode 0600 and reads them back', () => {
  const dir = tempDir('state')
  const pidFile = path.join(dir, 'daemon.pid')
  writePidFile(pidFile, 12345)
  assert.equal(readPidFile(pidFile), 12345)
  assert.equal(fs.statSync(pidFile).mode & 0o777, 0o600)

  const stateFile = path.join(dir, 'daemon.state.json')
  writeStateFile(stateFile, {
    supervisor_pid: 10,
    worker_pid: 11,
    port: 17999,
    listen_hosts: ['127.0.0.1'],
    listen_addresses: ['127.0.0.1:17999'],
    started_at: '2026-12-18T00:00:00.000Z',
    protocol_version: 2,
    version: '0.1.0',
  })
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600)
  assert.equal(readStateFile(stateFile)?.worker_pid, 11)
  fs.writeFileSync(stateFile, '{"worker_pid":"bad"}', { mode: 0o600 })
  assert.equal(readStateFile(stateFile), undefined)

  removeFileIfExists(stateFile)
  removeFileIfExists(stateFile)
  assert.equal(fs.existsSync(stateFile), false)
})

test('host whitelist allows loopback, IPv6 loopback and host.docker.internal only', () => {
  assert.equal(isAllowedHost('127.0.0.1:17890'), true)
  assert.equal(isAllowedHost('localhost:17890'), true)
  assert.equal(isAllowedHost('[::1]:17890'), true)
  assert.equal(isAllowedHost('host.docker.internal:17890'), true)
  assert.equal(isAllowedHost('HOST.DOCKER.INTERNAL'), true)
  assert.equal(isAllowedHost('evil.example:17890'), false)
  assert.equal(isAllowedHost('host.docker.internal.evil.example'), false)
  assert.equal(isAllowedHost('127.0.0.1.evil'), false)
  assert.equal(isAllowedHost(undefined), false)
  assert.equal(isAllowedHost(''), false)
})

test('provider env allowlist passes only LANG/locale/TZ and uses the sandbox-internal PATH', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
    TZ: 'UTC',
    HOME: '/home/host-user',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
    ANTHROPIC_API_KEY: 'host-secret',
    CLAUDECODE: 'nested',
    CLAUDE_CODE_ENTRYPOINT: 'sdk',
    CLAUDE_CONFIG_DIR: '/home/host-user/.claude',
    CODEX_HOME: '/home/host-user/.codex',
    KEEP_ME: 'yes',
  }
  const claude = buildProviderEnv(base, {
    homeDir: '/home/skiplec',
    tmpDir: '/tmp',
    configEnv: {
      CLAUDE_CONFIG_DIR: '/run/skiplec/claude',
      CLAUDE_AGENT_SDK_CLIENT_APP: 'skiplec-daemon/0.1.0',
    },
  })
  for (const key of SANDBOX_ENV_ALLOWLIST) {
    if (base[key]) assert.equal(claude[key], base[key], `${key} is allowed`)
  }
  assert.equal(claude.HOME, '/home/skiplec')
  assert.equal(claude.TMPDIR, '/tmp')
  assert.equal(claude.PATH, SANDBOX_PATH)
  assert.notEqual(claude.PATH, base.PATH)
  assert.equal(claude.CLAUDE_CONFIG_DIR, '/run/skiplec/claude')
  assert.equal(claude.CLAUDE_AGENT_SDK_CLIENT_APP, 'skiplec-daemon/0.1.0')
  for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_HOME', 'KEEP_ME']) {
    assert.equal(claude[key], undefined, `${key} is not passed`)
  }
  assert.equal(base.CLAUDECODE, 'nested', 'input env object is not mutated')

  const codex = buildProviderEnv(base, {
    homeDir: '/home/skiplec',
    tmpDir: '/tmp',
    path: '/opt/codex-path:/usr/bin',
    configEnv: { CODEX_HOME: '/run/skiplec/codex' },
    extraEnv: { EXTRA_FLAG: 'yes' },
  })
  assert.equal(codex.HOME, '/home/skiplec')
  assert.equal(codex.CODEX_HOME, '/run/skiplec/codex')
  assert.equal(codex.PATH, '/opt/codex-path:/usr/bin')
  assert.equal(codex.EXTRA_FLAG, 'yes')
  assert.equal(buildProviderEnv(base, { homeDir: '/home/skiplec', configEnv: { CODEX_HOME: '/run/skiplec/codex' } }).PATH, SANDBOX_PATH)
  assert.equal(codex.ANTHROPIC_BASE_URL, undefined)
  assert.equal(codex.KEEP_ME, undefined)
})

test('refusal policy is shared and denies permission requests', () => {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const denied = denyToolPermission('claude', 'Bash', log)
  assert.deepEqual(denied, { behavior: 'deny', message: TOOL_PERMISSION_DENIED_MESSAGE })
  assert.equal(events[0].event, 'tool_permission_denied')
  assert.equal(events[0].fields.provider, 'claude')
})

test('sandbox capability check fails explicitly when the mechanism is missing', () => {
  const dir = tempDir('sandbox-missing')
  assert.throws(
    () => resolveSandboxBinary({ platform: 'linux', override: path.join(dir, 'missing-bwrap') }),
    (error: unknown) =>
      error instanceof DaemonError && error.code === 'provider_unavailable' && /does not run Providers without a sandbox/.test(error.message),
  )
  assert.throws(
    () => resolveSandboxBinary({ platform: 'win32' }),
    (error: unknown) => error instanceof DaemonError && error.code === 'provider_unavailable' && /Sandbox is unavailable/.test(error.message),
  )
})

test('macOS sandbox profile limits network to the run proxy port and mach-lookup to required services', () => {
  const profile = macosSandboxProfile({
    runRoot: '/tmp/skiplec-run-1',
    homeDir: '/tmp/skiplec-run-1/home',
    workspaceDir: '/tmp/skiplec-run-1/workspace',
    inputDir: '/tmp/skiplec-run-1/input',
    providerDir: '/tmp/skiplec-run-1/provider',
    proxyPort: 43123,
    tmpDir: '/tmp/skiplec-run-1/tmp',
    roPaths: ['/opt/harness/bin/codex'],
  })
  assert.match(profile, /^\(version 1\)\n\(deny default\)/)
  assert.ok(profile.includes('/tmp/skiplec-run-1/workspace'))
  assert.ok(profile.includes('/opt/harness/bin/codex'))
  assert.deepEqual(profile.match(/\(allow network-outbound[^\n]*\)/g), [
    '(allow network-outbound (remote ip "127.0.0.1:43123"))',
    '(allow network-outbound (remote ip "localhost:43123"))',
  ])
  assert.ok(!profile.includes('(allow network*)'))
  assert.ok(!profile.includes('/Users/'))
  assert.ok(!profile.includes('/home/host-user'))
  const requiredMachServices = [
    'com.apple.system.logger',
    'com.apple.cfprefsd.agent',
    'com.apple.trustd.agent',
    'com.apple.system.opendirectoryd.libinfo',
  ]
  assert.deepEqual([...MACOS_MACH_SERVICES], requiredMachServices)
  const machBlock = profile.slice(profile.indexOf('(allow mach-lookup'), profile.indexOf('(allow file-read-metadata)'))
  const globalNames = [...machBlock.matchAll(/\(global-name "([^"]+)"\)/g)].map((match) => match[1])
  assert.deepEqual(globalNames, requiredMachServices)
  assert.ok(!machBlock.includes('*'))
})

test('sandbox cleanup saves pending and removes the run directory when the credential lock is busy', async () => {
  const dir = tempDir('sandbox-cleanup-lock-busy')
  const { bwrapBin } = writeFakeBwrap(dir)
  const executable = path.join(dir, 'harness')
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { mode: 0o700 })
  const lockPath = path.join(dir, 'credential.lock')
  fs.writeFileSync(lockPath, 'busy-owner\n', { mode: 0o600 })
  const initial = Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}')
  const refreshed = Buffer.from('{"claudeAiOauth":{"accessToken":"refreshed"}}')
  const source: CredentialSource = {
    kind: 'file',
    lockPath,
    async read() {
      return initial
    },
    async write() {
      throw new Error('the busy lock prevents this write')
    },
  }
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const sandbox = await createProviderSandbox({
    provider: 'claude',
    executable,
    sandboxBin: bwrapBin,
    allowedHosts: ['api.anthropic.com'],
    configEnv: ({ configDir }) => ({ CLAUDE_CONFIG_DIR: configDir }),
    credentialName: '.credentials.json',
    credentialSource: source,
    stateDir,
    credentialLockTimeoutMs: 40,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  fs.writeFileSync(path.join(sandbox.rootDir, 'provider', '.credentials.json'), refreshed, { mode: 0o600 })
  await sandbox.cleanup()
  assert.equal(fs.existsSync(sandbox.rootDir), false, 'the run directory is removed after saving pending')
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'busy-owner\n')
  const pendingPath = pendingCredentialPath(stateDir, 'claude')
  assert.equal(fs.statSync(pendingPath).mode & 0o777, 0o600)
  const envelope = JSON.parse(fs.readFileSync(pendingPath, 'utf8'))
  assert.deepEqual(Buffer.from(envelope.copy, 'base64'), refreshed)
  assert.deepEqual(Buffer.from(envelope.initialSource, 'base64'), initial)
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_failed'))
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_pending' && entry.fields.path === pendingPath))
})

async function expectSandboxWriteLimit(
  options: { maxWriteBytes?: number; maxProviderWriteBytes?: number; writeLimitMaxEntries?: number },
  write: (sandbox: Awaited<ReturnType<typeof createProviderSandbox>>) => void,
): Promise<{ error: DaemonError; events: Array<{ event: string; fields: Record<string, unknown> }> }> {
  const dir = tempDir('sandbox-write-limit')
  const { bwrapBin } = writeFakeBwrap(dir)
  const executable = path.join(dir, 'harness')
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const sandbox = await createProviderSandbox({
    provider: 'claude',
    executable,
    sandboxBin: bwrapBin,
    allowedHosts: ['api.anthropic.com'],
    configEnv: ({ configDir }) => ({ CLAUDE_CONFIG_DIR: configDir }),
    credentialName: '.credentials.json',
    writeLimitCheckIntervalMs: 20,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
    ...options,
  })
  try {
    const exceeded = new Promise<DaemonError>((resolve) => {
      sandbox.watchWriteLimit((error) => resolve(error))
    })
    write(sandbox)
    const error = await exceeded
    return { error, events }
  } finally {
    await sandbox.cleanup()
  }
}

test('sandbox write limit monitor counts disk blocks for many small files', { timeout: 5000 }, async () => {
  const { error, events } = await expectSandboxWriteLimit({ maxWriteBytes: 1024 }, (sandbox) => {
    for (let index = 0; index < 32; index += 1) {
      fs.writeFileSync(path.join(sandbox.rootDir, 'workspace', `small-${index}.txt`), 'x')
    }
    for (let index = 0; index < 32; index += 1) {
      fs.writeFileSync(path.join(sandbox.rootDir, 'home', `small-${index}.txt`), 'x')
    }
  })
  assert.equal(error.code, 'provider_error')
  assert.match(error.message, /Sandbox write limit exceeded: \d+ bytes used \(limit 1024 bytes\)/)
  const breach = events.find((entry) => entry.event === 'sandbox_write_limit_exceeded')
  assert.ok(breach)
  assert.equal(breach.fields.scope, 'run')
  assert.equal(breach.fields.provider, 'claude')
  assert.equal(breach.fields.limit_bytes, 1024)
  assert.ok(Number(breach.fields.usage_bytes) > 1024, 'small files are measured by allocated blocks')
  assert.ok(64 < 1024, 'the logical content stays below the limit')
})

test('sandbox write limit monitor includes tmp and provider directory usage', { timeout: 10000 }, async () => {
  const tmpResult = await expectSandboxWriteLimit(
    { maxWriteBytes: 1024, maxProviderWriteBytes: 1024 * 1024 },
    (sandbox) => {
      fs.writeFileSync(path.join(sandbox.rootDir, 'tmp', 'large.bin'), Buffer.alloc(4096))
    },
  )
  assert.equal(tmpResult.error.code, 'provider_error')
  assert.match(tmpResult.error.message, /Sandbox write limit exceeded: \d+ bytes used \(limit 1024 bytes\)/)
  assert.ok(
    tmpResult.events.some(
      (entry) =>
        entry.event === 'sandbox_write_limit_exceeded' &&
        entry.fields.scope === 'run' &&
        entry.fields.limit_bytes === 1024,
    ),
  )

  const providerResult = await expectSandboxWriteLimit(
    { maxWriteBytes: 1024 * 1024, maxProviderWriteBytes: 2048 },
    (sandbox) => {
      fs.writeFileSync(path.join(sandbox.rootDir, 'provider', 'session.bin'), Buffer.alloc(4096))
    },
  )
  assert.equal(providerResult.error.code, 'provider_error')
  assert.match(
    providerResult.error.message,
    /Sandbox write limit exceeded: provider directory \d+ bytes used \(limit 2048 bytes\)/,
  )
  assert.ok(
    providerResult.events.some(
      (entry) =>
        entry.event === 'sandbox_write_limit_exceeded' &&
        entry.fields.scope === 'provider' &&
        entry.fields.limit_bytes === 2048,
    ),
  )
})

test('sandbox write limit monitor treats the scan entry cap as a breach', { timeout: 5000 }, async () => {
  const { error, events } = await expectSandboxWriteLimit(
    { maxWriteBytes: 1024 * 1024, maxProviderWriteBytes: 1024 * 1024, writeLimitMaxEntries: 8 },
    (sandbox) => {
      for (let index = 0; index < 10; index += 1) {
        fs.writeFileSync(path.join(sandbox.rootDir, 'workspace', `entry-${index}.txt`), 'x')
      }
    },
  )
  assert.equal(error.code, 'provider_error')
  assert.match(error.message, /Sandbox write limit exceeded: scan entry limit 8 exceeded/)
  assert.ok(
    events.some(
      (entry) =>
        entry.event === 'sandbox_write_limit_exceeded' &&
        entry.fields.scope === 'run' &&
        Number(entry.fields.entries) > 8 &&
        entry.fields.entry_limit_entries === 8,
    ),
  )
})

test('directoryWriteUsage scans asynchronously and stops at the entry cap', async () => {
  const dir = tempDir('sandbox-write-usage')
  for (let index = 0; index < 32; index += 1) {
    fs.writeFileSync(path.join(dir, `entry-${index}.txt`), 'x')
  }
  const order: string[] = []
  const timer = new Promise<void>((resolve) => {
    setTimeout(() => {
      order.push('timer')
      resolve()
    }, 0)
  })
  const scan = directoryWriteUsage([dir], 100).then((usage) => {
    order.push('scan')
    return usage
  })
  const [usage] = await Promise.all([scan, timer])
  assert.deepEqual(order, ['timer', 'scan'], 'the scan yields to the event loop')
  assert.equal(usage.entries, 32)
  assert.equal(usage.entriesExceeded, false)
  const capped = await directoryWriteUsage([dir], 5)
  assert.equal(capped.entriesExceeded, true)
  assert.equal(capped.entries, 6)
})

test('macOS sandbox runtime paths stay limited to the runtime and system libraries', () => {
  assert.deepEqual(macRuntimePaths(), [
    '/System/Library',
    '/Library/Apple',
    '/usr/bin',
    '/usr/lib',
    '/usr/sbin',
    '/usr/share/zoneinfo',
    '/bin',
    '/sbin',
    '/private/var/db/dyld',
  ])
})

test('macOS sandbox resolves a symlinked tmpdir to its canonical run directory', async () => {
  const dir = tempDir('mac-symlink')
  const realTmp = path.join(dir, 'real-tmp')
  fs.mkdirSync(realTmp, { mode: 0o700 })
  const linkTmp = path.join(dir, 'link-tmp')
  fs.symlinkSync(realTmp, linkTmp, 'dir')
  const fakeSandbox = path.join(dir, 'sandbox-exec')
  fs.writeFileSync(fakeSandbox, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const executable = path.join(dir, 'harness')
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const previousTmpdir = process.env.TMPDIR
  process.env.TMPDIR = linkTmp
  let sandbox: Awaited<ReturnType<typeof createProviderSandbox>> | undefined
  try {
    sandbox = await createProviderSandbox({
      provider: 'claude',
      executable,
      sandboxBin: fakeSandbox,
      allowedHosts: ['api.anthropic.com'],
      configEnv: ({ configDir }) => ({ CLAUDE_CONFIG_DIR: configDir }),
      credentialName: '.credentials.json',
      platform: 'darwin',
    })
    const canonicalRoot = fs.realpathSync(realTmp)
    assert.ok(sandbox.rootDir.startsWith(`${canonicalRoot}${path.sep}`))
    const wrapped = sandbox.wrap(executable, [])
    const profile = wrapped.args[1]
    assert.ok(profile.includes(`(subpath ${JSON.stringify(sandbox.workspaceDir)})`))
    assert.ok(profile.includes(`(subpath ${JSON.stringify(sandbox.homeDir)})`))
    assert.ok(!profile.includes(linkTmp))
    const proxyUrl = new URL(wrapped.env.HTTPS_PROXY ?? '')
    assert.equal(proxyUrl.protocol, 'http:')
    assert.equal(proxyUrl.username, 'skiplec')
    assert.match(proxyUrl.password, /^[0-9a-f]{48}$/)
    assert.equal(proxyUrl.hostname, '127.0.0.1')
    assert.ok(Number(proxyUrl.port) > 0)
    assert.ok(profile.includes(`(allow network-outbound (remote ip "127.0.0.1:${proxyUrl.port}"))`))
    assert.ok(!profile.includes(proxyUrl.password), 'the proxy credential is not written into the sandbox profile')
    assert.equal(wrapped.env.PATH, MACOS_SANDBOX_PATH)
  } finally {
    if (sandbox) await sandbox.cleanup()
    if (previousTmpdir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmpdir
  }
})

test('sandbox wraps commands with an isolated network namespace and cleans the run directory', async () => {
  const dir = tempDir('sandbox-wrap')
  const { bwrapBin } = writeFakeBwrap(dir)
  const executable = path.join(dir, 'harness')
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const sandbox = await createProviderSandbox({
    provider: 'codex',
    executable,
    sandboxBin: bwrapBin,
    allowedHosts: ['api.openai.com'],
    configEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
    executableMountName: 'codex',
    credentialName: 'auth.json',
    inputFiles: { 'prompt.txt': 'task input' },
  })
  try {
    const wrapped = sandbox.wrap(executable, ['app-server'])
    assert.equal(wrapped.command, bwrapBin)
    assertSandboxArgs(wrapped.args)
    assert.ok(wrapped.args.includes('--unshare-net'))
    assert.ok(!wrapped.args.includes('--share-net'))
    assert.ok(wrapped.args.includes('--tmpfs') && wrapped.args.includes('/tmp'))
    const sizeIndex = wrapped.args.indexOf('--size')
    assert.ok(sizeIndex > 0 && wrapped.args[sizeIndex + 1] === String(SANDBOX_TMPFS_SIZE_BYTES))
    assert.equal(SANDBOX_TMPFS_SIZE_BYTES, 64 * 1024 * 1024)
    const tokenIndex = wrapped.args.indexOf('--token')
    assert.ok(tokenIndex > 0)
    assert.match(wrapped.args[tokenIndex + 1], /^[0-9a-f]{48}$/)
    assert.ok(wrapped.args.includes('--proc') && wrapped.args.includes('/proc'))
    assert.ok(wrapped.args.includes('--dev') && wrapped.args.includes('/dev'))
    assert.equal(wrapped.env.HOME, '/home/skiplec')
    assert.equal(wrapped.env.CODEX_HOME, '/run/skiplec/codex')
    assert.equal(wrapped.env.PATH, SANDBOX_PATH)
    assert.equal(wrapped.env.HTTPS_PROXY, undefined, 'the sandbox forwarder sets the proxy URL locally')
    const bwrapText = wrapped.args.join(' ')
    assert.ok(bwrapText.includes('/run/skiplec/proxy'))
    assert.ok(bwrapText.includes('/opt/skiplec-proxy/forwarder.mjs'))
    assert.ok(bwrapText.includes('/opt/skiplec-proxy/node'))
    const separator = wrapped.args.indexOf('--')
    assert.equal(wrapped.args[separator + 1], '/opt/skiplec-proxy/node')
    assert.equal(wrapped.args[separator + 2], '/opt/skiplec-proxy/forwarder.mjs')
    assert.ok(wrapped.args.slice(separator).includes('/opt/skiplec-runtime/codex'))
    const innerCommandIndex = wrapped.args.lastIndexOf('--')
    assert.equal(wrapped.args[innerCommandIndex + 1], '/opt/skiplec-runtime/codex')
    assert.ok(!wrapped.args.slice(innerCommandIndex).includes(executable), 'host executable path is not the sandbox command')
    assert.equal(fs.existsSync(path.join(sandbox.rootDir, 'proxy', 'proxy.sock')), true)
    assert.equal(fs.statSync(path.join(sandbox.rootDir, 'proxy', 'proxy.sock')).mode & 0o777, 0o600)
    const promptFile = path.join(sandbox.rootDir, 'input', 'prompt.txt')
    assert.equal(fs.readFileSync(promptFile, 'utf8'), 'task input')
    assert.equal(fs.statSync(promptFile).mode & 0o777, 0o400)
    assert.ok(fs.existsSync(sandbox.rootDir))
  } finally {
    await sandbox.cleanup()
  }
  assert.equal(fs.existsSync(sandbox.rootDir), false)
})

test('sandbox forwarder leaves the harness unstarted when the daemon proxy socket is dead', () => {
  const dir = tempDir('forwarder-dead-socket')
  const started = path.join(dir, 'started')
  const forwarder = fileURLToPath(new URL('../src/sandbox-forwarder.js', import.meta.url))
  const result = spawnSync(
    process.execPath,
    [forwarder, '--socket', path.join(dir, 'proxy.sock'), '--token', 't', '--', '/usr/bin/touch', started],
    { encoding: 'utf8', timeout: 10_000 },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /could not reach the daemon/)
  assert.equal(fs.existsSync(started), false)
})

test('sandbox homeFiles copies private regular files and rejects symlinks, hard links, oversized files and escaping targets', async () => {
  const dir = tempDir('sandbox-home-files')
  const { bwrapBin } = writeFakeBwrap(dir)
  const executable = path.join(dir, 'harness')
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const sourceDir = path.join(dir, 'host-files')
  fs.mkdirSync(sourceDir)
  const source = path.join(sourceDir, 'config.toml')
  fs.writeFileSync(source, 'model = "x"\n', { mode: 0o644 })
  const link = path.join(sourceDir, 'link.toml')
  fs.symlinkSync(source, link)
  const hardSource = path.join(sourceDir, 'hard-source.toml')
  fs.writeFileSync(hardSource, 'hard\n')
  const hard = path.join(sourceDir, 'hard.toml')
  fs.linkSync(hardSource, hard)
  const big = path.join(sourceDir, 'big.bin')
  fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 1))
  const base = {
    provider: 'claude',
    executable,
    sandboxBin: bwrapBin,
    allowedHosts: ['api.anthropic.com'],
    configEnv: ({ configDir }: { configDir: string }) => ({ CLAUDE_CONFIG_DIR: configDir }),
    credentialName: '.credentials.json',
  }
  const sandbox = await createProviderSandbox({
    ...base,
    homeFiles: [
      { source, target: 'nested/settings.toml' },
      { source: path.join(sourceDir, 'missing.toml'), target: 'missing.toml' },
    ],
  })
  try {
    const copied = path.join(sandbox.rootDir, 'home', 'nested', 'settings.toml')
    assert.equal(fs.readFileSync(copied, 'utf8'), 'model = "x"\n')
    assert.equal(fs.statSync(copied).mode & 0o777, 0o600)
    assert.equal(fs.existsSync(path.join(sandbox.rootDir, 'home', 'missing.toml')), false)
  } finally {
    await sandbox.cleanup()
  }
  assert.equal(fs.existsSync(sandbox.rootDir), false)
  assert.equal(fs.readFileSync(source, 'utf8'), 'model = "x"\n')

  const rejectedCases: Array<[string, { source: string; target: string }]> = [
    ['symlink', { source: link, target: '.claude/settings.json' }],
    ['hard link', { source: hard, target: '.claude/settings.json' }],
    ['oversized', { source: big, target: 'big.bin' }],
    ['escape target', { source, target: '../outside.toml' }],
    ['absolute target', { source, target: '/etc/passwd' }],
  ]
  for (const [name, entry] of rejectedCases) {
    await assert.rejects(
      () => createProviderSandbox({ ...base, homeFiles: [entry] }),
      (error: unknown) => error instanceof DaemonError && error.code === 'internal',
      name,
    )
  }
})

test('sandbox extra runtime paths, extra env and node PATH entry use generic options', async () => {
  const dir = tempDir('sandbox-generic-options')
  const { bwrapBin } = writeFakeBwrap(dir)
  const executable = path.join(dir, 'harness')
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const extraPath = path.join(dir, 'extra', 'lib')
  fs.mkdirSync(extraPath, { recursive: true })
  fs.writeFileSync(path.join(extraPath, 'data.txt'), 'x')
  const sandbox = await createProviderSandbox({
    provider: 'reviewer',
    executable,
    sandboxBin: bwrapBin,
    allowedHosts: ['api.example.com'],
    configEnv: ({ configDir }) => ({ REVIEWER_HOME: configDir }),
    extraEnv: { REVIEWER_FLAG: 'on' },
    nodeOnPath: true,
    runtimePaths: [extraPath],
    credentialName: 'credentials.json',
  })
  try {
    const wrapped = sandbox.wrap(executable, [])
    assert.equal(wrapped.env.PATH, `${SANDBOX_PATH}:/opt/skiplec-proxy`)
    assert.equal(wrapped.env.REVIEWER_HOME, '/run/skiplec/reviewer')
    assert.equal(wrapped.env.REVIEWER_FLAG, 'on')
    assert.equal(wrapped.env.HOME, '/home/skiplec')
    const bwrapText = wrapped.args.join(' ')
    assert.ok(bwrapText.includes(`--ro-bind ${extraPath} ${extraPath}`), bwrapText)
    assert.ok(bwrapText.includes('/run/skiplec/reviewer'))
    const parentIndex = wrapped.args.indexOf(path.dirname(extraPath))
    assert.ok(parentIndex > 0 && wrapped.args[parentIndex - 1] === '--dir')
  } finally {
    await sandbox.cleanup()
  }
})

test('claude tool policy removes shell, filesystem, web and harness tools', () => {
  const disallowed = new Set<string>(CLAUDE_DISALLOWED_TOOLS)
  for (const tool of ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Skill', 'Agent', 'mcp__*']) {
    assert.equal(disallowed.has(tool), true, `${tool} should be disallowed`)
  }
  assert.equal(disallowed.has('StructuredOutput'), false)
})



test('codex output schema normalization adds required and additionalProperties false recursively', () => {
  const raw = {
    type: 'object',
    properties: {
      answer: { type: 'string' },
      meta: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          tags: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } },
        },
      },
    },
    required: ['answer'],
  }
  const normalized = normalizeCodexOutputSchema(raw) as Record<string, any>
  assert.deepEqual(normalized.required.sort(), ['answer', 'meta'])
  assert.equal(normalized.additionalProperties, false)
  assert.deepEqual(normalized.properties.meta.required, ['count', 'tags'])
  assert.equal(normalized.properties.meta.additionalProperties, false)
  assert.equal(normalized.properties.meta.properties.tags.items.additionalProperties, false)
  assert.deepEqual(normalized.properties.meta.properties.tags.items.required, ['name'])
  assert.equal((raw as Record<string, unknown>).additionalProperties, undefined, 'input schema is not mutated')

  assert.throws(
    () => normalizeCodexOutputSchema({ type: 'array', items: { type: 'string' } }),
    (error: unknown) => error instanceof DaemonError && error.code === 'invalid_request',
  )
  assert.throws(
    () =>
      normalizeCodexOutputSchema({
        type: 'object',
        properties: { answer: { type: 'string' } },
        additionalProperties: true,
      }),
    (error: unknown) => error instanceof DaemonError && error.code === 'invalid_request',
  )
})

test('log redaction masks bearer, sk- keys, api_key/token/password values and truncates', () => {
  const text =
    'Authorization: Bearer abc.def.ghi sk-proj-1234567890 api_key=super-secret token: tok-123 password=pw123 ' +
    'x'.repeat(2000)
  const redacted = redactText(text, 120)
  assert.equal(redacted.includes('abc.def.ghi'), false)
  assert.equal(redacted.includes('sk-proj-1234567890'), false)
  assert.equal(redacted.includes('super-secret'), false)
  assert.equal(redacted.includes('tok-123'), false)
  assert.equal(redacted.includes('pw123'), false)
  assert.ok(redacted.length <= 140)
  assert.match(redacted, /\*\*\*/)
  const lines: string[] = []
  const log = createLogger((line) => lines.push(line))
  log('test_event', { detail: 'Bearer hidden-token' })
  assert.equal(JSON.parse(lines[0]).event, 'test_event')
  assert.equal(lines[0].includes('hidden-token'), false)
})
