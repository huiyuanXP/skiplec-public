import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

import { redactText, type Logger } from './log.js'
import { DaemonError, type ProviderName } from './protocol.js'

export const MAX_CREDENTIAL_BYTES = 1024 * 1024
const MAX_PENDING_CREDENTIAL_BYTES = 4 * 1024 * 1024
const LOCK_RETRY_MS = 25
const LOCK_TIMEOUT_MS = 3000
const LOCK_STALE_MS = 30_000
const SECURITY_READ_TIMEOUT_MS = 5000
const SECURITY_WRITE_TIMEOUT_MS = 10_000
const MAX_SECURITY_OUTPUT_BYTES = 4 * 1024 * 1024

export interface CredentialSource {
  readonly kind: 'file' | 'keychain'
  readonly lockPath: string
  read(): Promise<Buffer | undefined>
  write(content: Buffer): Promise<void>
}

type CredentialFileRead =
  | { status: 'ok'; content: Buffer }
  | { status: 'missing' }
  | { status: 'skipped'; reason: 'symlink' | 'not_regular' | 'hard_link' | 'too_large' | 'unreadable' }

function lockParent(lockPath: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
}

function lockTokenForFile(lockPath: string): string | undefined {
  try {
    return fs.readFileSync(lockPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function removeLockIfOwned(lockPath: string, token: string): void {
  const current = lockTokenForFile(lockPath)
  if (current !== `${token}\n`) return
  try {
    fs.unlinkSync(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/** Run a credential write-back under a per-source lock carrying an ownership token. */
export async function withCredentialLock<T>(
  lockPath: string,
  action: () => Promise<T>,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  lockParent(lockPath)
  const token = crypto.randomBytes(16).toString('hex')
  const deadline = Date.now() + (options.timeoutMs ?? LOCK_TIMEOUT_MS)
  let fd: number | undefined
  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, `${token}\n`)
      } catch (writeError) {
        try {
          fs.closeSync(fd)
        } catch {
          // The descriptor is already closed.
        }
        fd = undefined
        try {
          fs.unlinkSync(lockPath)
        } catch {
          // The partial lock file was already removed.
        }
        throw writeError
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      try {
        const stat = fs.statSync(lockPath)
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          const observed = lockTokenForFile(lockPath)
          if (observed !== undefined) {
            const reclaimPath = `${lockPath}.reclaim-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
            try {
              fs.renameSync(lockPath, reclaimPath)
            } catch (renameError) {
              if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') continue
              throw renameError
            }
            const movedToken = lockTokenForFile(reclaimPath)
            const movedStat = fs.statSync(reclaimPath)
            if (movedToken === observed && Date.now() - movedStat.mtimeMs > LOCK_STALE_MS) {
              try {
                fs.unlinkSync(reclaimPath)
              } catch (unlinkError) {
                if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError
              }
              continue
            }
            try {
              fs.linkSync(reclaimPath, lockPath)
            } catch (restoreError) {
              if ((restoreError as NodeJS.ErrnoException).code !== 'EEXIST') throw restoreError
            }
            try {
              fs.unlinkSync(reclaimPath)
            } catch (unlinkError) {
              if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError
            }
          }
          continue
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw statError
      }
      if (Date.now() >= deadline) {
        throw new DaemonError('internal', `Timed out waiting for credential refresh lock ${lockPath}`)
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  try {
    return await action()
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // The descriptor is already closed.
    }
    removeLockIfOwned(lockPath, token)
  }
}

async function readPrivateRegularFile(filePath: string, maxBytes: number): Promise<CredentialFileRead> {
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0)
  let handle: fs.promises.FileHandle
  try {
    handle = await fs.promises.open(filePath, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { status: 'missing' }
    if (code === 'ELOOP') return { status: 'skipped', reason: 'symlink' }
    return { status: 'skipped', reason: 'unreadable' }
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return { status: 'skipped', reason: 'not_regular' }
    if (stat.nlink !== 1) return { status: 'skipped', reason: 'hard_link' }
    if (stat.size > maxBytes) return { status: 'skipped', reason: 'too_large' }
    const chunks: Buffer[] = []
    const buffer = Buffer.alloc(64 * 1024)
    let total = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) return { status: 'skipped', reason: 'too_large' }
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)))
    }
    return { status: 'ok', content: Buffer.concat(chunks) }
  } catch {
    return { status: 'skipped', reason: 'unreadable' }
  } finally {
    try {
      await handle.close()
    } catch {
      // The descriptor is already closed.
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

type CredentialKind = 'claude' | 'codex' | 'generic'

function credentialKind(provider: ProviderName): CredentialKind {
  if (provider === 'claude') return 'claude'
  if (provider === 'codex') return 'codex'
  return 'generic'
}

function validateCredentialContent(provider: ProviderName, content: Buffer): { ok: true; parsed: unknown } | { ok: false; reason: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(content.toString('utf8'))
  } catch {
    return { ok: false, reason: 'copy_invalid_json' }
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'copy_invalid_shape' }
  const kind = credentialKind(provider)
  if (kind === 'generic') return { ok: true, parsed }
  if (kind === 'claude') {
    const oauth = parsed.claudeAiOauth
    if (!isRecord(oauth)) return { ok: false, reason: 'copy_invalid_shape' }
    if (typeof oauth.accessToken !== 'string' || !oauth.accessToken) return { ok: false, reason: 'copy_invalid_shape' }
    if (oauth.refreshToken !== undefined && typeof oauth.refreshToken !== 'string') {
      return { ok: false, reason: 'copy_invalid_shape' }
    }
    return { ok: true, parsed }
  }
  if (typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY) return { ok: true, parsed }
  const tokens = parsed.tokens
  if (!isRecord(tokens)) return { ok: false, reason: 'copy_invalid_shape' }
  if (['access_token', 'refresh_token', 'id_token'].some((key) => typeof tokens[key] === 'string' && tokens[key])) {
    return { ok: true, parsed }
  }
  return { ok: false, reason: 'copy_invalid_shape' }
}

function collectIdentityFields(
  provider: ProviderName,
  parsed: Record<string, unknown>,
): Map<string, string> {
  const fields = new Map<string, string>()
  const add = (pathName: string, value: unknown) => {
    if (typeof value === 'string' && value) fields.set(pathName, value)
  }
  const collect = (prefix: string, record: Record<string, unknown>, keys: readonly string[]) => {
    for (const key of keys) add(`${prefix}.${key}`, record[key])
  }
  const claudeIdentityKeys = [
    'accountUuid',
    'account_uuid',
    'accountId',
    'account_id',
    'organizationUuid',
    'organization_uuid',
    'organizationId',
    'organization_id',
    'orgUuid',
    'org_id',
    'emailAddress',
    'email_address',
  ] as const
  if (credentialKind(provider) === 'claude') {
    collect('root', parsed, claudeIdentityKeys)
    if (isRecord(parsed.claudeAiOauth)) collect('claudeAiOauth', parsed.claudeAiOauth, claudeIdentityKeys)
    return fields
  }
  collect('root', parsed, ['auth_mode', 'authMode', 'account_id', 'accountId', 'email', 'email_address', 'sub'])
  if (isRecord(parsed.tokens)) collect('tokens', parsed.tokens, ['account_id', 'accountId', 'email', 'email_address'])
  return fields
}

function secretFields(provider: ProviderName, parsed: Record<string, unknown>): Map<string, string> {
  const populated = new Map<string, string>()
  const add = (pathName: string, value: unknown) => {
    if (typeof value === 'string' && value) populated.set(pathName, value)
  }
  const kind = credentialKind(provider)
  const keys =
    kind === 'claude'
      ? (['ANTHROPIC_API_KEY', 'api_key', 'apiKey'] as const)
      : kind === 'codex'
        ? (['OPENAI_API_KEY', 'api_key', 'apiKey'] as const)
        : (['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'api_key', 'apiKey'] as const)
  for (const key of keys) add(`root.${key}`, parsed[key])
  if (isRecord(parsed.claudeAiOauth)) {
    for (const key of keys) add(`claudeAiOauth.${key}`, parsed.claudeAiOauth[key])
  }
  if (isRecord(parsed.tokens)) {
    for (const key of keys) add(`tokens.${key}`, parsed.tokens[key])
  }
  return populated
}

/** Account identifiers and populated key fields must stay continuous with the run-start snapshot. */
export function validateCredentialContinuity(
  provider: ProviderName,
  initialContent: Buffer,
  candidateContent: Buffer,
): { ok: true } | { ok: false; reason: 'initial_invalid' | 'account_changed' | 'new_secret_field' | 'secret_changed' } {
  let initial: unknown
  let candidate: unknown
  try {
    initial = JSON.parse(initialContent.toString('utf8'))
    candidate = JSON.parse(candidateContent.toString('utf8'))
  } catch {
    return { ok: false, reason: 'initial_invalid' }
  }
  if (!isRecord(initial) || !isRecord(candidate)) return { ok: false, reason: 'initial_invalid' }
  const beforeIdentity = collectIdentityFields(provider, initial)
  const afterIdentity = collectIdentityFields(provider, candidate)
  for (const [key, value] of beforeIdentity) {
    if (afterIdentity.get(key) !== value) return { ok: false, reason: 'account_changed' }
  }
  const beforeSecrets = secretFields(provider, initial)
  const afterSecrets = secretFields(provider, candidate)
  for (const [key, value] of afterSecrets) {
    const previous = beforeSecrets.get(key)
    if (previous === undefined) return { ok: false, reason: 'new_secret_field' }
    if (previous !== value) return { ok: false, reason: 'secret_changed' }
  }
  for (const key of beforeSecrets.keys()) {
    if (!afterSecrets.has(key)) return { ok: false, reason: 'secret_changed' }
  }
  return { ok: true }
}

async function writePrivateFileAtomic(filePath: string, content: Buffer): Promise<void> {
  const dir = path.dirname(filePath)
  const temp = path.join(
    dir,
    `.${path.basename(filePath)}.skiplec-refresh-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  )
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(temp, 'wx', 0o600)
    await handle.writeFile(content)
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.promises.chmod(temp, 0o600)
    await fs.promises.rename(temp, filePath)
  } catch (error) {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // Already closed.
      }
    }
    try {
      await fs.promises.unlink(temp)
    } catch {
      // The temp file was never created or was already renamed.
    }
    throw error
  }
}

/** Host login file copied into each run and written back atomically after a refresh. */
export class FileCredentialSource implements CredentialSource {
  readonly kind = 'file' as const
  readonly lockPath: string
  readonly path: string

  constructor(filePath: string) {
    this.path = fs.existsSync(filePath) ? fs.realpathSync(filePath) : path.resolve(filePath)
    this.lockPath = `${this.path}.skiplec-refresh.lock`
  }

  async read(): Promise<Buffer | undefined> {
    try {
      return await fs.promises.readFile(this.path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  async write(content: Buffer): Promise<void> {
    await writePrivateFileAtomic(this.path, content)
  }
}

export interface KeychainCredentialOptions {
  service?: string
  account?: string
  securityBin?: string
  lockPath: string
}

interface SecurityResult {
  status: number | null
  stdout: string
  stderr: string
  error?: Error
}

function runSecurity(securityBin: string, args: string[], stdin: string | undefined, timeoutMs: number): Promise<SecurityResult> {
  return new Promise((resolve) => {
    const child = spawn(securityBin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = Buffer.alloc(0)
    let stderr = ''
    let settled = false
    const finish = (result: SecurityResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ status: null, stdout: '', stderr: '', error: new Error('security timed out') })
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length + chunk.length > MAX_SECURITY_OUTPUT_BYTES) {
        child.kill('SIGKILL')
        finish({ status: null, stdout: '', stderr: '', error: new Error('security output too large') })
        return
      }
      stdout = Buffer.concat([stdout, chunk])
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString('utf8')
    })
    child.stdin.on('error', () => undefined)
    child.on('error', (error) => finish({ status: null, stdout: '', stderr, error }))
    child.on('close', (code) => finish({ status: code, stdout: stdout.toString('utf8'), stderr, error: undefined }))
    if (stdin === undefined) child.stdin.end()
    else child.stdin.end(stdin)
  })
}

function quoteSecurityArgument(value: string): string {
  return JSON.stringify(value)
}

function securityCredentialText(content: Buffer): string {
  const text = content.toString('utf8')
  try {
    return JSON.stringify(JSON.parse(text))
  } catch {
    return text
  }
}

/** macOS Claude Code login stored in the login Keychain; the daemon reads it host-side into a run copy. */
export class KeychainCredentialSource implements CredentialSource {
  readonly kind = 'keychain' as const
  readonly lockPath: string
  readonly service: string
  readonly account: string
  readonly securityBin: string

  constructor(options: KeychainCredentialOptions) {
    this.service = options.service ?? 'Claude Code-credentials'
    this.account = options.account ?? os.userInfo().username
    this.securityBin = options.securityBin ?? 'security'
    this.lockPath = options.lockPath
  }

  async read(): Promise<Buffer | undefined> {
    const result = await runSecurity(
      this.securityBin,
      ['find-generic-password', '-s', this.service, '-w'],
      undefined,
      SECURITY_READ_TIMEOUT_MS,
    )
    if (result.error || result.status !== 0) return undefined
    return Buffer.from(result.stdout.replace(/\r?\n$/, ''), 'utf8')
  }

  private async writeRaw(value: string): Promise<void> {
    const command = `add-generic-password -U -s ${quoteSecurityArgument(this.service)} -a ${quoteSecurityArgument(this.account)} -w ${quoteSecurityArgument(value)}\n`
    const result = await runSecurity(this.securityBin, ['-i'], command, SECURITY_WRITE_TIMEOUT_MS)
    if (result.error || result.status !== 0) {
      throw new Error(
        `security add-generic-password failed (${result.error ? result.error.message : `exit ${result.status}`})`,
      )
    }
  }

  async write(content: Buffer): Promise<void> {
    const expected = Buffer.from(securityCredentialText(content), 'utf8')
    const previous = await this.read()
    await this.writeRaw(expected.toString('utf8'))
    const readback = await this.read()
    if (readback && readback.equals(expected)) return
    let restoreFailed = false
    if (previous !== undefined) {
      try {
        await this.writeRaw(previous.toString('utf8'))
        const restored = await this.read()
        if (!restored || !restored.equals(previous)) restoreFailed = true
      } catch {
        restoreFailed = true
      }
    }
    throw new Error(
      restoreFailed
        ? 'security add-generic-password verification failed and the previous value could not be restored'
        : 'security add-generic-password verification failed; the previous value was restored',
    )
  }
}

export function codexCredentialSource(homeDir = os.homedir()): FileCredentialSource {
  return new FileCredentialSource(path.join(homeDir, '.codex', 'auth.json'))
}

export function claudeCredentialSource(options: {
  homeDir?: string
  platform?: NodeJS.Platform
  stateDir: string
  securityBin?: string
  account?: string
}): CredentialSource {
  const homeDir = options.homeDir ?? os.homedir()
  const platform = options.platform ?? process.platform
  const file = path.join(homeDir, '.claude', '.credentials.json')
  if (fs.existsSync(file) || platform !== 'darwin') return new FileCredentialSource(file)
  return new KeychainCredentialSource({
    securityBin: options.securityBin,
    ...(options.account ? { account: options.account } : {}),
    lockPath: path.join(options.stateDir, 'claude-keychain-refresh.lock'),
  })
}

export type CredentialCopyOutcome =
  | 'unchanged'
  | 'written'
  | 'copy_missing'
  | 'copy_skipped'
  | 'host_missing'
  | 'host_changed'
  | 'write_failed'

export interface SyncCredentialOptions {
  provider: ProviderName
  copyPath: string
  initialCopy: Buffer
  initialSource: Buffer
  source: CredentialSource
  pendingPath?: string
  lockTimeoutMs?: number
  log: Logger
}

export function pendingCredentialPath(stateDir: string, provider: ProviderName): string {
  return path.join(stateDir, `${provider}-credential-pending.json`)
}

interface PendingCredential {
  provider: ProviderName
  copy: Buffer
  initialSource: Buffer
}

async function savePendingCredential(
  pendingPath: string,
  provider: ProviderName,
  copy: Buffer,
  initialSource: Buffer,
): Promise<void> {
  fs.mkdirSync(path.dirname(pendingPath), { recursive: true, mode: 0o700 })
  const envelope = {
    version: 1,
    provider,
    copy: copy.toString('base64'),
    initialSource: initialSource.toString('base64'),
  }
  await writePrivateFileAtomic(pendingPath, Buffer.from(`${JSON.stringify(envelope)}\n`))
}

function parsePendingCredential(content: Buffer, provider: ProviderName): PendingCredential | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(content.toString('utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.version !== 1 || parsed.provider !== provider) return undefined
  if (typeof parsed.copy !== 'string' || typeof parsed.initialSource !== 'string') return undefined
  const copy = Buffer.from(parsed.copy, 'base64')
  const initialSource = Buffer.from(parsed.initialSource, 'base64')
  if (copy.length > MAX_CREDENTIAL_BYTES || initialSource.length > MAX_CREDENTIAL_BYTES) return undefined
  if (!validateCredentialContent(provider, copy).ok) return undefined
  if (!validateCredentialContinuity(provider, initialSource, copy).ok) return undefined
  return { provider, copy, initialSource }
}

async function removePendingFile(pendingPath: string): Promise<void> {
  try {
    await fs.promises.unlink(pendingPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

/**
 * Save a changed, validated run copy to the pending file without taking the host lock.
 * Used when write-back could not reach the host (for example a busy lock), so the
 * refreshed credential survives and the run directory can be removed.
 */
export async function savePendingCredentialFromCopy(options: {
  provider: ProviderName
  copyPath: string
  initialSource: Buffer
  pendingPath: string
  log: Logger
}): Promise<boolean> {
  const read = await readPrivateRegularFile(options.copyPath, MAX_CREDENTIAL_BYTES)
  if (read.status !== 'ok') {
    options.log('credential_writeback_skipped', {
      provider: options.provider,
      reason: read.status === 'missing' ? 'copy_missing' : `copy_${read.reason}`,
    })
    return false
  }
  const shape = validateCredentialContent(options.provider, read.content)
  if (!shape.ok) {
    options.log('credential_writeback_skipped', { provider: options.provider, reason: shape.reason })
    return false
  }
  if (read.content.equals(options.initialSource)) return false
  const continuity = validateCredentialContinuity(options.provider, options.initialSource, read.content)
  if (!continuity.ok) {
    options.log('credential_writeback_skipped', { provider: options.provider, reason: continuity.reason })
    return false
  }
  try {
    await savePendingCredential(options.pendingPath, options.provider, read.content, options.initialSource)
  } catch (error) {
    options.log('credential_writeback_pending_failed', {
      path: options.pendingPath,
      error: redactText(error instanceof Error ? error.message : String(error), 200),
    })
    return false
  }
  options.log('credential_writeback_pending', { path: options.pendingPath })
  return true
}

/** Recover a pending refreshed credential from an earlier failed write-back before starting a new run. */
export async function recoverPendingCredential(options: {
  provider: ProviderName
  pendingPath: string
  source: CredentialSource
  log: Logger
}): Promise<'none' | 'recovered' | 'host_changed' | 'host_missing' | 'invalid' | 'unreadable' | 'write_failed'> {
  const read = await readPrivateRegularFile(options.pendingPath, MAX_PENDING_CREDENTIAL_BYTES)
  if (read.status === 'missing') return 'none'
  if (read.status === 'skipped' && read.reason === 'unreadable') {
    options.log('credential_pending_unreadable', { path: options.pendingPath })
    return 'unreadable'
  }
  if (read.status !== 'ok') {
    options.log('credential_pending_invalid', { path: options.pendingPath })
    await removePendingFile(options.pendingPath)
    return 'invalid'
  }
  const pending = parsePendingCredential(read.content, options.provider)
  if (!pending) {
    options.log('credential_pending_invalid', { path: options.pendingPath })
    await removePendingFile(options.pendingPath)
    return 'invalid'
  }
  return withCredentialLock(options.source.lockPath, async () => {
    const currentSource = await options.source.read()
    if (currentSource === undefined) {
      options.log('credential_pending_skipped', { path: options.pendingPath, reason: 'host_missing' })
      return 'host_missing'
    }
    if (!currentSource.equals(pending.initialSource)) {
      options.log('credential_pending_skipped', { path: options.pendingPath, reason: 'host_changed' })
      await removePendingFile(options.pendingPath)
      return 'host_changed'
    }
    try {
      await options.source.write(pending.copy)
    } catch (error) {
      options.log('credential_pending_skipped', {
        path: options.pendingPath,
        reason: 'write_failed',
        error: redactText(error instanceof Error ? error.message : String(error), 200),
      })
      return 'write_failed'
    }
    await removePendingFile(options.pendingPath)
    options.log('credential_recovered', { path: options.pendingPath })
    return 'recovered'
  })
}

/**
 * Write a sandbox credential copy back to the host only after the harness changed it. The copy is opened
 * without following symlinks, must be a single-link regular file within the size limit and must match the
 * Provider credential JSON shape. The host source is compared with the initial snapshot under a lock; a
 * concurrent host change wins and is logged.
 */
export async function syncCredentialCopy(options: SyncCredentialOptions): Promise<CredentialCopyOutcome> {
  const read = await readPrivateRegularFile(options.copyPath, MAX_CREDENTIAL_BYTES)
  if (read.status === 'missing') {
    options.log('credential_writeback_skipped', { provider: options.provider, reason: 'copy_missing' })
    return 'copy_missing'
  }
  if (read.status === 'skipped') {
    options.log('credential_writeback_skipped', { provider: options.provider, reason: `copy_${read.reason}` })
    return 'copy_skipped'
  }
  const shape = validateCredentialContent(options.provider, read.content)
  if (!shape.ok) {
    options.log('credential_writeback_skipped', { provider: options.provider, reason: shape.reason })
    return 'copy_skipped'
  }
  if (read.content.equals(options.initialCopy)) return 'unchanged'
  const continuity = validateCredentialContinuity(options.provider, options.initialSource, read.content)
  if (!continuity.ok) {
    options.log('credential_writeback_skipped', { provider: options.provider, reason: continuity.reason })
    return 'copy_skipped'
  }

  return await withCredentialLock(
    options.source.lockPath,
    async () => {
      const currentSource = await options.source.read()
      if (currentSource === undefined) {
        options.log('credential_writeback_skipped', { provider: options.provider, reason: 'host_missing' })
        return 'host_missing'
      }
      if (!currentSource.equals(options.initialSource)) {
        options.log('credential_writeback_skipped', { provider: options.provider, reason: 'host_changed' })
        return 'host_changed'
      }
      try {
        await options.source.write(read.content)
      } catch (error) {
        options.log('credential_writeback_failed', {
          provider: options.provider,
          error: redactText(error instanceof Error ? error.message : String(error), 200),
        })
        if (options.pendingPath) {
          try {
            await savePendingCredential(options.pendingPath, options.provider, read.content, options.initialSource)
          } catch (pendingError) {
            options.log('credential_writeback_pending_failed', {
              path: options.pendingPath,
              error: redactText(pendingError instanceof Error ? pendingError.message : String(pendingError), 200),
            })
            throw error
          }
          options.log('credential_writeback_pending', { path: options.pendingPath })
          return 'write_failed'
        }
        throw error
      }
      options.log('credential_refreshed', { provider: options.provider, source: options.source.kind })
      return 'written'
    },
    options.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : {},
  )
}
