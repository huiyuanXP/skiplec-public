import { act, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from '../../lib/accountSession'
import { ApiError } from '../../services/api'
import { REPORT_INTERVAL_MS } from '../HtmlNotes/readingProgressReport'
import { usePaperReadingProgress } from './usePaperReadingProgress'

const api = vi.hoisted(() => ({
  getPaperProgress: vi.fn(),
  reportPaperReading: vi.fn(),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))

function createScroller(values: { scrollTop?: number; scrollHeight?: number; clientHeight?: number } = {}) {
  const state = {
    scrollTop: values.scrollTop ?? 0,
    scrollHeight: values.scrollHeight ?? 1000,
    clientHeight: values.clientHeight ?? 200,
  }
  const element = document.createElement('div')
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => state.scrollTop,
    set: (value: number) => {
      state.scrollTop = value
    },
  })
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    get: () => state.scrollHeight,
  })
  Object.defineProperty(element, 'clientHeight', {
    configurable: true,
    get: () => state.clientHeight,
  })
  document.body.appendChild(element)
  return { element, state }
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

async function flush() {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve()
  })
}

const createdAt = '2026-12-05T09:00:00.123456Z'
const reuploadedAt = '2026-12-05T10:00:00.123456Z'

function renderProgress(overrides: { paperId?: string | null; createdAt?: string; enabled?: boolean } = {}) {
  const scroller = createScroller()
  const scrollerRef = { current: scroller.element as HTMLElement | null }
  const view = renderHook(
    (props: { paperId: string | null; createdAt?: string; enabled: boolean; remeasureKey: string }) =>
      usePaperReadingProgress({ createdAt, ...props, scrollerRef }),
    {
      initialProps: {
        paperId: 'p1',
        enabled: true,
        remeasureKey: 'k1',
        ...overrides,
      },
    },
  )
  return { ...view, scroller, scrollerRef }
}

beforeEach(() => {
  vi.useFakeTimers()
  window.localStorage.clear()
  setAccountSession('alice')
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  api.getPaperProgress.mockReset().mockImplementation(async (paperId: string) => ({
    paper_id: paperId,
    read_fraction: 0,
    opened: false,
  }))
  api.reportPaperReading.mockReset().mockImplementation(async (paperId: string, value: number) => ({
    paper_id: paperId,
    read_fraction: value,
    opened: true,
  }))
})

afterEach(() => {
  setAccountSession(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('usePaperReadingProgress', () => {
  it('shows the current position even when the server has a higher saved value', async () => {
    api.getPaperProgress.mockResolvedValue({ paper_id: 'p1', read_fraction: 0.6, opened: true })
    const { result, scroller } = renderProgress()
    await flush()

    expect(result.current.position).toBe(0)
    expect(api.reportPaperReading).toHaveBeenCalledWith('p1', 0.2, {})

    scroller.state.scrollTop = 600
    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(0.75)
    expect(api.reportPaperReading).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(REPORT_INTERVAL_MS)
    })
    await flush()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.8, {})
  })

  it('follows the viewport from top to bottom and back while reporting the furthest point', async () => {
    const { result, scroller } = renderProgress()
    await flush()
    expect(result.current.position).toBe(0)
    scroller.state.scrollTop = 800
    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(1)
    scroller.state.scrollTop = 0
    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(0)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 1])
  })

  it('throttles several scrolls into one report carrying the furthest position', async () => {
    api.getPaperProgress.mockResolvedValue({ paper_id: 'p1', read_fraction: 0.2, opened: true })
    const { result, scroller } = renderProgress()
    await flush()
    expect(api.reportPaperReading).toHaveBeenCalledTimes(1)

    scroller.state.scrollTop = 300
    fireEvent.scroll(scroller.element)
    scroller.state.scrollTop = 600
    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(0.75)
    expect(api.reportPaperReading).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(REPORT_INTERVAL_MS)
    })
    await flush()
    expect(api.reportPaperReading).toHaveBeenCalledTimes(2)
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.8, {})

    scroller.state.scrollTop = 200
    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(0.25)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenCalledTimes(2)
  })

  it('keeps the furthest position after a failed report and succeeds on the next attempt', async () => {
    api.reportPaperReading.mockRejectedValueOnce(new Error('offline'))
    const { result, scroller } = renderProgress()
    await flush()
    expect(result.current.position).toBe(0)
    expect(api.reportPaperReading).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(REPORT_INTERVAL_MS)
    })
    await flush()
    expect(api.reportPaperReading).toHaveBeenCalledTimes(2)
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.2, {})

    scroller.state.scrollTop = 600
    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(0.75)
    await act(async () => {
      vi.advanceTimersByTime(REPORT_INTERVAL_MS)
    })
    await flush()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.8, {})
  })

  it('keeps fast paper switches apart and flushes the previous paper before leaving it', async () => {
    const first = deferred<{ paper_id: string; read_fraction: number; opened: boolean }>()
    const second = deferred<{ paper_id: string; read_fraction: number; opened: boolean }>()
    api.getPaperProgress.mockImplementation((paperId: string) => (paperId === 'p1' ? first.promise : second.promise))
    const { result, scroller, rerender } = renderProgress()
    await flush()

    scroller.state.scrollTop = 300
    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(0.38)

    scroller.state.scrollTop = 0
    rerender({ paperId: 'p2', enabled: true, remeasureKey: 'k1' })
    await flush()
    expect(api.reportPaperReading).toHaveBeenCalledWith('p1', 0.5, { keepalive: true })
    expect(result.current.position).toBe(0)

    await act(async () => {
      first.resolve({ paper_id: 'p1', read_fraction: 0.9, opened: true })
      await Promise.resolve()
    })
    await flush()
    expect(result.current.position).toBe(0)

    await act(async () => {
      second.resolve({ paper_id: 'p2', read_fraction: 0.1, opened: true })
      await Promise.resolve()
    })
    await flush()
    expect(result.current.position).toBe(0)

    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'k1' })
    await flush()
    expect(result.current.position).toBe(0)
  })

  it('skips papers left before the body or its viewport was ready', async () => {
    const { scroller, rerender, unmount } = renderProgress({ enabled: false })
    scroller.state.clientHeight = 0
    rerender({ paperId: 'p2', enabled: true, remeasureKey: 'k2' })
    await flush()
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    unmount()
    expect(api.getPaperProgress).not.toHaveBeenCalled()
    expect(api.reportPaperReading).not.toHaveBeenCalled()
  })

  it('persists the measurement before sending and clears only confirmed progress across visits', async () => {
    const first = renderProgress()
    await flush()
    expect(localStorage.length).toBe(0)
    first.scroller.state.scrollTop = 400
    fireEvent.scroll(first.scroller.element)
    expect(localStorage.length).toBeGreaterThan(0)
    api.reportPaperReading.mockRejectedValueOnce(new Error('offline'))
    first.unmount()
    await flush()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.6, { keepalive: true })

    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000)
    const other = renderProgress({ paperId: 'p2' })
    await flush()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p2', 0.2, {})
    other.unmount()
    const reopened = renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(reopened.result.current.position).toBe(0)
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.6, {})
    expect(localStorage.length).toBe(0)
  })

  it('retains a measurement until a write or a later read confirms the full value', async () => {
    const first = renderProgress()
    await flush()
    first.scroller.state.scrollTop = 400
    fireEvent.scroll(first.scroller.element)
    api.reportPaperReading.mockResolvedValueOnce({ paper_id: 'p1', read_fraction: 0.4, opened: true })
    first.unmount()
    await flush()
    expect(localStorage.length).toBeGreaterThan(0)

    api.getPaperProgress.mockResolvedValueOnce({ paper_id: 'p1', read_fraction: 0.8, opened: true })
    renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6])
    expect(localStorage.length).toBe(0)
  })

  it('keeps a rejected measurement when a late read confirms less', async () => {
    const read = deferred<{ paper_id: string; read_fraction: number; opened: boolean }>()
    api.getPaperProgress.mockReturnValueOnce(read.promise)
    api.reportPaperReading.mockRejectedValueOnce(new ApiError('Forbidden', 403, 'Forbidden'))
    const first = renderProgress()
    await flush()
    read.resolve({ paper_id: 'p1', read_fraction: 0.1, opened: true })
    await flush()
    first.unmount()
    expect(localStorage.length).toBeGreaterThan(0)
  })

  it('keeps pending readings with their owner through sign-out and sign-in', async () => {
    const first = renderProgress()
    await flush()
    first.scroller.state.scrollTop = 400
    fireEvent.scroll(first.scroller.element)
    first.scroller.state.scrollTop = 0
    fireEvent.scroll(first.scroller.element)
    act(() => setAccountSession(null))
    act(() => setAccountSession('bob'))
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.2])
    act(() => setAccountSession('alice'))
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.6, {})
  })

  it('keeps a higher pending reading across another tab’s smaller write and late acknowledgement', async () => {
    const first = renderProgress()
    const second = renderProgress()
    await flush()
    const late = deferred<{ paper_id: string; read_fraction: number; opened: boolean }>()
    api.reportPaperReading.mockReturnValueOnce(late.promise)
    first.scroller.state.scrollTop = 200
    fireEvent.scroll(first.scroller.element)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    second.scroller.state.scrollTop = 600
    fireEvent.scroll(second.scroller.element)
    first.scroller.state.scrollTop = 400
    fireEvent.scroll(first.scroller.element)
    late.resolve({ paper_id: 'p1', read_fraction: 0.4, opened: true })
    await flush()
    first.unmount()
    await flush()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.6, { keepalive: true })
    api.reportPaperReading.mockRejectedValueOnce(new Error('offline'))
    second.unmount()
    await flush()
    renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.8, {})
    expect(localStorage.length).toBe(0)
  })

  async function trashWithPendingProgress() {
    const { result, scroller, rerender, unmount } = renderProgress()
    await flush()
    scroller.state.scrollTop = 400
    fireEvent.scroll(scroller.element)
    api.reportPaperReading.mockRejectedValueOnce(new ApiError('Storage unavailable', 503, 'Service Unavailable'))
    await result.current.flushBeforeDelete('p1', createdAt)
    result.current.pauseAfterDelete('p1', createdAt)
    rerender({ paperId: null, enabled: false, remeasureKey: '' })
    return { scroller, rerender, unmount }
  }

  it('recovers in memory when the browser blocks storage', async () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError')
    })
    const { unmount } = await trashWithPendingProgress()
    unmount()
    const reopened = renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.6, {})
    reopened.scroller.state.scrollTop = 800
    fireEvent.scroll(reopened.scroller.element)
    expect(reopened.result.current.position).toBe(1)
    reopened.unmount()
    await flush()
  })

  it('recovers the pending reading when a restored paper stays unopened for eight days', async () => {
    const { unmount } = await trashWithPendingProgress()
    unmount()
    expect(localStorage.length).toBeGreaterThan(0)
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000)
    renderProgress({ paperId: 'p2' })
    await flush()
    expect(api.reportPaperReading.mock.calls.map(([id]) => id)).toEqual(['p1', 'p1', 'p2'])
    api.getPaperProgress.mockResolvedValueOnce({ paper_id: 'p1', read_fraction: 0.2, opened: true })
    renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.6, {})
    expect(localStorage.length).toBe(0)
  })

  it('starts a new upload at its own reading after a failed flush and permanent deletion', async () => {
    const { unmount } = await trashWithPendingProgress()
    unmount()
    renderProgress({ createdAt: reuploadedAt })
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6, 0.2])
  })

  it('stops the old visit before measuring a replacement under the same id', async () => {
    const { scroller, rerender, unmount } = renderProgress()
    await flush()
    scroller.state.scrollTop = 400
    fireEvent.scroll(scroller.element)
    scroller.state.scrollTop = 0
    rerender({ paperId: 'p1', createdAt: reuploadedAt, enabled: true, remeasureKey: 'k1' })
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    unmount()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.2])
  })

  it('discards retries for the earlier upload when deleting its replacement from the list', async () => {
    const { scroller, rerender, result, unmount } = renderProgress()
    await flush()
    scroller.state.scrollTop = 400
    fireEvent.scroll(scroller.element)
    api.reportPaperReading.mockRejectedValueOnce(new Error('offline'))
    rerender({ paperId: 'p2', enabled: false, remeasureKey: 'k2' })
    await flush()
    await result.current.flushBeforeDelete('p1', reuploadedAt)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    unmount()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6])
  })

  it.each([
    { action: 'restore', openedAt: createdAt, expected: 0.6 },
    { action: 'reupload', openedAt: reuploadedAt, expected: 0.2 },
  ])('handles $action after another tab deletes the paper and the reader gets a 404', async ({ openedAt, expected }) => {
    const reader = renderProgress()
    await flush()
    const deleter = renderProgress()
    await flush()
    await deleter.result.current.flushBeforeDelete('p1', createdAt)
    deleter.result.current.pauseAfterDelete('p1', createdAt)
    deleter.unmount()
    api.reportPaperReading.mockRejectedValueOnce(new ApiError('Deleted', 404, 'Not Found'))
    reader.scroller.state.scrollTop = 400
    fireEvent.scroll(reader.scroller.element)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS * 3))
    reader.unmount()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.2, 0.6])

    renderProgress({ createdAt: openedAt })
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', expected, {})
  })

  it('retries a forbidden reading once per visit and keeps later measurements until access returns', async () => {
    const first = renderProgress()
    await flush()
    const forbidden = new ApiError('Forbidden', 403, 'Forbidden')
    api.reportPaperReading.mockRejectedValueOnce(forbidden).mockRejectedValueOnce(forbidden)
    first.scroller.state.scrollTop = 400
    fireEvent.scroll(first.scroller.element)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS * 3))
    first.unmount()
    const next = renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    next.scroller.state.scrollTop = 600
    fireEvent.scroll(next.scroller.element)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS * 3))
    next.unmount()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6, 0.6])
    renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.8, {})
    expect(localStorage.length).toBe(0)
  })

  it('sends the pending value once even when leaving before the rejection arrives', async () => {
    const first = await trashWithPendingProgress()
    first.unmount()
    const reply = deferred<never>()
    api.reportPaperReading.mockReturnValueOnce(reply.promise)
    const next = renderProgress()
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    window.dispatchEvent(new Event('pagehide'))
    next.unmount()
    reply.reject(new ApiError('Forbidden', 403, 'Forbidden'))
    await flush()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6, 0.6])
  })

  it('keeps retries paused through a late progress read, pagehide and unmount while trashed', async () => {
    const read = deferred<{ paper_id: string; read_fraction: number; opened: boolean }>()
    api.getPaperProgress.mockReturnValueOnce(read.promise)
    const { unmount } = await trashWithPendingProgress()
    read.resolve({ paper_id: 'p1', read_fraction: 0.2, opened: true })
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    window.dispatchEvent(new Event('pagehide'))
    unmount()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6])
  })

  it.each([
    { saved: 0.2, scrollTop: 0, reports: [0.2, 0.6, 0.6] },
    { saved: 0.8, scrollTop: 0, reports: [0.2, 0.6] },
    { saved: 0.7, scrollTop: 600, reports: [0.2, 0.6, 0.8] },
  ])('merges saved $saved and scrollTop $scrollTop on reopen', async ({ saved, scrollTop, reports }) => {
    const { scroller, rerender, unmount } = await trashWithPendingProgress()
    api.getPaperProgress.mockResolvedValueOnce({ paper_id: 'p1', read_fraction: saved, opened: true })
    scroller.state.scrollTop = scrollTop
    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'reopened' })
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS * 2))
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual(reports)
    unmount()
    expect(api.reportPaperReading).toHaveBeenCalledTimes(reports.length)
  })

  it('tracks a reopened paper after a 404 even when loading progress fails', async () => {
    api.reportPaperReading.mockRejectedValueOnce(new ApiError('Deleted', 404, 'Not Found'))
    const { scroller, rerender, unmount } = renderProgress()
    await flush()
    scroller.state.scrollTop = 400
    fireEvent.scroll(scroller.element)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenCalledTimes(1)
    rerender({ paperId: null, enabled: false, remeasureKey: '' })
    api.getPaperProgress.mockRejectedValueOnce(new Error('offline'))
    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'reopened' })
    await flush()
    scroller.state.scrollTop = 800
    fireEvent.scroll(scroller.element)
    unmount()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 1, { keepalive: true })
  })

  it('ignores a late 404 from a previous visit to the same paper', async () => {
    const previous = deferred<never>()
    const { scroller, rerender, unmount } = renderProgress()
    await flush()
    api.reportPaperReading.mockReturnValueOnce(previous.promise)
    scroller.state.scrollTop = 400
    fireEvent.scroll(scroller.element)
    rerender({ paperId: null, enabled: false, remeasureKey: '' })
    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'reopened' })
    await flush()
    previous.reject(new ApiError('Deleted', 404, 'Not Found'))
    await flush()
    scroller.state.scrollTop = 800
    fireEvent.scroll(scroller.element)
    unmount()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 1, { keepalive: true })
  })

  it('keeps a deleted upload paused when its initial progress read arrives after a 404', async () => {
    const read = deferred<{ paper_id: string; read_fraction: number; opened: boolean }>()
    api.getPaperProgress.mockReturnValueOnce(read.promise)
    api.reportPaperReading.mockRejectedValueOnce(new ApiError('Deleted', 404, 'Not Found'))
    const { scroller, unmount } = renderProgress()
    await flush()
    read.resolve({ paper_id: 'p1', read_fraction: 0.2, opened: true })
    await flush()
    scroller.state.scrollTop = 800
    fireEvent.scroll(scroller.element)
    const replacement = renderProgress({ createdAt: reuploadedAt })
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    unmount()
    replacement.unmount()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.2])
  })

  it('stops a scheduled replay when the progress lookup already reports a missing paper', async () => {
    const first = await trashWithPendingProgress()
    first.unmount()
    api.getPaperProgress.mockRejectedValueOnce(new ApiError('Deleted', 404, 'Not Found'))
    const stale = renderProgress()
    await flush()
    renderProgress({ createdAt: reuploadedAt })
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    stale.unmount()
    expect(api.reportPaperReading.mock.calls.map(([, value]) => value)).toEqual([0.2, 0.6, 0.2])
  })

  it('reports nothing while the body is not readable and flushes on pagehide and unmount', async () => {
    const { result, scroller, rerender, unmount } = renderProgress({ enabled: false })
    await flush()
    expect(api.reportPaperReading).not.toHaveBeenCalled()

    fireEvent.scroll(scroller.element)
    expect(result.current.position).toBe(0)

    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'k1' })
    await flush()
    expect(api.reportPaperReading).toHaveBeenCalledWith('p1', 0.2, {})

    scroller.state.scrollTop = 300
    fireEvent.scroll(scroller.element)
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(api.reportPaperReading).toHaveBeenCalledWith('p1', 0.5, { keepalive: true })

    scroller.state.scrollTop = 600
    fireEvent.scroll(scroller.element)
    unmount()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.8, { keepalive: true })
  })

  it('measures the new height after the layout changes', async () => {
    api.getPaperProgress.mockResolvedValue({ paper_id: 'p1', read_fraction: 0.2, opened: true })
    const { result, scroller, rerender } = renderProgress()
    await flush()
    expect(result.current.position).toBe(0)

    scroller.state.scrollTop = 100
    scroller.state.scrollHeight = 400
    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'k2' })
    await flush()
    expect(result.current.position).toBe(0.5)
    await act(async () => {
      vi.advanceTimersByTime(REPORT_INTERVAL_MS)
    })
    await flush()
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 0.75, {})

    scroller.state.scrollHeight = 2000
    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'k3' })
    await flush()
    expect(result.current.position).toBe(0.06)

    scroller.state.scrollTop = 0
    scroller.state.scrollHeight = 200
    rerender({ paperId: 'p1', enabled: true, remeasureKey: 'k4' })
    expect(result.current.position).toBe(1)
    await act(() => vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS))
    expect(api.reportPaperReading).toHaveBeenLastCalledWith('p1', 1, {})
  })
})
