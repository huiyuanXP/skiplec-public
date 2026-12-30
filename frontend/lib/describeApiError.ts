import { ApiError } from '../services/api'
import { captureError } from './errors'
import { agentProviderFailure } from './providerErrors'

/** Validation answers and external Agent failures show their message; other failures are reported and summarized. */
export function describeApiError(error: unknown, context: string): string {
  if (error instanceof ApiError && (error.statusCode < 500 || agentProviderFailure(error))) return error.message
  return captureError(error, context)
}

/** The server's message for a 4xx error; null when the failure has no actionable client message. */
export function clientErrorMessage(error: unknown): string | null {
  if (!(error instanceof Error) || !error.message) return null
  const statusCode = (error as Error & { statusCode?: unknown }).statusCode
  if (typeof statusCode !== 'number' || statusCode <= 0 || statusCode >= 500) return null
  return error.message
}
