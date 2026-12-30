/**
 * Follow a background task through `getTaskStatus` until it ends.
 *
 * The task runs on the worker runtime (Celery, ECS one-off, Lambda), so the browser only
 * polls: the interval grows from 2 s to 5 s, a few consecutive failed requests are
 * tolerated, and an aborted signal ends the loop at once.
 */

import { ApiError } from '../services/api/client'
import type { TaskStatus } from '../services/api/types'

const POLL_MIN_MS = 2000
const POLL_MAX_MS = 5000
const POLL_BACKOFF = 1.2
const MAX_CONSECUTIVE_FAILURES = 3

export interface TaskProgress {
  step: string
  percent: number
}

/** The worker ended without a result; `message` is its reason. */
export class TaskFailed extends Error {
  constructor(message: string, readonly status: 'failed' | 'cancelled' | 'timed_out' = 'failed') {
    super(message)
    this.name = 'TaskFailed'
  }
}

interface PollOptions {
  getStatus: (taskId: string, signal?: AbortSignal) => Promise<TaskStatus>
  onProgress: (progress: TaskProgress) => void
  signal: AbortSignal
  /** Reason to report when a failed task carries none. */
  failureMessage: string
}

function abortError(): Error {
  const error = new Error('Task polling was aborted')
  error.name = 'AbortError'
  return error
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError())
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Resolves with the completed task; rejects with `TaskFailed`, the last request error, or an AbortError. */
export async function pollTask(
  taskId: string,
  { getStatus, onProgress, signal, failureMessage }: PollOptions,
): Promise<TaskStatus> {
  let delay = POLL_MIN_MS
  let failures = 0
  for (;;) {
    await sleep(delay, signal)
    delay = Math.min(delay * POLL_BACKOFF, POLL_MAX_MS)
    let status: TaskStatus
    try {
      status = await getStatus(taskId, signal)
    } catch (error) {
      if (signal.aborted) throw abortError()
      // A 4xx answer (task gone, not allowed) will not change by asking again.
      if (error instanceof ApiError && error.statusCode < 500) throw error
      if (++failures >= MAX_CONSECUTIVE_FAILURES) throw error
      continue
    }
    failures = 0
    if (status.status === 'completed') return status
    if (status.status === 'failed' || status.status === 'cancelled' || status.status === 'timed_out') {
      throw new TaskFailed(status.error_message || failureMessage, status.status)
    }
    onProgress({ step: status.current_step ?? status.status, percent: status.progress })
  }
}
