import { Editor, getSchema } from '@tiptap/core'
import { EditorState } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { StrictMode } from 'react'
import { act, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../services/api'
import type { ReadingReport, ReadingSaved } from '../../services/api/progressApi'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { getDefaultExtensions } from '@/components/TiptapEditor/extensions'
import { htmlToMarkdown, markdownToEditorHtml } from '@/utils/markdownConverter'
import { measureReadingProgress, type ReadingMeasurement } from './readingProgress'
import { REPORT_INTERVAL_MS, useReadingProgress } from './useReadingProgress'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const { api } = vi.hoisted(() => ({ api: { reportReading: vi.fn() } }))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))

const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const NOTE = 'first note text'
const DIGEST = sha256Hex(NOTE)
const NOTE_TWO = 'second note text'
const DIGEST_TWO = sha256Hex(NOTE_TWO)

const schema = getSchema([StarterKit, Image])
function documentOf(titles: string[], bodies: string[]) {
  return schema.node('doc', null, titles.flatMap((title, index) => [
    schema.node('heading', { level: 2 }, schema.text(title)),
    bodies[index].endsWith('.png')
      ? schema.node('image', { src: bodies[index] })
      : schema.node('paragraph', null, schema.text(bodies[index])),
  ]))
}

const measure = (overrides: Partial<ReadingMeasurement> = {}): ReadingMeasurement => ({
  position: 0.2,
  furthest: 0.3,
  titles: ['One', 'Two', 'Three'],
  chapters: [{ index: 0, read: 0.5 }],
  ...overrides,
})

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const serverChapters = (...reads: number[]) => reads.map((read_fraction, index) => ({ index, read_fraction }))

beforeEach(() => {
  vi.useFakeTimers()
  api.reportReading.mockReset()
  api.reportReading.mockImplementation(async (_taskId: string, report: ReadingReport): Promise<ReadingSaved> => ({
    success: true,
    furthest_fraction: report.furthest_fraction,
    chapters: Array.from({ length: report.chapter_count }, (_, index) =>
      report.chapters.find((chapter) => chapter.index === index) ?? { index, read_fraction: 0 },
    ),
    note_digest: report.note_digest,
  }))
})

afterEach(() => {
  vi.useRealTimers()
})

const flushPromises = async () => {
  await act(async () => {
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve()
  })
}

describe('useReadingProgress', () => {
  it('reports the first measurement of a note at once with its digest and asks the server to read its chapters', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))

    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.3,
        chapters: [{ index: 0, read_fraction: 0.5 }],
        note_digest: DIGEST,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
  })

  it('feeds the views at every measurement and seeds them from the server answer', async () => {
    api.reportReading.mockResolvedValue({
      success: true,
      furthest_fraction: 0.9,
      chapters: serverChapters(0, 0, 1),
      note_digest: DIGEST,
    })
    const { result } = renderHook(() => useReadingProgress('t1'))

    act(() => result.current.onMeasure('t1', measure({ position: 0.25 }), NOTE))
    await flushPromises()

    expect(result.current.store.get()).toEqual({ taskId: 't1', position: 0.25, reads: [0, 0, 1] })
  })

  it('replaces the confirmed baseline while preserving growth measured during a request', async () => {
    const first = deferred<ReadingSaved>()
    api.reportReading.mockReturnValueOnce(first.promise)
    const { result } = renderHook(() => useReadingProgress('t1'))
    result.current.onMeasure('t1', measure(), NOTE)
    result.current.onMeasure('t1', measure({ chapters: [{ index: 1, read: 0.7 }] }), NOTE)
    first.resolve({
      success: true,
      furthest_fraction: 0.3,
      chapters: serverChapters(0.2, 0, 0),
      note_digest: DIGEST,
    })
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0.2, 0.7, 0])
  })

  it('sends later growth in one throttled report and skips reports with nothing new', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.4, chapters: [{ index: 0, read: 0.8 }] }), NOTE),
    )
    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 1, read: 0.2 }] }), NOTE),
    )
    expect(api.reportReading).not.toHaveBeenCalled()

    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [
          { index: 0, read_fraction: 0.8 },
          { index: 1, read_fraction: 0.2 },
        ],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      {},
    )

    api.reportReading.mockClear()
    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.1, chapters: [{ index: 0, read: 0.1 }] }), NOTE),
    )
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    expect(api.reportReading).not.toHaveBeenCalled()
  })

  it('ignores measurements of a note that is not open', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))

    act(() => result.current.onMeasure('t2', measure(), NOTE))
    await flushPromises()

    expect(api.reportReading).not.toHaveBeenCalled()
    expect(result.current.store.get().taskId).toBeNull()
  })

  it('sends what is unsent when the reader moves to another note', async () => {
    const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), {
      initialProps: { id: 't1' as string | null },
    })
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()
    act(() =>
      result.current.onMeasure('t1', measure({ chapters: [{ index: 0, read: 1 }], furthest: 0.6 }), NOTE),
    )

    rerender({ id: 't2' })
    act(() =>
      result.current.onMeasure('t2', measure({ chapters: [{ index: 1, read: 0.4 }] }), NOTE_TWO),
    )
    await flushPromises()
    await flushPromises()

    expect(api.reportReading).toHaveBeenNthCalledWith(
      1,
      't1',
      {
        furthest_fraction: 0.6,
        chapters: [{ index: 0, read_fraction: 1 }],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      { keepalive: true },
    )
    expect(api.reportReading).toHaveBeenNthCalledWith(
      2,
      't2',
      {
        furthest_fraction: 0.3,
        chapters: [{ index: 1, read_fraction: 0.4 }],
        note_digest: DIGEST_TWO,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
    expect(result.current.store.get().taskId).toBe('t2')
  })

  it('sends what is unsent when the page is hidden', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()
    act(() =>
      result.current.onMeasure('t1', measure({ chapters: [{ index: 0, read: 1 }], furthest: 0.7 }), NOTE),
    )

    act(() => void window.dispatchEvent(new Event('pagehide')))

    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.7,
        chapters: [{ index: 0, read_fraction: 1 }],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      { keepalive: true },
    )
  })

  it('stops reporting a note the server does not track', async () => {
    api.reportReading.mockRejectedValue(new ApiError('Note not found', 404, 'Not Found'))
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    act(() => result.current.onMeasure('t1', measure({ chapters: [{ index: 0, read: 1 }] }), NOTE))
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS * 3))

    expect(api.reportReading).not.toHaveBeenCalled()
    expect(result.current.store.get().reads[0]).toBe(1)
  })

  it('retries a failed first report on the interval, not once per measurement', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    api.reportReading.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    expect(warn).toHaveBeenCalled()
    api.reportReading.mockClear()

    for (let frame = 0; frame < 10; frame += 1) {
      act(() => result.current.onMeasure('t1', measure(), NOTE))
    }

    expect(api.reportReading).not.toHaveBeenCalled()
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    expect(api.reportReading).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('keeps unsent growth after a failed report and sends it with the next one', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    api.reportReading.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    expect(warn).toHaveBeenCalled()
    api.reportReading.mockClear()

    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))

    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.3,
        chapters: [{ index: 0, read_fraction: 0.5 }],
        note_digest: DIGEST,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
    warn.mockRestore()
  })

  it('drops a permanently rejected report and waits for new growth', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    api.reportReading.mockRejectedValueOnce(new ApiError('Unprocessable', 422, 'Unprocessable Entity'))
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalled()

    for (let rounds = 0; rounds < 3; rounds += 1) {
      await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
      await flushPromises()
    }
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    act(() => result.current.onMeasure('t1', measure({ furthest: 0.4, chapters: [{ index: 0, read: 1 }] }), NOTE))
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(2)
    expect(api.reportReading).toHaveBeenLastCalledWith(
      't1',
      {
        furthest_fraction: 0.4,
        chapters: [{ index: 0, read_fraction: 1 }],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      {},
    )
    warn.mockRestore()
  })

  it('shows a measurement with unsaved edits in the store and waits for the note text before reporting', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ position: 0.4, furthest: 0.5, chapters: [{ index: 0, read: 0.5 }] }),
        null,
      ),
    )
    await flushPromises()

    expect(api.reportReading).not.toHaveBeenCalled()
    expect(result.current.store.get()).toEqual({ taskId: 't1', position: 0.4, reads: [0.5, 0, 0] })

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ position: 0.4, furthest: 0.5, chapters: [{ index: 0, read: 0.5 }] }),
        NOTE,
      ),
    )
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [{ index: 0, read_fraction: 0.5 }],
        note_digest: DIGEST,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
  })

  it('reports only the furthest position while the note has unsaved edits', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ position: 0.3, furthest: 0.6, chapters: [{ index: 1, read: 0.8 }] }),
        null,
      ),
    )
    expect(result.current.store.get().reads).toEqual([0, 0.8, 0])
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      { furthest_fraction: 0.6, chapters: [], note_digest: DIGEST, chapter_count: 3 },
      {},
    )
  })

  it('sends the old body readings as earlier with the new body first report', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 0, read: 0.9 }] }), NOTE),
    )
    expect(api.reportReading).not.toHaveBeenCalled()

    act(() => result.current.onMeasure('t1', measure({ titles: ['A', 'B'], furthest: 0.3, chapters: [] }), NOTE_TWO))

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [],
        note_digest: DIGEST_TWO,
        chapter_count: 2,
        earlier: [{ note_digest: DIGEST, chapter_count: 3, chapters: [{ index: 0, read_fraction: 0.9 }] }],
      },
      {},
    )
  })

  it('pairs every earlier digest with its measured count while the first request is in flight', () => {
    api.reportReading.mockReturnValueOnce(deferred<ReadingSaved>().promise)
    const { result } = renderHook(() => useReadingProgress('t1'))
    const { onMeasure } = result.current
    onMeasure('t1', measure({ titles: ['A'] }), NOTE)
    onMeasure('t1', measure({ titles: ['A', 'B'], chapters: [{ index: 1, read: 0.6 }] }), NOTE_TWO)
    onMeasure('t1', measure(), 'third')
    window.dispatchEvent(new Event('pagehide'))

    expect(api.reportReading).toHaveBeenLastCalledWith('t1', expect.objectContaining({
      note_digest: sha256Hex('third'),
      chapter_count: 3,
      earlier: [
        { note_digest: DIGEST, chapter_count: 1, chapters: [{ index: 0, read_fraction: 0.5 }] },
        { note_digest: DIGEST_TWO, chapter_count: 2, chapters: [{ index: 1, read_fraction: 0.6 }] },
      ],
    }), { keepalive: true })
  })

  it('keeps one request in flight when the body changes and sends the new batch after it', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    const oldSave = deferred<ReadingSaved>()
    api.reportReading.mockImplementationOnce(() => oldSave.promise)
    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 0, read: 0.9 }] }), NOTE),
    )
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 1, read: 0.4 }] }), NOTE_TWO),
    )
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    oldSave.resolve({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(0.9, 0, 0),
      note_digest: DIGEST,
    })
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(2)
    expect(api.reportReading).toHaveBeenNthCalledWith(
      2,
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [{ index: 1, read_fraction: 0.4 }],
        note_digest: DIGEST_TWO,
        chapter_count: 3,
      },
      {},
    )
  })

  it('retries a failed old batch together with the current batch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    const oldSave = deferred<ReadingSaved>()
    api.reportReading.mockImplementationOnce(() => oldSave.promise)
    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 0, read: 0.9 }] }), NOTE),
    )
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.6, chapters: [{ index: 1, read: 0.4 }] }), NOTE_TWO),
    )
    oldSave.reject(new Error('offline'))
    await flushPromises()
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(2)
    expect(api.reportReading).toHaveBeenNthCalledWith(
      2,
      't1',
      {
        furthest_fraction: 0.6,
        chapters: [{ index: 1, read_fraction: 0.4 }],
        note_digest: DIGEST_TWO,
        chapter_count: 3,
        earlier: [{ note_digest: DIGEST, chapter_count: 3, chapters: [{ index: 0, read_fraction: 0.9 }] }],
      },
      {},
    )
    warn.mockRestore()
  })

  it('sends an in-flight batch and the current batch on pagehide without waiting', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    const oldSave = deferred<ReadingSaved>()
    api.reportReading.mockImplementationOnce(() => oldSave.promise)
    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 0, read: 0.9 }] }), NOTE),
    )
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.6, chapters: [{ index: 1, read: 0.4 }] }), NOTE_TWO),
    )
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    act(() => void window.dispatchEvent(new Event('pagehide')))

    expect(api.reportReading).toHaveBeenCalledTimes(2)
    expect(api.reportReading).toHaveBeenNthCalledWith(
      2,
      't1',
      {
        furthest_fraction: 0.6,
        chapters: [{ index: 1, read_fraction: 0.4 }],
        note_digest: DIGEST_TWO,
        chapter_count: 3,
        earlier: [{ note_digest: DIGEST, chapter_count: 3, chapters: [{ index: 0, read_fraction: 0.9 }] }],
      },
      { keepalive: true },
    )
    oldSave.resolve({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(0.9, 0, 0),
      note_digest: DIGEST,
    })
    await flushPromises()
  })

  it('sends the previous note keepalive with an in-flight batch when switching notes', async () => {
    const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), {
      initialProps: { id: 't1' as string | null },
    })
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    const oldSave = deferred<ReadingSaved>()
    api.reportReading.mockImplementationOnce(() => oldSave.promise)
    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 0, read: 0.9 }] }), NOTE),
    )
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    rerender({ id: 't2' })
    expect(api.reportReading).toHaveBeenCalledTimes(2)
    expect(api.reportReading).toHaveBeenNthCalledWith(
      2,
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [{ index: 0, read_fraction: 0.9 }],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      { keepalive: true },
    )

    act(() =>
      result.current.onMeasure('t2', measure({ chapters: [{ index: 1, read: 0.4 }] }), NOTE_TWO),
    )
    expect(api.reportReading).toHaveBeenNthCalledWith(
      3,
      't2',
      {
        furthest_fraction: 0.3,
        chapters: [{ index: 1, read_fraction: 0.4 }],
        note_digest: DIGEST_TWO,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
    oldSave.resolve({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(0.9, 0, 0),
      note_digest: DIGEST,
    })
    await flushPromises()
  })

  it('keeps retrying the previous note after its keepalive fails on switch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), {
      initialProps: { id: 't1' as string | null },
    })
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    act(() =>
      result.current.onMeasure('t1', measure({ furthest: 0.5, chapters: [{ index: 0, read: 0.9 }] }), NOTE),
    )
    const keepalive = deferred<ReadingSaved>()
    api.reportReading.mockImplementationOnce(() => keepalive.promise)

    rerender({ id: 't2' })
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [{ index: 0, read_fraction: 0.9 }],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      { keepalive: true },
    )
    keepalive.reject(new Error('offline'))
    await flushPromises()
    expect(warn).toHaveBeenCalled()

    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(2)
    expect(api.reportReading).toHaveBeenLastCalledWith(
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [{ index: 0, read_fraction: 0.9 }],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      {},
    )
    warn.mockRestore()
  })

  it('shows a measurement with unsaved edits and for a chapter inserted before saving', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], furthest: 0.5, chapters: [{ index: 0, read: 0.95 }] }),
        NOTE,
      ),
    )
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0.95, 0])
    api.reportReading.mockClear()

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['X', 'A', 'B'], furthest: 0.5, chapters: [{ index: 1, read: 0.1 }] }),
        null,
      ),
    )

    expect(result.current.store.get().reads).toEqual([0, 0.1, 0])
    await flushPromises()
    expect(api.reportReading).not.toHaveBeenCalled()
  })

  it('reports only B against the saved note after pasting a list containing an H2', async () => {
    const editor = new Editor({
      extensions: getDefaultExtensions({ chapterEnds: true }),
      content: markdownToEditorHtml('Intro\n\n## A\n\nAlpha\n\n## B\n\nBeta'),
    })
    const { result } = renderHook(() => useReadingProgress('t1'))
    try {
      vi.advanceTimersByTime(0)
      editor.commands.setTextSelection({ from: 1, to: 6 })
      editor.view.pasteHTML(
        '<p>Intro</p><h2>X</h2><ul><li><p>item</p><h2>Listed</h2></li></ul><p>Text</p>',
        new Event('paste') as ClipboardEvent,
      )
      const saved = htmlToMarkdown(editor.getHTML())
      expect(saved).toBe('Intro\n\n## X\n\n- item\n\n  ## Listed\n\nText\n\n## A\n\nAlpha\n\n## B\n\nBeta')

      const root = editor.view.dom
      const scroller = document.createElement('div')
      Object.defineProperties(scroller, { clientHeight: { value: 380 }, scrollHeight: { value: 2400 } })
      scroller.scrollTop = 2000
      const tops = [0, 450, 800, 2000]
      root.querySelectorAll('h2').forEach((heading, i) => {
        heading.getBoundingClientRect = () => ({ top: tops[i] - scroller.scrollTop }) as DOMRect
      })
      const measurement = { ...measureReadingProgress({ root, scroller }), doc: editor.state.doc }
      expect(measurement.titles).toEqual(['X', 'A', 'B'])
      act(() => result.current.onMeasure('t1', measurement, saved))
      await flushPromises()
      expect(api.reportReading).toHaveBeenCalledWith('t1', expect.objectContaining({
        chapters: [{ index: 2, read_fraction: 0.95 }],
        note_digest: sha256Hex(saved),
        chapter_count: 3,
      }), {})
      expect(result.current.store.get().reads).toEqual([0, 0, 0.95])
    } finally {
      editor.destroy()
    }
  })

  it('keeps B unread through prepending X with a quoted H2, saving, confirming and restoring', async () => {
    const original = '## A\n\nAlpha\n\n## B\n\nBeta'
    const prefix = '## X\n\n> ## Quoted'
    const editor = new Editor({
      extensions: getDefaultExtensions({ chapterEnds: true }),
      content: markdownToEditorHtml(original),
    })
    const { result } = renderHook(() => useReadingProgress('t1'))
    const { onMeasure, store } = result.current
    const root = editor.view.dom
    const scroller = document.createElement('div')
    Object.defineProperties(scroller, { clientHeight: { value: 380 }, scrollHeight: { value: 1000 } })
    const readA = (saved: boolean) => {
      const headings = [...root.querySelectorAll('h2')]
      scroller.scrollTop = headings.length > 2 ? 360 : 0
      const tops = [-360, -180, 0, 400].slice(-headings.length)
      headings.forEach((heading, i) => {
        heading.getBoundingClientRect = () => ({ top: tops[i] }) as DOMRect
      })
      const measurement = { ...measureReadingProgress({ root, scroller }), doc: editor.state.doc }
      act(() => onMeasure('t1', measurement, saved ? htmlToMarkdown(editor.getHTML()) : null))
    }

    try {
      vi.advanceTimersByTime(0)
      readA(true)
      await flushPromises()
      expect(store.get().reads).toEqual([0.95, 0])
      api.reportReading.mockClear()

      editor.commands.insertContentAt(0, markdownToEditorHtml(prefix))
      readA(false)
      expect.soft(store.get().reads).toEqual([0, 0.95, 0])
      expect(api.reportReading).not.toHaveBeenCalled()

      readA(true)
      expect.soft(store.get().reads).toEqual([0, 0.95, 0])
      expect(api.reportReading).toHaveBeenCalledTimes(1)
      expect.soft(api.reportReading).toHaveBeenCalledWith('t1', {
        furthest_fraction: 0.74,
        chapters: [{ index: 1, read_fraction: 0.95 }],
        note_digest: sha256Hex(`${prefix}\n\n${original}`),
        chapter_count: 3,
      }, {})
      await flushPromises()
      expect.soft(store.get().reads).toEqual([0, 0.95, 0])

      editor.commands.undo()
      expect(htmlToMarkdown(editor.getHTML())).toBe(original)
      readA(true)
      expect(store.get().reads).toEqual([0.95, 0])
      await flushPromises()
      expect(store.get().reads).toEqual([0.95, 0])
    } finally {
      editor.destroy()
    }
  })

  it('does not show old reads on a freshly inserted chapter while the new body waits for its response', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], furthest: 0.5, chapters: [{ index: 0, read: 0.95 }] }),
        NOTE,
      ),
    )
    await flushPromises()
    api.reportReading.mockClear()

    const save = deferred<ReadingSaved>()
    api.reportReading.mockImplementationOnce(() => save.promise)
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['X', 'A', 'B'], position: 0.1, furthest: 0.5, chapters: [{ index: 1, read: 0.1 }] }),
        NOTE_TWO,
      ),
    )
    expect(result.current.store.get().reads).toEqual([0, 0.1, 0])

    save.resolve({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(0, 0.1, 0),
      note_digest: DIGEST_TWO,
    })
    await flushPromises()

    expect(result.current.store.get()).toEqual({ taskId: 't1', position: 0.1, reads: [0, 0.1, 0] })
  })

  it('does not show old reads on a freshly inserted chapter after the new report fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], furthest: 0.5, chapters: [{ index: 0, read: 0.95 }] }),
        NOTE,
      ),
    )
    await flushPromises()
    api.reportReading.mockClear()
    api.reportReading.mockRejectedValueOnce(new Error('offline'))

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['X', 'A', 'B'], furthest: 0.5, chapters: [{ index: 1, read: 0.1 }] }),
        NOTE_TWO,
      ),
    )
    await flushPromises()

    expect(result.current.store.get().reads).toEqual([0, 0.1, 0])
    warn.mockRestore()
  })

  it('does not show old reads on a freshly inserted chapter when the server returns another digest', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], furthest: 0.5, chapters: [{ index: 0, read: 0.95 }] }),
        NOTE,
      ),
    )
    await flushPromises()
    api.reportReading.mockClear()
    api.reportReading.mockResolvedValueOnce({
      success: true,
      furthest_fraction: 1,
      chapters: serverChapters(1, 1, 1),
      note_digest: sha256Hex('other body on the server'),
    })

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['X', 'A', 'B'], furthest: 0.5, chapters: [{ index: 1, read: 0.1 }] }),
        NOTE_TWO,
      ),
    )
    await flushPromises()

    expect(result.current.store.get().reads).toEqual([0, 0.1, 0])
  })

  describe.each([
    { mode: 'same titles without an editor', titles: ['Review', 'Review'], editing: false },
    { mode: 'different titles with exchanged text', titles: ['A', 'B'], editing: true },
  ])('$mode', ({ titles, editing }) => {
    const original = `## ${titles[0]}\nAlpha\n## ${titles[1]}\nBeta`
    const swapped = `## ${titles[0]}\nBeta\n## ${titles[1]}\nAlpha`
    const initial = EditorState.create({ doc: documentOf(titles, ['Alpha', 'Beta']) })
    const start = initial.doc.child(0).nodeSize + 1
    const middle = initial.apply(initial.tr.insertText('Beta', start, start + 'Alpha'.length))
    const end = middle.doc.content.size - 1
    const final = middle.apply(middle.tr.insertText('Alpha', end - 'Beta'.length, end))
    const pendingReads = editing ? [0, 0] : [0, 0.1]
    const secondChapter = measure({
      titles,
      doc: editing ? final.doc : undefined,
      chapters: [{ index: 1, read: 0.1 }],
    })

    const openOriginal = async () => {
      const { result } = renderHook(() => useReadingProgress('t1'))
      const firstChapter = measure({
        titles,
        doc: editing ? initial.doc : undefined,
        chapters: [{ index: 0, read: 0.95 }],
      })
      act(() => result.current.onMeasure('t1', firstChapter, original))
      await flushPromises()
      expect(result.current.store.get().reads).toEqual([0.95, 0])
      return result.current
    }

    const swapBodies = async () => {
      const progress = await openOriginal()
      if (editing) {
        act(() => progress.onMeasure('t1', measure({ titles, doc: middle.doc, chapters: [] }), null))
        expect(progress.store.get().reads).toEqual([0.95, 0])
        act(() => progress.onMeasure('t1', secondChapter, null))
      }
      return progress
    }

    it('clears the original read during an unsaved swap', async () => {
      const { store, onMeasure } = await swapBodies()
      if (!editing) act(() => onMeasure('t1', secondChapter, null))
      expect(store.get().reads).toEqual(pendingReads)
    })

    it('clears the original read until the server confirms the new order', async () => {
      const { onMeasure, store } = await swapBodies()
      const save = deferred<ReadingSaved>()
      api.reportReading.mockReturnValueOnce(save.promise)
      act(() => onMeasure('t1', secondChapter, swapped))
      expect(store.get().reads).toEqual(pendingReads)

      expect(api.reportReading).toHaveBeenLastCalledWith('t1', expect.objectContaining({
        chapters: [{ index: 1, read_fraction: 0.1 }],
        note_digest: sha256Hex(swapped),
        chapter_count: 2,
      }), {})
      save.resolve({
        success: true,
        furthest_fraction: 1,
        chapters: serverChapters(0, 0.95),
        note_digest: sha256Hex(swapped),
      })
      await flushPromises()
      expect(store.get().reads).toEqual([0, 0.95])
      act(() => onMeasure('t1', secondChapter, swapped))
      expect(store.get().reads).toEqual([0, 0.95])
    })

    it('keeps the original read hidden when reporting the swap fails', async () => {
      const { onMeasure, store } = await swapBodies()
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      api.reportReading.mockRejectedValueOnce(new Error('offline'))
      act(() => onMeasure('t1', secondChapter, swapped))
      await flushPromises()
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
      expect(store.get().reads).toEqual(pendingReads)
    })

    it('keeps the original read hidden when the response refers to the original order', async () => {
      const { onMeasure, store } = await swapBodies()
      api.reportReading.mockResolvedValueOnce({
        success: true,
        furthest_fraction: 1,
        chapters: serverChapters(0.95, 0),
        note_digest: sha256Hex(original),
      })
      act(() => onMeasure('t1', secondChapter, swapped))
      await flushPromises()
      expect(store.get().reads).toEqual(pendingReads)
    })

    it('accumulates reads while scrolling the same body', async () => {
      const { onMeasure, store } = await openOriginal()
      act(() => onMeasure('t1', measure({ titles, chapters: secondChapter.chapters }), original))
      expect(store.get().reads).toEqual([0.95, 0.1])
    })
  })

  it.each([
    ['Alpha', 'Beta'],
    ['time.png', 'coverage.png'],
  ])('moves confirmed reads across successive unsaved swaps of %s and %s', async (first, second) => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    const titles = ['Review', 'Review']
    const original = documentOf(titles, [first, second])
    const swapped = documentOf(titles, [second, first])
    const { store, onMeasure } = result.current
    onMeasure('t1', measure({ titles, doc: original, chapters: [{ index: 0, read: 0.86 }] }), NOTE)
    await flushPromises()
    api.reportReading.mockClear()
    onMeasure('t1', measure({ titles, doc: swapped, chapters: [{ index: 1, read: 0.1 }] }), null)
    expect(store.get().reads).toEqual([0, 0.86])
    onMeasure('t1', measure({ titles, doc: original, chapters: [] }), null)
    expect(store.get().reads).toEqual([0.86, 0])
    expect(api.reportReading).not.toHaveBeenCalled()
  })

  it('uses a document once across scroll frames and drops matches when heading counts disagree', () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    const { store, onMeasure } = result.current
    const titles = ['A', 'B']
    const doc = documentOf(titles, ['Alpha', 'Beta'])
    const serialize = vi.spyOn(doc.child(0), 'toJSON')
    onMeasure('t1', measure({ titles, doc }), null)
    onMeasure('t1', measure({ titles, doc, chapters: [] }), null)
    expect(store.get().reads).toEqual([0.5, 0])
    expect(serialize).toHaveBeenCalledTimes(1)
    serialize.mockRestore()
    onMeasure('t1', measure({ titles: ['A', 'B', 'C'], doc, chapters: [] }), null)
    expect(store.get().reads).toEqual([0, 0, 0])
  })

  it('moves the original read immediately when a chapter is inserted before it', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    const { store, onMeasure } = result.current
    const titles = ['A', 'B']
    onMeasure('t1', measure({ titles, doc: documentOf(titles, ['Alpha', 'Beta']) }), NOTE)
    await flushPromises()
    const inserted = ['Intro', ...titles]
    const doc = documentOf(inserted, ['Preface', 'Alpha', 'Beta'])
    onMeasure('t1', measure({ titles: inserted, doc, chapters: [] }), null)
    expect(store.get().reads).toEqual([0, 0.5, 0])
    onMeasure('t1', measure({ titles: inserted, doc, chapters: [] }), NOTE_TWO)
    expect(store.get().reads).toEqual([0, 0.5, 0])
    await flushPromises()
    expect(store.get().reads).toEqual([0, 0, 0])
  })

  it('keeps both reads steady while typing in one chapter and saving', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    const { store, onMeasure } = result.current
    const titles = ['A', 'B']
    const chapters = [{ index: 0, read: 0.6 }, { index: 1, read: 0.8 }]
    const draft = (body: string) => measure({ titles, doc: documentOf(titles, [body, 'Beta']), chapters: [] })
    onMeasure('t1', { ...draft('Alpha'), chapters }, NOTE)
    await flushPromises()
    const listener = vi.fn()
    store.subscribe(listener)
    onMeasure('t1', draft('Alpha!'), null)
    const final = draft('Alpha!!')
    onMeasure('t1', final, null)
    api.reportReading.mockResolvedValueOnce({
      success: true,
      furthest_fraction: 0.5,
      chapters: chapters.map(({ index, read }) => ({ index, read_fraction: read })),
      note_digest: DIGEST_TWO,
    })
    onMeasure('t1', final, NOTE_TWO)
    await flushPromises()
    expect(listener).not.toHaveBeenCalled()
    expect(store.get().reads).toEqual([0.6, 0.8])
  })

  it('shrinks the reads to the chapter count of the restored body when the response arrives', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    api.reportReading.mockResolvedValueOnce({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(0.5, 0, 0, 0, 0.2),
      note_digest: DIGEST,
    })
    act(() =>
      result.current.onMeasure(
        't1',
        measure({
          titles: ['1', '2', '3', '4', '5'],
          furthest: 0.5,
          chapters: [{ index: 0, read: 0.5 }],
        }),
        NOTE,
      ),
    )
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0.5, 0, 0, 0, 0.2])

    api.reportReading.mockResolvedValueOnce({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(0.2, 0, 0, 0.8),
      note_digest: DIGEST_TWO,
    })
    act(() =>
      result.current.onMeasure(
        't1',
        measure({
          titles: ['1', '2', '3', '4'],
          furthest: 0.5,
          chapters: [{ index: 0, read: 0.1 }],
        }),
        NOTE_TWO,
      ),
    )
    await flushPromises()

    expect(result.current.store.get().reads).toEqual([0.2, 0, 0, 0.8])
  })

  it('replaces every chapter read from the answer when the titles are the same', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], position: 0.4, chapters: [{ index: 0, read: 0.5 }] }),
        NOTE,
      ),
    )
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0.5, 0])
    api.reportReading.mockClear()
    api.reportReading.mockImplementationOnce(async () => ({
      success: true,
      furthest_fraction: 0.3,
      chapters: serverChapters(0, 0.8),
      note_digest: DIGEST_TWO,
    }))

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], position: 0.3, chapters: [] }),
        NOTE_TWO,
      ),
    )
    expect(result.current.store.get().reads).toEqual([0, 0])
    await flushPromises()

    expect(result.current.store.get()).toEqual({ taskId: 't1', position: 0.3, reads: [0, 0.8] })
  })

  it('replaces every chapter read from the answer when the digest matches', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ position: 0.4, chapters: [{ index: 0, read: 0.5 }] }),
        NOTE,
      ),
    )
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0.5, 0, 0])
    api.reportReading.mockClear()
    api.reportReading.mockImplementationOnce(async () => ({
      success: true,
      furthest_fraction: 0.3,
      chapters: serverChapters(0, 0.5, 0),
      note_digest: DIGEST_TWO,
    }))

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ position: 0.3, chapters: [{ index: 1, read: 0.5 }] }),
        NOTE_TWO,
      ),
    )
    await flushPromises()

    expect(result.current.store.get()).toEqual({ taskId: 't1', position: 0.3, reads: [0, 0.5, 0] })
  })

  it('keeps the display and does not resend when the server holds a newer digest', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()
    api.reportReading.mockImplementationOnce(async () => ({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(0, 0, 1),
      note_digest: sha256Hex('newer text on the server'),
    }))

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ furthest: 0.5, chapters: [{ index: 0, read: 1 }] }),
        NOTE,
      ),
    )
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(result.current.store.get().reads).toEqual([1, 0, 0])

    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    expect(api.reportReading).toHaveBeenCalledTimes(1)

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ furthest: 0.6, chapters: [{ index: 1, read: 0.4 }] }),
        NOTE,
      ),
    )
    await act(async () => void vi.advanceTimersByTime(REPORT_INTERVAL_MS))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(2)
    expect(api.reportReading).toHaveBeenLastCalledWith(
      't1',
      {
        furthest_fraction: 0.6,
        chapters: [{ index: 1, read_fraction: 0.4 }],
        note_digest: DIGEST,
        chapter_count: 3,
      },
      {},
    )
  })

  it('reports again with relink and restores the display when a note is reopened', async () => {
    api.reportReading.mockResolvedValue({
      success: true,
      furthest_fraction: 1,
      chapters: serverChapters(1, 0, 0),
      note_digest: DIGEST,
    })
    const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), {
      initialProps: { id: 't1' as string | null },
    })
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([1, 0, 0])
    api.reportReading.mockClear()

    rerender({ id: 't2' })
    act(() => result.current.onMeasure('t2', measure(), NOTE_TWO))
    await flushPromises()
    api.reportReading.mockClear()

    rerender({ id: 't1' })
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.3,
        chapters: [{ index: 0, read_fraction: 0.5 }],
        note_digest: DIGEST,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
    expect(result.current.store.get().reads).toEqual([1, 0, 0])
  })

  it('reports rereading after a reset elsewhere while another note was open', async () => {
    const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), { initialProps: { id: 't1' } })
    const view = (index: number, read: number) => measure({ titles: ['A', 'B'], chapters: [{ index, read }], furthest: read })
    result.current.onMeasure('t1', view(0, 0.95), NOTE)
    await flushPromises()
    rerender({ id: 't2' })
    rerender({ id: 't1' })
    result.current.onMeasure('t1', view(1, 0.1), NOTE)
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0, 0.1])
    expect(api.reportReading).toHaveBeenLastCalledWith('t1', {
      chapters: [{ index: 1, read_fraction: 0.1 }], furthest_fraction: 0.1, relink: true, note_digest: DIGEST, chapter_count: 2,
    }, {})
    result.current.onMeasure('t1', view(0, 0.8), NOTE)
    window.dispatchEvent(new Event('pagehide'))
    await flushPromises()
    expect(api.reportReading).toHaveBeenLastCalledWith('t1', {
      chapters: [{ index: 0, read_fraction: 0.8 }], furthest_fraction: 0.8, note_digest: DIGEST, chapter_count: 2,
    }, { keepalive: true })
  })

  it('carries only undelivered growth into a new visit and ignores the previous keepalive reply', async () => {
    const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), { initialProps: { id: 't1' } })
    result.current.onMeasure('t1', measure(), NOTE)
    await flushPromises()
    result.current.onMeasure('t1', measure({ furthest: 0.9, chapters: [{ index: 1, read: 0.8 }] }), NOTE)
    const old = deferred<ReadingSaved>()
    api.reportReading.mockReturnValueOnce(old.promise)
    rerender({ id: 't2' })
    rerender({ id: 't1' })
    result.current.onMeasure('t1', measure({ chapters: [] }), NOTE)
    await flushPromises()
    expect(api.reportReading).toHaveBeenLastCalledWith('t1', {
      chapters: [{ index: 1, read_fraction: 0.8 }], furthest_fraction: 0.9, relink: true, note_digest: DIGEST, chapter_count: 3,
    }, {})
    old.resolve({
      success: true,
      furthest_fraction: 1,
      chapters: serverChapters(1, 0, 0),
      note_digest: DIGEST,
    })
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0, 0.8, 0])
  })

  it('retries an untracked note and sends its unsent readings when it is reopened', async () => {
    api.reportReading.mockRejectedValueOnce(new ApiError('Note not found', 404, 'Not Found'))
    const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), {
      initialProps: { id: 't1' as string | null },
    })
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()
    api.reportReading.mockClear()

    rerender({ id: 't2' })
    rerender({ id: 't1' })
    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.3,
        chapters: [{ index: 0, read_fraction: 0.5 }],
        note_digest: DIGEST,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
  })

  it('leaves the display alone when a response arrives during unsaved edits and resends after undo', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'))
    const save = deferred<ReadingSaved>()
    api.reportReading.mockImplementationOnce(() => save.promise)
    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], furthest: 0.5, chapters: [{ index: 0, read: 0.5 }] }),
        NOTE,
      ),
    )

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['X', 'A', 'B'], position: 0.1, furthest: 0.5, chapters: [{ index: 1, read: 0.1 }] }),
        null,
      ),
    )
    expect(result.current.store.get().reads).toEqual([0, 0.1, 0])

    save.resolve({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(1, 0),
      note_digest: DIGEST,
    })
    await flushPromises()
    expect(result.current.store.get().reads).toEqual([0, 0.1, 0])
    api.reportReading.mockClear()
    api.reportReading.mockResolvedValueOnce({
      success: true,
      furthest_fraction: 0.5,
      chapters: serverChapters(1, 0),
      note_digest: DIGEST,
    })

    act(() =>
      result.current.onMeasure(
        't1',
        measure({ titles: ['A', 'B'], position: 0.2, furthest: 0.5, chapters: [] }),
        NOTE,
      ),
    )
    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.5,
        chapters: [],
        note_digest: DIGEST,
        chapter_count: 2,
      },
      {},
    )
    await flushPromises()

    expect(result.current.store.get().reads).toEqual([1, 0])
  })

  it('keeps tracking after StrictMode runs the effect cleanup and setup again', async () => {
    const { result } = renderHook(() => useReadingProgress('t1'), { wrapper: StrictMode })

    act(() => result.current.onMeasure('t1', measure(), NOTE))
    await flushPromises()

    expect(api.reportReading).toHaveBeenCalledTimes(1)
    expect(api.reportReading).toHaveBeenCalledWith(
      't1',
      {
        furthest_fraction: 0.3,
        chapters: [{ index: 0, read_fraction: 0.5 }],
        note_digest: DIGEST,
        chapter_count: 3,
        relink: true,
      },
      {},
    )
  })
})

const countCases: Array<{ name: string; markdown: string; server_count: number; client_count: number; reader_count?: number }> = JSON.parse(
  readFileSync(resolve(process.cwd(), 'backend/tests/learning/chapter_count_cases.json'), 'utf8'),
)

function readA(root: HTMLElement) {
  const scroller = document.createElement('div')
  Object.defineProperties(scroller, { clientHeight: { value: 380 }, scrollHeight: { value: 2400 } })
  const headings = [...root.querySelectorAll('h2')]
  const a = headings.findIndex((heading) => heading.textContent === 'A')
  scroller.scrollTop = a * 400
  headings.forEach((heading, index) => {
    heading.getBoundingClientRect = () => ({ top: (index - a) * 400 }) as DOMRect
  })
  return measureReadingProgress({ root, scroller })
}

describe.each(countCases)('chapter count for $name', ({ markdown, client_count, reader_count, server_count }) => {
  it.each(['editor', 'reader'])('reports A with the count measured in the %s', async (mode) => {
    const editor = mode === 'editor' ? new Editor({
      extensions: getDefaultExtensions({ chapterEnds: true }),
      content: markdownToEditorHtml(markdown),
    }) : undefined
    try {
      const root = editor?.view.dom ?? render(
        <MarkdownRenderer content={markdown} baseImagePath="/files/" chapterEnds />,
      ).container
      const measurement = { ...readA(root), doc: editor?.state.doc }
      const count = editor ? client_count : reader_count ?? client_count
      expect(measurement.titles).toHaveLength(count)
      const { result } = renderHook(() => useReadingProgress('t1'))
      const { onMeasure, store } = result.current
      const reads = Array<number>(server_count).fill(0)
      reads[0] = 0.2
      if (count === server_count) reads[server_count - 2] = 0.95
      api.reportReading.mockResolvedValueOnce({
        success: true,
        note_digest: sha256Hex(markdown),
        chapters: serverChapters(...reads),
        furthest_fraction: 0.5,
      })
      onMeasure('t1', measurement, markdown)
      await flushPromises()
      expect(api.reportReading).toHaveBeenCalledWith('t1', expect.objectContaining({
        note_digest: sha256Hex(markdown),
        chapter_count: count,
        chapters: [{ index: count - 2, read_fraction: 0.95 }],
      }), {})
      expect(store.get().reads).toEqual(reads)
      if (count !== server_count) {
        onMeasure('t1', { ...measurement, furthest: 1, chapters: [{ index: count - 1, read: 1 }] }, markdown)
        vi.advanceTimersByTime(REPORT_INTERVAL_MS)
        expect(api.reportReading).toHaveBeenCalledTimes(1)
        expect(store.get().reads).toEqual(reads)
      }
    } finally {
      editor?.destroy()
    }
  })
})

it('pairs the measured count with each saved digest across Shift+Enter in an empty heading', async () => {
  const editor = new Editor({
    extensions: getDefaultExtensions({ chapterEnds: true }),
    content: '<h2>Real</h2><p>real</p><h2></h2><p>extra</p><h2>A</h2><p>a</p><h2>B</h2><p>b</p>',
  })
  const { result } = renderHook(() => useReadingProgress('t1'))
  const { onMeasure, store } = result.current
  const viewport = () => ({ ...readA(editor.view.dom), doc: editor.state.doc })
  try {
    vi.advanceTimersByTime(0)
    const original = htmlToMarkdown(editor.getHTML())
    onMeasure('t1', viewport(), original)
    await flushPromises()
    expect(api.reportReading).toHaveBeenCalledWith('t1', expect.objectContaining({
      note_digest: sha256Hex(original),
      chapter_count: 3,
      chapters: [{ index: 1, read_fraction: 0.95 }],
    }), {})

    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 1)
    editor.commands.keyboardShortcut('Shift-Enter')
    expect(viewport().titles).toEqual(['Real', '', 'A', 'B'])
    onMeasure('t1', viewport(), null)
    expect(api.reportReading).toHaveBeenCalledTimes(1)
    const saved = htmlToMarkdown(editor.getHTML())
    expect(saved).toBe('## Real\n\nreal\n\n## \n\n\nextra\n\n## A\n\na\n\n## B\n\nb')
    api.reportReading.mockResolvedValueOnce({
      success: true, note_digest: sha256Hex(saved), furthest_fraction: 0.5, chapters: serverChapters(0, 0.95, 0),
    })
    onMeasure('t1', viewport(), saved)
    await flushPromises()
    expect(api.reportReading).toHaveBeenLastCalledWith('t1', expect.objectContaining({
      note_digest: sha256Hex(saved),
      chapter_count: 4,
      chapters: [{ index: 2, read_fraction: 0.95 }],
    }), {})
    expect(store.get().reads).toEqual([0, 0.95, 0])
  } finally {
    editor.destroy()
  }
})

it('stops sending on a mismatch across scrolls, timers, switches and pagehide until a new body', async () => {
  const { result, rerender } = renderHook(({ id }) => useReadingProgress(id), { initialProps: { id: 't1' } })
  const { onMeasure, store } = result.current
  const first = deferred<ReadingSaved>()
  api.reportReading.mockReturnValueOnce(first.promise)
  const doc = documentOf(['One', 'Two', 'Three'], ['a', 'b', 'c'])
  const bottom = measure({ doc, furthest: 1, position: 1, chapters: [{ index: 1, read: 1 }] })
  onMeasure('t1', measure({ doc }), NOTE)
  onMeasure('t1', bottom, NOTE)
  first.resolve({ success: true, note_digest: DIGEST, furthest_fraction: 0, chapters: serverChapters(0.4, 0) })
  await flushPromises()
  expect(store.get().reads).toEqual([0.4, 0])
  for (let i = 0; i < 3; i++) {
    onMeasure('t1', { ...bottom, position: 0.7 }, NOTE)
    await vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS)
  }
  expect(store.get()).toEqual({ taskId: 't1', position: 0.7, reads: [0.4, 0] })
  rerender({ id: 't2' })
  window.dispatchEvent(new Event('pagehide'))
  rerender({ id: 't1' })
  onMeasure('t1', bottom, NOTE)
  expect(store.get().reads).toEqual([0.4, 0])
  window.dispatchEvent(new Event('pagehide'))
  expect(api.reportReading).toHaveBeenCalledTimes(1)

  onMeasure('t1', measure(), NOTE_TWO)
  await flushPromises()
  expect(api.reportReading).toHaveBeenCalledTimes(2)
  expect(api.reportReading).toHaveBeenLastCalledWith('t1', {
    note_digest: DIGEST_TWO, chapter_count: 3, furthest_fraction: 0.3,
    chapters: [{ index: 0, read_fraction: 0.5 }], relink: true,
  }, {})
  expect(store.get().reads).toEqual([0.5, 0, 0])
})

it.each(['before', 'after'])('restarts with fresh indices when headings appear %s the first answer', async (timing) => {
  const { result } = renderHook(() => useReadingProgress('t1'))
  const { onMeasure, store } = result.current
  const first = deferred<ReadingSaved>()
  api.reportReading.mockReturnValueOnce(first.promise)
  onMeasure('t1', measure({ titles: [''], furthest: 1, chapters: [{ index: 0, read: 1 }] }), NOTE)
  const ready = measure({ chapters: [{ index: 2, read: 0.4 }] })
  if (timing === 'before') onMeasure('t1', ready, NOTE)
  first.resolve({ success: true, note_digest: DIGEST, furthest_fraction: 0, chapters: serverChapters(0, 0, 0) })
  await flushPromises()
  if (timing === 'after') {
    onMeasure('t1', measure({ titles: ['X', 'Y'] }), NOTE)
    window.dispatchEvent(new Event('pagehide'))
    expect(store.get().reads).toEqual([0, 0, 0])
    expect(api.reportReading).toHaveBeenCalledTimes(1)
    onMeasure('t1', ready, NOTE)
    await flushPromises()
  }
  expect(api.reportReading).toHaveBeenCalledTimes(2)
  expect(api.reportReading).toHaveBeenLastCalledWith('t1', {
    note_digest: DIGEST, chapter_count: 3, furthest_fraction: 0.3,
    chapters: [{ index: 2, read_fraction: 0.4 }],
  }, {})
  expect(store.get().reads).toEqual([0, 0, 0.4])

  onMeasure('t1', measure({ furthest: 0.6, chapters: [] }), NOTE)
  await vi.advanceTimersByTimeAsync(REPORT_INTERVAL_MS)
  expect(api.reportReading).toHaveBeenLastCalledWith('t1', {
    note_digest: DIGEST, chapter_count: 3, furthest_fraction: 0.6, chapters: [],
  }, {})
})
