import { readBatchError } from '../services/noteBatch'

/**
 * Whether a failed write may still have been applied: no answer, a request timeout or a server
 * error. A 4xx refusal says nothing was written.
 */
export function outcomeIsUncertain(error: unknown): boolean {
  const { status } = readBatchError(error)
  return status === null || status === 408 || status >= 500
}
