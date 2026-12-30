import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VibeExplanation } from '../../services/api/vibeStudyApi'
import { useNoteExplanation } from './useNoteExplanation'
import { createVibeRuntime, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'

const { getVibeExplanation, putVibeExplanation, deleteVibeExplanation, explainNote } = vi.hoisted(() => ({
  getVibeExplanation: vi.fn(),
  putVibeExplanation: vi.fn(),
  deleteVibeExplanation: vi.fn(),
  explainNote: vi.fn(),
}))

vi.mock('../../services/api', () => ({
  apiService: { getVibeExplanation, putVibeExplanation, deleteVibeExplanation },
}))
vi.mock('../../agents/vibeStudy/runVibeAgent', () => ({ explainNote }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function explanation(summary: string): VibeExplanation {
  return {
    mode: 'draw',
    summary,
    diagram: null,
    steps: [],
    model: 'test',
    created_at: '2026-01-01T00:00:00Z',
    stale: false,
  }
}

const wrapperFor = (runtime: VibeRuntime) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <VibeRuntimeContext.Provider value={runtime}>{children}</VibeRuntimeContext.Provider>
  }

describe('useNoteExplanation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('updates only the previous note when its undo toast reloads it while the new note loads', async () => {
    const oldNote = deferred<VibeExplanation>()
    const newNote = deferred<VibeExplanation>()
    getVibeExplanation
      .mockReturnValueOnce(oldNote.promise)
      .mockReturnValueOnce(newNote.promise)
      .mockResolvedValueOnce(explanation('Restored explanation'))
    const runtime = createVibeRuntime()
    const { result, rerender } = renderHook(({ taskId }) => useNoteExplanation(taskId, null), {
      initialProps: { taskId: 'task-a' },
      wrapper: ({ children }) => <VibeRuntimeContext.Provider value={runtime}>{children}</VibeRuntimeContext.Provider>,
    })
    const reloadOld = result.current.reload
    await waitFor(() => expect(getVibeExplanation).toHaveBeenCalledWith('task-a'))
    await act(async () => {
      oldNote.resolve(explanation('Old explanation'))
    })
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Old explanation'))

    rerender({ taskId: 'task-b' })
    await waitFor(() => expect(getVibeExplanation).toHaveBeenCalledWith('task-b'))
    expect(result.current.loading).toBe(true)

    await act(async () => {
      await reloadOld()
    })

    expect(getVibeExplanation).toHaveBeenLastCalledWith('task-a')
    expect(runtime.documents.explanation('task-a').getSnapshot().explanation?.summary).toBe('Restored explanation')
    expect(result.current.loading).toBe(true)
    expect(result.current.explanation).toBeNull()
    await act(async () => {
      newNote.resolve(explanation('New explanation'))
    })
    await waitFor(() => expect(result.current.explanation?.summary).toBe('New explanation'))
    expect(result.current.loading).toBe(false)
  })

  it('reads once more when readAttempt changes after a failed read, then leaves a healthy read alone', async () => {
    getVibeExplanation.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(explanation('Stored'))
    const runtime = createVibeRuntime()
    const { result, rerender } = renderHook(
      ({ readAttempt }) => useNoteExplanation('task-a', null, readAttempt),
      { initialProps: { readAttempt: 0 }, wrapper: wrapperFor(runtime) },
    )
    await waitFor(() => expect(result.current.readFailure?.cause).toBeInstanceOf(Error))
    expect((result.current.readFailure?.cause as Error).message).toBe('offline')
    expect(result.current.explanation).toBeNull()
    expect(getVibeExplanation).toHaveBeenCalledTimes(1)

    rerender({ readAttempt: 1 })
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Stored'))
    expect(result.current.readFailure).toBeNull()
    expect(getVibeExplanation).toHaveBeenCalledTimes(2)

    rerender({ readAttempt: 2 })
    await act(async () => {})
    expect(getVibeExplanation).toHaveBeenCalledTimes(2)
    expect(explainNote).not.toHaveBeenCalled()
    expect(putVibeExplanation).not.toHaveBeenCalled()
  })

  it('reads once more after a pending read fails when readAttempt changed meanwhile', async () => {
    const pending = deferred<VibeExplanation>()
    getVibeExplanation.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(explanation('Stored'))
    const { result, rerender } = renderHook(({ readAttempt }) => useNoteExplanation('task-a', null, readAttempt), {
      initialProps: { readAttempt: 0 },
      wrapper: wrapperFor(createVibeRuntime()),
    })
    rerender({ readAttempt: 1 })
    await act(async () => pending.reject(new Error('offline')))
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Stored'))
    expect(getVibeExplanation).toHaveBeenCalledTimes(2)
  })

  it('does nothing when readAttempt changes after a successful read', async () => {
    getVibeExplanation.mockResolvedValue(explanation('Stored'))
    const runtime = createVibeRuntime()
    const { result, rerender } = renderHook(
      ({ readAttempt }) => useNoteExplanation('task-a', null, readAttempt),
      { initialProps: { readAttempt: 0 }, wrapper: wrapperFor(runtime) },
    )
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Stored'))

    rerender({ readAttempt: 1 })
    rerender({ readAttempt: 2 })
    await act(async () => {})
    expect(getVibeExplanation).toHaveBeenCalledTimes(1)
    expect(result.current.readFailure).toBeNull()
  })
})
