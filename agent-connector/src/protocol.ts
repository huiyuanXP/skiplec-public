import crypto from 'node:crypto'

import type { ProviderDescriptor } from './providers/catalog.js'

export const PROTOCOL_VERSION = 2
export const DAEMON_VERSION = '0.1.0'
export const DAEMON_NAME = 'skiplec-daemon'
export const DAEMON_TITLE = 'Skiplec Daemon'

export type ProviderName = string

export interface ClientIdentity {
  name: string
  title?: string
  version: string
}

export interface HandshakeRequest {
  protocol_version: number
  client?: ClientIdentity
}

export interface HandshakeResponse {
  protocol_version: number
  daemon: {
    name: string
    title: string
    version: string
    pid: number
    started_at: string
  }
  provider_catalog: ProviderDescriptor[]
  limits: {
    max_concurrent_runs: number
    default_timeout_sec: number
  }
}

export interface TokenUsage {
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  total_tokens: number | null
}

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface RunImage {
  media_type: ImageMediaType
  data: string
}

/** A Skiplec tool the backend serves for one run. */
export interface RunTool {
  name: string
  description: string
  input_schema: Record<string, unknown>
}

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

export interface ToolResult {
  content: ToolContent[]
  is_error?: boolean
}

/** Save the harness session as `id`, continuing from the saved session `resume`. */
export interface RunSession {
  id: string
  resume?: string
}

export interface RunRequest {
  protocol_version: number
  run_id?: string
  provider: ProviderName
  model: string
  prompt: string
  system_prompt?: string
  output_schema?: Record<string, unknown>
  effort?: string
  timeout_sec?: number
  max_turns?: number
  images?: RunImage[]
  stream?: boolean
  mode?: string
  tools?: RunTool[]
  session?: RunSession
  client?: ClientIdentity
}

export interface RunResponse {
  run_id: string
  provider: ProviderName
  model: string
  text: string
  structured_output?: unknown
  usage: TokenUsage
  duration_ms: number
  client_identity?: ClientIdentity
  provider_meta?: Record<string, unknown>
  session?: { id: string; harness_session_id: string }
}

export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out'

export interface RunStatusResponse {
  run_id: string
  provider: ProviderName
  model: string
  status: RunStatus
  started_at: string
  finished_at?: string
  error?: { code: string; message: string }
  result?: RunResponse
}

export type ErrorCode =
  | 'unauthorized'
  | 'forbidden_host'
  | 'protocol_version_mismatch'
  | 'invalid_request'
  | 'duplicate_run'
  | 'not_found'
  | 'run_not_found'
  | 'session_not_found'
  | 'payload_too_large'
  | 'concurrency_limit'
  | 'rate_limited'
  | 'cancelled'
  | 'timeout'
  | 'provider_rate_limited'
  | 'provider_auth_error'
  | 'provider_quota_exhausted'
  | 'provider_permission_denied'
  | 'provider_unavailable'
  | 'provider_error'
  | 'capability_unsupported'
  | 'internal'

const HTTP_STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden_host: 403,
  protocol_version_mismatch: 400,
  invalid_request: 400,
  duplicate_run: 409,
  not_found: 404,
  run_not_found: 404,
  session_not_found: 404,
  payload_too_large: 413,
  concurrency_limit: 429,
  rate_limited: 429,
  cancelled: 499,
  timeout: 504,
  provider_rate_limited: 429,
  provider_auth_error: 502,
  provider_quota_exhausted: 429,
  provider_permission_denied: 502,
  provider_unavailable: 503,
  provider_error: 502,
  capability_unsupported: 400,
  internal: 500,
}

export class DaemonError extends Error {
  readonly code: ErrorCode
  readonly httpStatus: number
  readonly retryable: boolean
  readonly details?: Record<string, unknown>

  constructor(
    code: ErrorCode,
    message: string,
    options: { retryable?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(message)
    this.name = 'DaemonError'
    this.code = code
    this.httpStatus = HTTP_STATUS[code]
    this.retryable = options.retryable ?? false
    this.details = options.details
  }
}

export function errorPayload(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof DaemonError) {
    return {
      status: error.httpStatus,
      body: {
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
          ...(error.details ? { details: error.details } : {}),
        },
      },
    }
  }
  return {
    status: 500,
    body: {
      error: {
        code: 'internal',
        message: error instanceof Error ? error.message : 'Internal daemon error',
        retryable: false,
      },
    },
  }
}

export function checkProtocolVersion(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DaemonError('invalid_request', `${context} must carry a numeric protocol_version`)
  }
  if (value !== PROTOCOL_VERSION) {
    throw new DaemonError(
      'protocol_version_mismatch',
      `Protocol version mismatch: daemon speaks ${PROTOCOL_VERSION}, client sent ${value}. ` +
        'Upgrade the Skiplec backend or restart the daemon so both use the same protocol version.',
      { details: { daemon_protocol_version: PROTOCOL_VERSION, client_protocol_version: value } },
    )
  }
  return value
}

export type AbortReason = 'cancelled' | 'timeout' | 'shutdown' | 'client_disconnected'

export function abortToError(reason: unknown): DaemonError {
  if (typeof reason === 'object' && reason instanceof DaemonError) return reason
  switch (reason) {
    case 'timeout':
      return new DaemonError('timeout', 'Run timed out in the Skiplec daemon')
    case 'shutdown':
      return new DaemonError('cancelled', 'Skiplec daemon shut down before the run finished')
    case 'client_disconnected':
      return new DaemonError('cancelled', 'Client disconnected; the daemon cancelled the run')
    default:
      return new DaemonError('cancelled', 'Run was cancelled')
  }
}

/** Constant-time credential comparison over digests so inputs of different lengths compare safely. */
export function credentialsMatch(expected: string, presented: string): boolean {
  const a = crypto.createHash('sha256').update(expected).digest()
  const b = crypto.createHash('sha256').update(presented).digest()
  return crypto.timingSafeEqual(a, b)
}
