import i18n from 'i18next'
import { accountSession } from '../../lib/accountSession'

// Use environment variable for API URL, fallback to relative path for nginx proxy
export const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || '/api'

/** Resolve a server-issued `/api/...` link against the configured API base URL. */
export function resolveApiUrl(path: string, base: string = API_BASE_URL): string {
  if (/^https?:\/\//i.test(path)) return path
  const normalizedBase = base.replace(/\/+$/, '')
  if (!path.startsWith('/api/')) {
    return `${normalizedBase}/${path.replace(/^\/+/, '')}`
  }
  const apiRoot = normalizedBase.endsWith('/api') ? normalizedBase.slice(0, -4) : normalizedBase
  return `${apiRoot}${path}`
}
const AUTH_TOKEN_KEY = 'auth_token'
const TRANSIENT_GET_RETRY_DELAY_MS = 250
const DATABASE_RESUMING_RETRY_DEFAULT_MS = 2_000
const DATABASE_RESUMING_MAX_WAIT_MS = 45_000
export const DATABASE_RESUMING_DETAIL = 'Database is resuming'

/**
 * Retrieve the authentication token from localStorage.
 * Returns null if not found or if localStorage is unavailable.
 */
export function getAuthToken(): string | null {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY)
  } catch {
    return null
  }
}

/**
 * Store or clear the authentication token in localStorage.
 * @param token - Token to store, or null to clear
 */
export function setAuthToken(token: string | null): void {
  try {
    if (token === null) {
      localStorage.removeItem(AUTH_TOKEN_KEY)
    } else {
      localStorage.setItem(AUTH_TOKEN_KEY, token)
    }
  } catch {
    // localStorage may not be available in some contexts
  }
}

const MODEL_REJECTION_MESSAGES = {
  endpoint_missing: 'Endpoint {{endpoint}} was deleted. Please choose another model.',
  endpoint_disabled: 'Endpoint {{endpoint}} is disabled. Please choose another model.',
  model_unavailable: '{{model}} was removed from the selected models of Endpoint {{endpoint}}. Please choose another model.',
} as const

type ModelRejection = Readonly<{
  code: keyof typeof MODEL_REJECTION_MESSAGES
  endpointId: string
  model: string | null
}>

function readModelRejection(detail: unknown): ModelRejection | undefined {
  if (!detail || typeof detail !== 'object') return
  const { code, endpoint_id: endpointId, model } = detail as Record<string, unknown>
  if (
    (code === 'endpoint_missing' || code === 'endpoint_disabled' || code === 'model_unavailable') &&
    typeof endpointId === 'string' &&
    (typeof model === 'string' || (model === null && code !== 'model_unavailable'))
  ) {
    return { code, endpointId, model }
  }
}

/**
 * Custom error class for API-related errors with additional context.
 */
export class ApiError extends Error {
  readonly providerUnavailable: boolean
  readonly modelRejection?: ModelRejection
  readonly statusCode: number
  readonly statusText: string
  /** Structured `detail` from the JSON error body, when the server sent one. */
  readonly detail?: unknown
  /** Error code from the JSON error body, when the server sent one. */
  readonly code?: string
  /** Response headers of the failed request (e.g. `X-Server-Version` on a 409). */
  readonly headers?: Headers

  constructor(
    message: string,
    statusCode: number,
    statusText: string,
    detail?: unknown,
    headers?: Headers,
    code?: string,
  ) {
    const modelRejection = readModelRejection(detail)
    const unknownEndpoint = statusCode === 404 && /^(?:Proxy error: 404 )?Unknown endpoint:/.test(message)
    if (modelRejection) {
      const { code, endpointId: endpoint, model } = modelRejection
      const key = MODEL_REJECTION_MESSAGES[code]
      message =
        i18n.t(key, { model, endpoint, nest: false }) ||
        key.replace(/\{\{(model|endpoint)\}\}/g, (_, name) => (name === 'model' ? model ?? '' : endpoint))
    } else if (unknownEndpoint) {
      const recovery = 'This model endpoint is unavailable. Refresh the page and select another endpoint.'
      message = i18n.t(recovery) || recovery
    }
    super(message)
    this.modelRejection = modelRejection
    this.providerUnavailable = !!modelRejection || unknownEndpoint
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.statusText = statusText
    this.detail = detail
    this.code = code
    this.headers = headers
  }
}

/** `true` only for the 503 answer that says Aurora is resuming; any request can be resent then. */
export function isDatabaseResuming(error: unknown): error is ApiError {
  return error instanceof ApiError && error.statusCode === 503 && error.detail === DATABASE_RESUMING_DETAIL
}

function retryAfterMs(error: ApiError): number {
  const header = error.headers?.get('Retry-After')
  const seconds = header === null || header === undefined ? Number.NaN : Number(header)
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : DATABASE_RESUMING_RETRY_DEFAULT_MS
}

function waitForRetry(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      globalThis.clearTimeout(timer)
      reject(abortError())
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Run `attempt` until it stops failing with a database-resuming 503, waiting `Retry-After`
 * between attempts. Gives up after about 45 seconds and preserves the last error's metadata.
 * `signal` ends the wait; an attempt already sent runs to its answer. `onWaiting` reports when a
 * wait starts and ends: during it the server has written nothing.
 */
export async function retryWhileDatabaseResumes<T>(
  attempt: () => Promise<T>,
  signal?: AbortSignal | null,
  onWaiting?: (waiting: boolean) => void,
): Promise<T> {
  const startedAt = Date.now()
  for (;;) {
    if (signal?.aborted) throw abortError()
    try {
      return await attempt()
    } catch (error) {
      if (!isDatabaseResuming(error)) throw error
      if (signal?.aborted) throw abortError()
      const delayMs = retryAfterMs(error)
      if (Date.now() - startedAt + delayMs > DATABASE_RESUMING_MAX_WAIT_MS) {
        const fallback = 'The server is still starting up. Please try again in a moment.'
        throw new ApiError(
          i18n.t(fallback) || fallback,
          error.statusCode,
          error.statusText,
          error.detail,
          error.headers,
        )
      }
      onWaiting?.(true)
      try {
        await waitForRetry(delayMs, signal)
      } finally {
        onWaiting?.(false)
      }
    }
  }
}

/** `Authorization` header for the stored token; empty when signed out. */
export function getAuthHeaders(): Record<string, string> {
  const token = getAuthToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/** A retry can shorten the submitted text without displaying or persisting the input itself. */
export function validationLengthMessage(issues: unknown[]): string | undefined {
  for (const issue of issues) {
    if (!issue || typeof issue !== 'object') continue
    const { type, ctx } = issue as { type?: unknown; ctx?: { max_length?: unknown } | null }
    if (type === 'string_too_long' && typeof ctx?.max_length === 'number') {
      return `Text is longer than ${ctx.max_length} characters`
    }
  }
}

function validationDetailMessage(issues: unknown[]): string {
  const lengthMessage = validationLengthMessage(issues)
  if (lengthMessage) return lengthMessage
  const messages = issues
    .map((issue) => {
      if (!issue || typeof issue !== 'object') return ''
      const msg = (issue as { msg?: unknown }).msg
      return typeof msg === 'string' ? msg.replace(/^Value error, /, '').trim() : ''
    })
    .filter(Boolean)
  return messages.join('; ') || 'The request has invalid content'
}

/** Turn a non-ok response into an ApiError carrying the status and the best message the body offers. */
export async function toApiError(response: Response): Promise<ApiError> {
  const fallback = `API request failed: ${response.statusText || response.status}`
  let text = ''
  try {
    text = await response.text()
  } catch {
    // unreadable body: the status line is the message
  }
  type ErrorBody = { code?: unknown; detail?: unknown; details?: unknown; message?: unknown; error?: unknown }
  let body: ErrorBody | null = null
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object') body = parsed as ErrorBody
  } catch {
    // Non-JSON body (e.g. a proxy's HTML error page)
  }
  if (body) {
    const detail = body.detail
    const nestedError =
      body.error && typeof body.error === 'object'
        ? (body.error as { code?: unknown; message?: unknown })
        : null
    const code =
      (typeof body.code === 'string' && body.code) ||
      (typeof nestedError?.code === 'string' && nestedError.code) ||
      undefined
    let message = fallback
    if (Array.isArray(body.details)) {
      // Operation validation failures carry the field issues in details; keep input values out of the message.
      message = validationDetailMessage(body.details)
    } else if (typeof detail === 'string' && detail) {
      message = detail
    } else if (Array.isArray(detail)) {
      // FastAPI also sends the submitted input in each issue. Keep it out of the display message.
      message = validationDetailMessage(detail)
    } else if (detail && typeof detail === 'object') {
      const nested = (detail as { message?: unknown }).message
      message = typeof nested === 'string' && nested ? nested : JSON.stringify(detail)
    } else if (typeof nestedError?.message === 'string' && nestedError.message) {
      message = nestedError.message
    } else if (typeof body.message === 'string' && body.message) {
      message = body.message
    } else if (typeof body.error === 'string' && body.error) {
      message = body.error
    }
    return new ApiError(message, response.status, response.statusText, detail, response.headers, code)
  }
  let message = fallback
  if (response.status === 502 || response.status === 503) {
    message = 'Server temporarily unavailable. Please try again.'
  } else if (text.trimStart().startsWith('<')) {
    message = `Backend unreachable (${response.status} ${response.statusText})`
  } else if (text) {
    message = text
  }
  return new ApiError(message, response.status, response.statusText, undefined, response.headers)
}

export interface DatabaseWaitOptions {
  /** Ends only the wait between attempts, so the caller still learns the outcome of a sent request. */
  waitSignal?: AbortSignal
  onWaiting?: (waiting: boolean) => void
}

function bindToCurrentAccount<T>(send: (token: string | null) => Promise<T>): () => Promise<T> {
  const token = getAuthToken()
  const account = accountSession.getSnapshot()
  return async () => {
    // Other tabs can replace the stored token. Only a session change in this tab ends the wait.
    if (account !== null && accountSession.getSnapshot() !== account) throw abortError()
    return send(token)
  }
}

/**
 * The one authenticated request primitive: adds the bearer token, sends cookies, and rejects
 * non-2xx responses with an ApiError whose `statusCode` identifies the failure (401, 402, 404 ...).
 * `init.signal` aborts the request; `init.keepalive` lets it outlive the page. `init` may be a
 * factory so each retry builds fresh request options, e.g. with a short-lived token.
 */
export async function authFetch(
  input: string | URL,
  init: RequestInit | (() => Promise<RequestInit>) = {},
  { signal, waitSignal, onWaiting }: DatabaseWaitOptions & { signal?: AbortSignal } = {},
): Promise<Response> {
  let requestSignal = signal ?? (typeof init === 'function' ? undefined : init.signal)
  let retriedGet = false
  const send = bindToCurrentAccount(async (token): Promise<Response> => {
    if (requestSignal?.aborted) throw abortError()
    const options = typeof init === 'function' ? await init() : init
    requestSignal = signal ?? options.signal
    if (requestSignal?.aborted) throw abortError()
    const headers = new Headers(options.headers)
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`)
    }
    const response = await fetch(input, {
      ...options,
      credentials: options.credentials ?? 'include',
      headers,
      signal: requestSignal,
    })
    if (response.ok) return response
    const error = await toApiError(response)
    const transient = response.status === 429 || (response.status >= 500 && response.status < 600)
    if (retriedGet || (options.method ?? 'GET').toUpperCase() !== 'GET' || !transient || isDatabaseResuming(error)) {
      throw error
    }
    retriedGet = true
    await waitForRetry(TRANSIENT_GET_RETRY_DELAY_MS, requestSignal ?? waitSignal)
    return send()
  })
  return retryWhileDatabaseResumes(send, waitSignal ?? requestSignal, onWaiting)
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError')
}

/**
 * Read a `text/event-stream` response, calling `onEvent` with each parsed `data:` JSON payload.
 * Resolves when the stream ends; rejects with an AbortError once `signal` aborts, with the error
 * `onEvent` throws, or with an Error for a malformed payload.
 */
export async function readSse<T>(response: Response, onEvent: (event: T) => void, signal?: AbortSignal): Promise<void> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('No response body available for streaming')
  const decoder = new TextDecoder()
  const cancel = () => void reader.cancel().catch(() => undefined)
  if (signal?.aborted) {
    cancel()
    throw abortError()
  }
  signal?.addEventListener('abort', cancel, { once: true })

  const dispatch = (block: string) => {
    if (!block.startsWith('data: ')) return
    let event: T
    try {
      event = JSON.parse(block.slice(6)) as T
    } catch (error) {
      throw new Error(`Failed to parse streaming data: ${error}`)
    }
    onEvent(event)
  }

  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (signal?.aborted) throw abortError()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const blocks = buffer.split('\n\n')
      buffer = blocks.pop() || ''
      for (const block of blocks) dispatch(block)
    }
    buffer += decoder.decode()
    if (buffer) dispatch(buffer)
  } finally {
    signal?.removeEventListener('abort', cancel)
    cancel()
  }
}

/** Parse a JSON success response, guarding against non-JSON bodies such as proxy error pages. */
export async function parseJsonResponse<T>(response: Response): Promise<T> {
  const contentType = response.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    const text = await response.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new ApiError(
        'Server returned an unexpected response. Please try again.',
        response.status,
        response.statusText,
      )
    }
  }

  return response.json()
}

/**
 * Base API client with HTTP primitives.
 * Domain-specific methods are added via mixins in the domain modules.
 */
export class ApiClient {
  async request<T>(endpoint: string, options: RequestInit = {}, wait: DatabaseWaitOptions = {}): Promise<T> {
    const url = `${API_BASE_URL}${endpoint}`

    const headers = new Headers(options.headers)
    const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData
    if (!isFormData && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }

    const response = await authFetch(url, { ...options, headers }, wait)
    return parseJsonResponse<T>(response)
  }

  get<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    return this.request<T>(endpoint, options)
  }

  post<T>(endpoint: string, body?: unknown, options: RequestInit = {}): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'POST',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  }

  postForm<T>(endpoint: string, formData: FormData, wait?: DatabaseWaitOptions): Promise<T> {
    return this.request<T>(endpoint, { method: 'POST', body: formData, headers: {} }, wait)
  }

  put<T>(endpoint: string, body?: unknown): Promise<T> {
    return this.request<T>(endpoint, {
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  }

  /**
   * POST FormData with upload progress tracking via XMLHttpRequest.
   * This is the only browser API that supports upload progress — fetch() cannot do it.
   */
  postFormWithProgress<T>(
    endpoint: string,
    formData: FormData,
    onProgress?: (percent: number) => void,
    { waitSignal, onWaiting }: DatabaseWaitOptions = {},
  ): Promise<T> {
    const send = (token: string | null) =>
      new Promise<T>((resolve, reject) => {
        const xhr = new XMLHttpRequest()
        const url = `${API_BASE_URL}${endpoint}`

        xhr.open('POST', url)
        xhr.withCredentials = true

        if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)

        if (onProgress) {
          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable) {
              const percent = Math.round((event.loaded / event.total) * 100)
              onProgress(percent)
            }
          }
        }

        xhr.onload = () => {
          try {
            const data = JSON.parse(xhr.responseText)
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(data)
            } else {
              const nestedError =
                data.error && typeof data.error === 'object'
                  ? (data.error as { code?: unknown; message?: unknown })
                  : null
              const message =
                data.detail ||
                data.message ||
                (typeof data.error === 'string' ? data.error : nestedError?.message) ||
                `API request failed: ${xhr.status}`
              const code =
                (typeof data.code === 'string' && data.code) ||
                (typeof nestedError?.code === 'string' && nestedError.code) ||
                undefined
              const retryAfter = xhr.getResponseHeader('Retry-After')
              const headers = new Headers(retryAfter ? { 'Retry-After': retryAfter } : {})
              reject(new ApiError(message, xhr.status, xhr.statusText, data.detail, headers, code))
            }
          } catch {
            reject(new ApiError(`API request failed: ${xhr.status}`, xhr.status, xhr.statusText))
          }
        }

        xhr.onerror = () => {
          reject(new ApiError('Network error', 0, 'Network Error'))
        }

        xhr.send(formData)
      })
    return retryWhileDatabaseResumes(bindToCurrentAccount(send), waitSignal, onWaiting)
  }

  deleteRequest<T>(endpoint: string, body?: unknown, options: RequestInit = {}): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'DELETE',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  }

  patch<T>(endpoint: string, body?: unknown, options: RequestInit = {}): Promise<T> {
    return this.request<T>(endpoint, {
      ...options,
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
  }
}
