import crypto from 'node:crypto'

import type { DaemonConfig } from './config.js'
import type { Logger } from './log.js'
import { redactText } from './log.js'
import {
  abortToError,
  DaemonError,
  type ClientIdentity,
  type ProviderName,
  type RunRequest,
  type RunResponse,
  type RunStatus,
  type RunStatusResponse,
  type ToolResult,
} from './protocol.js'
import type { ChildRegistry } from './process-tree.js'
import { reapRecordedChildren, terminateProcessTree } from './process-tree.js'
import type { AgentProvider } from './providers/types.js'

const RUN_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/
const RECENT_LIMIT = 100
// Keep finished results briefly in memory so callers can fetch them by run_id after a dropped connection.
export const RESULT_TTL_MS = 60 * 60_000

interface PendingToolCall {
  resolve(result: ToolResult): void
  reject(error: Error): void
}

interface ActiveRun {
  entry: RunStatusResponse
  controller: AbortController
  promise: Promise<RunResponse>
  startedMs: number
  children: Set<number>
  pendingTools: Map<string, PendingToolCall>
}

export interface RunManagerOptions {
  config: DaemonConfig
  providers: Map<ProviderName, AgentProvider>
  registry: ChildRegistry
  log: Logger
  now?: () => number
  resultTtlMs?: number
}

export interface StartRunOptions {
  client?: ClientIdentity
  onActive?: (runId: string) => void
  onText?: (delta: string) => void
  onToolCall?: (call: { call_id: string; name: string; arguments: Record<string, unknown> }) => void
}

function statusForError(error: DaemonError): RunStatus {
  if (error.code === 'timeout') return 'timed_out'
  if (error.code === 'cancelled') return 'cancelled'
  return 'failed'
}

export class RunManager {
  private readonly active = new Map<string, ActiveRun>()
  private readonly recent = new Map<string, RunStatusResponse>()
  private readonly now: () => number
  private readonly resultTtlMs: number

  constructor(private readonly options: RunManagerOptions) {
    this.now = options.now ?? (() => Date.now())
    this.resultTtlMs = options.resultTtlMs ?? RESULT_TTL_MS
  }

  get activeCount(): number {
    return this.active.size
  }

  start(req: RunRequest, startOptions: StartRunOptions = {}): Promise<RunResponse> {
    const provider = this.options.providers.get(req.provider)
    if (!provider) {
      const available = [...this.options.providers.keys()].join(', ') || '(none)'
      return Promise.reject(
        new DaemonError(
          'invalid_request',
          `Unknown provider "${req.provider}"; available providers: ${available}`,
          { details: { available_providers: [...this.options.providers.keys()] } },
        ),
      )
    }
    const descriptor = provider.describe()
    if (req.images?.length && !descriptor.capabilities.images) {
      return Promise.reject(
        new DaemonError(
          'capability_unsupported',
          `Provider ${descriptor.label} (${descriptor.id}) does not accept images. Choose a model that accepts images.`,
        ),
      )
    }
    const runId = (req.run_id?.trim() || crypto.randomUUID()).trim()
    if (!RUN_ID_RE.test(runId)) {
      return Promise.reject(new DaemonError('invalid_request', 'run_id must match [A-Za-z0-9_.:-]{1,128}'))
    }
    if (this.active.has(runId)) {
      return Promise.reject(new DaemonError('duplicate_run', `Run ${runId} is already active`))
    }
    if (this.active.size >= this.options.config.maxConcurrency) {
      return Promise.reject(
        new DaemonError(
          'concurrency_limit',
          `Skiplec daemon is at its concurrency limit (${this.options.config.maxConcurrency} active runs); retry later`,
          { retryable: true },
        ),
      )
    }

    const timeoutSec =
      req.timeout_sec !== undefined && Number.isFinite(req.timeout_sec) && req.timeout_sec > 0
        ? Math.min(3600, req.timeout_sec)
        : this.options.config.defaultTimeoutSec
    const controller = new AbortController()
    const startedMs = this.now()
    const entry: RunStatusResponse = {
      run_id: runId,
      provider: req.provider,
      model: req.model,
      status: 'running',
      started_at: new Date(startedMs).toISOString(),
    }
    const log = this.options.log
    log('run_started', {
      run_id: runId,
      provider: req.provider,
      model: req.model,
      timeout_sec: timeoutSec,
      image_count: req.images?.length ?? 0,
      client: startOptions.client?.name,
      client_version: startOptions.client?.version,
    })

    let timer: NodeJS.Timeout | undefined = undefined
    const runChildren = new Set<number>()
    const pendingTools = new Map<string, PendingToolCall>()
    const rejectPendingTools = (error: Error): void => {
      for (const pending of pendingTools.values()) pending.reject(error)
      pendingTools.clear()
    }
    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(abortToError(controller.signal.reason))
        return
      }
      controller.signal.addEventListener(
        'abort',
        () => {
          rejectPendingTools(abortToError(controller.signal.reason))
          reject(abortToError(controller.signal.reason))
        },
        { once: true },
      )
    })
    abortPromise.catch(() => undefined)
    const toolNames = new Set((req.tools ?? []).map((tool) => tool.name))
    const callTool =
      req.tools?.length && startOptions.onToolCall
        ? async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
            if (!toolNames.has(name)) {
              return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], is_error: true }
            }
            if (controller.signal.aborted) throw abortToError(controller.signal.reason)
            const callId = crypto.randomUUID()
            const resultPromise = new Promise<ToolResult>((resolve, reject) => {
              pendingTools.set(callId, { resolve, reject })
            })
            // The provider owns the promise; mark rejections handled once the provider stops caring.
            resultPromise.catch(() => undefined)
            try {
              startOptions.onToolCall?.({ call_id: callId, name, arguments: args })
            } catch (error) {
              pendingTools.delete(callId)
              throw error
            }
            return resultPromise
          }
        : undefined
    const cleanupChildren = async (): Promise<void> => {
      const pids = [...runChildren]
      await Promise.all(
        pids.map(async (pid) => {
          await terminateProcessTree(pid, 300)
          runChildren.delete(pid)
          this.options.registry.remove(pid)
        }),
      )
    }
    const runPromise = Promise.resolve().then(async (): Promise<RunResponse> => {
      try {
        const providerPromise = provider.run({
          runId,
          model: req.model,
          prompt: req.prompt,
          systemPrompt: req.system_prompt,
          outputSchema: req.output_schema,
          effort: req.effort,
          maxTurns: req.max_turns ?? 1,
          ...(req.images?.length ? { images: req.images } : {}),
          ...(startOptions.onText ? { onText: startOptions.onText } : {}),
          ...(req.mode ? { mode: req.mode } : {}),
          ...(req.tools ? { tools: req.tools } : {}),
          ...(callTool ? { callTool } : {}),
          ...(req.session ? { session: req.session } : {}),
          signal: controller.signal,
          registerChild: (pid) => {
            runChildren.add(pid)
            this.options.registry.add(pid)
          },
          unregisterChild: (pid) => {
            runChildren.delete(pid)
            this.options.registry.remove(pid)
          },
          log: (event, fields) => log(event, { run_id: runId, ...fields }),
        })
        providerPromise.catch(() => undefined)
        const result = await Promise.race([providerPromise, abortPromise])
        if (controller.signal.aborted) throw abortToError(controller.signal.reason)
        const durationMs = Math.round(this.now() - startedMs)
        const response: RunResponse = {
          run_id: runId,
          provider: req.provider,
          model: req.model,
          text: result.text,
          usage: result.usage,
          duration_ms: durationMs,
          ...(result.structured_output !== undefined ? { structured_output: result.structured_output } : {}),
          ...(startOptions.client ? { client_identity: startOptions.client } : {}),
          ...(result.provider_meta ? { provider_meta: result.provider_meta } : {}),
          ...(result.harness_session_id && req.session
            ? { session: { id: req.session.id, harness_session_id: result.harness_session_id } }
            : {}),
        }
        entry.status = 'completed'
        entry.finished_at = new Date(this.now()).toISOString()
        entry.result = response
        this.remember(entry)
        log('run_completed', {
          run_id: runId,
          provider: req.provider,
          model: req.model,
          duration_ms: durationMs,
          input_tokens: result.usage.input_tokens,
          output_tokens: result.usage.output_tokens,
          total_tokens: result.usage.total_tokens,
        })
        return response
      } catch (error) {
        let daemonError: DaemonError
        if (error instanceof DaemonError) {
          daemonError = error
        } else if (controller.signal.aborted) {
          daemonError = abortToError(controller.signal.reason)
        } else {
          daemonError = new DaemonError(
            'provider_error',
            redactText(error instanceof Error ? error.message : String(error)),
          )
        }
        if (controller.signal.aborted) {
          const abortError = abortToError(controller.signal.reason)
          if (
            ![
              'provider_rate_limited',
              'provider_auth_error',
              'provider_quota_exhausted',
              'provider_permission_denied',
              'provider_unavailable',
              'capability_unsupported',
              'invalid_request',
            ].includes(daemonError.code)
          ) {
            daemonError = abortError
          }
        }
        entry.status = statusForError(daemonError)
        entry.finished_at = new Date(this.now()).toISOString()
        entry.error = { code: daemonError.code, message: daemonError.message }
        this.remember(entry)
        log('run_failed', {
          run_id: runId,
          provider: req.provider,
          model: req.model,
          status: entry.status,
          code: daemonError.code,
          message: daemonError.message,
        })
        throw daemonError
      } finally {
        if (timer) clearTimeout(timer)
        rejectPendingTools(new DaemonError('cancelled', 'Run ended before the tool result arrived'))
        if (runChildren.size) await cleanupChildren()
        this.active.delete(runId)
      }
    })

    const activeRun: ActiveRun = {
      entry,
      controller,
      promise: runPromise,
      startedMs,
      children: runChildren,
      pendingTools,
    }
    this.active.set(runId, activeRun)
    timer = setTimeout(() => {
      if (!controller.signal.aborted) controller.abort('timeout')
    }, Math.max(100, timeoutSec * 1000))
    startOptions.onActive?.(runId)

    // Mark rejections as handled for callers that only await cancel(); the HTTP route still receives the error.
    runPromise.catch(() => undefined)
    return runPromise
  }

  resolveTool(runId: string, callId: string, result: ToolResult): boolean {
    const pending = this.active.get(runId)?.pendingTools.get(callId)
    if (!pending) return false
    this.active.get(runId)?.pendingTools.delete(callId)
    pending.resolve(result)
    return true
  }

  getStatus(runId: string): RunStatusResponse | undefined {
    const active = this.active.get(runId)
    if (active) return { ...active.entry }
    const recent = this.recent.get(runId)
    return recent ? { ...recent } : undefined
  }

  async cancel(runId: string, reason: 'cancelled' | 'client_disconnected' | 'shutdown' = 'cancelled'): Promise<RunStatus | undefined> {
    const active = this.active.get(runId)
    if (!active) {
      const recent = this.recent.get(runId)
      return recent?.status
    }
    if (!active.controller.signal.aborted) active.controller.abort(reason)
    const settled = await Promise.race([
      active.promise.then(
        () => 'completed' as const,
        () => 'settled' as const,
      ),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ])
    if (settled === 'timeout') {
      await Promise.all(
        [...active.children].map(async (pid) => {
          await terminateProcessTree(pid, 300)
          active.children.delete(pid)
          this.options.registry.remove(pid)
        }),
      )
      if (active.entry.status === 'running') {
        active.entry.status = 'cancelled'
        active.entry.finished_at = new Date(this.now()).toISOString()
        active.entry.error = { code: 'cancelled', message: 'Run was cancelled' }
        this.remember(active.entry)
      }
    }
    const entry = this.recent.get(runId) ?? active.entry
    return entry.status
  }

  async shutdown(): Promise<void> {
    const activeIds = [...this.active.keys()]
    await Promise.allSettled(activeIds.map((runId) => this.cancel(runId, 'shutdown')))
    await reapRecordedChildren(this.options.config.childrenFile, 400)
    this.options.registry.clear()
  }

  private remember(entry: RunStatusResponse): void {
    const copy: RunStatusResponse = {
      ...entry,
      ...(entry.error ? { error: { ...entry.error } } : {}),
    }
    this.recent.set(copy.run_id, copy)
    if (copy.result) setTimeout(() => delete copy.result, this.resultTtlMs).unref()
    while (this.recent.size > RECENT_LIMIT) {
      const oldest = this.recent.values().next().value
      if (oldest === undefined) break
      this.recent.delete(oldest.run_id)
      // The expiry timer still holds the entry, so free the result with it.
      delete oldest.result
    }
  }
}
