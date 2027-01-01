import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VibeExplanation } from '../../services/api/vibeStudyApi'
import { useNoteExplanation } from './useNoteExplanation'
import { createVibeRuntime, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'
import { createVibeTestServer, type VibeTestServer } from './vibeTestServer'

const explanation = (summary: string): VibeExplanation => ({
  mode: 'draw',
  summary,
  diagram: null,
  steps: [],
  model: 'test',
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const wrapperFor = (runtime: VibeRuntime) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return <VibeRuntimeContext.Provider value={runtime}>{children}</VibeRuntimeContext.Provider>
  }

let server: VibeTestServer

async function syncedRuntime() {
  const runtime = createVibeRuntime()
  await runtime.agents.sync()
  return runtime
}

beforeEach(() => {
  server = createVibeTestServer()
  vi.stubGlobal('fetch', server.fetch)
})

afterEach(() => {
  server.reset()
  vi.unstubAllGlobals()
})

describe('useNoteExplanation', () => {
  it('updates only the previous note when its undo toast reloads it while the new note loads', async () => {
    const firstOld = deferred<Response>()
    const restoredOld = deferred<Response>()
    const newNote = deferred<Response>()
    let oldCalls = 0
    server.override('GET', /\/vibe-study\/notes\/task-a\/explanation$/, async () => {
      if (++oldCalls === 1) return firstOld.promise
      return restoredOld.promise
    })
    server.override('GET', /\/vibe-study\/notes\/task-b\/explanation$/, () => newNote.promise)
    const runtime = await syncedRuntime()
    const { result, rerender } = renderHook(({ taskId }) => useNoteExplanation(taskId, null), {
      initialProps: { taskId: 'task-a' },
      wrapper: wrapperFor(runtime),
    })
    const reloadOld = result.current.reload
    await waitFor(() => expect(oldCalls).toBe(1))
    await act(async () => firstOld.resolve(Response.json(explanation('Old explanation'))))
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Old explanation'))

    rerender({ taskId: 'task-b' })
    await waitFor(() => expect(server.calls('GET', /\/notes\/task-b\/explanation$/)).toHaveLength(1))
    expect(result.current.loading).toBe(true)

    const reload = reloadOld()
    restoredOld.resolve(Response.json(explanation('Restored explanation')))
    await act(async () => {
      await reload
    })

    expect(server.calls('GET', /\/notes\/task-a\/explanation$/)).toHaveLength(2)
    expect(runtime.documents.explanation('task-a').getSnapshot().explanation?.summary).toBe('Restored explanation')
    expect(result.current.loading).toBe(true)
    expect(result.current.explanation).toBeNull()
    await act(async () => newNote.resolve(Response.json(explanation('New explanation'))))
    await waitFor(() => expect(result.current.explanation?.summary).toBe('New explanation'))
    expect(result.current.loading).toBe(false)
  })

  it('reads once more when readAttempt changes after a failed read, then leaves a healthy read alone', async () => {
    server.setExplanation('task-a', explanation('Stored'))
    server.failNext('GET', /\/vibe-study\/notes\/task-a\/explanation$/, 'offline')
    const runtime = await syncedRuntime()
    const { result, rerender } = renderHook(({ readAttempt }) => useNoteExplanation('task-a', null, readAttempt), {
      initialProps: { readAttempt: 0 },
      wrapper: wrapperFor(runtime),
    })
    await waitFor(() => expect(result.current.readFailure?.cause).toBeInstanceOf(Error))
    expect((result.current.readFailure?.cause as Error).message).toBe('offline')
    expect(result.current.explanation).toBeNull()
    expect(server.calls('GET', /\/notes\/task-a\/explanation$/)).toHaveLength(1)

    rerender({ readAttempt: 1 })
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Stored'))
    expect(result.current.readFailure).toBeNull()
    expect(server.calls('GET', /\/notes\/task-a\/explanation$/)).toHaveLength(2)

    rerender({ readAttempt: 2 })
    await act(async () => {})
    expect(server.calls('GET', /\/notes\/task-a\/explanation$/)).toHaveLength(2)
    expect(result.current.readFailure).toBeNull()
  })

  it('reads once more after a pending read fails when readAttempt changed meanwhile', async () => {
    const pending = deferred<Response>()
    let calls = 0
    server.override('GET', /\/vibe-study\/notes\/task-a\/explanation$/, async () => {
      if (++calls === 1) return pending.promise
      return undefined
    })
    server.setExplanation('task-a', explanation('Stored'))
    const runtime = await syncedRuntime()
    const { result, rerender } = renderHook(({ readAttempt }) => useNoteExplanation('task-a', null, readAttempt), {
      initialProps: { readAttempt: 0 },
      wrapper: wrapperFor(runtime),
    })
    await waitFor(() => expect(calls).toBe(1))
    rerender({ readAttempt: 1 })
    await act(async () => pending.reject(new Error('offline')))
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Stored'))
    expect(calls).toBe(2)
  })

  it('does nothing when readAttempt changes after a successful read', async () => {
    server.setExplanation('task-a', explanation('Stored'))
    const runtime = await syncedRuntime()
    const { result, rerender } = renderHook(({ readAttempt }) => useNoteExplanation('task-a', null, readAttempt), {
      initialProps: { readAttempt: 0 },
      wrapper: wrapperFor(runtime),
    })
    await waitFor(() => expect(result.current.explanation?.summary).toBe('Stored'))

    rerender({ readAttempt: 1 })
    rerender({ readAttempt: 2 })
    await act(async () => {})
    expect(server.calls('GET', /\/notes\/task-a\/explanation$/)).toHaveLength(1)
    expect(result.current.readFailure).toBeNull()
  })
})
