import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from '../lib/accountSession'
import { ApiError } from '../services/api/client'
import { refreshKnowledge, useNoteSuggestions } from './useNoteSuggestions'

const api = vi.hoisted(() => ({ scanNoteSuggestions: vi.fn(), getTaskStatus: vi.fn() }))
vi.mock('../services/api', () => ({ apiService: api }))

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const update = vi.fn()

function mount(id = 'note') {
  return renderHook(({ id, version }) => useNoteSuggestions(id, version, update), {
    initialProps: { id, version: 7 },
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  api.scanNoteSuggestions.mockResolvedValue({ state: 'running', job_id: 'job' })
  api.getTaskStatus.mockResolvedValue({ status: 'processing', progress: 20, current_step: 'first' })
})

afterEach(() => {
  setAccountSession(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

describe('note suggestion scans', () => {
  it('refreshes once per changed progress or step and once on completion', async () => {
    mount()
    await advance(1999)
    expect(api.scanNoteSuggestions).toHaveBeenCalledWith('note', { changed: false }, expect.any(AbortSignal))
    expect(api.getTaskStatus).not.toHaveBeenCalled()
    await advance(1)
    expect(api.getTaskStatus).toHaveBeenCalledWith('job', expect.any(AbortSignal))
    expect(update).toHaveBeenCalledTimes(1)
    await advance(2000)
    expect(update).toHaveBeenCalledTimes(1)
    api.getTaskStatus.mockResolvedValue({ status: 'processing', progress: 20, current_step: 'second' })
    await advance(2000)
    expect(update).toHaveBeenCalledTimes(2)
    api.getTaskStatus.mockResolvedValue({ status: 'processing', progress: 80, current_step: 'second' })
    await advance(2000)
    expect(update).toHaveBeenCalledTimes(3)
    api.getTaskStatus.mockResolvedValue({ status: 'completed', progress: 80, current_step: 'second' })
    api.scanNoteSuggestions.mockResolvedValue({ state: 'idle', job_id: null })
    await advance(6000)
    expect(update).toHaveBeenCalledTimes(4)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(5)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
    expect(api.scanNoteSuggestions).toHaveBeenLastCalledWith('note', { changed: false }, expect.any(AbortSignal))
  })

  it('requests again after completion so saves made during the scan are processed', async () => {
    api.scanNoteSuggestions.mockResolvedValueOnce({ state: 'running', job_id: 'job' })
      .mockResolvedValue({ state: 'idle', job_id: null })
    mount()
    await advance(2000)
    api.getTaskStatus.mockResolvedValueOnce({ status: 'completed', progress: 100 })
    await advance(2000)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
    expect(api.scanNoteSuggestions).toHaveBeenLastCalledWith('note', { changed: false }, expect.any(AbortSignal))
    expect(api.getTaskStatus).toHaveBeenCalledTimes(2)
    await advance(10000)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('does not request again after a failed scan', async () => {
    mount()
    await advance(2000)
    api.getTaskStatus.mockResolvedValueOnce({ status: 'failed', progress: 100 })
    await advance(2000)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(1)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(2)
    await advance(10000)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(1)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('scans once for two views and refreshes each view when the note enters off', async () => {
    api.scanNoteSuggestions.mockResolvedValue({ state: 'off', job_id: null })
    const reader = mount()
    const edit = mount()
    await advance(0)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(1)
    expect(api.scanNoteSuggestions).toHaveBeenCalledWith('note', { changed: false }, expect.any(AbortSignal))
    expect(update).toHaveBeenCalledTimes(2)
    expect(reader.result.current.status).toBe('off')
    expect(edit.result.current.status).toBe('off')
  })

  it('keeps a manual enable through a save delay and retry while a poll is in flight', async () => {
    let finish!: (status: { status: string; progress: number; current_step: string }) => void
    api.getTaskStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const view = mount()
    await advance(2000)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(1)

    act(() => view.result.current.enable())
    expect(view.result.current.status).toBe('running')
    act(() => view.result.current.retry())
    expect(view.result.current.status).toBe('running')
    view.rerender({ id: 'note', version: 8 })
    await advance(20000)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(1)
    expect(view.result.current.status).toBe('running')

    finish({ status: 'processing', progress: 20, current_step: 'first' })
    await advance(0)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
    expect(api.scanNoteSuggestions).toHaveBeenLastCalledWith(
      'note', { changed: true, enable: true }, expect.any(AbortSignal),
    )
    expect(view.result.current.status).toBe('running')
  })

  it('shows an enable failure as idle and clears it on the next enable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    api.scanNoteSuggestions.mockResolvedValueOnce({ state: 'idle', job_id: null })
    const view = mount()
    await advance(0)
    expect(view.result.current.status).toBe('idle')

    const message = "Endpoint 'lab' is disabled. Enable it or choose another endpoint."
    api.scanNoteSuggestions.mockRejectedValueOnce(new ApiError(message, 422, 'Unprocessable Entity'))
    act(() => view.result.current.enable())
    await advance(0)
    expect(view.result.current.failure).toBe(message)
    expect(view.result.current.status).toBe('idle')

    let finish!: (value: { state: 'running'; job_id: string }) => void
    api.scanNoteSuggestions.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    act(() => view.result.current.enable())
    expect(view.result.current.failure).toBeNull()
    expect(view.result.current.status).toBe('running')
    finish({ state: 'running', job_id: 'job-2' })
    await advance(0)
    expect(view.result.current.status).toBe('running')
    expect(warn).toHaveBeenCalled()
  })

  it('shares a job between surfaces, pauses when hidden and stops with its last subscriber', async () => {
    const reader = mount()
    const edit = mount()
    await advance(2000)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(1)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledTimes(2)
    reader.unmount()
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await advance(10000)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await advance(0)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(2)
    edit.unmount()
    await advance(5000)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(2)
  })

  it('aborts an in-flight poll and discards a pending save when changing notes', async () => {
    let finish!: (status: { status: string }) => void
    api.getTaskStatus.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const view = mount()
    view.rerender({ id: 'note', version: 8 })
    await advance(2000)
    const signal = api.getTaskStatus.mock.calls[0][1]
    api.scanNoteSuggestions.mockResolvedValue({ state: 'idle', job_id: null })
    view.rerender({ id: 'other', version: 1 })
    expect(signal.aborted).toBe(true)
    finish({ status: 'completed' })
    await advance(25000)
    expect(api.scanNoteSuggestions.mock.calls.map(([id, options]) => [id, options])).toEqual([
      ['note', { changed: false }], ['other', { changed: false }],
    ])
    expect(api.getTaskStatus).toHaveBeenCalledTimes(1)
    expect(update).not.toHaveBeenCalled()
  })

  it('coalesces successive saved versions for 20 seconds after the last change', async () => {
    api.scanNoteSuggestions.mockResolvedValue({ state: 'idle', job_id: null })
    const view = mount()
    await advance(21000)
    view.rerender({ id: 'note', version: 8 })
    await advance(19000)
    view.rerender({ id: 'note', version: 9 })
    await advance(19999)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(1)
    await advance(1)
    expect(api.scanNoteSuggestions).toHaveBeenLastCalledWith('note', { changed: true }, expect.any(AbortSignal))
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
    expect(api.getTaskStatus).not.toHaveBeenCalled()
  })

  it('warns on request failure without clearing existing highlights', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    api.scanNoteSuggestions.mockRejectedValueOnce(new Error('offline'))
    mount()
    await advance(5000)
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: 'offline' }))
    expect(update).not.toHaveBeenCalled()
  })

  it('shows a dispatch rejection and clears it on the next successful request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const message = "Endpoint 'lab' is disabled. Enable it or choose another endpoint."
    api.scanNoteSuggestions.mockRejectedValueOnce(new ApiError(message, 422, 'Unprocessable Entity'))
    const view = mount()
    await advance(5000)
    expect(view.result.current.failure).toBe(message)

    api.scanNoteSuggestions.mockResolvedValueOnce({ state: 'idle', job_id: null })
    view.rerender({ id: 'note', version: 8 })
    await advance(20000)
    expect(view.result.current.failure).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('does not treat a network failure without a status code as a reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    api.scanNoteSuggestions.mockRejectedValueOnce(new ApiError('Network error', 0, 'Network Error'))
    const view = mount()
    await advance(5000)
    expect(view.result.current.failure).toBeNull()
    expect(view.result.current.status).toBe('idle')
    expect(warn).toHaveBeenCalled()
  })

  it('shows the error reported after the failure limit and clears it when a scan restarts', async () => {
    api.scanNoteSuggestions.mockResolvedValueOnce({
      state: 'idle',
      job_id: null,
      error: 'Term extraction failed for some passages: The model call failed: upstream 500',
    })
    const view = mount()
    await advance(5000)
    expect(view.result.current.failure).toBe(
      'Term extraction failed for some passages: The model call failed: upstream 500',
    )

    api.scanNoteSuggestions.mockResolvedValueOnce({ state: 'running', job_id: 'job' })
    view.rerender({ id: 'note', version: 8 })
    await advance(20000)
    expect(view.result.current.failure).toBeNull()
  })

  it.each(['failed', 'error', 'timed_out'])('shows the task error when the task ends as %s', async (status) => {
    const message = 'Term extraction failed for some passages: The model call failed: upstream 500'
    mount()
    await advance(2000)
    api.getTaskStatus.mockResolvedValueOnce({ status, progress: 100, error_message: message })
    await advance(2000)
    // The hook re-rendered through the scan listener; read the shared reason from a second view.
    const view = mount()
    expect(view.result.current.failure).toBe(message)
  })

  it('clears the task error after the next successful task completes', async () => {
    const message = 'Term extraction failed for some passages: The model call failed: upstream 500'
    const view = mount()
    await advance(2000)
    api.getTaskStatus.mockResolvedValueOnce({ status: 'failed', progress: 100, error_message: message })
    await advance(2000)
    expect(view.result.current.failure).toBe(message)

    api.scanNoteSuggestions.mockResolvedValueOnce({ state: 'running', job_id: 'job-2' })
    view.rerender({ id: 'note', version: 8 })
    await advance(20000)
    expect(view.result.current.failure).toBeNull()
    api.getTaskStatus.mockResolvedValueOnce({ status: 'completed', progress: 100 })
    api.scanNoteSuggestions.mockResolvedValueOnce({ state: 'idle', job_id: null })
    await advance(2000)
    expect(view.result.current.failure).toBeNull()
  })

  it('clears the shared reason when switching notes or accounts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const message = "Endpoint 'lab' is disabled. Enable it or choose another endpoint."
    api.scanNoteSuggestions.mockRejectedValueOnce(new ApiError(message, 422, 'Unprocessable Entity'))
    const view = mount()
    await advance(5000)
    expect(view.result.current.failure).toBe(message)

    api.scanNoteSuggestions.mockResolvedValue({ state: 'idle', job_id: null })
    view.rerender({ id: 'other', version: 1 })
    expect(view.result.current.failure).toBeNull()

    api.scanNoteSuggestions.mockRejectedValueOnce(new ApiError(message, 422, 'Unprocessable Entity'))
    view.rerender({ id: 'note', version: 1 })
    await advance(5000)
    expect(view.result.current.failure).toBe(message)
    act(() => setAccountSession('another'))
    expect(view.result.current.failure).toBeNull()
    await advance(5000)
    expect(warn).toHaveBeenCalled()
  })

  it('shares a failure between two views of the same note', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const message = "Endpoint 'lab' is disabled. Enable it or choose another endpoint."
    api.scanNoteSuggestions.mockRejectedValueOnce(new ApiError(message, 422, 'Unprocessable Entity'))
    const reader = mount()
    await advance(5000)
    const edit = mount()
    expect(reader.result.current.failure).toBe(message)
    expect(edit.result.current.failure).toBe(message)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('refreshes every open note of the current account without requesting a scan', async () => {
    api.scanNoteSuggestions.mockResolvedValue({ state: 'idle', job_id: null })
    mount('note')
    mount('other')
    await advance(0)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
    expect(update).not.toHaveBeenCalled()

    act(() => refreshKnowledge())

    expect(update).toHaveBeenCalledTimes(2)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
  })

  it('refreshes the newly open note when undoing a decision from a closed note', async () => {
    const view = mount()
    const notify = view.result.current.refresh
    view.rerender({ id: 'other', version: 1 })
    const restored = { state: 'suggested' as const, suggestion_id: 's1', point: null }
    act(() => notify(restored))
    expect(update).toHaveBeenCalledWith(restored)
  })

  it('keeps following the same job through a temporary outage', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    api.getTaskStatus.mockRejectedValue(new Error('offline'))
    mount()
    await advance(6000)
    expect(warn).toHaveBeenCalledTimes(3)
    api.getTaskStatus.mockResolvedValue({ status: 'completed', progress: 100 })
    api.scanNoteSuggestions.mockResolvedValue({ state: 'idle', job_id: null })
    await advance(4000)
    expect(update).toHaveBeenCalledTimes(1)
    expect(api.getTaskStatus).toHaveBeenCalledTimes(4)
    expect(api.scanNoteSuggestions).toHaveBeenCalledTimes(2)
  })
})
