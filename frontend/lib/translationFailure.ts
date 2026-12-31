import { ApiError, validationLengthMessage } from '../services/api/client'
import {
  agentProviderFailure,
  explainError,
  formatProviderError,
  type ProviderErrorTranslate,
} from './providerErrors'

interface KeyedTranslationFailure {
  key: string
  values?: Record<string, string | number>
  retry?: string
}

interface AgentTranslationFailure {
  /** Backend message of a failed external Agent Provider call or an upstream account rejection. */
  agent: string
  retry?: string
}

/** Why a translation failed: a dictionary reason or an external Agent explanation, with a retry hint. */
export type TranslationFailure = KeyedTranslationFailure | AgentTranslationFailure

export class EmptyTranslationError extends Error {}

const ENDPOINT_UNAVAILABLE = 'This model endpoint is unavailable. Refresh the page and select another endpoint.'
const NETWORK_FAILURE = 'Translation failed after a network failure: {{detail}}'
const INSUFFICIENT_BALANCE = 'Insufficient token balance: {{detail}}'
const SERVER_REJECTED = 'The server rejected this translation: {{detail}}'
const ENDPOINT_NOT_CONFIGURED = 'Translation failed: the Endpoint is not configured yet. {{detail}}'
const SERVER_FAILURE =
  'Translation failed after a server failure ({{status}}): {{detail}} The attempt may already be billed.'
const EMPTY_REPLY_REASON = 'Translation model returned empty content'
const INVALID_CONTENT = 'The request has invalid content'

const NO_SEPARATORS = { nsSeparator: false, keySeparator: false, nest: false } as const

function isTranslationRejected(error: unknown): error is ApiError {
  if (!(error instanceof ApiError) || error.statusCode !== 502) return false
  return (
    typeof error.detail === 'object' &&
    error.detail !== null &&
    (error.detail as { code?: unknown }).code === 'translation_rejected'
  )
}

/** A model reply the block cannot use as a translation. */
export function isRejectedReply(error: unknown): boolean {
  return error instanceof EmptyTranslationError || isTranslationRejected(error)
}

/** External Agent failures that concern one block; the next block may still succeed. */
const SINGLE_BLOCK_AGENT_FAILURES = new Set(['provider_error', 'provider_permission_denied', 'timeout'])

/** Upstream rejections of the account, the key or the model; every other block would meet them too. */
const EVERY_BLOCK_REJECTIONS = new Set(['invalid_key', 'quota_exhausted', 'forbidden'])

function upstreamRejection(error: unknown): { kind?: string; message: string } | null {
  if (!(error instanceof ApiError) || error.statusCode !== 502 || typeof error.detail !== 'object' || error.detail === null) {
    return null
  }
  const detail = error.detail as { code?: unknown; kind?: unknown; message?: unknown }
  if (detail.code !== 'upstream_rejected') return null
  return {
    kind: typeof detail.kind === 'string' ? detail.kind : undefined,
    message: typeof detail.message === 'string' && detail.message ? detail.message : error.message,
  }
}

/** Rejections of the account, the model, the endpoint or the connection, which every other block would meet too. */
export function failsEveryBlock(error: unknown): boolean {
  if (isRejectedReply(error)) return false
  if (!(error instanceof ApiError)) return true
  const rejection = upstreamRejection(error)
  if (rejection) return EVERY_BLOCK_REJECTIONS.has(rejection.kind ?? '')
  if (agentProviderFailure(error)) return !SINGLE_BLOCK_AGENT_FAILURES.has(error.code ?? '')
  if (error.providerUnavailable || [0, 400, 401, 402, 403].includes(error.statusCode)) return true
  return error.statusCode === 503 && /not configured/i.test(error.message)
}

function failureDetail(error: unknown): string {
  // Persist only the actionable length limit for a rejected translation passage.
  const detail =
    error instanceof ApiError && Array.isArray(error.detail)
      ? validationLengthMessage(error.detail) ?? INVALID_CONTENT
      : error instanceof Error && error.message
        ? error.message
        : 'unknown failure'
  return /[.。]$/.test(detail) ? detail : `${detail}.`
}

function rejectedReplyMessage(error: ApiError): string {
  if (typeof error.detail === 'object' && error.detail !== null) {
    const message = (error.detail as { message?: unknown }).message
    if (typeof message === 'string' && message) return message
  }
  return error.message || 'unknown failure'
}

/** Classifies any translation error; `retry` says where the reader can try again. */
export function translationFailure(error: unknown, retry?: string): TranslationFailure {
  if (error instanceof EmptyTranslationError) return { key: EMPTY_REPLY_REASON }
  if (isTranslationRejected(error)) return { key: rejectedReplyMessage(error) }
  const rejection = upstreamRejection(error)
  if (rejection) return { agent: rejection.message, retry }
  const agent = agentProviderFailure(error)
  if (agent) return { agent, retry }
  if (error instanceof ApiError && error.providerUnavailable) return { key: ENDPOINT_UNAVAILABLE }

  const values = { detail: failureDetail(error) }
  if (!(error instanceof ApiError) || error.statusCode === 0) {
    return { key: NETWORK_FAILURE, values, retry }
  }
  if (error.statusCode === 402) return { key: INSUFFICIENT_BALANCE, values, retry }
  if (error.statusCode >= 400 && error.statusCode < 500) return { key: SERVER_REJECTED, values, retry }
  if (error.statusCode === 503 && /not configured/i.test(error.message)) {
    return { key: ENDPOINT_NOT_CONFIGURED, values, retry }
  }
  return { key: SERVER_FAILURE, values: { ...values, status: error.statusCode }, retry }
}

function localizeDetail(detail: string, t: ProviderErrorTranslate): string {
  const sentence = formatProviderError(detail, t).trim().replace(/[.。]$/, '')
  return t('{{sentence}}.', { sentence, ...NO_SEPARATORS })
}

/** Renders a stored failure in the current UI language. */
export function localizeTranslationFailure(failure: TranslationFailure, t: ProviderErrorTranslate): string {
  if ('agent' in failure) {
    const reason = explainError(failure.agent, t)
    return failure.retry ? `${reason} ${t(failure.retry, NO_SEPARATORS)}` : reason
  }
  const detail = failure.values?.detail
  const values =
    typeof detail === 'string' ? { ...failure.values, detail: localizeDetail(detail, t) } : failure.values
  const reason = t(failure.key, values ? { ...values, ...NO_SEPARATORS } : NO_SEPARATORS)
  return failure.retry ? `${reason} ${t(failure.retry, NO_SEPARATORS)}` : reason
}
