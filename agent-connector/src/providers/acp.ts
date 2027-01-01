import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { redactText, type Logger } from '../log.js'
import {
  checkSandboxAvailability,
  createProviderSandbox,
  isExecutable,
  isRecord,
  isSandboxRuntimeFailure,
  type ProviderSandbox,
  type SandboxOptions,
} from '../policy.js'
import { abortToError, DaemonError, type TokenUsage } from '../protocol.js'
import { terminateProcessTree } from '../process-tree.js'
import {
  availableProviderStatus,
  builtinProviderDescriptor,
  describeProvider,
  unavailableProviderStatus,
  type ProviderCapabilities,
  type ProviderDescriptor,
  type ProviderDescriptorBase,
  type ProviderModelDescriptor,
  type ProviderOptionDescriptor,
  type ProviderStatus,
  type ResolvedProvider,
} from './catalog.js'
import { classifyProviderFailure } from './errors.js'
import { makeUsage, type AgentProvider, type ProviderConfig, type ProviderResult, type ProviderRunInput } from './types.js'

export const ANTIGRAVITY_LABEL = 'Antigravity'
export const ANTIGRAVITY_NOT_SIGNED_IN_REASON =
  'Antigravity has no sign-in file Skiplec can use. Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` in a terminal, sign in, then retry.'
export const ANTIGRAVITY_ALLOWED_HOSTS = [
  'cloudcode-pa.googleapis.com',
  'daily-cloudcode-pa.googleapis.com',
  'oauth2.googleapis.com',
  'www.googleapis.com',
  'generativelanguage.googleapis.com',
  'aicode.googleapis.com',
  'accounts.google.com',
] as const
export const ANTIGRAVITY_HOME_FILES = {
  settings: '.gemini/antigravity-cli/settings.json',
  token: '.gemini/antigravity-cli/antigravity-oauth-token',
} as const
/** Only login and model-source settings travel into the Antigravity sandbox. */
export const ANTIGRAVITY_SETTINGS_ALLOWED_KEYS = ['modelProvider'] as const

export const ACP_PROBE_TIMEOUT_MS = 20_000
export const ACP_PROBE_FRESH_MS = 5 * 60 * 1000
export const ACP_PROBE_RETRY_MS = 15_000
const MAX_DENIED_TITLE_LENGTH = 200
const RESUME_PRESERVED_FAILURE_CODES = new Set([
  'provider_auth_error',
  'provider_quota_exhausted',
  'provider_rate_limited',
])

export interface AcpHomeFileSpec {
  relativePath: string
  transform?: (content: Buffer) => Buffer
}

export interface AcpProviderSpec {
  id: string
  label: string
  base: ProviderDescriptorBase
  command: string[]
  env?: Record<string, string>
  allowedHosts?: readonly string[]
  resolveAllowedHosts?: (hostEnv: NodeJS.ProcessEnv) => readonly string[]
  resolveExtraEnv?: (hostEnv: NodeJS.ProcessEnv) => Record<string, string>
  /** Whether images sent over ACP reach the model; defaults to true. */
  forwardsImages?: (hostEnv: NodeJS.ProcessEnv) => boolean
  homeFiles?: readonly AcpHomeFileSpec[]
  runtimePaths?: readonly string[]
  packageRoot?: boolean
  executableMountName?: string
  nodeOnPath?: boolean
  notSignedInReason: string
  missingExecutableReason(target: string): string
  /** Returns the error text when one whole chunk is a failure notice that the agent sent as a reply. */
  parseFailureNotice?: (chunkText: string) => string | undefined
  /** Whether any denied tool action fails the run, even when the agent also answers in text. */
  failOnDeniedActions?: boolean
}

export interface AcpRuntimeOptions {
  now?: () => number
  probeTimeoutMs?: number
  probeFreshMs?: number
  probeRetryMs?: number
  hostEnv?: () => NodeJS.ProcessEnv
}

interface CachedProbe {
  status: ProviderStatus
  capabilities: ProviderCapabilities
  models: ProviderModelDescriptor[]
  thinking_options: ProviderOptionDescriptor[]
  modes: ProviderOptionDescriptor[]
  checkedAt: number
}

interface ResolvedExecutable {
  executable: string
  args: string[]
  packageRoot?: string
  nodeOnPath: boolean
}

type ExecutableResolution = { ok: true; value: ResolvedExecutable } | { ok: false; target: string }

interface AcpRpcErrorBody {
  code: number
  message: string
  data?: unknown
}

class AcpRpcError extends Error {
  constructor(readonly body: AcpRpcErrorBody) {
    super(body.message)
    this.name = 'AcpRpcError'
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface AcpConnectionOptions {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  provider: string
  label: string
}

class AcpConnection {
  readonly child: ChildProcessWithoutNullStreams
  stderrTail = ''
  onServerRequest?: (id: string | number, method: string, params: unknown) => void
  onNotification?: (method: string, params: unknown) => void
  private readonly pending = new Map<number, PendingRequest>()
  private readonly label: string
  private nextId = 1
  private stdoutBuffer = ''
  private closing = false
  private exitedError: DaemonError | undefined

  constructor(options: AcpConnectionOptions) {
    this.label = options.label
    this.child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    const child = this.child
    child.stdout.on('data', (chunk: Buffer | string) => this.onStdout(chunk))
    child.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString()}`.slice(-4000)
    })
    child.stdin.on('error', () => {
      // Exit handling rejects pending requests.
    })
    child.once('error', (error) => {
      const daemonError =
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? new DaemonError(
              'provider_unavailable',
              `${this.label} sandbox or executable could not start: ${options.command}`,
            )
          : new DaemonError('provider_error', redactText(`${this.label} ACP process error: ${error.message}`))
      this.exitedError = daemonError
      this.failPending(daemonError)
    })
    child.once('exit', (code, signal) => {
      const detail =
        `${this.label} ACP process exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'null'})` +
        `${this.stderrTail ? `: ${this.stderrTail}` : ''}`
      const daemonError = isSandboxRuntimeFailure(this.stderrTail)
        ? new DaemonError('provider_unavailable', redactText(`${this.label} sandbox failed: ${detail}`))
        : new DaemonError('provider_error', redactText(detail))
      this.exitedError = daemonError
      if (!this.closing) this.failPending(daemonError)
    })
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.writeMessage({ jsonrpc: '2.0', method, params })
  }

  reply(id: string | number, result: unknown): void {
    this.writeMessage({ jsonrpc: '2.0', id, result })
  }

  replyError(id: string | number, code: number, message: string): void {
    this.writeMessage({ jsonrpc: '2.0', id, error: { code, message } })
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.exitedError) return Promise.reject(this.exitedError)
    if (this.closing || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      return Promise.reject(
        new DaemonError('provider_error', `${this.label} ACP stdin is closed before ${method} could be sent`),
      )
    }
    return new Promise<unknown>((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { resolve, reject })
      if (!this.writeMessage({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id)
        reject(new DaemonError('provider_error', `${this.label} ACP request ${method} could not be written`))
      }
    })
  }

  failPending(error: Error): void {
    for (const request of this.pending.values()) request.reject(error)
    this.pending.clear()
  }

  async close(): Promise<void> {
    this.closing = true
    try {
      this.child.stdin.end()
    } catch {
      // Already closed.
    }
    if (this.child.pid) await terminateProcessTree(this.child.pid, 600)
  }

  private writeMessage(message: Record<string, unknown>): boolean {
    if (this.closing || this.child.stdin.destroyed || this.child.stdin.writableEnded) return false
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  private onStdout(chunk: Buffer | string): void {
    this.stdoutBuffer += chunk.toString()
    let newline = this.stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim()
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1)
      newline = this.stdoutBuffer.indexOf('\n')
      if (!line) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        continue
      }
      if (!isRecord(parsed)) continue
      const id = parsed.id as string | number | undefined
      const method = typeof parsed.method === 'string' ? parsed.method : undefined
      if (id !== undefined && method !== undefined) {
        if (this.onServerRequest) this.onServerRequest(id, method, parsed.params)
        else this.replyError(id, -32601, `Method not found: ${method}`)
        continue
      }
      if (id !== undefined && ('result' in parsed || 'error' in parsed)) {
        const numericId = typeof id === 'number' ? id : Number(id)
        const pending = this.pending.get(numericId)
        if (!pending) continue
        this.pending.delete(numericId)
        if ('error' in parsed && parsed.error !== undefined) {
          const body = isRecord(parsed.error) ? parsed.error : {}
          pending.reject(
            new AcpRpcError({
              code: typeof body.code === 'number' ? body.code : -32000,
              message: typeof body.message === 'string' ? body.message : `${this.label} ACP error`,
              ...(body.data !== undefined ? { data: body.data } : {}),
            }),
          )
        } else {
          pending.resolve(parsed.result)
        }
        continue
      }
      if (method) this.onNotification?.(method, parsed.params)
    }
  }
}

interface ParsedConfigOption {
  id: string
  category?: string
  type?: string
  currentValue?: string
  options: ProviderOptionDescriptor[]
}

interface ParsedSession {
  sessionId: string
  currentModelId?: string
  modelsCurrentModelId?: string
  availableModelIds: string[]
  models: ProviderModelDescriptor[]
  configOptions: ParsedConfigOption[]
  thoughtOptions: ProviderOptionDescriptor[]
  modes: ProviderOptionDescriptor[]
}

function acpCapabilities(images: boolean): ProviderCapabilities {
  return { images, structured_output: 'prompted', streaming: true, sessions: true }
}

export function sanitizeAntigravitySettings(content: Buffer): Buffer {
  let parsed: unknown
  try {
    parsed = JSON.parse(content.toString('utf8'))
  } catch {
    parsed = undefined
  }
  const kept: Record<string, unknown> = {}
  if (isRecord(parsed)) {
    for (const key of ANTIGRAVITY_SETTINGS_ALLOWED_KEYS) {
      if (key in parsed) kept[key] = parsed[key]
    }
  }
  return Buffer.from(`${JSON.stringify(kept, null, 2)}\n`)
}

export function antigravityExtraEnv(hostEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    // Go's TLS GREASE adds a placeholder ECH extension that the sandbox proxy rejects, which blocks model calls.
    GODEBUG: 'tlsechgrease=0',
    // Bound a failed model request to about 13 seconds instead of the default retry budget of over 80 seconds.
    AGY_CLI_MODEL_API_MAX_RETRIES: '2',
  }
  for (const [key, value] of Object.entries(hostEnv)) {
    if (key.startsWith('AGY_LLM_GATEWAY_') && typeof value === 'string' && value) env[key] = value
  }
  return env
}

/** Recognizes one whole chunk shaped like `\n⚠ <message>\n` that agy sends when a model request fails. */
export function antigravityFailureNotice(chunkText: string): string | undefined {
  const match = /^\n\u26a0\ufe0f?[ \t]*([\s\S]+?)\n$/.exec(chunkText)
  const message = match?.[1].trim()
  return message ? message : undefined
}

function urlHostname(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const host = url.hostname.toLowerCase().replace(/\.$/, '')
    return host || undefined
  } catch {
    return undefined
  }
}

export function antigravityAllowedHosts(hostEnv: NodeJS.ProcessEnv = process.env): string[] {
  const hosts = new Set<string>(ANTIGRAVITY_ALLOWED_HOSTS)
  const gatewayUrl = hostEnv.AGY_LLM_GATEWAY_URL?.trim()
  if (gatewayUrl) {
    const host = urlHostname(gatewayUrl)
    if (host) hosts.add(host)
  }
  return [...hosts]
}

export function createAntigravityProvider(config: ProviderConfig, options: AcpRuntimeOptions = {}): AcpProvider {
  const base = builtinProviderDescriptor('antigravity')
  const executable = config.agyBin ?? path.join(os.homedir(), '.local', 'bin', 'agy')
  return new AcpProvider(
    {
      id: base.id,
      label: base.label,
      base,
      command: [executable, 'acp'],
      allowedHosts: ANTIGRAVITY_ALLOWED_HOSTS,
      resolveAllowedHosts: antigravityAllowedHosts,
      resolveExtraEnv: antigravityExtraEnv,
      // agy replaces images with a text placeholder for models that come from an LLM gateway.
      forwardsImages: (hostEnv) => !hostEnv.AGY_LLM_GATEWAY_URL?.trim(),
      homeFiles: [
        { relativePath: ANTIGRAVITY_HOME_FILES.settings, transform: sanitizeAntigravitySettings },
        { relativePath: ANTIGRAVITY_HOME_FILES.token },
      ],
      executableMountName: 'agy',
      notSignedInReason: ANTIGRAVITY_NOT_SIGNED_IN_REASON,
      missingExecutableReason: (target) =>
        `Antigravity executable was not found at ${target}. Install Antigravity or set SKIPLEC_AGY_BIN, then retry.`,
      parseFailureNotice: antigravityFailureNotice,
      failOnDeniedActions: true,
    },
    config,
    options,
  )
}

export function createCustomAcpProvider(
  resolved: ResolvedProvider,
  config: ProviderConfig,
  options: AcpRuntimeOptions = {},
): AcpProvider {
  const base = resolved.descriptor
  return new AcpProvider(
    {
      id: base.id,
      label: base.label,
      base,
      command: resolved.command,
      env: resolved.env,
      allowedHosts: resolved.allowedHosts,
      homeFiles: resolved.homeFiles.map((relativePath) => ({ relativePath })),
      runtimePaths: resolved.runtimePaths,
      packageRoot: true,
      notSignedInReason: `${base.label} is not signed in. Sign in with its own command, list its login file under homeFiles in providers.json, then retry.`,
      missingExecutableReason: () =>
        `${base.label} executable was not found. Install it or check the providers.json entry for ${base.id}, then retry.`,
    },
    config,
    options,
  )
}

function shebangUsesNode(executable: string): boolean {
  try {
    const fd = fs.openSync(executable, 'r')
    try {
      const buffer = Buffer.alloc(256)
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0)
      const firstLine = buffer.subarray(0, bytes).toString('utf8').split('\n', 1)[0] ?? ''
      return firstLine.startsWith('#!') && firstLine.toLowerCase().includes('node')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
}

/**
 * Packages installed under node_modules mount their own package directory read-only, since their
 * entry points read files beside them. Every other executable mounts alone; providers that need
 * sibling files list them in runtimePaths.
 */
function resolvePackageRoot(realPath: string): string | undefined {
  const segments = realPath.split(path.sep)
  const nodeModulesIndex = segments.lastIndexOf('node_modules')
  if (nodeModulesIndex < 0) return undefined
  const name = segments[nodeModulesIndex + 1]
  if (!name) return undefined
  const scoped = name.startsWith('@')
  if (scoped && !segments[nodeModulesIndex + 2]) return undefined
  const packageEnd = nodeModulesIndex + (scoped ? 3 : 2)
  if (segments.length <= packageEnd) return undefined
  const packageDir = segments.slice(0, packageEnd).join(path.sep)
  return fs.existsSync(path.join(packageDir, 'package.json')) ? packageDir : undefined
}

function resolveExecutable(spec: AcpProviderSpec, hostEnv: NodeJS.ProcessEnv): ExecutableResolution {
  const first = spec.command[0]
  if (!first || !first.trim()) return { ok: false, target: first ?? '' }
  let candidate: string | undefined
  if (path.isAbsolute(first)) {
    candidate = first
  } else {
    for (const dir of (hostEnv.PATH ?? '').split(path.delimiter).filter(Boolean)) {
      const full = path.join(dir, first)
      if (isExecutable(full)) {
        candidate = full
        break
      }
    }
  }
  if (!candidate || !isExecutable(candidate)) return { ok: false, target: first }
  const executable = fs.realpathSync(candidate)
  const packageRoot = spec.packageRoot ? resolvePackageRoot(executable) : undefined
  return {
    ok: true,
    value: {
      executable,
      args: spec.command.slice(1),
      ...(packageRoot ? { packageRoot } : {}),
      nodeOnPath: spec.nodeOnPath === true || shebangUsesNode(executable),
    },
  }
}

function normalizeConfigOptionOptions(raw: unknown): ProviderOptionDescriptor[] {
  if (!Array.isArray(raw)) return []
  const options: ProviderOptionDescriptor[] = []
  const push = (entry: Record<string, unknown>): void => {
    const rawValue = entry.value
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') return
    const id = String(rawValue).trim()
    if (!id || options.some((option) => option.id === id)) return
    const label =
      typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : typeof entry.label === 'string' && entry.label.trim()
          ? entry.label.trim()
          : id
    options.push({ id, label })
  }
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    if (Array.isArray(entry.options)) {
      for (const child of entry.options) if (isRecord(child)) push(child)
    } else {
      push(entry)
    }
  }
  return options
}

function normalizeConfigOptions(raw: unknown): ParsedConfigOption[] {
  if (!Array.isArray(raw)) return []
  const options: ParsedConfigOption[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    if (typeof entry.id !== 'string' || !entry.id) continue
    const category = typeof entry.category === 'string' ? entry.category : undefined
    const type = typeof entry.type === 'string' ? entry.type : undefined
    const rawCurrent = entry.currentValue
    const currentValue =
      typeof rawCurrent === 'string' ? rawCurrent : typeof rawCurrent === 'number' ? String(rawCurrent) : undefined
    options.push({
      id: entry.id,
      ...(category ? { category } : {}),
      ...(type ? { type } : {}),
      ...(currentValue !== undefined ? { currentValue } : {}),
      options: normalizeConfigOptionOptions(entry.options),
    })
  }
  return options
}

function parseAvailableModels(raw: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(raw)) return []
  const models: Array<{ id: string; label: string }> = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const rawId = entry.modelId ?? entry.id ?? entry.value
    if (typeof rawId !== 'string' || !rawId.trim()) continue
    const id = rawId.trim()
    if (models.some((model) => model.id === id)) continue
    const label =
      typeof entry.name === 'string' && entry.name.trim()
        ? entry.name.trim()
        : typeof entry.label === 'string' && entry.label.trim()
          ? entry.label.trim()
          : id
    models.push({ id, label })
  }
  return models
}

function parseModes(raw: unknown): ProviderOptionDescriptor[] {
  if (!isRecord(raw)) return []
  const modes = parseAvailableModels(raw.availableModes)
  return modes.map((mode) => ({ id: mode.id, label: mode.label }))
}

function parseSessionResult(result: unknown): ParsedSession {
  const record = isRecord(result) ? result : {}
  const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
  const configOptions = normalizeConfigOptions(record.configOptions)
  const thoughtOption = configOptions.find((option) => option.category === 'thought_level')
  const thoughtOptions = thoughtOption ? thoughtOption.options : []
  const modelOption = configOptions.find((option) => option.category === 'model')
  const modelsRecord = isRecord(record.models) ? record.models : {}
  let available = parseAvailableModels(modelsRecord.availableModels)
  if (!available.length && modelOption?.options.length) {
    available = modelOption.options.map((option) => ({ id: option.id, label: option.label }))
  }
  const models: ProviderModelDescriptor[] = available.map((model) => ({
    id: model.id,
    label: model.label,
    thinking_options: thoughtOptions.map((option) => ({ ...option })),
  }))
  const modelsCurrentModelId =
    typeof modelsRecord.currentModelId === 'string' ? modelsRecord.currentModelId : undefined
  const currentModelId = modelOption?.currentValue ?? modelsCurrentModelId
  return {
    sessionId,
    ...(currentModelId ? { currentModelId } : {}),
    ...(modelsCurrentModelId ? { modelsCurrentModelId } : {}),
    availableModelIds: available.map((model) => model.id),
    models,
    configOptions,
    thoughtOptions,
    modes: parseModes(record.modes),
  }
}

function applySessionUpdate(session: ParsedSession, result: unknown): void {
  if (!isRecord(result)) return
  if (Array.isArray(result.configOptions)) {
    session.configOptions = normalizeConfigOptions(result.configOptions)
    const thoughtOption = session.configOptions.find((option) => option.category === 'thought_level')
    if (thoughtOption) session.thoughtOptions = thoughtOption.options
  }
  if (isRecord(result.models)) {
    const modelsRecord = result.models
    if (Array.isArray(modelsRecord.availableModels)) {
      const available = parseAvailableModels(modelsRecord.availableModels)
      if (available.length) {
        session.availableModelIds = available.map((model) => model.id)
        session.models = available.map((model) => ({
          id: model.id,
          label: model.label,
          thinking_options: session.thoughtOptions.map((option) => ({ ...option })),
        }))
      }
    }
    if (typeof modelsRecord.currentModelId === 'string') {
      session.modelsCurrentModelId = modelsRecord.currentModelId
    }
  }
  const modelOption = session.configOptions.find((option) => option.category === 'model')
  if (modelOption?.currentValue) session.currentModelId = modelOption.currentValue
  else if (session.modelsCurrentModelId) session.currentModelId = session.modelsCurrentModelId
}

function reportedCurrentModel(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  const modelsRecord = isRecord(result.models) ? result.models : undefined
  if (modelsRecord && typeof modelsRecord.currentModelId === 'string') return modelsRecord.currentModelId
  const modelOption = normalizeConfigOptions(result.configOptions).find((option) => option.category === 'model')
  return modelOption?.currentValue
}

function extractImageCapability(initResult: unknown): boolean {
  if (!isRecord(initResult)) return false
  const capabilities = isRecord(initResult.agentCapabilities) ? initResult.agentCapabilities : {}
  const promptCapabilities = isRecord(capabilities.promptCapabilities)
    ? capabilities.promptCapabilities
    : isRecord(capabilities.prompt_capabilities)
      ? capabilities.prompt_capabilities
      : {}
  return promptCapabilities.image === true || capabilities.image === true
}

function extractLoadSessionCapability(initResult: unknown): boolean {
  if (!isRecord(initResult)) return false
  const capabilities = isRecord(initResult.agentCapabilities) ? initResult.agentCapabilities : {}
  return capabilities.loadSession === true
}

function rpcErrorText(body: AcpRpcErrorBody): string {
  let dataText = ''
  if (body.data !== undefined) {
    if (typeof body.data === 'string') {
      dataText = body.data
    } else {
      try {
        dataText = JSON.stringify(body.data)
      } catch {
        dataText = String(body.data)
      }
    }
  }
  return [body.message, dataText].filter((part) => typeof part === 'string' && part.trim()).join(' ')
}

function rpcErrorCodes(body: AcpRpcErrorBody): string[] {
  const codes: string[] = []
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4) return
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry, depth + 1)
      return
    }
    if (!isRecord(value)) return
    for (const [key, nested] of Object.entries(value)) {
      if (key === 'code' && typeof nested === 'string' && nested.trim()) codes.push(nested.trim())
      visit(nested, depth + 1)
    }
  }
  if (body.data !== undefined) visit(body.data, 0)
  return codes
}

function acpFailure(label: string, body: AcpRpcErrorBody): DaemonError {
  const combined = rpcErrorText(body)
  const codes = rpcErrorCodes(body)
  let failure = classifyProviderFailure(
    label,
    combined || `${label} ACP error (code ${body.code})`,
    codes.length ? { codes } : {},
  )
  if (body.code === -32000 && /auth/i.test(combined) && failure.code !== 'provider_auth_error') {
    failure = classifyProviderFailure(label, 'authentication required')
  }
  return failure
}

function probeFailureReason(label: string, error: unknown): string {
  if (error instanceof AcpRpcError) return rpcErrorText(error.body) || `${label} ACP error (code ${error.body.code})`
  if (error instanceof DaemonError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

// ACP has no switch that removes an agent's own tools, so the prompt states which tools are available.
const ANSWER_DIRECTLY =
  'This session has no tools: file access, shell commands and web access are unavailable. Everything you need is in this message, so answer directly.'

function buildPromptText(input: ProviderRunInput, hasTools: boolean): string {
  const toolNames = (input.tools ?? []).map((tool) => tool.name).join(', ')
  const directive = hasTools
    ? `Only the Skiplec tools (MCP server "skiplec") are available in this session: ${toolNames}. Your own file, shell and web access is unavailable. Use the Skiplec tools to read the course material when you need it, then answer.`
    : ANSWER_DIRECTLY
  const sections: string[] = [directive]
  if (input.systemPrompt && input.systemPrompt.trim()) sections.push(input.systemPrompt)
  if (input.prompt) sections.push(input.prompt)
  if (input.outputSchema) {
    sections.push(
      `Return only one JSON object that matches this JSON Schema, with no other text:\n${JSON.stringify(input.outputSchema)}`,
    )
  }
  return sections.join('\n\n')
}

function parseStructuredOutput(text: string): unknown | undefined {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  const candidate = fenced ? fenced[1] : trimmed
  try {
    return JSON.parse(candidate)
  } catch {
    return undefined
  }
}

function acpUsage(raw: unknown): TokenUsage {
  const usage = isRecord(raw) ? raw : {}
  const reported = (key: string): number | undefined =>
    typeof usage[key] === 'number' ? (usage[key] as number) : undefined
  return makeUsage({
    input_tokens: reported('inputTokens'),
    output_tokens: reported('outputTokens'),
    cache_read_tokens: reported('cachedReadTokens'),
    cache_write_tokens: reported('cachedWriteTokens'),
    total_tokens: reported('totalTokens'),
  })
}

/** Whether an ACP permission title names one of this run's Skiplec tools. */
export function isSkiplecToolRequest(title: string, toolNames: readonly string[]): boolean {
  const trimmed = title.trim()
  if (!trimmed) return false
  for (const rawName of toolNames) {
    const name = rawName.trim()
    if (!name) continue
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`^(?:mcp__)?skiplec(?:__|_|[./: ])${escaped}$`).test(trimmed)) return true
    if (trimmed === `${name} (skiplec MCP Server)`) return true
    if (trimmed === `skiplec: ${name}`) return true
  }
  return false
}

function permissionTitle(params: unknown, toolCallTitle?: (id: string) => string | undefined): string {
  const data = isRecord(params) ? params : {}
  const toolCall = isRecord(data.toolCall) ? data.toolCall : {}
  const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined
  const candidates = [
    toolCallId && toolCallTitle ? toolCallTitle(toolCallId) : undefined,
    toolCall.title,
    toolCall.kind,
    data.kind,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return 'tool call'
}

function isSkiplecPermissionRequest(
  params: unknown,
  toolNames: readonly string[],
  toolCallTitle: (id: string) => string | undefined,
): boolean {
  if (!toolNames.length) return false
  const data = isRecord(params) ? params : {}
  const toolCall = isRecord(data.toolCall) ? data.toolCall : {}
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined
  if (rawInput && typeof rawInput.ServerName === 'string') {
    if (rawInput.ServerName !== 'skiplec' || typeof rawInput.ToolName !== 'string') return false
    const toolName = rawInput.ToolName.trim()
    return Boolean(toolName) && toolNames.some((name) => name.trim() === toolName)
  }
  const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : undefined
  const candidates = [
    toolCallId ? toolCallTitle(toolCallId) : undefined,
    toolCall.title,
    toolCall.kind,
  ]
  return candidates.some(
    (candidate) => typeof candidate === 'string' && isSkiplecToolRequest(candidate, toolNames),
  )
}

function respondToServerRequest(
  provider: string,
  connection: AcpConnection,
  id: string | number,
  method: string,
  params: unknown,
  policy: {
    toolNames?: readonly string[]
    toolCallTitle?: (toolCallId: string) => string | undefined
    onDenied: (title: string) => void
    log: Logger
  },
): void {
  const lookupTitle = policy.toolCallTitle ?? (() => undefined)
  if (method === 'session/request_permission') {
    const data = isRecord(params) ? params : {}
    const options = Array.isArray(data.options) ? data.options.filter(isRecord) : []
    if (isSkiplecPermissionRequest(params, policy.toolNames ?? [], lookupTitle)) {
      const allowOption =
        options.find((option) => option.kind === 'allow_once') ??
        options.find((option) => option.kind === 'allow_always')
      const allowId = allowOption && typeof allowOption.optionId === 'string' ? allowOption.optionId : undefined
      if (allowId) {
        const title = redactText(permissionTitle(params, lookupTitle), MAX_DENIED_TITLE_LENGTH)
        policy.log('tool_permission_allowed', { provider, method, tool: title })
        connection.reply(id, { outcome: { outcome: 'selected', optionId: allowId } })
        return
      }
    }
    const title = redactText(permissionTitle(params, lookupTitle), MAX_DENIED_TITLE_LENGTH)
    policy.onDenied(title)
    policy.log('tool_permission_denied', { provider, method, tool: title })
    const chosen =
      options.find((option) => option.kind === 'reject_once') ??
      options.find((option) => option.kind === 'reject_always')
    const optionId = chosen && typeof chosen.optionId === 'string' ? chosen.optionId : undefined
    if (optionId) connection.reply(id, { outcome: { outcome: 'selected', optionId } })
    else connection.reply(id, { outcome: { outcome: 'cancelled' } })
    return
  }
  policy.log('server_request_rejected', { provider, method })
  connection.replyError(id, -32601, `Method not found: ${method}`)
}

export class AcpProvider implements AgentProvider {
  readonly name: string
  private cached: CachedProbe
  private probePromise: Promise<void> | undefined
  private probeActive: { controller: AbortController; pid?: number } | undefined
  private shuttingDown = false
  private readonly now: () => number
  private readonly probeTimeoutMs: number
  private readonly probeFreshMs: number
  private readonly probeRetryMs: number

  constructor(
    private readonly spec: AcpProviderSpec,
    private readonly config: ProviderConfig,
    private readonly runtime: AcpRuntimeOptions = {},
  ) {
    this.name = spec.id
    this.now = runtime.now ?? (() => Date.now())
    this.probeTimeoutMs = runtime.probeTimeoutMs ?? ACP_PROBE_TIMEOUT_MS
    this.probeFreshMs = runtime.probeFreshMs ?? ACP_PROBE_FRESH_MS
    this.probeRetryMs = runtime.probeRetryMs ?? ACP_PROBE_RETRY_MS
    this.cached = {
      status: unavailableProviderStatus(
        'checking',
        `${spec.label} availability is being checked; try again shortly.`,
      ),
      capabilities: acpCapabilities(false),
      models: [],
      thinking_options: [],
      modes: [],
      checkedAt: 0,
    }
    void this.refresh()
  }

  describe(): ProviderDescriptor {
    this.maybeRefresh()
    const base = this.spec.base
    const models = base.models.length > 0 ? base.models : this.cached.models
    const thinkingOptions =
      base.thinking_options.length > 0 ? base.thinking_options : this.cached.thinking_options
    // A run accepts only the modes its live session offers, so a successful probe publishes the session's modes.
    const modes = this.cached.status.available ? this.cached.modes : base.modes
    return describeProvider(
      { ...base, models, modes, thinking_options: thinkingOptions },
      this.cached.status,
      this.cached.capabilities,
    )
  }

  /** Runs one availability probe and resolves when it finishes; concurrent callers share the probe. */
  refresh(): Promise<void> {
    if (this.probePromise) return this.probePromise
    if (this.shuttingDown) return Promise.resolve()
    const promise = this.runProbe()
      .catch(() => undefined)
      .finally(() => {
        this.probePromise = undefined
      })
    this.probePromise = promise
    return promise
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    const active = this.probeActive
    if (active) {
      active.controller.abort(new Error('shutdown'))
      if (active.pid) await terminateProcessTree(active.pid, 300)
    }
    if (this.probePromise) await this.probePromise.catch(() => undefined)
  }

  async run(input: ProviderRunInput): Promise<ProviderResult> {
    const hostEnv = this.hostEnv()
    const resolution = resolveExecutable(this.spec, hostEnv)
    if (!resolution.ok) {
      throw new DaemonError('provider_unavailable', this.spec.missingExecutableReason(resolution.target))
    }
    const sandbox = await createProviderSandbox(this.sandboxOptions(resolution.value, hostEnv, input))
    try {
      const result = await this.runInSandbox(input, resolution.value, sandbox)
      if (input.session && result.harness_session_id) {
        if (!(await sandbox.saveSession(result.harness_session_id))) {
          delete result.harness_session_id
        }
      }
      return result
    } finally {
      await sandbox.cleanup()
    }
  }

  private hostEnv(): NodeJS.ProcessEnv {
    return this.runtime.hostEnv ? this.runtime.hostEnv() : process.env
  }

  private maybeRefresh(): void {
    if (this.shuttingDown || this.probePromise) return
    const cached = this.cached
    if (cached.status.code === 'checking' && cached.checkedAt === 0) {
      void this.refresh()
      return
    }
    const age = this.now() - cached.checkedAt
    const limit = cached.status.available ? this.probeFreshMs : this.probeRetryMs
    if (age > limit) void this.refresh()
  }

  private setProbeResult(result: Omit<CachedProbe, 'checkedAt'>): void {
    this.cached = { ...result, checkedAt: this.now() }
  }

  private markNotSignedIn(): void {
    this.cached = {
      ...this.cached,
      status: unavailableProviderStatus('not_signed_in', this.spec.notSignedInReason),
      checkedAt: this.now(),
    }
  }

  private sandboxOptions(
    resolved: ResolvedExecutable,
    hostEnv: NodeJS.ProcessEnv,
    input?: ProviderRunInput,
  ): SandboxOptions {
    const allowedHosts = this.spec.resolveAllowedHosts
      ? this.spec.resolveAllowedHosts(hostEnv)
      : (this.spec.allowedHosts ?? [])
    const loopbackNoProxy = '127.0.0.1,localhost,::1'
    const extraEnv = {
      NO_PROXY: loopbackNoProxy,
      no_proxy: loopbackNoProxy,
      ...(this.spec.env ?? {}),
      ...(this.spec.resolveExtraEnv ? this.spec.resolveExtraEnv(hostEnv) : {}),
    }
    const home = hostEnv.HOME?.trim() || os.homedir()
    const homeFiles = (this.spec.homeFiles ?? []).map((file) => ({
      source: path.join(home, file.relativePath),
      target: file.relativePath,
      ...(file.transform ? { transform: file.transform } : {}),
    }))
    const packageRoot = resolved.packageRoot
    return {
      provider: this.name,
      executable: resolved.executable,
      ...(this.config.sandboxBin ? { sandboxBin: this.config.sandboxBin } : {}),
      ...(this.config.codexBin ? { bundledSandboxBin: this.config.codexBin } : {}),
      ...(packageRoot
        ? { runtimeRoot: () => packageRoot }
        : { executableMountName: this.spec.executableMountName ?? 'harness' }),
      allowedHosts,
      configEnv: () => ({}),
      ...(this.spec.runtimePaths?.length ? { runtimePaths: this.spec.runtimePaths } : {}),
      ...(Object.keys(extraEnv).length ? { extraEnv } : {}),
      ...(resolved.nodeOnPath ? { nodeOnPath: true } : {}),
      homeFiles,
      credentialName: 'credentials.json',
      ...(input
        ? {
            stateDir: this.config.stateDir,
            inputFiles: {
              'prompt.txt': input.prompt,
              ...(input.systemPrompt ? { 'system_prompt.txt': input.systemPrompt } : {}),
            },
            ...(input.tools && input.tools.length > 0 && input.callTool
              ? { tools: { list: input.tools, call: input.callTool } }
              : {}),
            ...(input.session ? { session: input.session } : {}),
          }
        : {}),
      ...(this.config.platform ? { platform: this.config.platform } : {}),
      ...(this.config.runWriteLimitBytes !== undefined
        ? { maxWriteBytes: this.config.runWriteLimitBytes }
        : {}),
      ...(this.config.runProviderWriteLimitBytes !== undefined
        ? { maxProviderWriteBytes: this.config.runProviderWriteLimitBytes }
        : {}),
      ...(this.config.runWriteLimitCheckIntervalMs !== undefined
        ? { writeLimitCheckIntervalMs: this.config.runWriteLimitCheckIntervalMs }
        : {}),
      ...(input ? { log: input.log } : {}),
    }
  }

  private sandboxCheck() {
    return checkSandboxAvailability({
      ...(this.config.platform ? { platform: this.config.platform } : {}),
      ...(this.config.sandboxBin ? { override: this.config.sandboxBin } : {}),
      ...(this.config.codexBin ? { bundledBin: this.config.codexBin } : {}),
    })
  }

  private async runProbe(): Promise<void> {
    await Promise.resolve()
    if (this.shuttingDown) return
    const hostEnv = this.hostEnv()
    const resolution = resolveExecutable(this.spec, hostEnv)
    if (!resolution.ok) {
      this.setProbeResult({
        status: unavailableProviderStatus('not_installed', this.spec.missingExecutableReason(resolution.target)),
        capabilities: acpCapabilities(false),
        models: [],
        thinking_options: [],
        modes: [],
      })
      return
    }
    const sandboxCheck = this.sandboxCheck()
    if (!sandboxCheck.available) {
      this.setProbeResult({
        status: unavailableProviderStatus(sandboxCheck.code, sandboxCheck.reason),
        capabilities: acpCapabilities(false),
        models: [],
        thinking_options: [],
        modes: [],
      })
      return
    }
    const controller = new AbortController()
    const active: { controller: AbortController; pid?: number } = { controller }
    this.probeActive = active
    let sandbox: ProviderSandbox | undefined
    let connection: AcpConnection | undefined
    let timedOut = false
    const onAbort = () => {
      if (active.pid) void terminateProcessTree(active.pid, 300)
    }
    const abortPromise = new Promise<never>((_, reject) => {
      const fail = () => {
        const reason = controller.signal.reason
        reject(reason instanceof Error ? reason : new Error('ACP probe aborted'))
      }
      if (controller.signal.aborted) fail()
      else controller.signal.addEventListener('abort', fail, { once: true })
    })
    abortPromise.catch(() => undefined)
    controller.signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`ACP probe timed out after ${this.probeTimeoutMs}ms`))
    }, this.probeTimeoutMs)
    timer.unref()
    const race = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, abortPromise])
    try {
      sandbox = await createProviderSandbox(this.sandboxOptions(resolution.value, hostEnv))
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error('ACP probe aborted')
      }
      const wrapped = sandbox.wrap(resolution.value.executable, resolution.value.args)
      connection = new AcpConnection({
        command: wrapped.command,
        args: wrapped.args,
        cwd: wrapped.cwd,
        env: wrapped.env as NodeJS.ProcessEnv,
        provider: this.name,
        label: this.spec.label,
      })
      if (connection.pid) active.pid = connection.pid
      connection.onServerRequest = (id, method, params) => {
        respondToServerRequest(this.name, connection as AcpConnection, id, method, params, {
          onDenied: () => undefined,
          log: () => undefined,
        })
      }
      const initResult = await race(
        connection.request('initialize', { protocolVersion: 1, clientCapabilities: {} }),
      )
      const sessionResult = await race(
        connection.request('session/new', { cwd: sandbox.workspaceDir, mcpServers: [] }),
      )
      if (this.shuttingDown || controller.signal.aborted) return
      const parsed = parseSessionResult(sessionResult)
      this.setProbeResult({
        status: availableProviderStatus(),
        capabilities: acpCapabilities(
          extractImageCapability(initResult) && (this.spec.forwardsImages?.(hostEnv) ?? true),
        ),
        models: parsed.models,
        thinking_options: parsed.thoughtOptions,
        modes: parsed.modes,
      })
    } catch (error) {
      if (this.shuttingDown) return
      const reason = timedOut
        ? `timed out after ${this.probeTimeoutMs}ms`
        : probeFailureReason(this.spec.label, error)
      const failure =
        error instanceof AcpRpcError
          ? acpFailure(this.spec.label, error.body)
          : classifyProviderFailure(this.spec.label, reason)
      if (failure.code === 'provider_auth_error') {
        this.setProbeResult({
          status: unavailableProviderStatus('not_signed_in', this.spec.notSignedInReason),
          capabilities: acpCapabilities(false),
          models: [],
          thinking_options: [],
          modes: [],
        })
      } else {
        this.setProbeResult({
          status: unavailableProviderStatus(
            'probe_failed',
            `${this.spec.label} ACP probe failed: ${redactText(reason, 400)}`,
          ),
          capabilities: acpCapabilities(false),
          models: [],
          thinking_options: [],
          modes: [],
        })
      }
    } finally {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', onAbort)
      if (connection) await connection.close()
      if (sandbox) await sandbox.cleanup()
      if (this.probeActive === active) this.probeActive = undefined
    }
  }

  private async runInSandbox(
    input: ProviderRunInput,
    resolved: ResolvedExecutable,
    sandbox: ProviderSandbox,
  ): Promise<ProviderResult> {
    const wrapped = sandbox.wrap(resolved.executable, resolved.args)
    const connection = new AcpConnection({
      command: wrapped.command,
      args: wrapped.args,
      cwd: wrapped.cwd,
      env: wrapped.env as NodeJS.ProcessEnv,
      provider: this.name,
      label: this.spec.label,
    })
    const childPid = connection.pid
    if (childPid) input.registerChild(childPid)

    let aborted = false
    let writeLimitError: DaemonError | undefined
    let sessionId: string | undefined
    let promptSent = false
    let currentMessageId: string | undefined
    let currentMessageText = ''
    let failureNoticeText: string | undefined
    const deniedActions: string[] = []
    const toolCallTitles = new Map<string, string>()
    const toolNames = sandbox.toolServer ? (input.tools ?? []).map((tool) => tool.name) : []
    const startNewTextSegment = (): void => {
      currentMessageId = undefined
      currentMessageText = ''
    }

    connection.onServerRequest = (id, method, params) => {
      respondToServerRequest(this.name, connection, id, method, params, {
        toolNames,
        toolCallTitle: (toolCallId) => toolCallTitles.get(toolCallId),
        onDenied: (title) => {
          deniedActions.push(title)
          startNewTextSegment()
        },
        log: input.log,
      })
    }
    connection.onNotification = (method, params) => {
      if (method !== 'session/update') return
      // Replayed history updates arrive while session/load runs; only this prompt's updates count.
      if (!promptSent) return
      const data = isRecord(params) ? params : {}
      const updateSessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined
      if (sessionId && updateSessionId && updateSessionId !== sessionId) return
      const update = isRecord(data.update) ? data.update : undefined
      if (!update) return
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
        const title = typeof update.title === 'string' ? update.title : undefined
        if (toolCallId && title && title.trim()) toolCallTitles.set(toolCallId, title)
        startNewTextSegment()
        return
      }
      if (update.sessionUpdate !== 'agent_message_chunk') return
      const content = isRecord(update.content) ? update.content : undefined
      if (!content || content.type !== 'text' || typeof content.text !== 'string') return
      const chunkText = content.text
      const failureNotice = this.spec.parseFailureNotice?.(chunkText)
      if (failureNotice !== undefined) {
        failureNoticeText = failureNotice
        return
      }
      const messageId = typeof update.messageId === 'string' ? update.messageId : undefined
      if (messageId !== undefined && messageId !== currentMessageId) {
        currentMessageId = messageId
        currentMessageText = ''
      }
      currentMessageText += chunkText
      if (chunkText) {
        failureNoticeText = undefined
        input.onText?.(chunkText)
      }
    }

    let rejectQuota: (error: DaemonError) => void = () => undefined
    const quotaPromise = new Promise<never>((_, reject) => {
      rejectQuota = reject
    })
    quotaPromise.catch(() => undefined)
    const stopWriteLimitMonitor = sandbox.watchWriteLimit((error) => {
      writeLimitError = error
      connection.failPending(error)
      rejectQuota(error)
      if (childPid) void terminateProcessTree(childPid, 300)
    })

    let rejectAbort: (reason: unknown) => void = () => undefined
    const onAbort = () => {
      aborted = true
      if (sessionId) connection.notify('session/cancel', { sessionId })
      const error = abortToError(input.signal.reason)
      connection.failPending(error)
      if (childPid) void terminateProcessTree(childPid, 300)
      rejectAbort(error)
    }
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject
    })
    if (input.signal.aborted) onAbort()
    else input.signal.addEventListener('abort', onAbort, { once: true })
    abortPromise.catch(() => undefined)
    const request = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      Promise.race([connection.request(method, params), abortPromise, quotaPromise])

    try {
      const initResult = await request('initialize', { protocolVersion: 1, clientCapabilities: {} })
      const supportsLoadSession = extractLoadSessionCapability(initResult)
      const mcpServers = sandbox.toolServer
        ? [
            {
              name: 'skiplec',
              command: sandbox.toolServer.command,
              args: sandbox.toolServer.args,
              env: [],
            },
          ]
        : []
      let session: ParsedSession
      if (sandbox.resumedSessionId) {
        if (!supportsLoadSession) {
          throw new DaemonError('session_not_found', `The saved ${this.spec.label} session could not be loaded`)
        }
        try {
          const loadResult = await request('session/load', {
            sessionId: sandbox.resumedSessionId,
            cwd: sandbox.workspaceDir,
            mcpServers,
          })
          session = parseSessionResult(loadResult)
          session.sessionId = sandbox.resumedSessionId
        } catch (error) {
          if (error instanceof AcpRpcError) {
            const failure = acpFailure(this.spec.label, error.body)
            if (RESUME_PRESERVED_FAILURE_CODES.has(failure.code)) {
              if (failure.code === 'provider_auth_error') this.markNotSignedIn()
              throw failure
            }
            throw new DaemonError('session_not_found', `The saved ${this.spec.label} session could not be loaded`)
          }
          throw error
        }
      } else {
        const sessionResult = await request('session/new', { cwd: sandbox.workspaceDir, mcpServers })
        session = parseSessionResult(sessionResult)
      }
      sessionId = session.sessionId
      if (!sessionId) {
        throw new DaemonError('provider_error', `${this.spec.label} ACP session/new returned no session id`)
      }
      input.log('provider_init', {
        provider: this.name,
        session_id: sessionId,
        model: session.currentModelId,
        available_models: session.availableModelIds.length,
      })

      if (input.mode) {
        const availableModes = session.modes.map((mode) => mode.id)
        if (!availableModes.includes(input.mode)) {
          throw new DaemonError(
            'invalid_request',
            `${this.spec.label} does not offer mode "${input.mode}"; available modes: ${availableModes.join(', ') || '(none)'}`,
          )
        }
        await request('session/set_mode', { sessionId, modeId: input.mode })
      }

      let actualModel = session.currentModelId
      if (input.model !== actualModel) {
        if (!session.availableModelIds.includes(input.model)) {
          const available = session.availableModelIds.join(', ') || '(none)'
          throw new DaemonError(
            'provider_error',
            `${this.spec.label} does not offer model "${input.model}"; choose another model. Available models: ${available}`,
          )
        }
        const modelOption = session.configOptions.find((option) => option.category === 'model')
        if (modelOption) {
          const updateResult = await request('session/set_config_option', {
            sessionId,
            configId: modelOption.id,
            value: input.model,
          })
          applySessionUpdate(session, updateResult)
          const readback = session.currentModelId
          if (readback !== input.model) {
            throw new DaemonError(
              'provider_error',
              `${this.spec.label} did not switch to model "${input.model}" (current model is "${readback ?? 'unknown'}"); choose another model.`,
            )
          }
          actualModel = readback
        } else {
          const updateResult = await request('session/set_model', { sessionId, modelId: input.model })
          applySessionUpdate(session, updateResult)
          const reported = reportedCurrentModel(updateResult)
          if (reported !== undefined && reported !== input.model) {
            throw new DaemonError(
              'provider_error',
              `${this.spec.label} did not switch to model "${input.model}" (current model is "${reported}"); choose another model.`,
            )
          }
          session.currentModelId = input.model
          actualModel = input.model
        }
      }

      let effortApplied = false
      if (input.effort) {
        const thoughtOption = session.configOptions.find((option) => option.category === 'thought_level')
        const match = thoughtOption?.options.find(
          (option) =>
            option.id === input.effort ||
            option.label === input.effort ||
            option.label.toLowerCase() === (input.effort as string).toLowerCase(),
        )
        if (thoughtOption && match) {
          await request('session/set_config_option', {
            sessionId,
            configId: thoughtOption.id,
            value: match.id,
          })
          effortApplied = true
        }
      }

      const promptText = buildPromptText(input, Boolean(sandbox.toolServer))
      const promptBlocks: Array<Record<string, unknown>> = []
      if (promptText) promptBlocks.push({ type: 'text', text: promptText })
      for (const image of input.images ?? []) {
        promptBlocks.push({ type: 'image', data: image.data, mimeType: image.media_type })
      }
      if (!promptBlocks.length) promptBlocks.push({ type: 'text', text: '' })

      promptSent = true
      const promptResult = await request('session/prompt', { sessionId, prompt: promptBlocks })
      if (writeLimitError) throw writeLimitError
      if (aborted || input.signal.aborted) throw abortToError(input.signal.reason)
      const resultRecord = isRecord(promptResult) ? promptResult : {}
      if (failureNoticeText !== undefined && !isRecord(resultRecord.usage)) {
        const failure = classifyProviderFailure(this.spec.label, failureNoticeText)
        if (failure.code === 'provider_auth_error') this.markNotSignedIn()
        throw failure
      }
      const stopReason = typeof resultRecord.stopReason === 'string' ? resultRecord.stopReason : ''
      return this.buildRunResult({
        input,
        session,
        actualModel,
        stopReason,
        text: currentMessageText,
        promptResult: resultRecord,
        deniedActions,
        effortApplied,
        supportsLoadSession,
      })
    } catch (error) {
      if (writeLimitError) throw writeLimitError
      if (aborted || input.signal.aborted) throw abortToError(input.signal.reason)
      if (error instanceof DaemonError) throw error
      if (error instanceof AcpRpcError) {
        const failure = acpFailure(this.spec.label, error.body)
        if (failure.code === 'provider_auth_error') this.markNotSignedIn()
        throw failure
      }
      const message = error instanceof Error ? error.message : String(error)
      const combined = `${message}${connection.stderrTail ? `\n${connection.stderrTail}` : ''}`
      if (isSandboxRuntimeFailure(combined)) {
        throw new DaemonError('provider_unavailable', redactText(`${this.spec.label} sandbox failed: ${combined}`))
      }
      const failure = classifyProviderFailure(this.spec.label, combined)
      if (failure.code === 'provider_auth_error') this.markNotSignedIn()
      throw failure
    } finally {
      stopWriteLimitMonitor()
      input.signal.removeEventListener('abort', onAbort)
      await connection.close()
      if (childPid) {
        await terminateProcessTree(childPid, 300)
        input.unregisterChild(childPid)
      }
    }
  }

  private buildRunResult(options: {
    input: ProviderRunInput
    session: ParsedSession
    actualModel: string | undefined
    stopReason: string
    text: string
    promptResult: Record<string, unknown>
    deniedActions: string[]
    effortApplied: boolean
    supportsLoadSession: boolean
  }): ProviderResult {
    const {
      input,
      session,
      actualModel,
      stopReason,
      text,
      promptResult,
      deniedActions,
      effortApplied,
      supportsLoadSession,
    } = options
    const label = this.spec.label
    if (deniedActions.length && this.spec.failOnDeniedActions && !input.session) {
      const actions = deniedActions.join('; ')
      throw new DaemonError(
        'provider_permission_denied',
        `${label} denied tool actions (${actions}). Skiplec runs agents without tools; choose another model or retry.`,
      )
    }
    if (stopReason === 'refusal') {
      throw new DaemonError('provider_error', `${label} model refused the request.`)
    }
    if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
      throw new DaemonError('provider_error', `${label} output was truncated (stop reason ${stopReason}).`)
    }
    if (stopReason !== 'end_turn') {
      throw new DaemonError('provider_error', `${label} ended with stop reason ${stopReason || 'unknown'}.`)
    }
    if (!text.trim()) {
      if (deniedActions.length) {
        const actions = deniedActions.join('; ')
        const message = input.session
          ? `${label} tried actions that Skiplec does not allow (${actions}) and wrote no answer. Retry, or choose another model.`
          : `${label} denied tool actions (${actions}) and produced no answer. Skiplec runs agents without tools; choose another model or retry.`
        throw new DaemonError('provider_permission_denied', message)
      }
      throw new DaemonError('provider_error', `${label} returned an empty reply.`)
    }
    const meta: Record<string, unknown> = {
      effort_applied: effortApplied,
      session_id: session.sessionId,
      model: actualModel ?? input.model,
      stop_reason: stopReason,
      ...(deniedActions.length ? { denied_actions: deniedActions } : {}),
    }
    const result: ProviderResult = {
      text,
      usage: acpUsage(promptResult.usage),
      provider_meta: meta,
    }
    if (input.session && supportsLoadSession) result.harness_session_id = session.sessionId
    if (input.outputSchema) {
      const structured = parseStructuredOutput(text)
      if (structured !== undefined) result.structured_output = structured
    }
    return result
  }
}
