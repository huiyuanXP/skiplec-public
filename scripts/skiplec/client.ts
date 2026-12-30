import { randomBytes } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import path from 'node:path'
import {
  createOperationClient,
  OperationError,
  type JobView,
  type OperationInput,
  type OperationName,
} from '@skiplec/client'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface CliDeps {
  fetch: FetchLike
  sleep: (ms: number) => Promise<void>
  log: (line: string) => void
  /** Aborts in-flight and future API calls (Ctrl-C); cleanup calls ignore it. */
  signal?: AbortSignal
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

export interface UploadFile {
  /** Path read from disk. */
  path: string
  /** Upload name; defaults to the file's base name. */
  name?: string
}

const EXPORT_TIMEOUT_MS = 5 * 60_000
const TRANSIENT_STATUS = new Set([502, 503, 504])
const TERMINAL_FAILURES = new Set(['failed', 'cancelled', 'timed_out'])

function describeDetail(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown }
    const detail = parsed.detail ?? parsed
    return typeof detail === 'string' ? detail : JSON.stringify(detail)
  } catch {
    return raw.slice(0, 500)
  }
}

/** fetch reports "fetch failed" and keeps the useful reason (timeout, refused, reset) in `cause`. */
function describeNetworkError(error: unknown): string {
  const failure = error as Error & { cause?: { code?: string; message?: string } }
  const cause = failure.cause?.code ?? failure.cause?.message
  return cause ? `${failure.message} (${cause})` : failure.message
}

export class SkiplecClient {
  constructor(
    readonly apiRoot: string,
    private readonly deps: CliDeps,
  ) {}

  get log(): (line: string) => void {
    return this.deps.log
  }

  sleep(ms: number): Promise<void> {
    return this.deps.sleep(ms)
  }

  get interrupted(): boolean {
    return this.deps.signal?.aborted ?? false
  }

  get signal(): AbortSignal | undefined {
    return this.deps.signal
  }

  throwIfInterrupted(): void {
    if (this.interrupted) throw new ApiError('Interrupted')
  }

  private async request(route: string, init: RequestInit, retries: number, cleanup = false): Promise<Response> {
    const url = `${this.apiRoot}${route}`
    const interrupt = cleanup ? undefined : this.deps.signal
    const signal = interrupt && init.signal ? anySignal([init.signal, interrupt]) : (interrupt ?? init.signal)
    for (let attempt = 0; ; attempt++) {
      if (interrupt?.aborted) throw new ApiError('Interrupted')
      try {
        const response = await this.deps.fetch(url, { ...init, signal })
        if (attempt >= retries || !TRANSIENT_STATUS.has(response.status)) return response
        await response.body?.cancel()
      } catch (error) {
        if (interrupt?.aborted) throw new ApiError('Interrupted')
        if (attempt >= retries) {
          throw new ApiError(
            `${init.method} ${route} could not reach ${displayUrl(this.apiRoot)}: ${describeNetworkError(error)}`,
          )
        }
      }
      await this.sleep(2000 * (attempt + 1))
    }
  }

  async raw(
    method: string,
    route: string,
    init: RequestInit = {},
    retries = 0,
    { cleanup = false }: { cleanup?: boolean } = {},
  ): Promise<Response> {
    const response = await this.request(route, { ...init, method }, retries, cleanup)
    if (response.ok) return response
    const detail = describeDetail(await response.text())
    throw new ApiError(`${method} ${route} failed with HTTP ${response.status}: ${detail}`, response.status)
  }

  async operation<N extends OperationName>(name: N, input: OperationInput<N>, retries = 0) {
    const client = createOperationClient((route, init) => this.request(route, init, retries))
    try {
      return await client.call(name, input)
    } catch (error) {
      this.throwIfInterrupted()
      if (error instanceof OperationError) {
        const details = error.details == null ? '' : ` ${JSON.stringify(error.details)}`
        error.message = `${name} failed with HTTP ${error.status}: ${error.message} [${error.code}]${details}`
      }
      throw error
    }
  }

  async getJson<T>(route: string): Promise<T> {
    return (await (await this.raw('GET', route)).json()) as T
  }

  async getBytes(route: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.raw('GET', route)).arrayBuffer())
  }

  async postJson(route: string, body: unknown): Promise<void> {
    const response = await this.raw('POST', route, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    await response.json()
  }

  async postJsonForBytes(route: string, body: unknown, timeoutMs = EXPORT_TIMEOUT_MS): Promise<Uint8Array> {
    const response = await this.raw('POST', route, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    return new Uint8Array(await response.arrayBuffer())
  }

  async postForm<T>(route: string, fields: Record<string, string>, files: Record<string, UploadFile> = {}): Promise<T> {
    const form = new FormData()
    for (const [name, value] of Object.entries(fields)) form.append(name, value)
    for (const [name, file] of Object.entries(files)) {
      form.append(name, await openAsBlob(file.path), file.name ?? path.basename(file.path))
    }
    return (await (await this.raw('POST', route, { body: form })).json()) as T
  }

  /** Cancels tasks the interrupted run still tracks; cleanup requests ignore the interrupt signal. */
  async cancelTasks(ids: readonly string[]): Promise<void> {
    const prefix = new URL(this.apiRoot, 'http://localhost').pathname.replace(/\/+$/, '') || '/api'
    for (const id of new Set(ids)) {
      const route = `/file_parser/task/${encodeURIComponent(id)}/cancel`
      try {
        await this.raw('POST', route, {}, 2, { cleanup: true })
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) continue
        this.log(
          `warning: task "${id}" was not cancelled (${(error as Error).message}); cancel it with POST ${prefix}${route}`,
        )
      }
    }
  }

  /** Waits until every task completes; any failure ends the wait with the backend message. */
  async pollTasks(
    tasks: Record<string, string>,
    intervalSec: number,
    timeoutMin: number,
  ): Promise<Record<string, JobView>> {
    const deadline = Date.now() + timeoutMin * 60_000
    const done: Record<string, JobView> = {}
    const lastShown = new Map<string, string>()
    while (Object.keys(done).length < Object.keys(tasks).length) {
      for (const [label, id] of Object.entries(tasks)) {
        if (label in done) continue
        const task = await this.operation('job.get', { job_id: id }, 5)
        const line = `${label}: ${task.progress ?? 0}% ${task.current_step || task.status || ''}`.trim()
        if (lastShown.get(label) !== line) {
          lastShown.set(label, line)
          this.log(line)
        }
        if (task.status === 'completed') done[label] = task
        else if (task.status && TERMINAL_FAILURES.has(task.status)) {
          throw new ApiError(`${label} ${task.status}: ${task.error_message || 'no error message'}`)
        }
      }
      if (Object.keys(done).length === Object.keys(tasks).length) break
      if (Date.now() > deadline) {
        const pending = Object.keys(tasks).filter((label) => !(label in done))
        throw new ApiError(`${pending.join(', ')} still running after ${timeoutMin} min`)
      }
      await this.sleep(intervalSec * 1000)
    }
    return done
  }
}

/** Aborts when any input signal aborts. */
export function anySignal(signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController()
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  }
  return controller.signal
}

const MIN_SECRET_LENGTH = 6

/** Origin and path of a URL; userinfo, query and fragment (where tokens live) are dropped. */
export function displayUrl(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.origin}${url.pathname}`
  } catch {
    return raw.split(/[?#]/)[0]
  }
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  return [...secrets]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
    .reduce((out, secret) => out.split(secret).join('***'), text)
}

export interface EndpointUpsert {
  endpoint_id: string
  display_name: string
  driver: 'openai_chat'
  base_url: string
  models_url: string
  api_key: string
  default_model: string
  model_ids: string[]
  is_active: false
}

/** Backend endpoint ids match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$; a per-run suffix keeps concurrent runs apart. */
export function newEndpointId(randomHex = () => randomBytes(4).toString('hex')): string {
  return `cli-${randomHex()}`
}

export function buildEndpointPayload(
  endpointId: string,
  baseUrl: string,
  apiKey: string,
  models: string[],
): EndpointUpsert {
  const modelIds = [...new Set(models)]
  return {
    endpoint_id: endpointId,
    display_name: 'Skiplec CLI',
    driver: 'openai_chat',
    base_url: baseUrl.replace(/\/+$/, ''),
    models_url: '',
    api_key: apiKey,
    default_model: modelIds[0],
    model_ids: modelIds,
    is_active: false,
  }
}

/** The CLI targets the local stack's administrator account. */
export async function requireAdmin(client: SkiplecClient): Promise<void> {
  const me = await client.getJson<{ role?: string }>('/auth/me')
  if (me.role !== 'admin') {
    throw new ApiError(
      `The CLI endpoint override requires an admin account; the current account has role "${me.role ?? 'unknown'}"`,
    )
  }
}

/** Creates the run's endpoint, runs `fn`, and always deletes the endpoint again (failure and Ctrl-C included). */
export async function withCliEndpoint<T>(
  client: SkiplecClient,
  endpoint: { id: string; baseUrl: string; apiKey: string; models: string[] },
  fn: () => Promise<T>,
): Promise<T> {
  try {
    await client.postJson(
      '/config/endpoints',
      buildEndpointPayload(endpoint.id, endpoint.baseUrl, endpoint.apiKey, endpoint.models),
    )
  } catch (error) {
    // A lost response may leave a stored key. A 409 identifies someone else's Trash entry.
    if (!(error instanceof ApiError && error.status === 409)) await deleteCliEndpoint(client, endpoint.id)
    throw error
  }
  try {
    client.log(`endpoint "${endpoint.id}" -> ${endpoint.baseUrl} (models: ${[...new Set(endpoint.models)].join(', ')})`)
    return await fn()
  } finally {
    await deleteCliEndpoint(client, endpoint.id)
  }
}

async function deleteCliEndpoint(client: SkiplecClient, id: string): Promise<void> {
  const routes = [`/config/endpoints/${id}`, `/html_notes/trash/endpoint/${id}`]
  for (const [index, route] of routes.entries()) {
    try {
      await client.raw('DELETE', route, {}, 2, { cleanup: true })
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return
      const remaining = routes
        .slice(index)
        .map((path) => `DELETE /api${path}`)
        .join(' then ')
      client.log(`warning: endpoint "${id}" was not deleted (${(error as Error).message}); remove it with ${remaining}`)
      return
    }
  }
  client.log(`endpoint "${id}" deleted`)
}
