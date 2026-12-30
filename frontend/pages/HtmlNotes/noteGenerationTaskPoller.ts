
import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { FailedImage, TaskResult, TaskStatus } from '../../services/api/types'
import { GeneratingStage, StageStatus } from '../../types'
import type { GeneratingNote } from '../../types'
import { captureError } from '../../lib/errors'
import type { GenerationRegistry } from './generationRegistry'

const MAX_AUTH_RETRIES = 1

/** Polling interval bounds (ms) */
const POLL_INTERVAL_MIN = 2000
const POLL_INTERVAL_MAX = 10000
/** Multiplier applied each tick while task is still processing */
const POLL_BACKOFF_FACTOR = 1.3

/** Return a delay with exponential backoff and random jitter */
function getPollingDelay(attempt: number): number {
  const base = Math.min(POLL_INTERVAL_MIN * Math.pow(POLL_BACKOFF_FACTOR, attempt), POLL_INTERVAL_MAX)
  // Add +/- 20% jitter to de-synchronize clients
  const jitter = base * (0.8 + Math.random() * 0.4)
  return Math.round(jitter)
}

/** Resolve after `ms`, as soon as `signal` aborts or the browser reports that it is online again. */
function waitForNextPoll(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      window.removeEventListener('online', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    window.addEventListener('online', done, { once: true })
  })
}

export interface WatchTaskResult {
  success: boolean
  /** The task paused after its outline and waits for the user's review. */
  awaitingReview?: boolean
  shortId?: string
  errorMessage?: string
  /** Images that failed during parsing (partial success) */
  failedImages?: FailedImage[]
  /** Task ID for the completed task (used for retry-images endpoint) */
  taskId?: string
  /** Result payload of the completed task */
  result?: TaskResult
}

export interface TaskPollerDeps {
  setGeneratingNotes: React.Dispatch<React.SetStateAction<GeneratingNote[]>>
  generationTasks: GenerationRegistry
  t: (key: string, options?: Record<string, unknown>) => string
}

const stageLabels = { slides: 'Slides', recording: 'Recording', note: 'Note Generation' }

export function taskStageText(name: GeneratingStage['name'], task: TaskStatus, t: TaskPollerDeps['t']) {
  const label = t(task.type === 'note_enrichment' ? 'Enrich note' : stageLabels[name])
  const errorMessage = task.status === 'cancelled' ? t('Task was cancelled', { taskType: label }) : task.error_message
  return { label, errorMessage }
}

/**
 * Whether a failed status request left the server's verdict unknown, so the task may still be running:
 * the browser could not reach the server (fetch throws a `TypeError` in Chromium, Firefox and Safari),
 * a proxy answered with an HTML page (`unexpected response`), or the status asks to retry (0, 408, 429, 5xx).
 * Any other answer is the server's verdict and ends the tracking.
 */
function verdictUnknown(error: unknown): boolean {
  if (error instanceof TypeError) return true
  const unexpectedResponse =
    error instanceof Error && error.message.toLowerCase().includes('unexpected response')
  if (error instanceof ApiError) {
    return (
      unexpectedResponse ||
      error.statusCode === 0 ||
      error.statusCode === 408 ||
      error.statusCode === 429 ||
      error.statusCode >= 500
    )
  }
  return unexpectedResponse
}

/**
 * Watch task with generating note stage update.
 * Polls the backend for task status and updates the corresponding
 * generating note stage in React state.
 */
export async function watchTaskWithStage(
  taskId: string,
  stageName: GeneratingStage['name'],
  generatingId: string,
  deps: TaskPollerDeps,
): Promise<WatchTaskResult> {
  const { setGeneratingNotes, generationTasks, t } = deps
  // Deleting the note or leaving the page aborts this signal; the poller then stops at once, even mid-sleep.
  const signal = generationTasks.signalFor(generatingId)

  const updateStage = (updates: Partial<GeneratingStage>) => {
    setGeneratingNotes((prev) =>
      prev.map((n) => {
        if (n.id !== generatingId) return n
        const stages = n.stages?.map((s) => (s.name === stageName ? { ...s, ...updates } : s))
        return { ...n, stages }
      }),
    )
  }

  // Store the task ID in the stage for cancellation support
  updateStage({ taskId, status: 'processing' as StageStatus, progress: 0 })

  let authRetries = 0
  let attempt = 0

  for (;;) {
    if (signal.aborted) {
      return { success: false, errorMessage: 'Cancelled' }
    }

    let status: TaskStatus
    try {
      status = await apiService.getTaskStatus(taskId, signal)
    } catch (error) {
      // A deletion in flight may have cancelled the task server-side: judge the error by its outcome.
      await generationTasks.settled(generatingId)
      if (signal.aborted) {
        return { success: false, errorMessage: 'Cancelled' }
      }

      // Retry once on transient 401 auth errors before giving up
      if (error instanceof ApiError && error.statusCode === 401 && authRetries < MAX_AUTH_RETRIES) {
        authRetries += 1
        await waitForNextPoll(1000, signal)
        continue
      }

      // The server has not given a verdict: the task keeps running, so keep the stage waiting.
      if (verdictUnknown(error)) {
        updateStage({
          status: 'processing' as StageStatus,
          errorMessage: undefined,
          currentStep: 'reconnecting',
        })
        await waitForNextPoll(getPollingDelay(attempt), signal)
        attempt += 1
        continue
      }

      const errorMsg = captureError(error, 'task-poller')
      updateStage({ status: 'error' as StageStatus, errorMessage: errorMsg })
      return { success: false, errorMessage: errorMsg }
    }

    // A deletion in flight may have cancelled the task server-side: judge the status by its outcome.
    await generationTasks.settled(generatingId)
    if (signal.aborted) {
      return { success: false, errorMessage: 'Cancelled' }
    }
    authRetries = 0

    try {
      if (status.status === 'completed') {
        const result = status.result
        updateStage({
          status: 'completed' as StageStatus,
          progress: 100,
          errorMessage: undefined,
          screenshotFailure: result?.screenshot_failure ?? undefined,
          currentStep: undefined,
        })
        return {
          success: true,
          shortId: status.short_id || result?.workflow?.task_folder,
          failedImages: result?.failed_images,
          taskId,
          result,
        }
      }

      if (status.status === 'timed_out') {
        const errorMsg = t('Task timed out')
        updateStage({ status: 'error' as StageStatus, errorMessage: errorMsg })
        return { success: false, errorMessage: errorMsg }
      }

      if (['failed', 'cancelled', 'error'].includes(status.status)) {
        const { label, errorMessage } = taskStageText(stageName, status, t)
        const errorMsg = errorMessage || t('Task failed message', { taskType: label })
        updateStage({ status: 'error' as StageStatus, errorMessage: errorMsg })
        return { success: false, errorMessage: errorMsg }
      }

      if (status.status === 'awaiting_outline_review') {
        updateStage({
          status: 'pending' as StageStatus,
          progress: status.progress,
          errorMessage: undefined,
          currentStep: status.current_step,
        })
        return { success: false, awaitingReview: true, taskId }
      }

      if (status.status === 'processing') {
        updateStage({
          status: 'processing' as StageStatus,
          progress: status.progress,
          errorMessage: undefined,
          currentStep: status.current_step,
        })
      } else if (status.status === 'pending' || status.status === 'uploading' || status.status === 'generating_grid') {
        updateStage({
          status: (status.status === 'generating_grid' ? 'processing' : status.status) as StageStatus,
          progress: status.progress,
          errorMessage: undefined,
          currentStep: status.current_step,
        })
      }
    } catch (error) {
      const errorMsg = captureError(error, 'task-poller')
      updateStage({ status: 'error' as StageStatus, errorMessage: errorMsg })
      return { success: false, errorMessage: errorMsg }
    }

    if (signal.aborted) {
      return { success: false, errorMessage: 'Cancelled' }
    }

    // Back off gradually to reduce server load while the task keeps running.
    const delay = getPollingDelay(attempt)
    await waitForNextPoll(delay, signal)
    attempt += 1
  }
}
