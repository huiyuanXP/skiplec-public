import { jobOperations, type Operations } from './operations.gen.ts'

export type OperationName = keyof Operations
export type OperationInput<N extends OperationName> = Operations[N]['input']
export type OperationOutput<N extends OperationName> = Operations[N]['output']

export interface OperationDefinition<N extends OperationName = OperationName> {
  readonly name: N
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export type OperationTransport = (path: string, init: RequestInit) => Promise<Response>

interface Failure {
  code: string
  status: number
  detail: unknown
  details?: unknown
  retry_after?: string
}

function isFailure(body: unknown, status: number): body is Failure {
  return (
    typeof body === 'object' &&
    body !== null &&
    'code' in body &&
    typeof body.code === 'string' &&
    'status' in body &&
    body.status === status &&
    'detail' in body &&
    (!('retry_after' in body) || typeof body.retry_after === 'string')
  )
}

function detailMessage(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string') {
    return detail.message
  }
  return JSON.stringify(detail)
}

export class OperationError extends Error {
  readonly operation: string
  readonly code: string
  readonly status: number
  readonly detail: unknown
  readonly details: unknown
  readonly retryAfter?: string

  constructor(operation: string, failure: Failure) {
    super(detailMessage(failure.detail))
    this.name = 'OperationError'
    this.operation = operation
    this.code = failure.code
    this.status = failure.status
    this.detail = failure.detail
    this.details = failure.details
    this.retryAfter = failure.retry_after
  }
}

async function readResponse<T>(operation: string, response: Response): Promise<T> {
  let body: unknown
  try {
    body = await response.json()
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  if (response.ok && body !== undefined) return body as T

  const { status, headers } = response
  const retry = headers.get('Retry-After') ?? undefined
  if (isFailure(body, status)) {
    throw new OperationError(operation, { ...body, retry_after: body.retry_after ?? retry })
  }
  throw new OperationError(operation, {
    code: [502, 503, 504].includes(status) ? 'unavailable' : 'failed',
    status,
    detail: response.statusText || `HTTP ${status}`,
    retry_after: retry,
  })
}

export interface PostOperationOptions {
  /** Request path; defaults to `/operations/<name>`. */
  path?: string
  signal?: AbortSignal
}

/** Send one Operation request and parse the response, throwing `OperationError` for failures. */
export async function postOperation<T>(
  transport: OperationTransport,
  name: string,
  body: unknown,
  options: PostOperationOptions = {},
): Promise<T> {
  const response = await transport(options.path ?? `/operations/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: options.signal,
  })
  return readResponse<T>(name, response)
}

export function createOperationClient(transport: OperationTransport) {
  return {
    async call<N extends OperationName>(
      name: N,
      input: OperationInput<N>,
      options?: { signal?: AbortSignal },
    ): Promise<OperationOutput<N>> {
      const job = jobOperations.has(name)
      return postOperation<OperationOutput<N>>(transport, name, job ? { operation: name, input } : input, {
        ...(job ? { path: '/operations/job.start' } : {}),
        signal: options?.signal,
      })
    },
  }
}
