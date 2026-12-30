import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../services/api/client'
import type { TaskStatus } from '../../services/api/types'
import { TaskFailed } from '../../lib/pollTask'
import { pollCheatSheetTask } from './pollCheatSheetTask'

const status = (overrides: Partial<TaskStatus>): TaskStatus => ({
  task_id: 't1',
  type: 'cheatsheet_generation',
  status: 'processing',
  progress: 0,
  created_at: '',
  updated_at: '',
  model: 'm',
  original_filename: '',
  ...overrides,
})

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('pollCheatSheetTask', () => {
  it('reports progress until the task completes and returns the sheet id', async () => {
    const getStatus = vi
      .fn()
      .mockResolvedValueOnce(status({ status: 'pending' }))
      .mockResolvedValueOnce(status({ progress: 30, current_step: 'writing' }))
      .mockResolvedValueOnce(status({ status: 'completed', progress: 100, result: { sheet_id: 's1' } }))
    const onProgress = vi.fn()

    const done = pollCheatSheetTask('t1', { getStatus, onProgress, signal: new AbortController().signal })
    await vi.runAllTimersAsync()

    await expect(done).resolves.toBe('s1')
    expect(getStatus).toHaveBeenCalledTimes(3)
    expect(onProgress).toHaveBeenCalledWith({ step: 'writing', percent: 30 })
  })

  it('throws the task error message when the task fails', async () => {
    const getStatus = vi.fn().mockResolvedValue(status({ status: 'failed', error_message: 'upstream down' }))

    const done = pollCheatSheetTask('t1', { getStatus, onProgress: vi.fn(), signal: new AbortController().signal })
    const outcome = expect(done).rejects.toThrow(new TaskFailed('upstream down'))
    await vi.runAllTimersAsync()

    await outcome
  })

  it.each(['cancelled', 'timed_out'])('treats %s as a failure', async (state) => {
    const getStatus = vi.fn().mockResolvedValue(status({ status: state }))

    const done = pollCheatSheetTask('t1', { getStatus, onProgress: vi.fn(), signal: new AbortController().signal })
    const outcome = expect(done).rejects.toBeInstanceOf(TaskFailed)
    await vi.runAllTimersAsync()

    await outcome
  })

  it('rides out brief request failures and gives up after repeated ones', async () => {
    const getStatus = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('bad gateway', 502, 'Bad Gateway'))
      .mockResolvedValueOnce(status({ status: 'completed', result: { sheet_id: 's1' } }))

    const recovered = pollCheatSheetTask('t1', { getStatus, onProgress: vi.fn(), signal: new AbortController().signal })
    await vi.runAllTimersAsync()
    await expect(recovered).resolves.toBe('s1')

    const broken = vi.fn().mockRejectedValue(new ApiError('bad gateway', 502, 'Bad Gateway'))
    const giveUp = pollCheatSheetTask('t1', { getStatus: broken, onProgress: vi.fn(), signal: new AbortController().signal })
    const outcome = expect(giveUp).rejects.toBeInstanceOf(ApiError)
    await vi.runAllTimersAsync()
    await outcome
  })

  it('stops requesting once aborted', async () => {
    const controller = new AbortController()
    const getStatus = vi.fn().mockResolvedValue(status({}))

    const done = pollCheatSheetTask('t1', { getStatus, onProgress: vi.fn(), signal: controller.signal })
    const outcome = expect(done).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(2500)
    const calls = getStatus.mock.calls.length
    controller.abort()
    await vi.runAllTimersAsync()

    await outcome
    expect(getStatus.mock.calls.length).toBe(calls)
  })

  it('fails when a completed task names no sheet', async () => {
    const getStatus = vi.fn().mockResolvedValue(status({ status: 'completed', result: {} }))

    const done = pollCheatSheetTask('t1', { getStatus, onProgress: vi.fn(), signal: new AbortController().signal })
    const outcome = expect(done).rejects.toBeInstanceOf(TaskFailed)
    await vi.runAllTimersAsync()

    await outcome
  })
})
