import { GenerationRegistry } from './generationRegistry'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { watchTaskWithStage, type TaskPollerDeps } from './noteGenerationTaskPoller'
import { formatProviderError } from '../../lib/providerErrors'
import { createLocaleI18n } from '../../test/localeI18n'
import { ApiError } from '../../services/api/client'

// Mock the api service
vi.mock('../../services/api', () => ({
  apiService: {
    getTaskStatus: vi.fn(),
  },
}))

// Mock captureError
vi.mock('../../lib/errors', () => ({
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

import { apiService } from '../../services/api'

const mockedGetTaskStatus = vi.mocked(apiService.getTaskStatus)

function createMockDeps(): TaskPollerDeps {
  return {
    setGeneratingNotes: vi.fn((updater) => {
      if (typeof updater === 'function') updater([])
      return undefined as never
    }),
    generationTasks: new GenerationRegistry(),
    t: vi.fn((key: string) => key),
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createStatefulDeps(initialState: Array<Record<string, unknown>>): {
  deps: TaskPollerDeps
  getState: () => Array<Record<string, unknown>>
} {
  let state = initialState

  return {
    deps: {
      setGeneratingNotes: vi.fn((updater) => {
        state =
          typeof updater === 'function'
            ? (updater(state as never) as Array<Record<string, unknown>>)
            : (updater as Array<Record<string, unknown>>)
        return undefined as never
      }),
      generationTasks: new GenerationRegistry(),
      t: vi.fn((key: string) => key),
    },
    getState: () => state,
  }
}

describe('watchTaskWithStage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5) // eliminate jitter in getPollingDelay
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('returns success on completed status', async () => {
    mockedGetTaskStatus.mockResolvedValueOnce({
      task_id: 'task-1',
      status: 'completed',
      progress: 100,
      short_id: 'folder-abc',
      result: null,
    } as never)

    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    const result = await resultPromise
    expect(result.success).toBe(true)
    expect(result.shortId).toBe('folder-abc')
  })

  it('returns awaitingReview when the task pauses after its outline', async () => {
    mockedGetTaskStatus.mockResolvedValueOnce({
      task_id: 'task-1',
      status: 'awaiting_outline_review',
      progress: 20,
      result: null,
    } as never)
    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'note', status: 'processing', progress: 10 }] },
    ])

    const result = await watchTaskWithStage('task-1', 'note', 'gen-1', deps)

    expect(result).toEqual({ success: false, awaitingReview: true, taskId: 'task-1' })
    expect(getState()[0].stages).toMatchObject([{ name: 'note', status: 'pending', progress: 20, errorMessage: undefined }])
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)
  })

  it('keeps a screenshot warning on a completed recording until a successful retry', async () => {
    const screenshotFailure = { reason: 'unreadable', readable_seconds: null, expected_seconds: null } as const
    const recording = {
      task_id: 'recording-1', type: 'recording', status: 'completed', progress: 100,
      model: 'parse-model', original_filename: 'lecture.mp4', created_at: '', updated_at: '',
    }
    mockedGetTaskStatus
      .mockResolvedValueOnce({ ...recording, result: { screenshot_failure: screenshotFailure } })
      .mockResolvedValueOnce({ ...recording, task_id: 'recording-2', result: { screenshot_failure: null } })
    const { deps, getState } = createStatefulDeps([{ id: 'gen-1', stages: [{ name: 'recording' }] }])

    const result = await watchTaskWithStage('recording-1', 'recording', 'gen-1', deps)
    expect(result.success).toBe(true)
    expect(getState()[0].stages).toMatchObject([{ status: 'completed', screenshotFailure }])

    await watchTaskWithStage('recording-2', 'recording', 'gen-1', deps)
    expect(getState()[0].stages).toMatchObject([{ status: 'completed', screenshotFailure: undefined }])
  })

  it.each([
    ['slides', 'cancelled', undefined, 'zh', '幻灯片已取消'],
    ['recording', 'cancelled', undefined, 'zh', '录屏已取消'],
    ['note', 'cancelled', 'Old error', 'zh', '笔记生成已取消'],
    ['note', 'cancelled', undefined, 'en', 'Note Generation cancelled'],
    ['note', 'failed', undefined, 'zh', '笔记生成失败'],
    ['slides', 'failed', 'Model refused to process', 'en', 'Model refused to process'],
    ['recording', 'error', undefined, 'en', 'Recording failed'],
    ['note', 'error', 'Chapter failed', 'zh', 'Chapter failed'],
  ] as const)(
    'reports %s %s with server message %s in %s',
    async (stageName, status, reason, language, expected) => {
      mockedGetTaskStatus.mockResolvedValueOnce({
        task_id: 'task-1',
        status,
        progress: 30,
        error_message: reason,
      } as never)
      const { deps, getState } = createStatefulDeps([{ id: 'gen-1', stages: [{ name: stageName }] }])
      deps.t = createLocaleI18n(language).t

      const result = await watchTaskWithStage('task-1', stageName, 'gen-1', deps)

      expect(result).toEqual({ success: false, errorMessage: expected })
      expect(getState()[0].stages).toMatchObject([{ status: 'error', errorMessage: expected }])
      if (status === 'cancelled') expect(formatProviderError(result.errorMessage ?? '', deps.t)).toBe(expected)
    },
  )

  it('keeps polling through repeated status failures and completes when the server answers again', async () => {
    mockedGetTaskStatus
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('NetworkError when attempting to fetch resource.'))
      .mockRejectedValueOnce(new TypeError('Load failed'))
      .mockRejectedValueOnce(new ApiError('Server temporarily unavailable. Please try again.', 503, 'Service Unavailable'))
      .mockRejectedValueOnce(new ApiError('Server temporarily unavailable. Please try again.', 500, 'Internal Server Error'))
      .mockResolvedValue({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-recovered',
        result: null,
      } as never)

    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'slides', status: 'processing', progress: 0 }] },
    ])
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(11000)
    }

    const result = await resultPromise

    expect(result.success).toBe(true)
    expect(result.shortId).toBe('folder-recovered')
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(6)
    expect(getState()[0].stages).toMatchObject([{ status: 'completed', progress: 100 }])
  })

  it.each([0, 408, 429, 500, 502, 503, 504])(
    'keeps waiting after status %i and completes when the server answers again',
    async (statusCode) => {
      mockedGetTaskStatus
        .mockRejectedValueOnce(new ApiError('Try again', statusCode, 'Transient'))
        .mockResolvedValueOnce({
          task_id: 'task-1',
          status: 'completed',
          progress: 100,
          short_id: 'folder-after-status',
          result: null,
        } as never)

      const deps = createMockDeps()
      const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

      await vi.advanceTimersByTimeAsync(2100)

      const result = await resultPromise
      expect(result.success).toBe(true)
      expect(result.shortId).toBe('folder-after-status')
      expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)
    },
  )

  it('keeps waiting when a proxy answers with an HTML page', async () => {
    mockedGetTaskStatus
      .mockRejectedValueOnce(new ApiError('Server returned an unexpected response. Please try again.', 200, 'OK'))
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-html-recovered',
        result: null,
      } as never)

    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    await vi.advanceTimersByTimeAsync(2100)

    const result = await resultPromise
    expect(result.success).toBe(true)
    expect(result.shortId).toBe('folder-html-recovered')
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('shows reconnecting while waiting and takes the server step when the status request succeeds again', async () => {
    mockedGetTaskStatus
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'processing',
        progress: 42,
        current_step: 'analyzing_slides',
        result: null,
      } as never)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'processing',
        progress: 55,
        current_step: 'chapters',
        result: null,
      } as never)
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-steps',
        result: null,
      } as never)

    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'note', status: 'processing', progress: 0 }] },
    ])
    const resultPromise = watchTaskWithStage('task-1', 'note', 'gen-1', deps)

    await vi.advanceTimersByTimeAsync(2100)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)
    expect(getState()[0].stages).toMatchObject([
      { status: 'processing', progress: 42, currentStep: 'reconnecting' },
    ])

    await vi.advanceTimersByTimeAsync(2700)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing', progress: 55, currentStep: 'chapters' }])

    await vi.advanceTimersByTimeAsync(3500)
    const result = await resultPromise
    expect(result.success).toBe(true)
  })

  it('queries again at once when the browser comes back online during a wait', async () => {
    mockedGetTaskStatus
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-online',
        result: null,
      } as never)

    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(0)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)

    const result = await resultPromise
    expect(result.success).toBe(true)
    expect(result.shortId).toBe('folder-online')
  })

  it('stops on abort during a wait and removes the online listener', async () => {
    mockedGetTaskStatus.mockRejectedValue(new TypeError('Failed to fetch'))
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const deps = createMockDeps()
    const running = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(0)

    const onlineListener = addSpy.mock.calls.find(([type]) => type === 'online')?.[1]
    expect(onlineListener).toBeDefined()

    deps.generationTasks.cancel('gen-1')
    await expect(running).resolves.toEqual({ success: false, errorMessage: 'Cancelled' })

    expect(removeSpy).toHaveBeenCalledWith('online', onlineListener)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)
  })

  it.each([403, 404])('fails at once when the server answers %i', async (statusCode) => {
    mockedGetTaskStatus.mockRejectedValueOnce(new ApiError('Task not available', statusCode, 'Rejected'))

    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'slides', status: 'processing', progress: 20 }] },
    ])
    const result = await watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    expect(result).toEqual({ success: false, errorMessage: 'Task not available' })
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)
    expect(getState()[0].stages).toMatchObject([{ status: 'error', errorMessage: 'Task not available' }])
  })

  it('retries a 401 once and then reports the server error', async () => {
    mockedGetTaskStatus.mockRejectedValue(new ApiError('Not authenticated', 401, 'Unauthorized'))

    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    await vi.advanceTimersByTimeAsync(1100)

    await expect(resultPromise).resolves.toEqual({ success: false, errorMessage: 'Not authenticated' })
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('returns cancelled when generatingId is in cancelled set', async () => {
    const deps = createMockDeps()
    deps.generationTasks.cancel('gen-1')

    const result = await watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    expect(result.success).toBe(false)
    expect(result.errorMessage).toBe('Cancelled')
    expect(mockedGetTaskStatus).not.toHaveBeenCalled()
  })

  it('polls until completion', async () => {
    // First call: processing, second call: completed
    mockedGetTaskStatus
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'processing',
        progress: 50,
        result: null,
      } as never)
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-xyz',
        result: null,
      } as never)

    const deps = createMockDeps()

    // Start polling — it will wait on setTimeout internally
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    // Advance past the 2s poll delay
    await vi.advanceTimersByTimeAsync(2100)

    const result = await resultPromise
    expect(result.success).toBe(true)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('retries transient polling errors instead of surfacing them immediately', async () => {
    mockedGetTaskStatus
      .mockRejectedValueOnce(new ApiError('Server temporarily unavailable. Please try again.', 503, 'Service Unavailable'))
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-recovered',
        result: null,
      } as never)

    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    await vi.advanceTimersByTimeAsync(2100)

    const result = await resultPromise
    expect(result.success).toBe(true)
    expect(result.shortId).toBe('folder-recovered')
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('clears stale stage errors once the task resumes and completes', async () => {
    mockedGetTaskStatus.mockResolvedValueOnce({
      task_id: 'task-1',
      status: 'completed',
      progress: 100,
      short_id: 'folder-abc',
      result: null,
    } as never)

    const { deps, getState } = createStatefulDeps([
      {
        id: 'gen-1',
        stages: [
          {
            name: 'slides',
            label: 'Slides',
            status: 'error',
            progress: 42,
            errorMessage: 'Old transient error',
            currentStep: 'analyzing_slides',
          },
        ],
      },
    ])

    const result = await watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    const stage = getState()[0].stages[0]

    expect(result.success).toBe(true)
    expect(stage.status).toBe('completed')
    expect(stage.errorMessage).toBeUndefined()
    expect(stage.currentStep).toBeUndefined()
  })

  // Stale progress detection was removed from the implementation.
  // The poller now relies on backend-side timeout instead.

  it('does not count stale polls while task is pending', async () => {
    // A task sitting at progress 0 in 'pending' is legitimately queued.
    // After 5 pending polls, it transitions to processing and completes.
    let callCount = 0
    mockedGetTaskStatus.mockImplementation(async () => {
      callCount++
      if (callCount <= 5) {
        return { task_id: 'task-1', status: 'pending', progress: 0, result: null } as never
      }
      return { task_id: 'task-1', status: 'completed', progress: 100, short_id: 'ok', result: null } as never
    })

    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    // Advance enough time for exponential backoff across 6 polls
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(11000)
    }

    const result = await resultPromise
    expect(result.success).toBe(true)
  }, 15000)

  it('resets stale counter when progress changes', async () => {
    // Progress changes each time, then completes
    let callCount = 0
    mockedGetTaskStatus.mockImplementation(async () => {
      callCount++
      if (callCount <= 5) {
        return {
          task_id: 'task-1',
          status: 'processing',
          progress: callCount * 10,
          result: null,
        } as never
      }
      return {
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-ok',
        result: null,
      } as never
    })

    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)

    // Advance enough time for exponential backoff across 6 polls
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(11000)
    }

    const result = await resultPromise
    expect(result.success).toBe(true)
  }, 15000)

  it('stops at once when the note is cancelled while the poller sleeps between polls', async () => {
    mockedGetTaskStatus.mockResolvedValue({ task_id: 'task-1', status: 'processing', progress: 5, result: null } as never)
    const deps = createMockDeps()
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(100)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)

    deps.generationTasks.cancel('gen-1')

    await expect(resultPromise).resolves.toEqual({ success: false, errorMessage: 'Cancelled' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)
  })

  it('stops every poller when the page unmounts, including notes that have not started polling', async () => {
    mockedGetTaskStatus.mockResolvedValue({ task_id: 'task-1', status: 'processing', progress: 5, result: null } as never)
    const deps = createMockDeps()
    const running = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(100)

    deps.generationTasks.stopAll()

    await expect(running).resolves.toMatchObject({ success: false, errorMessage: 'Cancelled' })
    await expect(watchTaskWithStage('task-2', 'slides', 'gen-2', deps)).resolves.toMatchObject({
      success: false,
      errorMessage: 'Cancelled',
    })
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)
  })

  it('hands the abort signal to the status request and reports no error when it is aborted', async () => {
    const deps = createMockDeps()
    mockedGetTaskStatus.mockImplementation(
      (_taskId: string, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }),
    )
    const running = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(10)

    deps.generationTasks.cancel('gen-1')

    await expect(running).resolves.toEqual({ success: false, errorMessage: 'Cancelled' })
  })

  it('holds a cancelled status while the deletion is in flight and stops once deletion succeeds', async () => {
    const deletion = deferred<void>()
    mockedGetTaskStatus.mockResolvedValueOnce({
      task_id: 'task-1',
      status: 'cancelled',
      progress: 30,
      result: null,
    } as never)
    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'slides', status: 'processing', progress: 0 }] },
    ])
    const running = deps.generationTasks.runDeletion('gen-1', () => deletion.promise)
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(10)

    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing' }])

    deletion.resolve()
    await running
    await expect(resultPromise).resolves.toEqual({ success: false, errorMessage: 'Cancelled' })
    expect(getState()[0].stages).toMatchObject([{ status: 'processing' }])
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(1)
  })

  it('applies the cancelled status once the deletion fails', async () => {
    const deletion = deferred<void>()
    mockedGetTaskStatus.mockResolvedValueOnce({
      task_id: 'task-1',
      status: 'cancelled',
      progress: 30,
      result: null,
    } as never)
    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'slides', status: 'processing', progress: 0 }] },
    ])
    const running = deps.generationTasks.runDeletion('gen-1', () => deletion.promise)
    running.catch(() => undefined)
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(10)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing' }])

    deletion.reject(new Error('delete failed'))
    await expect(resultPromise).resolves.toEqual({ success: false, errorMessage: 'Task was cancelled' })
    expect(getState()[0].stages).toMatchObject([{ status: 'error', errorMessage: 'Task was cancelled' }])
  })

  it('applies the returned progress after a failed deletion and keeps polling', async () => {
    const deletion = deferred<void>()
    mockedGetTaskStatus
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'processing',
        progress: 42,
        result: null,
      } as never)
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-after-failed-delete',
        result: null,
      } as never)
    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'slides', status: 'processing', progress: 0 }] },
    ])
    deps.generationTasks.runDeletion('gen-1', () => deletion.promise).catch(() => undefined)
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(10)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing', progress: 0 }])

    deletion.reject(new Error('delete failed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing', progress: 42 }])

    await vi.advanceTimersByTimeAsync(2100)
    await expect(resultPromise).resolves.toMatchObject({ success: true, shortId: 'folder-after-failed-delete' })
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('keeps retrying through a network failure during a deletion and updates progress once the deletion fails', async () => {
    const deletion = deferred<void>()
    mockedGetTaskStatus
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'processing',
        progress: 55,
        current_step: 'chapters',
        result: null,
      } as never)
      .mockResolvedValueOnce({
        task_id: 'task-1',
        status: 'completed',
        progress: 100,
        short_id: 'folder-recovered',
        result: null,
      } as never)
    const { deps, getState } = createStatefulDeps([
      { id: 'gen-1', stages: [{ name: 'slides', status: 'processing', progress: 0 }] },
    ])
    deps.generationTasks.runDeletion('gen-1', () => deletion.promise).catch(() => undefined)
    const resultPromise = watchTaskWithStage('task-1', 'slides', 'gen-1', deps)
    await vi.advanceTimersByTimeAsync(10)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing', progress: 0 }])

    deletion.reject(new Error('delete failed'))
    await vi.advanceTimersByTimeAsync(0)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing', currentStep: 'reconnecting' }])

    await vi.advanceTimersByTimeAsync(2100)
    expect(getState()[0].stages).toMatchObject([{ status: 'processing', progress: 55, currentStep: 'chapters' }])

    await vi.advanceTimersByTimeAsync(3000)
    const result = await resultPromise
    expect(result.success).toBe(true)
    expect(mockedGetTaskStatus).toHaveBeenCalledTimes(3)
  })
})
