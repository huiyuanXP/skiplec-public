import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { codexCredentialSource } from '../credential-sync.js'
import { redactText } from '../log.js'
import {
  CODEX_APPROVAL_POLICY,
  CODEX_APPROVALS_REVIEWER,
  CODEX_CREDENTIAL_FILE,
  CODEX_LOCKED_ARGS,
  CODEX_PERMISSION_PROFILE,
  checkSandboxAvailability,
  createProviderSandbox,
  isExecutable,
  isSandboxRuntimeFailure,
  refuseServerRequest,
  type ProviderSandbox,
} from '../policy.js'
import {
  abortToError,
  DAEMON_NAME,
  DAEMON_TITLE,
  DAEMON_VERSION,
  DaemonError,
} from '../protocol.js'
import { terminateProcessTree } from '../process-tree.js'
import {
  availableProviderStatus,
  builtinProviderDescriptor,
  describeProvider,
  NATIVE_PROVIDER_CAPABILITIES,
  unavailableProviderStatus,
  type ProviderDescriptor,
  type ProviderStatus,
} from './catalog.js'
import { classifyProviderFailure } from './errors.js'
import { makeUsage, type AgentProvider, type ProviderConfig, type ProviderResult, type ProviderRunInput } from './types.js'

export const CODEX_LABEL = 'Codex'
export const CODEX_ALLOWED_HOSTS = ['api.openai.com', 'auth.openai.com', 'chatgpt.com'] as const

const USAGE_FIELDS = [
  'inputTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
  'outputTokens',
  'totalTokens',
] as const

const RESUME_PRESERVED_FAILURES = new Set(['provider_auth_error', 'provider_quota_exhausted', 'provider_rate_limited'])

interface RpcErrorBody {
  code: number
  message: string
  data?: unknown
}

class CodexRpcError extends Error {
  constructor(readonly body: RpcErrorBody) {
    super(body.message)
    this.name = 'CodexRpcError'
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

interface CompletedTurn {
  id?: string
  status: string
  error?: { message?: string; codexErrorInfo?: unknown }
  items?: Array<Record<string, unknown>>
}

// Ported from Paseo's normalizeCodexOutputSchema (Apache-2.0, getpaseo/paseo v0.21.3,
// packages/server/src/server/agent/providers/codex-app-server-agent.ts). Codex requires every
// object schema to set additionalProperties: false and to list all properties as required.
const SCHEMA_MAP_KEYWORDS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']
const SUBSCHEMA_KEYWORDS = [
  'items',
  'prefixItems',
  'additionalItems',
  'contains',
  'additionalProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
  'propertyNames',
  'allOf',
  'anyOf',
  'oneOf',
  'not',
  'if',
  'then',
  'else',
]

function isSchemaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isObjectSchemaNode(schema: Record<string, unknown>): boolean {
  const type = schema.type
  return (
    isSchemaRecord(schema.properties) ||
    type === 'object' ||
    (Array.isArray(type) && type.includes('object'))
  )
}

function normalizeCodexOutputSubschema(schema: unknown, schemaPath: string): unknown {
  if (Array.isArray(schema)) {
    return schema.map((entry, index) => normalizeCodexOutputSchemaNode(entry, `${schemaPath}[${index}]`))
  }
  return normalizeCodexOutputSchemaNode(schema, schemaPath)
}

function normalizeCodexOutputSchemaNode(schema: unknown, schemaPath: string): unknown {
  if (!isSchemaRecord(schema)) return schema
  const normalized: Record<string, unknown> = { ...schema }
  for (const keyword of SCHEMA_MAP_KEYWORDS) {
    const schemas = schema[keyword]
    if (isSchemaRecord(schemas)) {
      normalized[keyword] = Object.fromEntries(
        Object.entries(schemas).map(([name, child]) => [
          name,
          normalizeCodexOutputSchemaNode(child, `${schemaPath}.${keyword}.${name}`),
        ]),
      )
    }
  }
  for (const keyword of SUBSCHEMA_KEYWORDS) {
    if (keyword in schema) {
      normalized[keyword] = normalizeCodexOutputSubschema(schema[keyword], `${schemaPath}.${keyword}`)
    }
  }
  if (!isObjectSchemaNode(normalized)) return normalized
  if (normalized.additionalProperties === undefined) {
    normalized.additionalProperties = false
  } else if (normalized.additionalProperties !== false) {
    throw new DaemonError(
      'invalid_request',
      `Codex structured outputs require ${schemaPath} to set additionalProperties to false for object schemas`,
    )
  }
  const properties = isSchemaRecord(normalized.properties) ? normalized.properties : null
  if (!properties) return normalized
  const propertyKeys = Object.keys(properties)
  const existingRequired = Array.isArray(normalized.required)
    ? normalized.required.filter((entry): entry is string => typeof entry === 'string')
    : []
  normalized.required = [...new Set([...existingRequired, ...propertyKeys])]
  return normalized
}

export function normalizeCodexOutputSchema(schema: unknown): Record<string, unknown> {
  if (!isSchemaRecord(schema)) {
    throw new DaemonError('invalid_request', 'Codex structured outputs require a JSON object schema')
  }
  const normalized = normalizeCodexOutputSchemaNode(schema, '$')
  if (!isSchemaRecord(normalized) || !isObjectSchemaNode(normalized)) {
    throw new DaemonError('invalid_request', 'Codex structured outputs require a root object schema')
  }
  return normalized
}

function codexErrorDetails(info: unknown): { status?: number; codes: string[] } {
  if (typeof info === 'string') return { codes: [info] }
  if (!isSchemaRecord(info)) return { codes: [] }
  const codes: string[] = []
  let status: number | undefined
  for (const [key, value] of Object.entries(info)) {
    codes.push(key)
    if (key === 'httpStatusCode' && typeof value === 'number') status = value
    else if (isSchemaRecord(value)) {
      const nested = codexErrorDetails(value)
      codes.push(...nested.codes)
      if (status === undefined && nested.status !== undefined) status = nested.status
    }
  }
  return status === undefined ? { codes } : { status, codes }
}

function codexFailure(message: string, codexErrorInfo?: unknown): DaemonError {
  return classifyProviderFailure(CODEX_LABEL, message, codexErrorDetails(codexErrorInfo))
}

function resolveCodexRuntime(codexRealPath: string): string | undefined {
  const binDir = path.dirname(codexRealPath)
  const releaseRoot = path.dirname(binDir)
  if (
    fs.existsSync(path.join(releaseRoot, 'codex-resources')) ||
    fs.existsSync(path.join(releaseRoot, 'codex-path')) ||
    fs.existsSync(path.join(binDir, 'codex-code-mode-host'))
  ) {
    return releaseRoot
  }
  return undefined
}

function codexStatus(config: ProviderConfig): ProviderStatus {
  if (!isExecutable(config.codexBin)) {
    return unavailableProviderStatus(
      'not_installed',
      `Codex executable was not found at ${config.codexBin}. Install Codex or set SKIPLEC_CODEX_BIN, then retry.`,
    )
  }
  const credentialFile = path.join(os.homedir(), '.codex', 'auth.json')
  if (!fs.existsSync(credentialFile)) {
    return unavailableProviderStatus(
      'not_signed_in',
      'Codex is not signed in on this computer. Run `codex` in a terminal, sign in, then retry.',
    )
  }
  const sandbox = checkSandboxAvailability({
    ...(config.platform ? { platform: config.platform } : {}),
    ...(config.sandboxBin ? { override: config.sandboxBin } : {}),
    ...(config.codexBin ? { bundledBin: config.codexBin } : {}),
  })
  if (!sandbox.available) return unavailableProviderStatus(sandbox.code, sandbox.reason)
  return availableProviderStatus()
}

export class CodexProvider implements AgentProvider {
  readonly name = 'codex'

  constructor(private readonly config: ProviderConfig) {}

  describe(): ProviderDescriptor {
    return describeProvider(builtinProviderDescriptor('codex'), codexStatus(this.config), NATIVE_PROVIDER_CAPABILITIES)
  }

  async run(input: ProviderRunInput): Promise<ProviderResult> {
    if (!fs.existsSync(this.config.codexBin)) {
      throw new DaemonError(
        'provider_unavailable',
        `Codex executable is missing at ${this.config.codexBin}; set SKIPLEC_CODEX_BIN`,
      )
    }
    const executable = fs.realpathSync(this.config.codexBin)
    const sandbox = await createProviderSandbox({
      provider: this.name,
      executable,
      bundledSandboxBin: this.config.codexBin,
      runtimeRoot: resolveCodexRuntime,
      executableMountName: 'codex',
      runtimePathPrepend: 'codex-path',
      allowedHosts: CODEX_ALLOWED_HOSTS,
      configEnv: ({ configDir }) => ({ CODEX_HOME: configDir }),
      sandboxBin: this.config.sandboxBin,
      credentialSource: codexCredentialSource(),
      stateDir: this.config.stateDir,
      ...(this.config.credentialLockTimeoutMs !== undefined
        ? { credentialLockTimeoutMs: this.config.credentialLockTimeoutMs }
        : {}),
      ...(this.config.runWriteLimitBytes !== undefined
        ? { maxWriteBytes: this.config.runWriteLimitBytes }
        : {}),
      ...(this.config.runProviderWriteLimitBytes !== undefined
        ? { maxProviderWriteBytes: this.config.runProviderWriteLimitBytes }
        : {}),
      ...(this.config.runWriteLimitCheckIntervalMs !== undefined
        ? { writeLimitCheckIntervalMs: this.config.runWriteLimitCheckIntervalMs }
        : {}),
      credentialName: CODEX_CREDENTIAL_FILE,
      inputFiles: {
        'prompt.txt': input.prompt,
        ...(input.systemPrompt ? { 'system_prompt.txt': input.systemPrompt } : {}),
      },
      ...(input.tools && input.tools.length > 0 && input.callTool
        ? { tools: { list: input.tools, call: input.callTool } }
        : {}),
      ...(input.session ? { session: input.session } : {}),
      ...(this.config.platform ? { platform: this.config.platform } : {}),
      log: input.log,
    })
    try {
      const result = await this.runInSandbox(input, executable, sandbox)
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

  private async runInSandbox(
    input: ProviderRunInput,
    executable: string,
    sandbox: ProviderSandbox,
  ): Promise<ProviderResult> {
    const toolServerArgs = sandbox.toolServer
      ? [
          '-c',
          `mcp_servers.skiplec.command=${JSON.stringify(sandbox.toolServer.command)}`,
          '-c',
          `mcp_servers.skiplec.args=${JSON.stringify(sandbox.toolServer.args)}`,
          '-c',
          'mcp_servers.skiplec.required=true',
          '-c',
          `mcp_servers.skiplec.default_tools_approval_mode=${JSON.stringify('approve')}`,
          '-c',
          'mcp_servers.skiplec.tool_timeout_sec=600',
        ]
      : []
    const wrapped = sandbox.wrap(executable, [
      'app-server',
      ...CODEX_LOCKED_ARGS,
      ...toolServerArgs,
      '--listen',
      'stdio://',
    ])
    const child: ChildProcessWithoutNullStreams = spawn(wrapped.command, wrapped.args, {
      cwd: wrapped.cwd,
      env: wrapped.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    if (child.pid) input.registerChild(child.pid)

    let stderrTail = ''
    let nextId = 1
    let stdoutBuffer = ''
    let closing = false
    let aborted = false
    let exitedError: DaemonError | undefined
    const pending = new Map<number, PendingRequest>()
    const completedTurns: CompletedTurn[] = []
    const turnWaiters: Array<() => void> = []
    let currentThreadId: string | undefined
    let agentMessage: string | undefined
    let streamedText = ''
    const usageByTurn = new Map<string, { sums: Record<string, number>; lastTotalTokens?: number }>()
    let lastNotificationError: { message?: string; codexErrorInfo?: unknown } | undefined
    let threadInfo: Record<string, unknown> = {}

    const failPending = (error: Error) => {
      for (const request of pending.values()) request.reject(error)
      pending.clear()
    }

    const writeMessage = (message: Record<string, unknown>): void => {
      if (closing || child.stdin.destroyed) return
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      } catch {
        // Exit handling rejects pending requests.
      }
    }

    const reply = (id: string | number, result: unknown): void => writeMessage({ id, result })
    const replyError = (id: string | number, code: number, message: string): void =>
      writeMessage({ id, error: { code, message } })
    const notify = (method: string, params: Record<string, unknown>): void => writeMessage({ method, params })

    const handleServerRequest = (id: string | number, method: string, params: unknown): void => {
      const refusal = refuseServerRequest(this.name, method, params, input.log)
      if (refusal.error) replyError(id, refusal.error.code, refusal.error.message)
      else reply(id, refusal.result)
    }

    const handleNotification = (method: string, params: unknown): void => {
      const data = isSchemaRecord(params) ? params : {}
      const messageThreadId = typeof data.threadId === 'string' ? data.threadId : undefined
      if (currentThreadId && messageThreadId && messageThreadId !== currentThreadId) return
      switch (method) {
        case 'item/completed': {
          const item = isSchemaRecord(data.item) ? data.item : undefined
          if (item?.type === 'agentMessage' && typeof item.text === 'string') agentMessage = item.text
          break
        }
        case 'item/agentMessage/delta': {
          if (typeof data.delta === 'string') {
            streamedText += data.delta
            if (data.delta) input.onText?.(data.delta)
          }
          break
        }
        case 'thread/tokenUsage/updated': {
          const usageTurnId = typeof data.turnId === 'string' && data.turnId ? data.turnId : undefined
          if (!usageTurnId) break
          const usage = isSchemaRecord(data.tokenUsage) ? data.tokenUsage : undefined
          if (!usage) break
          const total = isSchemaRecord(usage.total) ? usage.total : undefined
          const totalTokens =
            total && typeof total.totalTokens === 'number' && Number.isFinite(total.totalTokens)
              ? total.totalTokens
              : undefined
          let entry = usageByTurn.get(usageTurnId)
          if (!entry) {
            entry = { sums: {} }
            usageByTurn.set(usageTurnId, entry)
          }
          if (totalTokens !== undefined) {
            if (totalTokens === entry.lastTotalTokens) break
            entry.lastTotalTokens = totalTokens
          }
          const last = isSchemaRecord(usage.last) ? usage.last : undefined
          if (!last) break
          for (const key of USAGE_FIELDS) {
            const value = last[key]
            if (typeof value === 'number' && Number.isFinite(value)) {
              entry.sums[key] = (entry.sums[key] ?? 0) + value
            }
          }
          break
        }
        case 'error': {
          const error = isSchemaRecord(data.error) ? data.error : undefined
          if (error && typeof error.message === 'string') {
            lastNotificationError = {
              message: error.message,
              codexErrorInfo: error.codexErrorInfo,
            }
          }
          input.log('provider_notification_error', {
            provider: this.name,
            message: error?.message,
            will_retry: data.willRetry,
          })
          break
        }
        case 'turn/completed': {
          const turn = isSchemaRecord(data.turn) ? (data.turn as unknown as CompletedTurn) : undefined
          if (turn && typeof turn.status === 'string') {
            completedTurns.push(turn)
            for (const waiter of turnWaiters.splice(0)) waiter()
          }
          break
        }
        default:
          break
      }
    }

    child.stdout.on('data', (chunk: Buffer | string) => {
      stdoutBuffer += chunk.toString()
      let newline = stdoutBuffer.indexOf('\n')
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).trim()
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        newline = stdoutBuffer.indexOf('\n')
        if (!line) continue
        let message: Record<string, unknown>
        try {
          const parsed: unknown = JSON.parse(line)
          if (!isSchemaRecord(parsed)) continue
          message = parsed
        } catch {
          continue
        }
        const id = message.id as string | number | undefined
        const method = typeof message.method === 'string' ? message.method : undefined
        if (id !== undefined && method !== undefined) {
          handleServerRequest(id, method, message.params)
        } else if (id !== undefined && ('result' in message || 'error' in message)) {
          const request = pending.get(Number(id))
          if (!request) continue
          pending.delete(Number(id))
          if ('error' in message && message.error) {
            const body = isSchemaRecord(message.error) ? message.error : {}
            request.reject(
              new CodexRpcError({
                code: Number(body.code ?? -32000),
                message: typeof body.message === 'string' ? body.message : 'Codex RPC error',
                data: body.data,
              }),
            )
          } else {
            request.resolve(message.result)
          }
        } else if (method) {
          handleNotification(method, message.params)
        }
      }
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${chunk.toString()}`.slice(-4000)
    })
    child.stdin.on('error', () => {
      // Exit handling rejects pending and future requests.
    })
    child.once('error', (error) => {
      const daemonError =
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? new DaemonError('provider_unavailable', `Codex sandbox or executable could not start: ${this.config.codexBin}`)
          : new DaemonError('provider_error', redactText(`Codex app-server error: ${error.message}`))
      exitedError = daemonError
      failPending(daemonError)
    })
    child.once('exit', (code, signal) => {
      const detail =
        `Codex app-server exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'null'})` +
        `${stderrTail ? `: ${stderrTail}` : ''}`
      const daemonError = isSandboxRuntimeFailure(stderrTail)
        ? new DaemonError('provider_unavailable', redactText(`Codex sandbox failed: ${detail}`))
        : new DaemonError('provider_error', redactText(detail))
      exitedError = daemonError
      if (!closing) failPending(daemonError)
    })

    let writeLimitError: DaemonError | undefined
    let rejectQuota: (error: DaemonError) => void = () => undefined
    const quotaPromise = new Promise<never>((_, reject) => {
      rejectQuota = reject
    })
    quotaPromise.catch(() => undefined)
    const stopWriteLimitMonitor = sandbox.watchWriteLimit((error) => {
      writeLimitError = error
      exitedError = error
      failPending(error)
      rejectQuota(error)
      if (child.pid) void terminateProcessTree(child.pid, 300)
    })

    const onAbort = () => {
      aborted = true
      if (child.pid) void terminateProcessTree(child.pid, 300)
      failPending(abortToError(input.signal.reason))
    }
    const abortPromise = new Promise<never>((_, reject) => {
      if (input.signal.aborted) {
        onAbort()
        reject(abortToError(input.signal.reason))
        return
      }
      input.signal.addEventListener(
        'abort',
        () => {
          onAbort()
          reject(abortToError(input.signal.reason))
        },
        { once: true },
      )
    })
    abortPromise.catch(() => undefined)

    const request = (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (exitedError) return Promise.reject(exitedError)
      if (child.stdin.destroyed || child.stdin.writableEnded) {
        return Promise.reject(
          new DaemonError('provider_error', 'Codex app-server stdin is closed before the request could be sent'),
        )
      }
      return Promise.race([
        new Promise<unknown>((resolve, reject) => {
          const id = nextId++
          pending.set(id, { resolve, reject })
          writeMessage({ id, method, params })
        }),
        abortPromise,
        quotaPromise,
      ])
    }

    const waitForTurn = (turnId: string | undefined): Promise<CompletedTurn> => {
      const find = (): CompletedTurn | undefined =>
        completedTurns.find((turn) => (turnId ? turn.id === turnId : true))
      const ready = find()
      if (ready) return Promise.resolve(ready)
      return new Promise<CompletedTurn>((resolve) => {
        const check = () => {
          const found = find()
          if (found) resolve(found)
          else turnWaiters.push(check)
        }
        turnWaiters.push(check)
      })
    }

    try {
      await request('initialize', {
        clientInfo: { name: DAEMON_NAME, title: DAEMON_TITLE, version: DAEMON_VERSION },
        capabilities: { experimentalApi: true },
      })
      notify('initialized', {})

      const outputSchema = input.outputSchema ? normalizeCodexOutputSchema(input.outputSchema) : undefined
      const threadParams = {
        model: input.model,
        cwd: sandbox.workspaceDir,
        approvalPolicy: CODEX_APPROVAL_POLICY,
        approvalsReviewer: CODEX_APPROVALS_REVIEWER,
        permissions: CODEX_PERMISSION_PROFILE,
        ...(input.systemPrompt ? { developerInstructions: input.systemPrompt } : {}),
      }
      let threadResponse: unknown
      if (sandbox.resumedSessionId) {
        try {
          threadResponse = await request('thread/resume', {
            threadId: sandbox.resumedSessionId,
            ...threadParams,
            excludeTurns: true,
          })
        } catch (error) {
          if (error instanceof CodexRpcError) {
            const failure = codexFailure(error.body.message, error.body.data)
            if (RESUME_PRESERVED_FAILURES.has(failure.code)) throw failure
            throw new DaemonError('session_not_found', 'The saved Codex session could not be loaded')
          }
          throw error
        }
      } else {
        threadResponse = await request('thread/start', {
          ...threadParams,
          ephemeral: !input.session,
        })
      }
      const thread = isSchemaRecord(threadResponse) && isSchemaRecord(threadResponse.thread)
        ? threadResponse.thread
        : undefined
      const threadId = thread && typeof thread.id === 'string' ? thread.id : undefined
      if (!threadId) throw new DaemonError('provider_error', 'Codex app-server did not return a thread id')
      currentThreadId = threadId
      threadInfo = {
        approval_policy: isSchemaRecord(threadResponse) ? threadResponse.approvalPolicy : undefined,
        approvals_reviewer: isSchemaRecord(threadResponse) ? threadResponse.approvalsReviewer : undefined,
        permissions: isSchemaRecord(threadResponse) ? threadResponse.activePermissionProfile : undefined,
        instruction_sources: isSchemaRecord(threadResponse) ? threadResponse.instructionSources : undefined,
      }
      input.log('provider_init', {
        provider: this.name,
        thread_id: threadId,
        approval_policy: threadInfo.approval_policy,
        approvals_reviewer: threadInfo.approvals_reviewer,
        permissions: CODEX_PERMISSION_PROFILE,
        instruction_sources: threadInfo.instruction_sources,
      })

      const turnResponse = await request('turn/start', {
        threadId,
        input: [
          { type: 'text', text: input.prompt },
          ...(input.images ?? []).map((image) => ({
            type: 'image',
            url: `data:${image.media_type};base64,${image.data}`,
          })),
        ],
        model: input.model,
        ...(input.effort ? { effort: input.effort } : {}),
        ...(outputSchema ? { outputSchema } : {}),
      })
      const turnRecord =
        isSchemaRecord(turnResponse) && isSchemaRecord(turnResponse.turn) ? turnResponse.turn : undefined
      const turnId = turnRecord && typeof turnRecord.id === 'string' ? turnRecord.id : undefined

      const turn = await Promise.race([waitForTurn(turnId), abortPromise, quotaPromise])
      if (writeLimitError) throw writeLimitError
      if (aborted || input.signal.aborted) throw abortToError(input.signal.reason)

      if (turn.status === 'failed') {
        const message = turn.error?.message ?? lastNotificationError?.message ?? 'Codex turn failed'
        throw codexFailure(message, turn.error?.codexErrorInfo ?? lastNotificationError?.codexErrorInfo)
      }
      if (turn.status === 'interrupted') {
        throw new DaemonError('provider_error', 'Codex turn was interrupted')
      }
      if (turn.status !== 'completed') {
        throw new DaemonError('provider_error', `Codex turn ended with status ${turn.status}`)
      }

      let text = agentMessage
      if (text === undefined && Array.isArray(turn.items)) {
        for (const item of turn.items) {
          if (item.type === 'agentMessage' && typeof item.text === 'string') text = item.text
        }
      }
      if (text === undefined) text = streamedText
      if (!text) throw new DaemonError('provider_error', 'Codex returned an empty final message')

      let structured: unknown
      if (outputSchema) {
        try {
          structured = JSON.parse(text)
        } catch {
          structured = undefined
        }
      }

      const activeTurnId = turnId ?? turn.id
      const usageSums = activeTurnId ? usageByTurn.get(activeTurnId)?.sums : undefined
      const reportedUsage = (key: string): number | undefined =>
        usageSums && Object.prototype.hasOwnProperty.call(usageSums, key) ? usageSums[key] : undefined
      const totalInput = reportedUsage('inputTokens')
      const cacheRead = reportedUsage('cachedInputTokens')
      const cacheWrite = reportedUsage('cacheWriteInputTokens')
      let inputTokens: number | undefined
      if (totalInput !== undefined) {
        let remaining = totalInput
        if (cacheRead !== undefined) remaining -= cacheRead
        if (cacheWrite !== undefined) remaining -= cacheWrite
        inputTokens = Math.max(0, remaining)
      }

      const result: ProviderResult = {
        text,
        usage: makeUsage({
          input_tokens: inputTokens,
          output_tokens: reportedUsage('outputTokens'),
          cache_read_tokens: cacheRead,
          cache_write_tokens: cacheWrite,
          total_tokens: reportedUsage('totalTokens'),
        }),
        provider_meta: {
          ...threadInfo,
          thread_id: threadId,
          turn_id: activeTurnId,
          model: isSchemaRecord(threadResponse) ? threadResponse.model : undefined,
        },
      }
      if (input.session) result.harness_session_id = threadId
      if (structured !== undefined) result.structured_output = structured
      return result
    } catch (error) {
      if (writeLimitError) throw writeLimitError
      if (aborted || input.signal.aborted) throw abortToError(input.signal.reason)
      if (error instanceof DaemonError) throw error
      if (error instanceof CodexRpcError) throw codexFailure(error.body.message, error.body.data)
      const message = error instanceof Error ? error.message : String(error)
      throw codexFailure(`${message}${stderrTail ? `\n${stderrTail}` : ''}`)
    } finally {
      stopWriteLimitMonitor()
      input.signal.removeEventListener('abort', onAbort)
      closing = true
      try {
        child.stdin.end()
      } catch {
        // Already closed.
      }
      if (child.pid) {
        await terminateProcessTree(child.pid, 600)
        input.unregisterChild(child.pid)
      }
    }
  }
}
