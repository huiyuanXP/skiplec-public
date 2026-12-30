import { redactText } from '../log.js'
import { DaemonError } from '../protocol.js'

const QUOTA_MESSAGE_RE =
  /\busage[ _-]?limit\b|\bhit your (?:[\w-]+ ){0,2}limit\b|\bsession[ _-]?limit\b|\bweekly[ _-]?limit\b|\bquota (?:exceeded|exhausted|reached)\b|\bexceeded your current quota\b|\binsufficient_quota\b|\bout of credits\b|\binsufficient (?:credits|balance)\b/i
const RATE_MESSAGE_RE = /\b429\b|rate[ _-]?limit|too many requests|overloaded/i
const NETWORK_MESSAGE_RE =
  /\bnetwork (?:issue|error|unreachable)\b|\bfailed to connect\b|\bconnection (?:reset|refused|closed|aborted)\b|econnreset|econnrefused|etimedout|socket hang up/i
const AUTH_MESSAGE_RE =
  /\b401\b|\b403\b|not logged in|not signed in|login required|invalid (?:api[ _-]?)?key|authentication|unauthorized|\bauth\b/i

const QUOTA_CODES = new Set([
  'usageLimitExceeded',
  'apiKeySpendLimitExceeded',
  'gatewaySpendLimitExceeded',
  'quotaExceeded',
  'insufficientQuota',
])
const RATE_CODES = new Set(['rateLimitExceeded', 'serverOverloaded'])
const AUTH_CODES = new Set(['unauthorized', 'authenticationFailed', 'invalidApiKey'])

const QUOTA_NEXT_STEP = 'Wait for the limit to reset or choose another model.'
const SENTENCE_END_RE = /[.!?。！？]$/

/** Ends the reason as a sentence before appending the next step. */
export function withNextStep(reason: string, nextStep: string): string {
  const sentence = reason.trimEnd()
  if (!sentence) return nextStep
  return `${SENTENCE_END_RE.test(sentence) ? sentence : `${sentence}.`} ${nextStep}`
}

/**
 * Classify a Provider failure from its reported message, HTTP status and machine error codes.
 * Quota exhaustion is checked before transient rate limits because both mention limits.
 */
export function classifyProviderFailure(
  label: string,
  message: string,
  options: { status?: number; codes?: readonly string[] } = {},
): DaemonError {
  const reason = redactText(message)
  const codes = options.codes ?? []
  const status = options.status
  if (QUOTA_MESSAGE_RE.test(message) || codes.some((code) => QUOTA_CODES.has(code))) {
    return new DaemonError(
      'provider_quota_exhausted',
      withNextStep(reason || `${label} quota exhausted.`, QUOTA_NEXT_STEP),
    )
  }
  if (status === 429 || RATE_MESSAGE_RE.test(message) || codes.some((code) => RATE_CODES.has(code))) {
    return new DaemonError('provider_rate_limited', reason || `${label} rate limit exceeded`, { retryable: true })
  }
  if (NETWORK_MESSAGE_RE.test(message)) {
    return new DaemonError('provider_error', reason || `${label} network request failed`, { retryable: true })
  }
  if (
    status === 401 ||
    status === 403 ||
    AUTH_MESSAGE_RE.test(message) ||
    codes.some((code) => AUTH_CODES.has(code))
  ) {
    return new DaemonError(
      'provider_auth_error',
      withNextStep(reason || `${label} authentication failed.`, `Sign in to ${label} again on this computer, then retry.`),
    )
  }
  return new DaemonError('provider_error', reason || `${label} provider failed`)
}
