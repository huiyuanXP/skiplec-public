import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import {
  claudeCredentialSource,
  codexCredentialSource,
  FileCredentialSource,
  KeychainCredentialSource,
  MAX_CREDENTIAL_BYTES,
  pendingCredentialPath,
  recoverPendingCredential,
  syncCredentialCopy,
  withCredentialLock,
  type CredentialSource,
} from '../src/credential-sync.js'

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skiplec-ac-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

function fakeSecurityScript(
  stateFile: string,
  logFile: string,
  delayMs = 0,
  corruptRefreshed = false,
  corruptAllWrites = false,
): string {
  return String.raw`#!${process.execPath}
import fs from 'node:fs'
const stateFile = ${JSON.stringify(stateFile)}
const logFile = ${JSON.stringify(logFile)}
const args = process.argv.slice(2)
const stdin = args[0] === '-i' ? fs.readFileSync(0, 'utf8') : ''
fs.appendFileSync(logFile, JSON.stringify({ args, stdin }) + '\n')
const delayMs = ${delayMs}
const corruptRefreshed = ${corruptRefreshed}
const corruptAllWrites = ${corruptAllWrites}
if (args[0] === 'find-generic-password') {
  setTimeout(() => {
    try {
      process.stdout.write(fs.readFileSync(stateFile, 'utf8') + '\n')
    } catch {
      process.exit(44)
    }
  }, delayMs)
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
  let value = tokens[passwordIndex + 1]
  if (corruptAllWrites) {
    value = value.replace('"', "'")
  } else if (corruptRefreshed && value.includes('"accessToken":"keychain-refreshed"')) {
    value = value.replace('"accessToken":"keychain-refreshed"', '"accessToken":keychain-refreshed')
  }
  setTimeout(() => {
    fs.writeFileSync(stateFile, value, { mode: 0o600 })
  }, delayMs)
} else {
  process.exit(2)
}
`
}

test('credential source: FileCredentialSource writes atomically with 0600 and leaves no temp files', async () => {
  const dir = tempDir('cred-file')
  const file = path.join(dir, '.credentials.json')
  const source = new FileCredentialSource(file)
  assert.equal(await source.read(), undefined)
  await source.write(Buffer.from('{"token":"one"}'))
  assert.equal((await source.read())?.toString('utf8'), '{"token":"one"}')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const inode = fs.statSync(file).ino
  await source.write(Buffer.from('{"token":"two"}'))
  assert.equal(fs.readFileSync(file, 'utf8'), '{"token":"two"}')
  assert.notEqual(fs.statSync(file).ino, inode)
  assert.deepEqual(fs.readdirSync(dir), ['.credentials.json'])
  assert.equal(fs.existsSync(source.lockPath), false)
})

test('credential sync: writes back only when the run copy changed and leaves the lock file clean', async () => {
  const dir = tempDir('cred-sync-only')
  const file = path.join(dir, 'auth.json')
  fs.writeFileSync(file, '{"tokens":{"access_token":"initial"}}', { mode: 0o600 })
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, '{"tokens":{"access_token":"refreshed"}}', { mode: 0o600 })
  const source = new FileCredentialSource(file)
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const outcome = await syncCredentialCopy({
    provider: 'codex',
    copyPath: copy,
    initialCopy: Buffer.from('{"tokens":{"access_token":"initial"}}'),
    initialSource: Buffer.from('{"tokens":{"access_token":"initial"}}'),
    source,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  assert.equal(outcome, 'written')
  assert.equal(fs.readFileSync(file, 'utf8'), '{"tokens":{"access_token":"refreshed"}}')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.existsSync(source.lockPath), false)
  assert.ok(events.some((entry) => entry.event === 'credential_refreshed' && entry.fields.provider === 'codex' && entry.fields.source === 'file'))
})

test('credential sync: an unchanged copy skips reading or writing the host source', async () => {
  const dir = tempDir('cred-sync-unchanged')
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, '{"claudeAiOauth":{"accessToken":"initial"}}', { mode: 0o600 })
  let reads = 0
  let writes = 0
  const source: CredentialSource = {
    kind: 'file',
    lockPath: path.join(dir, 'lock'),
    async read() {
      reads += 1
      return Buffer.from('{"claudeAiOauth":{"accessToken":"host-changed"}}')
    },
    async write() {
      writes += 1
    },
  }
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const outcome = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}'),
    initialSource: Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}'),
    source,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  assert.equal(outcome, 'unchanged')
  assert.equal(reads, 0)
  assert.equal(writes, 0)
  assert.equal(events.length, 0)
})

test('credential sync: a concurrent host change wins over the sandbox refresh', async () => {
  const dir = tempDir('cred-sync-concurrent')
  const file = path.join(dir, '.credentials.json')
  fs.writeFileSync(file, '{"claudeAiOauth":{"accessToken":"host-refreshed"}}', { mode: 0o600 })
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, '{"claudeAiOauth":{"accessToken":"sandbox-refreshed"}}', { mode: 0o600 })
  const source = new FileCredentialSource(file)
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const outcome = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}'),
    initialSource: Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}'),
    source,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  assert.equal(outcome, 'host_changed')
  assert.equal(fs.readFileSync(file, 'utf8'), '{"claudeAiOauth":{"accessToken":"host-refreshed"}}')
  assert.equal(fs.existsSync(source.lockPath), false)
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_skipped' && entry.fields.reason === 'host_changed'))
  assert.ok(!events.some((entry) => entry.event === 'credential_refreshed'))
})

test('credential sync: missing copy and missing host source report explicit outcomes', async () => {
  const dir = tempDir('cred-sync-missing')
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const initialClaude = Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}')
  const copyMissing = await syncCredentialCopy({
    provider: 'claude',
    copyPath: path.join(dir, 'missing-copy'),
    initialCopy: initialClaude,
    initialSource: initialClaude,
    source: new FileCredentialSource(path.join(dir, 'host-missing')),
    log,
  })
  assert.equal(copyMissing, 'copy_missing')
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, '{"claudeAiOauth":{"accessToken":"changed"}}', { mode: 0o600 })
  const hostMissing = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: initialClaude,
    initialSource: initialClaude,
    source: new FileCredentialSource(path.join(dir, 'host-missing')),
    log,
  })
  assert.equal(hostMissing, 'host_missing')
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_skipped' && entry.fields.reason === 'copy_missing'))
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_skipped' && entry.fields.reason === 'host_missing'))
})

test('credential source: macOS Claude uses the host Keychain when no credentials file exists and writes refreshes back', async () => {
  const dir = tempDir('cred-keychain')
  const stateFile = path.join(dir, 'keychain-state.json')
  const logFile = path.join(dir, 'security.jsonl')
  const securityBin = path.join(dir, 'security.mjs')
  fs.writeFileSync(securityBin, fakeSecurityScript(stateFile, logFile), { mode: 0o755 })
  fs.writeFileSync(stateFile, '{"claudeAiOauth":{"accessToken":"keychain-initial"}}', { mode: 0o600 })
  const homeDir = path.join(dir, 'home')
  fs.mkdirSync(homeDir)
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir)

  const source = claudeCredentialSource({ homeDir, platform: 'darwin', stateDir, securityBin, account: 'tester' })
  assert.equal(source.kind, 'keychain')
  assert.equal(source.lockPath, path.join(stateDir, 'claude-keychain-refresh.lock'))
  assert.equal((await source.read())?.toString('utf8'), '{"claudeAiOauth":{"accessToken":"keychain-initial"}}')

  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, '{"claudeAiOauth":{"accessToken":"keychain-refreshed"}}', { mode: 0o600 })
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const outcome = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: Buffer.from('{"claudeAiOauth":{"accessToken":"keychain-initial"}}'),
    initialSource: Buffer.from('{"claudeAiOauth":{"accessToken":"keychain-initial"}}'),
    source,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  assert.equal(outcome, 'written')
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{"claudeAiOauth":{"accessToken":"keychain-refreshed"}}')
  assert.ok(events.some((entry) => entry.event === 'credential_refreshed' && entry.fields.source === 'keychain'))
  assert.deepEqual(events.filter((entry) => entry.event !== 'credential_refreshed'), [])
  const securityCalls = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; stdin: string })
  assert.deepEqual(securityCalls[0], { args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], stdin: '' })
  assert.deepEqual(securityCalls[1], { args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], stdin: '' })
  assert.deepEqual(securityCalls[2], { args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], stdin: '' })
  assert.deepEqual(securityCalls[3].args, ['-i'])
  assert.ok(securityCalls[3].stdin.startsWith('add-generic-password -U -s "Claude Code-credentials" -a "tester" -w '))
  assert.ok(securityCalls[3].stdin.includes('keychain-refreshed'))
  assert.deepEqual(securityCalls[4], { args: ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], stdin: '' })
  assert.equal(fs.existsSync(path.join(stateDir, 'claude-keychain-refresh.lock')), false)
})

test('credential source: Keychain writeback restores the previous value and saves pending when readback differs', async () => {
  const dir = tempDir('cred-keychain-corrupt')
  const stateFile = path.join(dir, 'keychain-state.json')
  const logFile = path.join(dir, 'security.jsonl')
  const securityBin = path.join(dir, 'security.mjs')
  fs.writeFileSync(securityBin, fakeSecurityScript(stateFile, logFile, 0, true), { mode: 0o755 })
  const initial = '{"claudeAiOauth":{"accessToken":"keychain-initial"}}'
  const refreshed = '{"claudeAiOauth":{"accessToken":"keychain-refreshed"}}'
  fs.writeFileSync(stateFile, initial, { mode: 0o600 })
  const source = new KeychainCredentialSource({ securityBin, lockPath: path.join(dir, 'lock') })
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, refreshed, { mode: 0o600 })
  const pendingPath = path.join(dir, 'claude-credential-pending.json')
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const outcome = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: Buffer.from(initial),
    initialSource: Buffer.from(initial),
    source,
    pendingPath,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  assert.equal(outcome, 'write_failed')
  assert.equal(fs.readFileSync(stateFile, 'utf8'), initial, 'the previous Keychain value is restored')
  assert.equal(fs.existsSync(pendingPath), true)
  const envelope = JSON.parse(fs.readFileSync(pendingPath, 'utf8'))
  assert.equal(envelope.copy, Buffer.from(refreshed).toString('base64'))
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_failed' && /verification failed/.test(String(entry.fields.error))))
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_pending' && entry.fields.path === pendingPath))
  assert.ok(!events.some((entry) => entry.event === 'credential_refreshed'))
})

test('credential source: Keychain writeback reports an unrecoverable previous value and keeps pending', async () => {
  const dir = tempDir('cred-keychain-unrecoverable')
  const stateFile = path.join(dir, 'keychain-state.json')
  const logFile = path.join(dir, 'security.jsonl')
  const securityBin = path.join(dir, 'security.mjs')
  fs.writeFileSync(securityBin, fakeSecurityScript(stateFile, logFile, 0, false, true), { mode: 0o755 })
  const initial = '{"claudeAiOauth":{"accessToken":"keychain-initial"}}'
  const refreshed = '{"claudeAiOauth":{"accessToken":"keychain-refreshed"}}'
  fs.writeFileSync(stateFile, initial, { mode: 0o600 })
  const source = new KeychainCredentialSource({ securityBin, lockPath: path.join(dir, 'lock') })
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, refreshed, { mode: 0o600 })
  const pendingPath = path.join(dir, 'claude-credential-pending.json')
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const outcome = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: Buffer.from(initial),
    initialSource: Buffer.from(initial),
    source,
    pendingPath,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  assert.equal(outcome, 'write_failed')
  assert.equal(fs.existsSync(pendingPath), true)
  const envelope = JSON.parse(fs.readFileSync(pendingPath, 'utf8'))
  assert.equal(envelope.copy, Buffer.from(refreshed).toString('base64'))
  assert.ok(
    events.some(
      (entry) =>
        entry.event === 'credential_writeback_failed' &&
        /could not be restored/.test(String(entry.fields.error)),
    ),
  )
  assert.ok(events.some((entry) => entry.event === 'credential_writeback_pending' && entry.fields.path === pendingPath))
  assert.ok(!events.some((entry) => entry.event === 'credential_refreshed'))
})

test('credential source: Claude prefers an existing credentials file and other platforms always use the file source', async () => {
  const dir = tempDir('cred-select')
  const homeDir = path.join(dir, 'home')
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true })
  const file = path.join(homeDir, '.claude', '.credentials.json')
  fs.writeFileSync(file, '{"file":true}', { mode: 0o600 })
  const withFile = claudeCredentialSource({ homeDir, platform: 'darwin', stateDir: dir })
  assert.equal(withFile.kind, 'file')
  assert.equal((await withFile.read())?.toString('utf8'), '{"file":true}')

  const linux = claudeCredentialSource({ homeDir: path.join(dir, 'empty'), platform: 'linux', stateDir: dir })
  assert.equal(linux.kind, 'file')
  assert.equal(linux.lockPath, path.join(dir, 'empty', '.claude', '.credentials.json.skiplec-refresh.lock'))

  const codex = codexCredentialSource(homeDir)
  assert.equal(codex.path, path.join(homeDir, '.codex', 'auth.json'))
})

test('credential source: Keychain read tolerates missing entries and fails on write errors', async () => {
  const dir = tempDir('cred-keychain-errors')
  const securityBin = path.join(dir, 'security-failing')
  fs.writeFileSync(securityBin, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const source = new KeychainCredentialSource({ securityBin, lockPath: path.join(dir, 'lock') })
  assert.equal(await source.read(), undefined)
  await assert.rejects(() => source.write(Buffer.from('token')), /security add-generic-password failed/)
})

test('credential sync: rejects symlink, hard link, FIFO, oversized and invalid copies without touching the host', { timeout: 5000 }, async () => {
  const dir = tempDir('cred-unsafe')
  const host = path.join(dir, '.credentials.json')
  const initial = Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}')
  fs.writeFileSync(host, initial, { mode: 0o600 })
  const source = new FileCredentialSource(host)
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const attempt = async (copyPath: string, provider: 'claude' | 'codex' = 'claude'): Promise<void> => {
    events.length = 0
    const outcome = await syncCredentialCopy({
      provider,
      copyPath,
      initialCopy: initial,
      initialSource: initial,
      source,
      log,
    })
    assert.equal(outcome, 'copy_skipped', copyPath)
    assert.equal(fs.readFileSync(host, 'utf8'), initial.toString('utf8'), 'host credential stays unchanged')
    assert.ok(!events.some((entry) => entry.event === 'credential_refreshed'))
    assert.equal(fs.existsSync(source.lockPath), false)
  }
  const reason = () => {
    const skipped = events.find((entry) => entry.event === 'credential_writeback_skipped')
    return skipped?.fields.reason
  }

  const symlinkCopy = path.join(dir, 'symlink-copy.json')
  const symlinkTarget = path.join(dir, 'symlink-target.json')
  fs.writeFileSync(symlinkTarget, '{"claudeAiOauth":{"accessToken":"host-secret"}}', { mode: 0o600 })
  fs.symlinkSync(symlinkTarget, symlinkCopy)
  await attempt(symlinkCopy)
  assert.equal(reason(), 'copy_symlink')

  const hardTarget = path.join(dir, 'hard-target.json')
  const hardCopy = path.join(dir, 'hard-copy.json')
  fs.writeFileSync(hardTarget, '{"claudeAiOauth":{"accessToken":"refreshed"}}', { mode: 0o600 })
  fs.linkSync(hardTarget, hardCopy)
  await attempt(hardCopy)
  assert.equal(reason(), 'copy_hard_link')

  const fifoCopy = path.join(dir, 'fifo-copy.json')
  const fifo = spawnSync('mkfifo', [fifoCopy])
  assert.equal(fifo.status, 0, fifo.stderr?.toString('utf8'))
  await attempt(fifoCopy)
  assert.equal(reason(), 'copy_not_regular')

  const oversizedCopy = path.join(dir, 'oversized-copy.json')
  fs.writeFileSync(
    oversizedCopy,
    Buffer.concat([
      Buffer.from('{"claudeAiOauth":{"accessToken":"'),
      Buffer.alloc(MAX_CREDENTIAL_BYTES, 0x61),
      Buffer.from('"}}'),
    ]),
    { mode: 0o600 },
  )
  await attempt(oversizedCopy)
  assert.equal(reason(), 'copy_too_large')

  const nonJsonCopy = path.join(dir, 'non-json-copy.json')
  fs.writeFileSync(nonJsonCopy, 'not json', { mode: 0o600 })
  await attempt(nonJsonCopy)
  assert.equal(reason(), 'copy_invalid_json')

  const wrongShapeCopy = path.join(dir, 'wrong-shape-copy.json')
  fs.writeFileSync(wrongShapeCopy, '{"token":"refreshed"}', { mode: 0o600 })
  await attempt(wrongShapeCopy)
  assert.equal(reason(), 'copy_invalid_shape')

  const invalidCodexCopy = path.join(dir, 'invalid-codex-copy.json')
  fs.writeFileSync(invalidCodexCopy, '{"tokens":{}}', { mode: 0o600 })
  await attempt(invalidCodexCopy, 'codex')
  assert.equal(reason(), 'copy_invalid_shape')
})

test('credential sync: rejects changed account identity and newly added key fields without touching the host', async () => {
  const cases: Array<{ provider: 'claude' | 'codex'; initial: string; changed: string; reason: string }> = [
    {
      provider: 'claude',
      initial:
        '{"claudeAiOauth":{"accessToken":"initial","accountUuid":"account-a"},"organizationUuid":"org-a"}',
      changed:
        '{"claudeAiOauth":{"accessToken":"refreshed","accountUuid":"account-b"},"organizationUuid":"org-a"}',
      reason: 'account_changed',
    },
    {
      provider: 'claude',
      initial:
        '{"claudeAiOauth":{"accessToken":"initial","accountUuid":"account-a"},"organizationUuid":"org-a"}',
      changed:
        '{"claudeAiOauth":{"accessToken":"refreshed","accountUuid":"account-a"},"organizationUuid":"org-b"}',
      reason: 'account_changed',
    },
    {
      provider: 'codex',
      initial: '{"auth_mode":"chatgpt","tokens":{"access_token":"initial","account_id":"account-a"}}',
      changed: '{"auth_mode":"apikey","tokens":{"access_token":"refreshed","account_id":"account-a"}}',
      reason: 'account_changed',
    },
    {
      provider: 'codex',
      initial: '{"auth_mode":"chatgpt","tokens":{"access_token":"initial","account_id":"account-a"}}',
      changed: '{"auth_mode":"chatgpt","tokens":{"access_token":"refreshed","account_id":"account-b"}}',
      reason: 'account_changed',
    },
    {
      provider: 'codex',
      initial: '{"auth_mode":"chatgpt","tokens":{"access_token":"initial","account_id":"account-a"}}',
      changed:
        '{"auth_mode":"chatgpt","OPENAI_API_KEY":"sk-attacker","tokens":{"access_token":"refreshed","account_id":"account-a"}}',
      reason: 'new_secret_field',
    },
  ]
  for (const entry of cases) {
    const dir = tempDir('cred-continuity')
    const host = path.join(dir, entry.provider === 'claude' ? '.credentials.json' : 'auth.json')
    fs.writeFileSync(host, entry.initial, { mode: 0o600 })
    const copy = path.join(dir, 'copy.json')
    fs.writeFileSync(copy, entry.changed, { mode: 0o600 })
    const source = new FileCredentialSource(host)
    const events: Array<{ event: string; fields: Record<string, unknown> }> = []
    const outcome = await syncCredentialCopy({
      provider: entry.provider,
      copyPath: copy,
      initialCopy: Buffer.from(entry.initial),
      initialSource: Buffer.from(entry.initial),
      source,
      log: (event, fields) => events.push({ event, fields: fields ?? {} }),
    })
    assert.equal(outcome, 'copy_skipped', `${entry.provider}:${entry.reason}`)
    assert.equal(fs.readFileSync(host, 'utf8'), entry.initial)
    assert.equal(events.length, 1)
    assert.equal(events[0].event, 'credential_writeback_skipped')
    assert.equal(events[0].fields.reason, entry.reason)
    assert.equal(fs.existsSync(source.lockPath), false)
  }
})

test('credential sync: allows identity fields absent at run start to appear during refresh', async () => {
  const cases: Array<{ provider: 'claude' | 'codex'; initial: string; refreshed: string }> = [
    {
      provider: 'claude',
      initial: '{"claudeAiOauth":{"accessToken":"initial"}}',
      refreshed:
        '{"claudeAiOauth":{"accessToken":"refreshed","emailAddress":"user@example.com"}}',
    },
    {
      provider: 'codex',
      initial: '{"tokens":{"access_token":"initial"}}',
      refreshed:
        '{"auth_mode":"chatgpt","tokens":{"access_token":"refreshed","account_id":"account-a"}}',
    },
  ]
  for (const entry of cases) {
    const dir = tempDir('cred-continuity-new-identity')
    const host = path.join(dir, entry.provider === 'claude' ? '.credentials.json' : 'auth.json')
    fs.writeFileSync(host, entry.initial, { mode: 0o600 })
    const copy = path.join(dir, 'copy.json')
    fs.writeFileSync(copy, entry.refreshed, { mode: 0o600 })
    const source = new FileCredentialSource(host)
    const events: Array<{ event: string; fields: Record<string, unknown> }> = []
    const outcome = await syncCredentialCopy({
      provider: entry.provider,
      copyPath: copy,
      initialCopy: Buffer.from(entry.initial),
      initialSource: Buffer.from(entry.initial),
      source,
      log: (event, fields) => events.push({ event, fields: fields ?? {} }),
    })
    assert.equal(outcome, 'written', entry.provider)
    assert.equal(fs.readFileSync(host, 'utf8'), entry.refreshed)
    assert.ok(events.some((event) => event.event === 'credential_refreshed'))
    assert.equal(fs.existsSync(source.lockPath), false)
  }
})

test('credential sync: failed writeback saves a private pending copy and recovery applies it before the next run', async () => {
  const dir = tempDir('cred-pending')
  const host = path.join(dir, '.credentials.json')
  const initial = Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}')
  const refreshed = Buffer.from('{"claudeAiOauth":{"accessToken":"refreshed"}}')
  fs.writeFileSync(host, initial, { mode: 0o600 })
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, refreshed, { mode: 0o600 })
  const stateDir = path.join(dir, 'state')
  const pendingPath = pendingCredentialPath(stateDir, 'claude')
  const fileSource = new FileCredentialSource(host)
  let failWrites = true
  const source: CredentialSource = {
    kind: 'file',
    lockPath: fileSource.lockPath,
    read: () => fileSource.read(),
    write: async (content) => {
      if (failWrites) throw new Error('disk full while writing credential')
      await fileSource.write(content)
    },
  }
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const outcome = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: initial,
    initialSource: initial,
    source,
    pendingPath,
    log,
  })
  assert.equal(outcome, 'write_failed')
  assert.equal(fs.readFileSync(host, 'utf8'), initial.toString('utf8'))
  assert.equal(fs.statSync(pendingPath).mode & 0o777, 0o600)
  const envelope = JSON.parse(fs.readFileSync(pendingPath, 'utf8'))
  assert.equal(envelope.version, 1)
  assert.equal(envelope.provider, 'claude')
  assert.deepEqual(Buffer.from(envelope.copy, 'base64'), refreshed)
  assert.deepEqual(Buffer.from(envelope.initialSource, 'base64'), initial)
  const pendingEvent = events.find((entry) => entry.event === 'credential_writeback_pending')
  assert.ok(pendingEvent)
  assert.deepEqual(Object.keys(pendingEvent.fields), ['path'])
  assert.equal(pendingEvent.fields.path, pendingPath)
  assert.ok(!JSON.stringify(events).includes('refreshed'))

  failWrites = false
  const recovered = await recoverPendingCredential({ provider: 'claude', pendingPath, source, log })
  assert.equal(recovered, 'recovered')
  assert.equal(fs.readFileSync(host, 'utf8'), refreshed.toString('utf8'))
  assert.equal(fs.existsSync(pendingPath), false)
  assert.ok(events.some((entry) => entry.event === 'credential_recovered' && entry.fields.path === pendingPath))
})

test('credential sync: pending recovery rejects a pending copy whose account identity changed', async () => {
  const dir = tempDir('cred-pending-account')
  const host = path.join(dir, '.credentials.json')
  const initial = '{"claudeAiOauth":{"accessToken":"initial","accountUuid":"account-a"}}'
  fs.writeFileSync(host, initial, { mode: 0o600 })
  const pendingPath = path.join(dir, 'claude-credential-pending.json')
  fs.writeFileSync(
    pendingPath,
    JSON.stringify({
      version: 1,
      provider: 'claude',
      copy: Buffer.from('{"claudeAiOauth":{"accessToken":"refreshed","accountUuid":"account-b"}}').toString('base64'),
      initialSource: Buffer.from(initial).toString('base64'),
    }) + '\n',
    { mode: 0o600 },
  )
  const source = new FileCredentialSource(host)
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const outcome = await recoverPendingCredential({
    provider: 'claude',
    pendingPath,
    source,
    log: (event, fields) => events.push({ event, fields: fields ?? {} }),
  })
  assert.equal(outcome, 'invalid')
  assert.equal(fs.readFileSync(host, 'utf8'), initial)
  assert.equal(fs.existsSync(pendingPath), false)
  assert.ok(events.some((entry) => entry.event === 'credential_pending_invalid' && entry.fields.path === pendingPath))
})

test('credential sync: pending recovery keeps the pending file on transient read errors', async () => {
  const dir = tempDir('cred-pending-unreadable')
  const host = path.join(dir, '.credentials.json')
  const initial = Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}')
  const refreshed = Buffer.from('{"claudeAiOauth":{"accessToken":"refreshed"}}')
  fs.writeFileSync(host, initial, { mode: 0o600 })
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, refreshed, { mode: 0o600 })
  const stateDir = path.join(dir, 'state')
  const pendingPath = pendingCredentialPath(stateDir, 'claude')
  const fileSource = new FileCredentialSource(host)
  let failWrites = true
  const source: CredentialSource = {
    kind: 'file',
    lockPath: fileSource.lockPath,
    read: () => fileSource.read(),
    write: async (content) => {
      if (failWrites) throw new Error('write failed')
      await fileSource.write(content)
    },
  }
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const first = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: initial,
    initialSource: initial,
    source,
    pendingPath,
    log,
  })
  assert.equal(first, 'write_failed')
  assert.equal(fs.existsSync(pendingPath), true)

  const originalOpen = fs.promises.open
  fs.promises.open = (async (...args: Parameters<typeof fs.promises.open>) => {
    if (String(args[0]) === pendingPath) {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' })
    }
    return originalOpen.apply(fs.promises, args)
  }) as typeof fs.promises.open
  let outcome: string
  try {
    outcome = await recoverPendingCredential({ provider: 'claude', pendingPath, source, log })
  } finally {
    fs.promises.open = originalOpen
  }
  assert.equal(outcome, 'unreadable')
  assert.equal(fs.existsSync(pendingPath), true, 'the pending file is kept for a later attempt')
  assert.equal(fs.readFileSync(host, 'utf8'), initial.toString('utf8'))
  assert.ok(events.some((entry) => entry.event === 'credential_pending_unreadable' && entry.fields.path === pendingPath))
  assert.ok(!events.some((entry) => entry.event === 'credential_pending_invalid'))

  failWrites = false
  const recovered = await recoverPendingCredential({ provider: 'claude', pendingPath, source, log })
  assert.equal(recovered, 'recovered')
  assert.equal(fs.readFileSync(host, 'utf8'), refreshed.toString('utf8'))
  assert.equal(fs.existsSync(pendingPath), false)
})

test('credential sync: pending recovery leaves the host when it changed and keeps the pending file when the host is missing', async () => {
  const dir = tempDir('cred-pending-conflict')
  const host = path.join(dir, '.credentials.json')
  const initial = Buffer.from('{"claudeAiOauth":{"accessToken":"initial"}}')
  const refreshed = Buffer.from('{"claudeAiOauth":{"accessToken":"refreshed"}}')
  fs.writeFileSync(host, initial, { mode: 0o600 })
  const copy = path.join(dir, 'copy.json')
  fs.writeFileSync(copy, refreshed, { mode: 0o600 })
  const stateDir = path.join(dir, 'state')
  const pendingPath = pendingCredentialPath(stateDir, 'claude')
  const fileSource = new FileCredentialSource(host)
  let failWrites = true
  const source: CredentialSource = {
    kind: 'file',
    lockPath: fileSource.lockPath,
    read: () => fileSource.read(),
    write: async (content) => {
      if (failWrites) throw new Error('write failed')
      await fileSource.write(content)
    },
  }
  const events: Array<{ event: string; fields: Record<string, unknown> }> = []
  const log = (event: string, fields?: Record<string, unknown>) => events.push({ event, fields: fields ?? {} })
  const first = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: initial,
    initialSource: initial,
    source,
    pendingPath,
    log,
  })
  assert.equal(first, 'write_failed')
  assert.equal(fs.existsSync(pendingPath), true)

  fs.writeFileSync(host, '{"claudeAiOauth":{"accessToken":"host-newer"}}', { mode: 0o600 })
  failWrites = false
  const hostChanged = await recoverPendingCredential({ provider: 'claude', pendingPath, source, log })
  assert.equal(hostChanged, 'host_changed')
  assert.equal(fs.readFileSync(host, 'utf8'), '{"claudeAiOauth":{"accessToken":"host-newer"}}')
  assert.equal(fs.existsSync(pendingPath), false)
  assert.ok(events.some((entry) => entry.event === 'credential_pending_skipped' && entry.fields.reason === 'host_changed'))

  fs.writeFileSync(host, initial, { mode: 0o600 })
  failWrites = true
  const second = await syncCredentialCopy({
    provider: 'claude',
    copyPath: copy,
    initialCopy: initial,
    initialSource: initial,
    source,
    pendingPath,
    log,
  })
  assert.equal(second, 'write_failed')
  fs.unlinkSync(host)
  failWrites = false
  const hostMissing = await recoverPendingCredential({ provider: 'claude', pendingPath, source, log })
  assert.equal(hostMissing, 'host_missing')
  assert.equal(fs.existsSync(pendingPath), true)
  assert.ok(events.some((entry) => entry.event === 'credential_pending_skipped' && entry.fields.reason === 'host_missing'))
})

test('credential lock: stores a token and removes only its own lock while reclaiming stale locks', async () => {
  const dir = tempDir('cred-lock')
  const lockPath = path.join(dir, 'credential.lock')
  await withCredentialLock(lockPath, async () => {
    const current = fs.readFileSync(lockPath, 'utf8')
    assert.match(current, /^[0-9a-f]{32}\n$/)
    fs.writeFileSync(lockPath, 'foreign-owner\n', { mode: 0o600 })
  })
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'foreign-owner\n', 'a replaced lock is not deleted')
  fs.unlinkSync(lockPath)

  const stalePath = path.join(dir, 'stale.lock')
  fs.writeFileSync(stalePath, 'stale-owner\n', { mode: 0o600 })
  const old = new Date(Date.now() - 120_000)
  fs.utimesSync(stalePath, old, old)
  let observed = ''
  await withCredentialLock(stalePath, async () => {
    observed = fs.readFileSync(stalePath, 'utf8')
  })
  assert.match(observed, /^[0-9a-f]{32}\n$/)
  assert.equal(fs.existsSync(stalePath), false)
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.reclaim-')), [])
})

test('credential lock: stale reclaim verifies the moved token and restores a lock replaced just before rename', async () => {
  const dir = tempDir('cred-lock-reclaim-race')
  const lockPath = path.join(dir, 'credential.lock')
  fs.writeFileSync(lockPath, 'stale-owner\n', { mode: 0o600 })
  const old = new Date(Date.now() - 120_000)
  fs.utimesSync(lockPath, old, old)
  const originalRename = fs.renameSync
  const originalLink = fs.linkSync
  let replaced = false
  fs.renameSync = ((source: fs.PathLike, destination: fs.PathLike) => {
    if (!replaced && String(source) === lockPath && String(destination).includes('.reclaim-')) {
      replaced = true
      fs.writeFileSync(lockPath, 'fresh-owner\n', { mode: 0o600 })
      fs.utimesSync(lockPath, old, old)
    }
    return originalRename(source, destination)
  }) as typeof fs.renameSync
  fs.linkSync = ((existingPath: fs.PathLike, newPath: fs.PathLike) => {
    originalLink(existingPath, newPath)
    if (String(newPath) === lockPath) fs.utimesSync(newPath, new Date(), new Date())
  }) as typeof fs.linkSync
  try {
    await assert.rejects(
      () => withCredentialLock(lockPath, async () => 'should not run', { timeoutMs: 80 }),
      /Timed out waiting for credential refresh lock/,
    )
  } finally {
    fs.renameSync = originalRename
    fs.linkSync = originalLink
  }
  assert.equal(replaced, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'fresh-owner\n', 'the fresh lock is kept at the lock path')
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.reclaim-')), [])
})

test('credential lock: removes the reclaim file when restoring finds an existing lock', async () => {
  const dir = tempDir('cred-lock-reclaim-eexist')
  const lockPath = path.join(dir, 'credential.lock')
  fs.writeFileSync(lockPath, 'stale-owner\n', { mode: 0o600 })
  const old = new Date(Date.now() - 120_000)
  fs.utimesSync(lockPath, old, old)
  const originalRename = fs.renameSync
  const originalLink = fs.linkSync
  let movedConflict = false
  let linkConflict = false
  fs.renameSync = ((source: fs.PathLike, destination: fs.PathLike) => {
    if (!movedConflict && String(source) === lockPath && String(destination).includes('.reclaim-')) {
      movedConflict = true
      fs.writeFileSync(lockPath, 'replacement-owner\n', { mode: 0o600 })
      fs.utimesSync(lockPath, old, old)
    }
    return originalRename(source, destination)
  }) as typeof fs.renameSync
  fs.linkSync = ((existingPath: fs.PathLike, newPath: fs.PathLike) => {
    if (!linkConflict && String(newPath) === lockPath) {
      linkConflict = true
      fs.writeFileSync(lockPath, 'existing-owner\n', { mode: 0o600 })
      throw Object.assign(new Error('EEXIST: file already exists'), { code: 'EEXIST' })
    }
    return originalLink(existingPath, newPath)
  }) as typeof fs.linkSync
  try {
    await assert.rejects(
      () => withCredentialLock(lockPath, async () => 'should not run', { timeoutMs: 80 }),
      /Timed out waiting for credential refresh lock/,
    )
  } finally {
    fs.renameSync = originalRename
    fs.linkSync = originalLink
  }
  assert.equal(movedConflict, true)
  assert.equal(linkConflict, true)
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'existing-owner\n')
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('.reclaim-')), [])
})

test('credential source: Keychain writes from stdin asynchronously without blocking the event loop', async () => {
  const dir = tempDir('cred-keychain-async')
  const stateFile = path.join(dir, 'keychain-state.json')
  const logFile = path.join(dir, 'security.jsonl')
  const securityBin = path.join(dir, 'security.mjs')
  fs.writeFileSync(securityBin, fakeSecurityScript(stateFile, logFile, 150), { mode: 0o755 })
  const source = new KeychainCredentialSource({ securityBin, lockPath: path.join(dir, 'lock') })
  let ticked = false
  setTimeout(() => {
    ticked = true
  }, 20)
  await source.write(Buffer.from('{"claudeAiOauth":{"accessToken":"async-refreshed"}}'))
  assert.equal(ticked, true, 'the event loop continued while security read stdin')
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{"claudeAiOauth":{"accessToken":"async-refreshed"}}')
  const calls = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; stdin: string })
  assert.equal(calls.length, 3)
  assert.equal(calls[0].args[0], 'find-generic-password')
  assert.deepEqual(calls[1].args, ['-i'])
  assert.ok(!calls[1].args.join(' ').includes('async-refreshed'))
  assert.ok(calls[1].stdin.includes('async-refreshed'))
  assert.equal(calls[2].args[0], 'find-generic-password')
})
