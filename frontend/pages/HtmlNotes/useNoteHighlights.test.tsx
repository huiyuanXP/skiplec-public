import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteHighlight, NoteHighlightCreateResponse, NoteHighlightUpdateResponse } from '../../services/api/types'
import { useNoteHighlights } from './useNoteHighlights'

const { api } = vi.hoisted(() => ({
  api: {
    listNoteHighlights: vi.fn(),
    createNoteHighlight: vi.fn(),
    updateNoteHighlight: vi.fn(),
    updateNoteHighlightAnchors: vi.fn(),
    deleteNoteHighlights: vi.fn(),
    undoNoteHighlights: vi.fn(),
  },
}))
vi.mock('../../services/api', () => ({ apiService: api }))

function highlight(overrides: Partial<NoteHighlight> = {}): NoteHighlight {
  return {
    id: 'h1',
    color: 'yellow',
    quote: 'content',
    start: 8,
    prefix: '# Note\n\n',
    suffix: '',
    created_at: '2026-12-19T00:00:00Z',
    ...overrides,
  }
}

function createdResponse(
  created: NoteHighlight,
  highlights: NoteHighlight[],
  replacedIds: string[] = [],
): NoteHighlightCreateResponse {
  return { highlight: created, highlights, replaced_ids: replacedIds, undo_group_id: 'create' }
}

function recoloredResponse(updated: NoteHighlight, highlights = [updated]): NoteHighlightUpdateResponse {
  return { highlight: updated, highlights, undo_group_id: 'recolor' }
}

function notFound(message = 'Highlight not found') {
  return Object.assign(new Error(message), { statusCode: 404 })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useNoteHighlights', () => {
  it('applies complete lists after create, recolor, anchor update, batch delete and undo', async () => {
    const first = highlight()
    const created = highlight({ id: 'h2', color: 'blue', quote: 'word', start: 2, prefix: '', suffix: '' })
    const recolored = { ...first, color: 'green' as const }
    api.listNoteHighlights.mockResolvedValue({ highlights: [first] })
    api.createNoteHighlight.mockResolvedValue(createdResponse(created, [first, created]))
    api.updateNoteHighlight.mockResolvedValueOnce(recoloredResponse(recolored, [recolored, created]))
    const moved = { ...recolored, start: 24, prefix: 'note ', suffix: '' }
    api.updateNoteHighlightAnchors.mockResolvedValue({ highlights: [moved, created], skipped_ids: [] })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: 'delete' })
    api.undoNoteHighlights.mockResolvedValue({ highlights: [moved, created], undone: true })

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([first]))
    expect(api.listNoteHighlights).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({ signal: expect.anything() }),
    )

    const input = { color: 'blue' as const, quote: 'word', start: 2, prefix: 'a', suffix: 'b' }
    await act(async () => {
      await expect(result.current.createHighlight(input)).resolves.toEqual({
        highlight: created,
        undoGroupId: 'create',
      })
    })
    expect(api.createNoteHighlight).toHaveBeenCalledWith('task-1', input)
    expect(result.current.highlights).toEqual([first, created])

    await act(async () => {
      await expect(result.current.recolorHighlight('h1', 'green')).resolves.toBe('recolor')
    })
    expect(api.updateNoteHighlight).toHaveBeenCalledWith('task-1', 'h1', { color: 'green' })
    expect(result.current.highlights).toEqual([recolored, created])

    const anchorUpdate = { id: 'h1', start: 24, prefix: 'note ', suffix: '' }
    await act(async () => {
      await result.current.updateHighlightAnchors([anchorUpdate])
    })
    expect(api.updateNoteHighlightAnchors).toHaveBeenCalledWith('task-1', [anchorUpdate])
    expect(result.current.highlights).toEqual([moved, created])

    await act(async () => {
      await expect(result.current.deleteHighlights(['h1', 'h2'])).resolves.toBe('delete')
    })
    expect(api.deleteNoteHighlights).toHaveBeenCalledWith('task-1', ['h1', 'h2'])
    expect(result.current.highlights).toEqual([])

    await act(async () => {
      await expect(result.current.undoHighlights('task-1', 'delete')).resolves.toBe(true)
    })
    expect(api.undoNoteHighlights).toHaveBeenCalledWith('task-1', 'delete')
    expect(result.current.highlights).toEqual([moved, created])
  })

  it('applies the persisted list returned by POST when overlapping highlights were replaced', async () => {
    const existing = highlight({ id: 'h1', color: 'yellow', quote: 'Hello world', start: 0 })
    const left = highlight({ id: 'h2', color: 'yellow', quote: 'Hello ', start: 0, suffix: 'world' })
    const created = highlight({ id: 'h3', color: 'blue', quote: 'world', start: 6, prefix: 'Hello ', suffix: '' })
    api.listNoteHighlights.mockResolvedValue({ highlights: [existing] })
    api.createNoteHighlight.mockResolvedValue(createdResponse(created, [left, created], ['h1']))

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([existing]))

    await act(async () => {
      await result.current.createHighlight({ color: 'blue', quote: 'world', start: 6, prefix: 'Hello ', suffix: '' })
    })

    expect(result.current.highlights).toEqual([left, created])
  })

  it('merges local writes confirmed while the initial list request is still pending', async () => {
    const load = deferred<{ highlights: NoteHighlight[] }>()
    const existing = highlight()
    const created = highlight({ id: 'h2', color: 'blue', quote: 'word', start: 2, prefix: '', suffix: '' })
    api.listNoteHighlights.mockReturnValueOnce(load.promise)
    api.createNoteHighlight.mockResolvedValue(createdResponse(created, [existing, created]))
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [created], undo_group_id: 'delete' })

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(api.listNoteHighlights).toHaveBeenCalledTimes(1))
    expect(result.current.loading).toBe(true)

    await act(async () => {
      await result.current.createHighlight({ color: 'blue', quote: 'word', start: 2 })
    })
    await act(async () => {
      await result.current.deleteHighlights(['h1'])
    })
    expect(result.current.highlights).toEqual([created])

    await act(async () => {
      load.resolve({ highlights: [existing] })
      await load.promise
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.highlights).toEqual([created])
  })

  it('discards a response that arrives after switching notes', async () => {
    const first = deferred<{ highlights: NoteHighlight[] }>()
    const second = deferred<{ highlights: NoteHighlight[] }>()
    api.listNoteHighlights.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const { result, rerender } = renderHook(({ taskId }) => useNoteHighlights(taskId), {
      initialProps: { taskId: 'task-1' },
    })
    const firstSignal = api.listNoteHighlights.mock.calls[0][1].signal as AbortSignal

    rerender({ taskId: 'task-2' })
    expect(firstSignal.aborted).toBe(true)
    expect(result.current.highlights).toEqual([])

    const fromSecond = highlight({ id: 'second', quote: 'second note', start: 0 })
    await act(async () => {
      second.resolve({ highlights: [fromSecond] })
      await second.promise
    })
    await waitFor(() => expect(result.current.highlights).toEqual([fromSecond]))

    const fromFirst = highlight({ id: 'first', quote: 'first note', start: 0 })
    await act(async () => {
      first.resolve({ highlights: [fromFirst] })
      await first.promise
    })
    expect(result.current.highlights).toEqual([fromSecond])
  })

  it('leaves another note untouched when a write from the previous note is confirmed', async () => {
    const stored = highlight()
    const create = deferred<NoteHighlightCreateResponse>()
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.createNoteHighlight.mockReturnValueOnce(create.promise)

    const { result, rerender } = renderHook(({ taskId }) => useNoteHighlights(taskId), {
      initialProps: { taskId: 'task-1' },
    })
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))
    const creating = result.current.createHighlight({ color: 'blue', quote: 'word', start: 20 })
    rerender({ taskId: 'task-2' })
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    await act(async () => {
      create.resolve(createdResponse(highlight({ id: 'h2' }), [highlight({ id: 'h2' })]))
      await creating
    })
    expect(result.current.highlights).toEqual([stored])
    expect(api.listNoteHighlights).toHaveBeenCalledTimes(2)
  })

  it('reloads the list when a write is confirmed after leaving and reopening the note', async () => {
    const stored = highlight()
    const created = highlight({ id: 'h2', color: 'blue', quote: 'word', start: 20 })
    const create = deferred<NoteHighlightCreateResponse>()
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.createNoteHighlight.mockReturnValueOnce(create.promise)

    const { result, rerender } = renderHook(({ taskId }) => useNoteHighlights(taskId), {
      initialProps: { taskId: 'task-1' },
    })
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))
    const creating = result.current.createHighlight({ color: 'blue', quote: 'word', start: 20 })
    rerender({ taskId: 'task-2' })
    rerender({ taskId: 'task-1' })
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    api.listNoteHighlights.mockResolvedValue({ highlights: [stored, created] })
    await act(async () => {
      create.resolve(createdResponse(created, [stored, created]))
      await creating
    })
    await waitFor(() => expect(result.current.highlights).toEqual([stored, created]))
  })

  it('keeps the server state when a write fails and reports the failure to the caller', async () => {
    const stored = highlight()
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.createNoteHighlight.mockRejectedValue(new Error('Storage unavailable'))
    api.updateNoteHighlight.mockRejectedValue(new Error('Storage unavailable'))
    api.deleteNoteHighlights.mockRejectedValue(new Error('Storage unavailable'))

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    const failures: unknown[] = []
    await act(async () => {
      await result.current.createHighlight({ color: 'blue', quote: 'content', start: 8 }).catch((error) => {
        failures.push(error)
      })
      await result.current.recolorHighlight('h1', 'pink').catch((error) => {
        failures.push(error)
      })
      await result.current.deleteHighlights(['h1']).catch((error) => {
        failures.push(error)
      })
    })

    expect(failures).toHaveLength(3)
    expect(failures.every((error) => error instanceof Error)).toBe(true)
    expect(result.current.highlights).toEqual([stored])
    expect(result.current.error).toBeNull()
  })

  it('treats deleting a missing highlight as success and removes it locally', async () => {
    const stored = highlight()
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: null })

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    await act(async () => {
      await expect(result.current.deleteHighlights(['h1'])).resolves.toBeNull()
    })

    expect(result.current.highlights).toEqual([])
  })

  it('removes a missing highlight locally and reloads when recolor answers 404', async () => {
    const stored = highlight()
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [stored] }).mockResolvedValueOnce({ highlights: [] })
    api.updateNoteHighlight.mockRejectedValue(notFound())

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    let updated: string | null = null
    await act(async () => {
      updated = await result.current.recolorHighlight('h1', 'green')
    })

    expect(updated).toBeNull()
    await waitFor(() => expect(api.listNoteHighlights).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.highlights).toEqual([]))
  })

  it('removes ids skipped by a batch anchor response locally', async () => {
    const stored = highlight()
    const kept = highlight({ id: 'h2', quote: 'word', start: 2 })
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored, kept] })
    api.updateNoteHighlightAnchors.mockResolvedValue({ highlights: [kept], skipped_ids: ['h1'] })

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored, kept]))

    await act(async () => {
      await result.current.updateHighlightAnchors([{ id: 'h1', start: 12, prefix: '', suffix: '' }])
    })

    expect(api.updateNoteHighlightAnchors).toHaveBeenCalledWith('task-1', [
      { id: 'h1', start: 12, prefix: '', suffix: '' },
    ])
    expect(result.current.highlights).toEqual([kept])
    expect(api.listNoteHighlights).toHaveBeenCalledTimes(1)
  })

  it('ignores a late batch anchor response when the highlight was deleted while the request was in flight', async () => {
    const stored = highlight()
    const anchor = deferred<{ highlights: NoteHighlight[]; skipped_ids: string[] }>()
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.updateNoteHighlightAnchors.mockReturnValue(anchor.promise)
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: 'delete' })

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    let pending: ReturnType<typeof result.current.updateHighlightAnchors> = Promise.resolve({
      highlights: [],
      skipped_ids: [],
    })
    await act(async () => {
      pending = result.current.updateHighlightAnchors([{ id: 'h1', start: 12, prefix: '', suffix: '' }])
      await result.current.deleteHighlights(['h1'])
    })
    expect(result.current.highlights).toEqual([])

    api.listNoteHighlights.mockResolvedValue({ highlights: [] })
    await act(async () => {
      anchor.resolve({ highlights: [{ ...stored, start: 12 }], skipped_ids: [] })
      await pending
    })
    expect(result.current.highlights).toEqual([])
  })

  it('ignores a late recolor response when the highlight was deleted while the request was in flight', async () => {
    const stored = highlight()
    const patch = deferred<NoteHighlightUpdateResponse>()
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.updateNoteHighlight.mockReturnValue(patch.promise)
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: 'delete' })

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    let recolor: Promise<string | null> = Promise.resolve(null)
    await act(async () => {
      recolor = result.current.recolorHighlight('h1', 'green')
      await result.current.deleteHighlights(['h1'])
    })
    expect(result.current.highlights).toEqual([])

    api.listNoteHighlights.mockResolvedValue({ highlights: [] })
    await act(async () => {
      patch.resolve(recoloredResponse({ ...stored, color: 'green' }))
      await recolor
    })
    expect(result.current.highlights).toEqual([])
  })

  it('recolors every passage of the same highlight group locally and keeps them across a late list', async () => {
    const first = highlight({ id: 'h1', quote: 'one', start: 0, group_id: 'g1' })
    const second = highlight({ id: 'h2', quote: 'two', start: 10, group_id: 'g1' })
    const other = highlight({ id: 'h3', quote: 'three', start: 20 })
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [first, second, other] })
    const reload = deferred<{ highlights: NoteHighlight[] }>()
    api.listNoteHighlights.mockReturnValueOnce(reload.promise)
    const recolored = { ...first, color: 'green' as const }
    api.updateNoteHighlight.mockResolvedValue(
      recoloredResponse(recolored, [recolored, { ...second, color: 'green' }, other]),
    )

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([first, second, other]))
    act(() => result.current.reload())
    await waitFor(() => expect(api.listNoteHighlights).toHaveBeenCalledTimes(2))

    let updated: string | null = null
    await act(async () => {
      updated = await result.current.recolorHighlight('h1', 'green')
    })
    expect(updated).toBe('recolor')
    expect(api.updateNoteHighlight).toHaveBeenCalledWith('task-1', 'h1', { color: 'green' })
    expect(result.current.highlights.map((item) => [item.id, item.color])).toEqual([
      ['h1', 'green'],
      ['h2', 'green'],
      ['h3', 'yellow'],
    ])

    await act(async () => {
      reload.resolve({ highlights: [first, second, other] })
      await reload.promise
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.highlights.map((item) => [item.id, item.color])).toEqual([
      ['h1', 'green'],
      ['h2', 'green'],
      ['h3', 'yellow'],
    ])
  })

  it('removes every passage of the same group on successful delete while a list is in flight', async () => {
    const first = highlight({ id: 'h1', quote: 'one', start: 0, group_id: 'g1' })
    const second = highlight({ id: 'h2', quote: 'two', start: 10, group_id: 'g1' })
    const other = highlight({ id: 'h3', quote: 'three', start: 20 })
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [first, second, other] })
    const reload = deferred<{ highlights: NoteHighlight[] }>()
    api.listNoteHighlights.mockReturnValueOnce(reload.promise)
    api.deleteNoteHighlights.mockResolvedValueOnce({ highlights: [other], undo_group_id: 'delete' })

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([first, second, other]))
    act(() => result.current.reload())
    await waitFor(() => expect(api.listNoteHighlights).toHaveBeenCalledTimes(2))

    await act(async () => {
      await expect(result.current.deleteHighlights(['h1'])).resolves.toBe('delete')
    })
    expect(result.current.highlights.map((item) => item.id)).toEqual(['h3'])

    await act(async () => {
      reload.resolve({ highlights: [first, second, other] })
      await reload.promise
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.highlights.map((item) => item.id)).toEqual(['h3'])
  })

  it('keeps the latest confirmed snapshot when an earlier create arrives last', async () => {
    const first = highlight()
    const second = highlight({ id: 'h2', quote: 'more', start: 20 })
    const slow = deferred<NoteHighlightCreateResponse>()
    api.listNoteHighlights.mockResolvedValue({ highlights: [] })
    api.createNoteHighlight
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(createdResponse(second, [first, second]))
    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.loading).toBe(false))

    const pending = result.current.createHighlight(first)
    await act(async () => {
      await result.current.createHighlight(second)
    })
    expect(result.current.highlights).toEqual([first, second])
    api.listNoteHighlights.mockResolvedValue({ highlights: [first, second] })
    await act(async () => {
      slow.resolve(createdResponse(first, [first]))
      await pending
    })
    expect(result.current.highlights).toEqual([first, second])
  })

  it('reloads the list when the server handled two writes in the opposite order', async () => {
    const first = highlight()
    const second = highlight({ id: 'h2', quote: 'more', start: 20 })
    const slow = deferred<NoteHighlightCreateResponse>()
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [] })
    api.createNoteHighlight.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(createdResponse(second, [second]))
    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.loading).toBe(false))

    const pending = result.current.createHighlight(first)
    await act(async () => {
      await result.current.createHighlight(second)
    })
    expect(result.current.highlights).toEqual([second])
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [second, first] })
    await act(async () => {
      slow.resolve(createdResponse(first, [second, first]))
      await pending
    })
    await waitFor(() => expect(result.current.highlights).toEqual([second, first]))
    expect(api.listNoteHighlights).toHaveBeenCalledTimes(2)
  })

  it('keeps a confirmed create when a newer request fails first', async () => {
    const created = highlight()
    const slow = deferred<NoteHighlightCreateResponse>()
    api.listNoteHighlights.mockResolvedValue({ highlights: [] })
    api.createNoteHighlight.mockReturnValueOnce(slow.promise).mockRejectedValueOnce(new Error('Offline'))
    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const pending = result.current.createHighlight(created)
    await expect(result.current.createHighlight({ quote: 'more', start: 20, color: 'green' })).rejects.toThrow(
      'Offline',
    )
    await act(async () => {
      slow.resolve(createdResponse(created, [created]))
      await pending
    })
    expect(result.current.highlights).toEqual([created])
  })

  it('keeps a restored id across late list and skipped anchor responses', async () => {
    const stored = highlight()
    const list = deferred<{ highlights: NoteHighlight[] }>()
    const anchor = deferred<{ highlights: NoteHighlight[]; skipped_ids: string[] }>()
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [stored] }).mockReturnValueOnce(list.promise)
    api.updateNoteHighlightAnchors.mockReturnValueOnce(anchor.promise)
    api.deleteNoteHighlights.mockResolvedValue({ highlights: [], undo_group_id: 'delete' })
    api.undoNoteHighlights.mockResolvedValue({ highlights: [stored], undone: true })
    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))
    act(() => result.current.reload())
    const pending = result.current.updateHighlightAnchors([{ id: stored.id, start: 12, prefix: '', suffix: '' }])
    await act(async () => {
      await result.current.deleteHighlights([stored.id])
      await result.current.undoHighlights('task-1', 'delete')
    })
    expect(result.current.highlights).toEqual([stored])
    await act(async () => list.resolve({ highlights: [] }))
    expect(result.current.loading).toBe(false)
    expect(result.current.highlights).toEqual([stored])
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    await act(async () => {
      anchor.resolve({ highlights: [], skipped_ids: [stored.id] })
      await pending
    })
    expect(result.current.highlights).toEqual([stored])
  })

  it('adopts newer changes when undo is declined and leaves them intact if another undo fails', async () => {
    const stored = highlight()
    const newer = highlight({ id: 'replacement', color: 'green' })
    api.listNoteHighlights.mockResolvedValue({ highlights: [stored] })
    api.undoNoteHighlights
      .mockResolvedValueOnce({ highlights: [newer], undone: false })
      .mockRejectedValueOnce(new Error('Storage unavailable'))
    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))
    await act(async () => {
      await expect(result.current.undoHighlights('task-1', 'create')).resolves.toBe(false)
    })
    expect(result.current.highlights).toEqual([newer])
    await expect(result.current.undoHighlights('task-1', 'delete')).rejects.toThrow('Storage unavailable')
    expect(result.current.highlights).toEqual([newer])
  })

  it('returns the undo result without applying it to another note', async () => {
    const pending = deferred<{ highlights: NoteHighlight[]; undone: boolean }>()
    const other = highlight({ id: 'other' })
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [] }).mockResolvedValueOnce({ highlights: [other] })
    api.undoNoteHighlights.mockReturnValueOnce(pending.promise)
    const { result, rerender } = renderHook((task: string) => useNoteHighlights(task), { initialProps: 'task-1' })
    const undo = result.current.undoHighlights('task-1', 'delete')
    rerender('task-2')
    await waitFor(() => expect(result.current.highlights).toEqual([other]))
    await act(async () => {
      pending.resolve({ highlights: [highlight()], undone: true })
      await expect(undo).resolves.toBe(true)
    })
    expect(result.current.highlights).toEqual([other])
  })

  it('does not request highlights while disabled and rejects writes without a task', async () => {
    const { result } = renderHook(() => useNoteHighlights(null, { enabled: true }))
    expect(api.listNoteHighlights).not.toHaveBeenCalled()

    await expect(result.current.createHighlight({ color: 'yellow', quote: 'x', start: 0 })).rejects.toThrow(
      'No note selected',
    )

    const disabled = renderHook(() => useNoteHighlights('task-1', { enabled: false }))
    expect(api.listNoteHighlights).not.toHaveBeenCalled()
    expect(disabled.result.current.highlights).toEqual([])
  })

  it('keeps the current list visible while reloading the same note', async () => {
    const stored = highlight()
    const added = highlight({ id: 'h2', color: 'blue', quote: 'word', start: 2, prefix: '', suffix: '' })
    const reload = deferred<{ highlights: NoteHighlight[] }>()
    api.listNoteHighlights.mockResolvedValueOnce({ highlights: [stored] }).mockReturnValueOnce(reload.promise)

    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.highlights).toEqual([stored]))

    act(() => result.current.reload())
    await waitFor(() => expect(api.listNoteHighlights).toHaveBeenCalledTimes(2))
    expect(result.current.highlights).toEqual([stored])

    await act(async () => {
      reload.resolve({ highlights: [stored, added] })
      await reload.promise
    })
    await waitFor(() => expect(result.current.highlights).toEqual([stored, added]))
  })

  it('surfaces a load failure and clears the error on reload', async () => {
    api.listNoteHighlights.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({
      highlights: [highlight()],
    })
    const { result } = renderHook(() => useNoteHighlights('task-1'))
    await waitFor(() => expect(result.current.error).toBe('Offline'))
    expect(result.current.loading).toBe(false)

    act(() => result.current.reload())
    await waitFor(() => expect(result.current.highlights).toEqual([highlight()]))
    expect(result.current.error).toBeNull()
  })
})
