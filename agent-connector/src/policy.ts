import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  pendingCredentialPath,
  recoverPendingCredential,
  savePendingCredentialFromCopy,
  syncCredentialCopy,
  type CredentialCopyOutcome,
  type CredentialSource,
} from './credential-sync.js'
import { redactText, type Logger } from './log.js'
import { startNetworkProxy, type RunNetworkProxy } from './network-proxy.js'
import { DaemonError, type ProviderName, type RunSession, type RunTool, type ToolResult } from './protocol.js'
import { SessionStore } from './session-store.js'
import { startToolServer, type ToolServer } from './tool-server.js'

/** Host language/time variables passed through; PATH and every other host variable stay outside the sandbox. */
export const SANDBOX_ENV_ALLOWLIST = ['LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'] as const

export const SANDBOX_PATH = '/usr/local/bin:/usr/bin:/bin'
export const MACOS_SANDBOX_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'
export const SANDBOX_HOME = '/home/skiplec'
export const SANDBOX_WORKSPACE = '/workspace'
export const SANDBOX_INPUT = '/input'
export const SANDBOX_TMP = '/tmp'
export const SANDBOX_PROVIDER_ROOT = '/run/skiplec'
const PROVIDER_ID_RE = /^[a-z][a-z0-9-]*$/

/** Sandbox-internal configuration directory for a Provider, shared with its credential copy. */
export function sandboxProviderHome(provider: string): string {
  if (!PROVIDER_ID_RE.test(provider)) {
    throw new DaemonError('internal', `Provider id ${provider} cannot be used as a sandbox directory name`)
  }
  return `${SANDBOX_PROVIDER_ROOT}/${provider}`
}

export const LINUX_SANDBOX_RUNTIME = '/opt/skiplec-runtime'
export const LINUX_PROXY_RUNTIME = '/opt/skiplec-proxy'
export const LINUX_PROXY_SOCKET = '/run/skiplec/proxy/proxy.sock'
export const SANDBOX_TMPFS_SIZE_BYTES = 64 * 1024 * 1024
export const DEFAULT_RUN_WRITE_LIMIT_BYTES = 64 * 1024 * 1024
export const DEFAULT_RUN_PROVIDER_WRITE_LIMIT_BYTES = 256 * 1024 * 1024
export const RUN_WRITE_LIMIT_CHECK_INTERVAL_MS = 1000
export const WRITE_LIMIT_SCAN_MAX_ENTRIES = 100_000

export interface DirectoryWriteUsage {
  bytes: number
  entries: number
  entriesExceeded: boolean
}

/** Disk usage and visited entries below the given directories, without following symlinks. */
export async function directoryWriteUsage(
  directories: readonly string[],
  maxEntries = WRITE_LIMIT_SCAN_MAX_ENTRIES,
): Promise<DirectoryWriteUsage> {
  let bytes = 0
  let entries = 0
  const stack = [...directories]
  while (stack.length > 0) {
    const current = stack.pop() as string
    let items: fs.Dirent[]
    try {
      items = await fs.promises.readdir(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of items) {
      entries += 1
      if (entries > maxEntries) return { bytes, entries, entriesExceeded: true }
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const stat = await fs.promises.lstat(full)
        bytes += stat.blocks * 512
      } catch {
        // The file may have disappeared while measuring.
      }
    }
  }
  return { bytes, entries, entriesExceeded: false }
}

/** macOS Mach services needed by the runtime (logging, preferences, security/trust and user lookup). */
export const MACOS_MACH_SERVICES = [
  'com.apple.system.logger',
  'com.apple.cfprefsd.agent',
  'com.apple.trustd.agent',
  'com.apple.system.opendirectoryd.libinfo',
] as const

export const CLAUDE_CREDENTIAL_FILE = '.credentials.json'
export const CODEX_CREDENTIAL_FILE = 'auth.json'

export const TOOL_PERMISSION_DENIED_MESSAGE = 'Skiplec daemon denies all tool permission requests.'
export const APPROVAL_REJECTION_MESSAGE = 'Skiplec daemon denies all approval requests.'
export const INTERACTIVE_INPUT_DENIED_MESSAGE = 'Skiplec daemon does not accept interactive input'

/** Locked Codex app-server configuration: no shell, filesystem, web, browser, app, plugin or multi-agent tools. */
export const CODEX_LOCKED_ARGS = [
  '-c',
  'skills.include_instructions=false',
  '-c',
  'web_search="disabled"',
  '-c',
  'agents.enabled=false',
  '--disable',
  'shell_tool',
  '--disable',
  'unified_exec',
  '--disable',
  'view_image',
  '--disable',
  'browser_use',
  '--disable',
  'computer_use',
  '--disable',
  'apps',
  '--disable',
  'plugins',
  '--disable',
  'multi_agent',
  '--disable',
  'multi_agent_v2',
  '--disable',
  'image_generation',
  '--disable',
  'tool_suggest',
  '--disable',
  'sleep_tool',
  '--disable',
  'config_tools',
  '--disable',
  'request_permissions_tool',
  '--disable',
  'skill_search',
  '--disable',
  'unified_exec_tty',
  '-c',
  'permissions.skiplec-outline.extends=":read-only"',
  '-c',
  'permissions.skiplec-outline.filesystem={"/"="deny"}',
  '-c',
  'default_permissions="skiplec-outline"',
] as const

export const CODEX_PERMISSION_PROFILE = 'skiplec-outline'
export const CODEX_APPROVAL_POLICY = 'on-request'
export const CODEX_APPROVALS_REVIEWER = 'user'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface ProviderEnvOptions {
  homeDir: string
  tmpDir?: string
  path?: string
  configEnv?: Record<string, string>
  extraEnv?: Record<string, string>
}

/** Provider sandbox environment: host language/time allowlist, sandbox paths, then adapter-provided variables. */
export function buildProviderEnv(base: NodeJS.ProcessEnv, options: ProviderEnvOptions): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of SANDBOX_ENV_ALLOWLIST) {
    const value = base[key]
    if (typeof value === 'string' && value) env[key] = value
  }
  env.PATH = options.path ?? SANDBOX_PATH
  if (!env.LANG) env.LANG = 'C.UTF-8'
  env.HOME = options.homeDir
  env.TMPDIR = options.tmpDir ?? '/tmp'
  env.TMP = env.TMPDIR
  env.TEMP = env.TMPDIR
  Object.assign(env, options.configEnv ?? {})
  Object.assign(env, options.extraEnv ?? {})
  return env
}

function proxyEnv(proxyUrl: string): Record<string, string> {
  return {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    ALL_PROXY: proxyUrl,
    all_proxy: proxyUrl,
    NODE_USE_ENV_PROXY: '1',
  }
}

export interface ServerRequestRefusal {
  result?: unknown
  error?: { code: number; message: string }
}

/** One refusal policy for every Provider server request; both adapters route permission denials through it. */
export function refuseServerRequest(
  provider: ProviderName,
  method: string,
  params: unknown,
  log: Logger,
): ServerRequestRefusal {
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    const request = isRecord(params) ? params : {}
    log('tool_permission_denied', {
      provider,
      method,
      command: typeof request.command === 'string' ? redactText(request.command, 200) : undefined,
    })
    return { result: { decision: 'decline' } }
  }
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    log('tool_permission_denied', { provider, method })
    return { result: { decision: { denied: { rejection: APPROVAL_REJECTION_MESSAGE } } } }
  }
  if (method === 'mcpServer/elicitation/request') {
    log('tool_permission_denied', { provider, method })
    return { result: { action: 'decline', content: null } }
  }
  if (method === 'item/tool/requestUserInput' || method === 'tool/requestUserInput') {
    log('tool_permission_denied', { provider, method })
    return { error: { code: -32001, message: INTERACTIVE_INPUT_DENIED_MESSAGE } }
  }
  log('server_request_rejected', { provider, method })
  return { error: { code: -32001, message: `Skiplec daemon denies ${method}` } }
}

export function denyToolPermission(
  provider: ProviderName,
  toolName: string,
  log: Logger,
): { behavior: 'deny'; message: string } {
  log('tool_permission_denied', { provider, tool: toolName })
  return { behavior: 'deny', message: TOOL_PERMISSION_DENIED_MESSAGE }
}

export function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

function whichFromPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return undefined
}

function bundledBwrap(bundledBin: string | undefined): string | undefined {
  if (!bundledBin) return undefined
  try {
    const real = fs.realpathSync(bundledBin)
    const releaseRoot = path.dirname(path.dirname(real))
    const candidate = path.join(releaseRoot, 'codex-resources', 'bwrap')
    if (isExecutable(candidate)) return candidate
  } catch {
    // The caller validates the harness executable; a missing Codex binary has no bundle to inspect.
  }
  return undefined
}

export function resolveSandboxBinary(options: {
  platform?: NodeJS.Platform
  override?: string
  bundledBin?: string
}): string {
  const platform = options.platform ?? process.platform
  if (options.override) {
    if (isExecutable(options.override)) return options.override
    throw new DaemonError(
      'provider_unavailable',
      `Sandbox executable is missing or not executable at ${options.override}; the daemon does not run Providers without a sandbox`,
    )
  }
  if (platform === 'linux') {
    const candidates = [
      whichFromPath('bwrap'),
      '/usr/bin/bwrap',
      '/bin/bwrap',
      '/usr/local/bin/bwrap',
      '/snap/bin/bwrap',
      bundledBwrap(options.bundledBin),
    ].filter((entry): entry is string => Boolean(entry))
    for (const candidate of candidates) {
      if (isExecutable(candidate)) return candidate
    }
    throw new DaemonError(
      'provider_unavailable',
      'Sandbox is unavailable on Linux: bubblewrap (bwrap) was not found; install bubblewrap or set SKIPLEC_SANDBOX_BIN. The daemon does not run Providers without a sandbox',
    )
  }
  if (platform === 'darwin') {
    for (const candidate of [whichFromPath('sandbox-exec'), '/usr/bin/sandbox-exec']) {
      if (candidate && isExecutable(candidate)) return candidate
    }
    throw new DaemonError(
      'provider_unavailable',
      'Sandbox is unavailable on macOS: sandbox-exec was not found; set SKIPLEC_SANDBOX_BIN to a working sandbox-exec. The daemon does not run Providers without a sandbox',
    )
  }
  throw new DaemonError(
    'provider_unavailable',
    `Sandbox is unavailable on platform ${platform}; the daemon does not run Providers without a sandbox`,
  )
}

const probeCache = new Map<string, DaemonError | undefined>()

function probeSandbox(binary: string, platform: NodeJS.Platform): void {
  const key = `${platform}:${binary}`
  if (probeCache.has(key)) {
    const cached = probeCache.get(key)
    if (cached) throw cached
    return
  }
  const result =
    platform === 'linux'
      ? spawnSync(
          binary,
          [
            '--unshare-all',
            '--unshare-net',
            '--die-with-parent',
            '--new-session',
            '--ro-bind',
            '/',
            '/',
            '/usr/bin/true',
          ],
          { encoding: 'utf8', timeout: 4000 },
        )
      : spawnSync(binary, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8', timeout: 4000 })
  if (result.error || result.status !== 0) {
    const detail = redactText(
      `${result.error ? result.error.message : ''}${result.stderr ? ` ${result.stderr}` : ''}`.trim() ||
        `exit status ${result.status ?? 'null'}`,
      400,
    )
    const error = new DaemonError(
      'provider_unavailable',
      `Sandbox capability probe failed for ${binary}: ${detail}; the daemon does not run Providers without a sandbox`,
    )
    probeCache.set(key, error)
    throw error
  }
  probeCache.set(key, undefined)
}

export type SandboxCheck =
  | { available: true; binary: string }
  | { available: false; code: 'sandbox_unavailable' | 'probe_failed'; reason: string }

/** Resolve and probe the sandbox mechanism without spawning a Provider; used by Provider status descriptors. */
export function checkSandboxAvailability(options: {
  platform?: NodeJS.Platform
  override?: string
  bundledBin?: string
}): SandboxCheck {
  const platform = options.platform ?? process.platform
  let binary: string
  try {
    binary = resolveSandboxBinary({
      platform,
      ...(options.override ? { override: options.override } : {}),
      ...(options.bundledBin ? { bundledBin: options.bundledBin } : {}),
    })
  } catch (error) {
    return {
      available: false,
      code: 'sandbox_unavailable',
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  try {
    probeSandbox(binary, platform)
  } catch (error) {
    return {
      available: false,
      code: 'probe_failed',
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  return { available: true, binary }
}

export function isSandboxRuntimeFailure(text: string): boolean {
  return /bwrap:|sandbox-exec:|No permissions to create new namespace|Creating new namespace failed|setting up uid map|Operation not permitted.*bwrap/i.test(
    text,
  )
}

function addMountArgs(
  args: string[],
  kind: 'ro-bind' | 'bind',
  source: string,
  target: string,
): void {
  args.push(`--${kind}`, source, target)
}

function addDirMounts(args: string[], dirs: string[]): void {
  for (const dir of dirs) args.push('--dir', dir)
}

function linuxRuntimeMounts(): string[] {
  const args: string[] = []
  for (const dir of ['/usr', '/bin', '/sbin', '/lib', '/lib64']) {
    if (fs.existsSync(dir)) addMountArgs(args, 'ro-bind', dir, dir)
  }
  for (const file of [
    '/etc/ld.so.cache',
    '/etc/ld.so.conf',
    '/etc/resolv.conf',
    '/etc/hosts',
    '/etc/nsswitch.conf',
    '/etc/passwd',
    '/etc/group',
    '/etc/os-release',
    '/etc/localtime',
    '/etc/protocols',
    '/etc/services',
  ]) {
    if (fs.existsSync(file)) addMountArgs(args, 'ro-bind', file, file)
  }
  for (const dir of ['/etc/ld.so.conf.d', '/etc/ssl', '/etc/ca-certificates']) {
    if (fs.existsSync(dir)) addMountArgs(args, 'ro-bind', dir, dir)
  }
  return args
}

export function macosSandboxProfile(input: {
  runRoot: string
  homeDir: string
  workspaceDir: string
  inputDir: string
  providerDir: string
  proxyPort: number
  toolPort?: number
  tmpDir: string
  roPaths: string[]
}): string {
  const literal = (value: string) => JSON.stringify(value)
  const roSubpaths = [...input.roPaths]
    .filter(Boolean)
    .map((entry) => `(subpath ${literal(entry)})`)
    .join(' ')
  const rwSubpaths = [input.workspaceDir, input.homeDir, input.providerDir, input.tmpDir]
    .map((entry) => `(subpath ${literal(entry)})`)
    .join(' ')
  const roRunPaths = [input.inputDir, input.runRoot]
    .filter((entry): entry is string => Boolean(entry))
    .map((entry) => `(literal ${literal(entry)}) (subpath ${literal(entry)})`)
    .join(' ')
  const machServices = MACOS_MACH_SERVICES.map((name) => `  (global-name ${literal(name)})`).join('\n')
  const proxyPort = Number.isInteger(input.proxyPort) && input.proxyPort > 0 ? input.proxyPort : 0
  const networkLines = [
    `(allow network-outbound (remote ip "127.0.0.1:${proxyPort}"))`,
    `(allow network-outbound (remote ip "localhost:${proxyPort}"))`,
  ]
  if (Number.isInteger(input.toolPort) && (input.toolPort as number) > 0) {
    const toolPort = input.toolPort as number
    networkLines.push(
      `(allow network-outbound (remote ip "127.0.0.1:${toolPort}"))`,
      `(allow network-outbound (remote ip "localhost:${toolPort}"))`,
    )
  }
  return [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow signal*)',
    '(allow sysctl-read)',
    '(allow mach-lookup',
    machServices,
    ')',
    '(allow file-read-metadata)',
    `(allow file-read* ${roSubpaths}`,
    `  ${roRunPaths}`,
    '  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random")',
    '  (literal "/etc/resolv.conf") (literal "/etc/hosts") (literal "/etc/ssl") (subpath "/etc/ssl")',
    '  (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (subpath "/private/etc/ssl"))',
    `(allow file-write* ${rwSubpaths})`,
    ...networkLines,
  ].join('\n')
}

export interface SandboxOptions {
  provider: ProviderName
  executable: string
  sandboxBin?: string
  /** Host executable whose bundled bwrap may serve as the sandbox fallback (Codex ships one). */
  bundledSandboxBin?: string
  /** Host directory mounted read-only as the Provider runtime root when the harness reads files beside its executable. */
  runtimeRoot?: (executable: string) => string | undefined
  /** Name used when only the executable is mounted under the Linux runtime directory. */
  executableMountName?: string
  /** Subdirectory of the runtime mount prepended to the Linux sandbox PATH when present (for example codex-path). */
  runtimePathPrepend?: string
  allowedHosts: readonly string[]
  /** Provider configuration-directory environment variables, computed from the sandbox paths. */
  configEnv: (dirs: { homeDir: string; configDir: string; tmpDir: string }) => Record<string, string>
  credentialSource?: CredentialSource
  stateDir?: string
  credentialLockTimeoutMs?: number
  maxWriteBytes?: number
  maxProviderWriteBytes?: number
  writeLimitCheckIntervalMs?: number
  writeLimitMaxEntries?: number
  credentialName: string
  /** Host files copied as private 0600 copies into sandbox HOME at relative targets. */
  homeFiles?: Array<{ source: string; target: string; transform?: (content: Buffer) => Buffer }>
  /** Extra host paths mounted read-only at the same path inside the sandbox. */
  runtimePaths?: readonly string[]
  extraEnv?: Record<string, string>
  /** Append the sandbox proxy runtime directory to the Linux PATH so `#!/usr/bin/env node` scripts run. */
  nodeOnPath?: boolean
  inputFiles?: Record<string, string>
  /** Tools of this run, served to the harness as the MCP stdio server described by ProviderSandbox.toolServer. */
  tools?: { list: readonly RunTool[]; call(name: string, args: Record<string, unknown>): Promise<ToolResult> }
  /** Conversation turn of this run; requires stateDir. */
  session?: RunSession
  baseEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  log?: Logger
}

const MAX_HOME_FILE_BYTES = 1024 * 1024

function stageHomeFile(
  hostHome: string,
  entry: { source: string; target: string; transform?: (content: Buffer) => Buffer },
): void {
  const target = entry.target
  if (!target || path.isAbsolute(target)) {
    throw new DaemonError('internal', `homeFiles target must be a relative path inside HOME: ${target}`)
  }
  const destination = path.resolve(hostHome, target)
  const relative = path.relative(hostHome, destination)
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new DaemonError('internal', `homeFiles target must stay inside HOME: ${target}`)
  }
  const flags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = fs.openSync(entry.source, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code === 'ELOOP') {
      throw new DaemonError('internal', `homeFiles source must be a regular single-link file, not a symlink: ${entry.source}`)
    }
    throw new DaemonError('internal', `homeFiles source could not be opened: ${entry.source} (${code ?? 'unknown error'})`)
  }
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) {
      throw new DaemonError('internal', `homeFiles source must be a regular file: ${entry.source}`)
    }
    if (stat.nlink !== 1) {
      throw new DaemonError('internal', `homeFiles source must be a single-link file: ${entry.source}`)
    }
    if (stat.size > MAX_HOME_FILE_BYTES) {
      throw new DaemonError('internal', `homeFiles source exceeds 1 MiB: ${entry.source}`)
    }
    const rawContent = fs.readFileSync(fd)
    if (rawContent.length > MAX_HOME_FILE_BYTES) {
      throw new DaemonError('internal', `homeFiles source exceeds 1 MiB: ${entry.source}`)
    }
    const content = entry.transform ? entry.transform(rawContent) : rawContent
    if (content.length > MAX_HOME_FILE_BYTES) {
      throw new DaemonError('internal', `homeFiles transformed content exceeds 1 MiB: ${entry.source}`)
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
    fs.writeFileSync(destination, content, { mode: 0o600 })
    fs.chmodSync(destination, 0o600)
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // The descriptor is already closed.
    }
  }
}

const LINUX_SANDBOX_BASE_PATHS = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/etc',
  '/opt',
  '/run',
  '/home',
  '/workspace',
  '/input',
  '/tmp',
  '/proc',
  '/dev',
]

function appendRuntimePathMounts(args: string[], runtimePaths: readonly string[] | undefined): void {
  const covered = new Set(['/', ...LINUX_SANDBOX_BASE_PATHS])
  for (const source of runtimePaths ?? []) {
    if (!source || !fs.existsSync(source)) continue
    const resolved = fs.realpathSync(source)
    const parents: string[] = []
    let dir = path.dirname(resolved)
    while (!covered.has(dir)) {
      parents.unshift(dir)
      dir = path.dirname(dir)
    }
    const missing = parents.filter((parent) => !covered.has(parent))
    for (const parent of missing) {
      covered.add(parent)
      args.push('--dir', parent)
    }
    addMountArgs(args, 'ro-bind', resolved, resolved)
  }
}

export interface SandboxedCommand {
  command: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

export interface ProviderSandbox {
  readonly rootDir: string
  readonly homeDir: string
  readonly workspaceDir: string
  readonly inputDir: string
  readonly configDir: string
  readonly env: Record<string, string>
  /** Command, as seen from inside the sandbox, that serves the tools of this run over MCP stdio. */
  readonly toolServer?: { command: string; args: string[] }
  /** Harness session id restored from session.resume. */
  readonly resumedSessionId?: string
  /** Snapshot the harness session after its process has exited; returns false and logs when saving fails. */
  saveSession(harnessSessionId: string): Promise<boolean>
  wrap(command: string, args: string[]): SandboxedCommand
  watchWriteLimit(onExceeded: (error: DaemonError) => void): () => void
  flushCredential(): Promise<CredentialCopyOutcome | 'no_credential'>
  cleanup(): Promise<void>
}

const noopLogger: Logger = () => undefined

/**
 * Create the one-time run directory, per-run outbound proxy, and Provider sandbox. The sandbox has an
 * isolated network namespace (Linux), contains only the harness runtime (read-only), task input
 * (read-only), a writable workspace, HOME, temporary directory, and a writable copy of the single
 * harness credential file. Network access leaves the sandbox only through the host proxy for the
 * Provider's allowlisted API and authentication domains. When the run carries tools, the sandbox
 * exposes one host MCP stdio server for them. When the run carries a session, its previous snapshot is
 * restored into HOME and the provider directory before login files are staged, and saveSession snapshots
 * the directories afterward. An unavailable sandbox fails explicitly.
 */
export async function createProviderSandbox(options: SandboxOptions): Promise<ProviderSandbox> {
  const platform = options.platform ?? process.platform
  const log = options.log ?? noopLogger
  if (!fs.existsSync(options.executable)) {
    throw new DaemonError('provider_unavailable', `Provider executable is missing at ${options.executable}`)
  }
  if (options.session && !options.stateDir) {
    throw new DaemonError('internal', 'Sandbox session requires stateDir')
  }
  const sandboxBinary = resolveSandboxBinary({
    platform,
    ...(options.sandboxBin ? { override: options.sandboxBin } : {}),
    ...(options.bundledSandboxBin ? { bundledBin: options.bundledSandboxBin } : {}),
  })
  probeSandbox(sandboxBinary, platform)

  const executable = fs.realpathSync(options.executable)
  let proxy: RunNetworkProxy | undefined
  let toolServerHandle: ToolServer | undefined
  const rootDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'skiplec-run-')))
  fs.chmodSync(rootDir, 0o700)
  const hostHome = path.join(rootDir, 'home')
  const hostWorkspace = path.join(rootDir, 'workspace')
  const hostInput = path.join(rootDir, 'input')
  const hostProvider = path.join(rootDir, 'provider')
  const hostTmp = path.join(rootDir, 'tmp')
  for (const dir of [hostHome, hostWorkspace, hostInput, hostProvider, hostTmp]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  const sessionRoot = options.session && options.stateDir ? path.join(options.stateDir, 'sessions') : undefined
  const sessionStore = sessionRoot ? new SessionStore({ root: sessionRoot }) : undefined
  const sessionDirs = { home: hostHome, provider: hostProvider }

  try {
    let resumedSessionId: string | undefined
    if (options.session?.resume && sessionStore) {
      resumedSessionId = await sessionStore.restore(options.session.resume, options.provider, sessionDirs)
    }
    fs.writeFileSync(path.join(hostInput, 'README.txt'), 'Task input files are read-only in this workspace.\n', {
      mode: 0o400,
    })
    for (const [name, content] of Object.entries(options.inputFiles ?? {})) {
      if (!name || name !== path.basename(name) || name === 'README.txt') {
        throw new DaemonError('internal', `Sandbox input file names must be plain file names: ${name}`)
      }
      fs.writeFileSync(path.join(hostInput, name), content, { mode: 0o400 })
    }
    for (const file of options.homeFiles ?? []) stageHomeFile(hostHome, file)

    if (options.credentialSource && options.stateDir) {
      await recoverPendingCredential({
        provider: options.provider,
        pendingPath: pendingCredentialPath(options.stateDir, options.provider),
        source: options.credentialSource,
        log,
      })
    }

    let credential: {
      copyPath: string
      initialCopy: Buffer
      initialSource: Buffer
      source: CredentialSource
    } | undefined
    if (options.credentialSource) {
      const initialSource = await options.credentialSource.read()
      if (initialSource !== undefined) {
        const copyPath = path.join(hostProvider, options.credentialName)
        fs.writeFileSync(copyPath, initialSource, { mode: 0o600 })
        fs.chmodSync(copyPath, 0o600)
        credential = {
          copyPath,
          initialCopy: Buffer.from(initialSource),
          initialSource: Buffer.from(initialSource),
          source: options.credentialSource,
        }
      }
    }

    const runtimeMounts: Array<{ source: string; target: string }> = []
    let sandboxExecutable = executable
    const providerRuntimeRoot = options.runtimeRoot?.(executable)
    if (platform === 'linux') {
      if (providerRuntimeRoot) {
        runtimeMounts.push({ source: providerRuntimeRoot, target: LINUX_SANDBOX_RUNTIME })
        sandboxExecutable = path.join(LINUX_SANDBOX_RUNTIME, path.relative(providerRuntimeRoot, executable))
      } else {
        const mountName = options.executableMountName ?? 'harness'
        runtimeMounts.push({ source: executable, target: path.join(LINUX_SANDBOX_RUNTIME, mountName) })
        sandboxExecutable = path.join(LINUX_SANDBOX_RUNTIME, mountName)
      }
    } else if (providerRuntimeRoot) {
      runtimeMounts.push({ source: providerRuntimeRoot, target: providerRuntimeRoot })
    } else {
      runtimeMounts.push({ source: executable, target: executable })
    }

    const providerSandboxDir = sandboxProviderHome(options.provider)
    const sandboxDirs =
      platform === 'linux'
        ? {
            home: SANDBOX_HOME,
            workspace: SANDBOX_WORKSPACE,
            input: SANDBOX_INPUT,
            provider: providerSandboxDir,
            tmp: SANDBOX_TMP,
          }
        : {
            home: hostHome,
            workspace: hostWorkspace,
            input: hostInput,
            provider: hostProvider,
            tmp: hostTmp,
          }

    const runtimePrependDir =
      platform === 'linux' && options.runtimePathPrepend && runtimeMounts[0]
        ? (() => {
            const candidateSource = path.join(runtimeMounts[0].source, options.runtimePathPrepend)
            return fs.existsSync(candidateSource)
              ? path.join(runtimeMounts[0].target, options.runtimePathPrepend)
              : undefined
          })()
        : undefined
    const pathEntries = [runtimePrependDir, SANDBOX_PATH].filter((entry): entry is string => Boolean(entry))
    if (platform === 'linux' && options.nodeOnPath) pathEntries.push(LINUX_PROXY_RUNTIME)
    const internalPath = platform === 'linux' ? pathEntries.join(path.delimiter) : MACOS_SANDBOX_PATH

    const unixSocketPath = platform === 'linux' ? path.join(rootDir, 'proxy', 'proxy.sock') : undefined
    proxy = await startNetworkProxy({
      provider: options.provider,
      allowedHosts: options.allowedHosts,
      log,
      ...(unixSocketPath ? { unixSocketPath } : {}),
    })
    const wantsTools = Boolean(options.tools && options.tools.list.length > 0)
    if (wantsTools && options.tools) {
      toolServerHandle = await startToolServer({
        tools: options.tools.list,
        call: options.tools.call,
        ...(platform === 'linux' ? { unixSocketPath: path.join(rootDir, 'proxy', 'tools.sock') } : {}),
        log,
      })
    }

    const env = buildProviderEnv(options.baseEnv ?? process.env, {
      homeDir: sandboxDirs.home,
      tmpDir: sandboxDirs.tmp,
      path: internalPath,
      configEnv: options.configEnv({
        homeDir: sandboxDirs.home,
        configDir: sandboxDirs.provider,
        tmpDir: sandboxDirs.tmp,
      }),
      ...(options.extraEnv ? { extraEnv: options.extraEnv } : {}),
    })
    if (platform === 'darwin' && proxy.tcpUrl) Object.assign(env, proxyEnv(proxy.tcpUrl))

    let bwrapArgs: string[] = []
    let macProfile = ''
    let toolServerCommand: { command: string; args: string[] } | undefined
    if (platform === 'linux') {
      const args: string[] = ['--unshare-all', '--unshare-net', '--die-with-parent', '--new-session']
      args.push(...linuxRuntimeMounts())
      for (const mount of runtimeMounts) addMountArgs(args, 'ro-bind', mount.source, mount.target)
      appendRuntimePathMounts(args, options.runtimePaths)
      args.push('--proc', '/proc', '--dev', '/dev', '--size', String(SANDBOX_TMPFS_SIZE_BYTES), '--tmpfs', '/tmp')

      const nodeBinary = fs.realpathSync(process.execPath)
      const forwarderSource = fileURLToPath(new URL('./sandbox-forwarder.js', import.meta.url))
      if (!fs.existsSync(forwarderSource)) {
        throw new DaemonError('internal', `Sandbox forwarder is missing at ${forwarderSource}`)
      }
      addDirMounts(args, ['/opt', LINUX_SANDBOX_RUNTIME, LINUX_PROXY_RUNTIME])
      addMountArgs(args, 'ro-bind', nodeBinary, path.join(LINUX_PROXY_RUNTIME, 'node'))
      addMountArgs(args, 'ro-bind', forwarderSource, path.join(LINUX_PROXY_RUNTIME, 'forwarder.mjs'))
      if (wantsTools && toolServerHandle && options.tools) {
        const toolsScript = fileURLToPath(new URL('./sandbox-tools.js', import.meta.url))
        if (!fs.existsSync(toolsScript)) {
          throw new DaemonError('internal', `Sandbox tools script is missing at ${toolsScript}`)
        }
        addMountArgs(args, 'ro-bind', toolsScript, path.join(LINUX_PROXY_RUNTIME, 'tools.mjs'))
        toolServerCommand = {
          command: path.join(LINUX_PROXY_RUNTIME, 'node'),
          args: [
            path.join(LINUX_PROXY_RUNTIME, 'tools.mjs'),
            '--socket',
            '/run/skiplec/proxy/tools.sock',
            '--token',
            toolServerHandle.token,
          ],
        }
      }

      addDirMounts(args, ['/run', SANDBOX_PROVIDER_ROOT, '/run/skiplec/proxy'])
      if (!unixSocketPath) throw new DaemonError('internal', 'Linux sandbox proxy socket path is missing')
      addMountArgs(args, 'ro-bind', path.dirname(unixSocketPath), '/run/skiplec/proxy')

      addDirMounts(args, ['/home', SANDBOX_HOME, SANDBOX_WORKSPACE, SANDBOX_INPUT])
      addMountArgs(args, 'bind', hostHome, SANDBOX_HOME)
      addMountArgs(args, 'bind', hostWorkspace, SANDBOX_WORKSPACE)
      addMountArgs(args, 'ro-bind', hostInput, SANDBOX_INPUT)
      addDirMounts(args, [providerSandboxDir])
      addMountArgs(args, 'bind', hostProvider, providerSandboxDir)
      args.push('--chdir', SANDBOX_WORKSPACE)
      bwrapArgs = args
    } else {
      const extraRuntimePaths = (options.runtimePaths ?? []).filter((entry) => Boolean(entry) && fs.existsSync(entry))
      let toolPort: number | undefined
      const toolRoPaths: string[] = []
      if (wantsTools && toolServerHandle && options.tools) {
        const nodeBinary = fs.realpathSync(process.execPath)
        const toolsScript = fileURLToPath(new URL('./sandbox-tools.js', import.meta.url))
        if (!fs.existsSync(toolsScript)) {
          throw new DaemonError('internal', `Sandbox tools script is missing at ${toolsScript}`)
        }
        if (toolServerHandle.port === undefined) {
          throw new DaemonError('internal', 'Sandbox tool server port is missing')
        }
        toolPort = toolServerHandle.port
        toolServerCommand = {
          command: nodeBinary,
          args: [toolsScript, '--port', String(toolPort), '--token', toolServerHandle.token],
        }
        toolRoPaths.push(
          nodeBinary,
          path.dirname(toolsScript),
          path.resolve(path.dirname(toolsScript), '..', 'package.json'),
        )
        if (nodeBinary.startsWith('/opt/homebrew/')) {
          toolRoPaths.push('/opt/homebrew/Cellar', '/opt/homebrew/opt')
        } else if (nodeBinary.startsWith('/usr/local/Cellar/')) {
          toolRoPaths.push('/usr/local/Cellar', '/usr/local/opt')
        }
      }
      const roPaths = [
        ...macRuntimePaths(),
        ...runtimeMounts.map((mount) => mount.source),
        ...extraRuntimePaths,
        ...toolRoPaths,
      ]
      macProfile = macosSandboxProfile({
        runRoot: rootDir,
        homeDir: hostHome,
        workspaceDir: hostWorkspace,
        inputDir: hostInput,
        providerDir: hostProvider,
        proxyPort: proxy.tcpPort ?? 0,
        ...(toolPort !== undefined ? { toolPort } : {}),
        tmpDir: hostTmp,
        roPaths,
      })
    }

    let flushOutcome: CredentialCopyOutcome | 'no_credential' | undefined
    const flushCredential = async (): Promise<CredentialCopyOutcome | 'no_credential'> => {
      if (!credential) return 'no_credential'
      if (flushOutcome) return flushOutcome
      const pendingPath = options.stateDir ? pendingCredentialPath(options.stateDir, options.provider) : undefined
      try {
        flushOutcome = await syncCredentialCopy({
          provider: options.provider,
          copyPath: credential.copyPath,
          initialCopy: credential.initialCopy,
          initialSource: credential.initialSource,
          source: credential.source,
          ...(pendingPath ? { pendingPath } : {}),
          ...(options.credentialLockTimeoutMs !== undefined ? { lockTimeoutMs: options.credentialLockTimeoutMs } : {}),
          log,
        })
        return flushOutcome
      } catch (error) {
        log('credential_writeback_failed', {
          provider: options.provider,
          error: redactText(error instanceof Error ? error.message : String(error), 200),
        })
        if (pendingPath) {
          await savePendingCredentialFromCopy({
            provider: options.provider,
            copyPath: credential.copyPath,
            initialSource: credential.initialSource,
            pendingPath,
            log,
          })
        }
        flushOutcome = 'write_failed'
        return flushOutcome
      }
    }

    const maxWriteBytes = options.maxWriteBytes ?? DEFAULT_RUN_WRITE_LIMIT_BYTES
    const maxProviderWriteBytes = options.maxProviderWriteBytes ?? DEFAULT_RUN_PROVIDER_WRITE_LIMIT_BYTES
    const writeLimitCheckIntervalMs = options.writeLimitCheckIntervalMs ?? RUN_WRITE_LIMIT_CHECK_INTERVAL_MS
    const writeLimitMaxEntries = options.writeLimitMaxEntries ?? WRITE_LIMIT_SCAN_MAX_ENTRIES
    const writeLimitStoppers = new Set<() => void>()
    let cleaning: Promise<void> | undefined
    const saveSession = async (harnessSessionId: string): Promise<boolean> => {
      if (!options.session || !sessionStore) return false
      try {
        await sessionStore.save(options.session.id, options.provider, harnessSessionId, sessionDirs, {
          home: (options.homeFiles ?? []).map((entry) => entry.target),
          provider: [options.credentialName],
        })
        return true
      } catch (error) {
        log('session_save_failed', {
          provider: options.provider,
          error: redactText(error instanceof Error ? error.message : String(error), 200),
        })
        return false
      }
    }
    return {
      rootDir,
      homeDir: sandboxDirs.home,
      workspaceDir: sandboxDirs.workspace,
      inputDir: sandboxDirs.input,
      configDir: sandboxDirs.provider,
      env,
      ...(toolServerCommand ? { toolServer: toolServerCommand } : {}),
      ...(resumedSessionId !== undefined ? { resumedSessionId } : {}),
      saveSession,
      wrap(command: string, args: string[]): SandboxedCommand {
        if (platform === 'linux') {
          if (!proxy) throw new DaemonError('internal', 'Linux sandbox proxy is missing')
          const mapped =
            command === executable || command === options.executable || path.resolve(command) === executable
              ? sandboxExecutable
              : command
          return {
            command: sandboxBinary,
            args: [
              ...bwrapArgs,
              '--',
              path.join(LINUX_PROXY_RUNTIME, 'node'),
              path.join(LINUX_PROXY_RUNTIME, 'forwarder.mjs'),
              '--socket',
              LINUX_PROXY_SOCKET,
              '--port',
              '0',
              '--token',
              proxy.authToken,
              '--',
              mapped,
              ...args,
            ],
            env,
            cwd: rootDir,
          }
        }
        const mapped =
          command === executable || command === options.executable || path.resolve(command) === executable
            ? executable
            : command
        return {
          command: sandboxBinary,
          args: ['-p', macProfile, mapped, ...args],
          env,
          cwd: hostWorkspace,
        }
      },
      flushCredential,
      watchWriteLimit(onExceeded: (error: DaemonError) => void): () => void {
        let stopped = false
        let scanning = false
        let timer: NodeJS.Timeout | undefined
        const stop = () => {
          if (stopped) return
          stopped = true
          if (timer) clearTimeout(timer)
          writeLimitStoppers.delete(stop)
        }
        const fail = (message: string, fields: Record<string, unknown>) => {
          stop()
          const error = new DaemonError('provider_error', message)
          log('sandbox_write_limit_exceeded', { provider: options.provider, ...fields })
          onExceeded(error)
        }
        const check = async () => {
          if (stopped || scanning) return
          scanning = true
          try {
            const [runUsage, providerUsage] = await Promise.all([
              directoryWriteUsage([hostHome, hostWorkspace, hostTmp], writeLimitMaxEntries),
              directoryWriteUsage([hostProvider], writeLimitMaxEntries),
            ])
            if (stopped) return
            if (runUsage.entriesExceeded || providerUsage.entriesExceeded) {
              const scope = runUsage.entriesExceeded ? 'run' : 'provider'
              const usage = runUsage.entriesExceeded ? runUsage : providerUsage
              const limit = scope === 'run' ? maxWriteBytes : maxProviderWriteBytes
              fail(`Sandbox write limit exceeded: scan entry limit ${writeLimitMaxEntries} exceeded`, {
                scope,
                usage_bytes: usage.bytes,
                limit_bytes: limit,
                entries: usage.entries,
                entry_limit_entries: writeLimitMaxEntries,
              })
              return
            }
            if (runUsage.bytes > maxWriteBytes) {
              fail(
                `Sandbox write limit exceeded: ${runUsage.bytes} bytes used (limit ${maxWriteBytes} bytes)`,
                {
                  scope: 'run',
                  usage_bytes: runUsage.bytes,
                  limit_bytes: maxWriteBytes,
                },
              )
              return
            }
            if (providerUsage.bytes > maxProviderWriteBytes) {
              fail(
                `Sandbox write limit exceeded: provider directory ${providerUsage.bytes} bytes used (limit ${maxProviderWriteBytes} bytes)`,
                {
                  scope: 'provider',
                  usage_bytes: providerUsage.bytes,
                  limit_bytes: maxProviderWriteBytes,
                },
              )
            }
          } finally {
            scanning = false
            schedule()
          }
        }
        const schedule = () => {
          if (stopped) return
          timer = setTimeout(() => void check(), writeLimitCheckIntervalMs)
          timer.unref?.()
        }
        schedule()
        writeLimitStoppers.add(stop)
        return stop
      },
      cleanup(): Promise<void> {
        if (!cleaning) {
          cleaning = (async () => {
            for (const stop of [...writeLimitStoppers]) stop()
            try {
              await flushCredential()
            } catch (error) {
              log('sandbox_cleanup_error', {
                provider: options.provider,
                phase: 'flush_credential',
                path: rootDir,
                error: redactText(error instanceof Error ? error.message : String(error), 200),
              })
            }
            try {
              await proxy?.close()
            } catch (error) {
              log('sandbox_cleanup_error', {
                provider: options.provider,
                phase: 'proxy_close',
                path: rootDir,
                error: redactText(error instanceof Error ? error.message : String(error), 200),
              })
            }
            try {
              await toolServerHandle?.close()
            } catch (error) {
              log('sandbox_cleanup_error', {
                provider: options.provider,
                phase: 'tool_server_close',
                path: rootDir,
                error: redactText(error instanceof Error ? error.message : String(error), 200),
              })
            }
            try {
              fs.rmSync(rootDir, { recursive: true, force: true })
            } catch (error) {
              log('sandbox_cleanup_error', {
                provider: options.provider,
                phase: 'remove_run_dir',
                path: rootDir,
                error: redactText(error instanceof Error ? error.message : String(error), 200),
              })
            }
          })()
        }
        return cleaning
      },
    }
  } catch (error) {
    if (toolServerHandle) {
      try {
        await toolServerHandle.close()
      } catch {
        // Best-effort tool server shutdown when sandbox setup fails.
      }
    }
    if (proxy) {
      try {
        await proxy.close()
      } catch {
        // Best-effort proxy shutdown when sandbox setup fails.
      }
    }
    try {
      fs.rmSync(rootDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup when sandbox setup fails.
    }
    throw error
  }
}

export function macRuntimePaths(): string[] {
  return [
    '/System/Library',
    '/Library/Apple',
    '/usr/bin',
    '/usr/lib',
    '/usr/sbin',
    '/usr/share/zoneinfo',
    '/bin',
    '/sbin',
    '/private/var/db/dyld',
  ]
}
