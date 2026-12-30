import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { TiptapEditor, type TiptapEditorRef } from '../../components/TiptapEditor'
import { subscribeNotesDeleted } from '../../lib/noteDeletions'
import type { HtmlNoteItem } from '../../services/api'
import { NoteBatchError, readBatchError } from '../../services/noteBatch'
import { fetchNoteContent, type NoteContent } from '../../services/noteContentService'
import { markdownToEditorHtml } from '../../utils/markdownConverter'
import { useNoteManagement, type UseNoteManagementReturn } from './useNoteManagement'

const mocks = vi.hoisted(() => ({
  listItems: [] as HtmlNoteItem[],
  api: {
    pinNote: vi.fn(),
    batchNotes: vi.fn(),
    duplicateNote: vi.fn(),
    renameNote: vi.fn(),
    deleteHtmlNote: vi.fn(),
  },
  cache: {
    fetchNotesList: vi.fn(),
    addNoteToCache: vi.fn().mockResolvedValue(undefined),
    removeNoteFromCache: vi.fn().mockResolvedValue(undefined),
    updateNoteInCache: vi.fn().mockResolvedValue(undefined),
    fetchAllPagesJson: vi.fn().mockResolvedValue(null),
  },
  notify: { notifySuccess: vi.fn(), notifyError: vi.fn() },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params[name] ?? '')) : key,
  }),
}))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: mocks.api,
  }
})
vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({ config: { selectedModels: [] } }),
}))
vi.mock('../../contexts/CacheContext', () => ({ useCache: () => mocks.cache }))
vi.mock('../../components/NotificationSystem', () => ({ useTaskNotifications: () => mocks.notify }))
vi.mock('../../services/noteContentService', () => ({ fetchNoteContent: vi.fn().mockResolvedValue(null) }))
vi.mock('../../services/cacheService', () => ({ setCacheItem: vi.fn(), CacheKeys: { MARKDOWN_CONTENT: () => 'k' } }))
vi.mock('../../lib/analytics', () => ({ trackNoteDeleted: vi.fn() }))
vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))

const item = (taskId: string, extra: Partial<HtmlNoteItem> = {}): HtmlNoteItem => ({
  task_id: taskId,
  file_name: `${taskId}.md`,
  mtime: 1000,
  size: 10,
  display_name: taskId,
  note_type: 'markdown',
  ...extra,
})

async function setup(items: HtmlNoteItem[]) {
  mocks.cache.fetchNotesList.mockResolvedValue(items)
  const hook = renderHook(() => useNoteManagement())
  await waitFor(() => expect(hook.result.current.notes).toHaveLength(items.length))
  return hook
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(fetchNoteContent).mockReset()
  vi.mocked(fetchNoteContent).mockResolvedValue(null)
  mocks.cache.addNoteToCache.mockResolvedValue(undefined)
  mocks.cache.updateNoteInCache.mockResolvedValue(undefined)
  mocks.cache.fetchAllPagesJson.mockResolvedValue(null)
})

describe('note list mapping', () => {
  it('keeps the stored title alongside an optional heading in cached list entries', async () => {
    const { result } = await setup([
      item('a', { display_name: 'note', heading: 'Vectors' }),
      item('b', { display_name: 'note' }),
    ])
    expect(result.current.notes[0]).toMatchObject({ title: 'note', heading: 'Vectors' })
    expect(result.current.notes[1].heading).toBeUndefined()
  })

  it('carries the pinned flag and the creation and modification times', async () => {
    const { result } = await setup([item('t1', { pinned: true, created_at: 500, mtime: 2000 })])

    const [note] = result.current.notes
    expect(note.pinned).toBe(true)
    expect(note.createdAt).toEqual(new Date(500_000))
    expect(note.modifiedAt).toEqual(new Date(2_000_000))
  })

  it('uses the modification time as creation time for a legacy note without a task row', async () => {
    const { result } = await setup([item('t1', { created_at: null, mtime: 2000 })])

    expect(result.current.notes[0].createdAt).toEqual(new Date(2_000_000))
  })
})

describe('pinning', () => {
  it('shows the pin at once and saves it', async () => {
    mocks.api.pinNote.mockResolvedValue({ success: true, pinned: true })
    const { result } = await setup([item('t1')])
    const noteId = result.current.notes[0].id

    await act(() => result.current.handleTogglePinNote(noteId, true))

    expect(mocks.api.pinNote).toHaveBeenCalledWith('t1', true)
    expect(result.current.notes[0].pinned).toBe(true)
    expect(mocks.cache.updateNoteInCache).toHaveBeenCalledWith('t1', { pinned: true })
  })

  it('reverts the pin and reports the failure when the server rejects it', async () => {
    mocks.api.pinNote.mockRejectedValue(new Error('server error'))
    const { result } = await setup([item('t1', { pinned: false })])
    const noteId = result.current.notes[0].id

    await act(() => result.current.handleTogglePinNote(noteId, true))

    expect(result.current.notes[0].pinned).toBe(false)
    expect(mocks.notify.notifyError).toHaveBeenCalledWith('Task failed', 'Failed to update pin')
    expect(mocks.cache.updateNoteInCache).not.toHaveBeenCalled()
  })

  it('unpins a pinned note', async () => {
    mocks.api.pinNote.mockResolvedValue({ success: true, pinned: false })
    const { result } = await setup([item('t1', { pinned: true })])

    await act(() => result.current.handleTogglePinNote(result.current.notes[0].id, false))

    expect(mocks.api.pinNote).toHaveBeenCalledWith('t1', false)
    expect(result.current.notes[0].pinned).toBe(false)
  })
})

describe('duplicating', () => {
  const copy = item('copy-1', { display_name: 'Lecture (copy)', file_name: 'Lecture (copy).md', folder_id: 'f1' })

  it('lists the copy first, caches it and confirms', async () => {
    mocks.api.duplicateNote.mockResolvedValue(copy)
    const { result } = await setup([item('t1'), item('t2')])

    await act(() => result.current.handleDuplicateNote(result.current.notes[1].id))

    expect(mocks.api.duplicateNote).toHaveBeenCalledWith('t2')
    expect(result.current.notes.map((n) => n.taskId)).toEqual(['copy-1', 't1', 't2'])
    expect(result.current.notes[0]).toMatchObject({ title: 'Lecture (copy)', folderId: 'f1' })
    expect(mocks.cache.addNoteToCache).toHaveBeenCalledWith(copy)
    expect(mocks.notify.notifySuccess).toHaveBeenCalledWith('Success', 'Note duplicated')
  })

  it('leaves the list unchanged and reports the failure when the server rejects it', async () => {
    mocks.api.duplicateNote.mockRejectedValue(new Error('server error'))
    const { result } = await setup([item('t1')])

    await act(() => result.current.handleDuplicateNote(result.current.notes[0].id))

    expect(result.current.notes.map((n) => n.taskId)).toEqual(['t1'])
    expect(mocks.notify.notifyError).toHaveBeenCalledWith('Task failed', 'Failed to duplicate note')
    expect(mocks.notify.notifySuccess).not.toHaveBeenCalled()
  })

  it('ignores a repeated request while the first is still running', async () => {
    let finish: (value: HtmlNoteItem) => void = () => undefined
    mocks.api.duplicateNote.mockReturnValue(new Promise<HtmlNoteItem>((resolve) => (finish = resolve)))
    const { result } = await setup([item('t1')])
    const noteId = result.current.notes[0].id

    let first: Promise<void> = Promise.resolve()
    act(() => {
      first = result.current.handleDuplicateNote(noteId)
    })
    await act(() => result.current.handleDuplicateNote(noteId))
    await act(async () => {
      finish(copy)
      await first
    })

    expect(mocks.api.duplicateNote).toHaveBeenCalledTimes(1)
    expect(result.current.notes).toHaveLength(2)
  })
})

it('undo restores only newly trashed tasks and refreshes the list after partial failure', async () => {
  const items = ['a', 'b', 'c', 'd'].map((id) => item(id))
  const { result } = await setup(items)
  const ids = result.current.notes.map((note) => note.id)
  mocks.api.batchNotes.mockResolvedValueOnce({
    results: [
      { task_id: 'a', ok: true, changed: true },
      { task_id: 'b', ok: true, changed: true },
      { task_id: 'c', ok: true, changed: false },
      { task_id: 'd', ok: false },
    ],
  })
  mocks.cache.fetchNotesList.mockResolvedValueOnce(items.slice(3))
  await act(async () => {
    expect(await result.current.handleBatchNotes(ids, 'delete')).toEqual([ids[3]])
  })
  expect(result.current.selectedNoteId).toBeNull()
  expect(result.current.notes.map((note) => note.taskId)).toEqual(['d'])
  expect(mocks.notify.notifySuccess).toHaveBeenCalledTimes(1)
  mocks.api.batchNotes.mockResolvedValueOnce({ results: [{ task_id: 'a', ok: true }, { task_id: 'b', ok: false }] })
  mocks.cache.fetchNotesList.mockResolvedValueOnce([items[0], items[3]])
  await act(async () => mocks.notify.notifySuccess.mock.calls[0][3].onClick())
  expect(mocks.api.batchNotes).toHaveBeenLastCalledWith(['a', 'b'], 'restore')
  expect(result.current.notes.map((note) => note.taskId)).toEqual(['a', 'd'])
  expect(mocks.notify.notifyError).toHaveBeenCalledWith('Task failed', 'Failed to restore from Trash. Incomplete note restore')
})

it('announces the notes a batch deleted, without the ones that failed', async () => {
  const deleted = vi.fn()
  onTestFinished(subscribeNotesDeleted(deleted))
  const { result } = await setup(['a', 'b', 'c'].map((id) => item(id)))
  const ids = result.current.notes.map((note) => note.id)
  const results = [
    { task_id: 'a', ok: true, changed: true },
    { task_id: 'b', ok: false },
    { task_id: 'c', ok: true, changed: true },
  ]

  mocks.api.batchNotes.mockResolvedValueOnce({ results })
  await act(async () => void (await result.current.handleBatchNotes(ids, 'move_folder', 'f1')))
  expect(deleted).not.toHaveBeenCalled()

  mocks.api.batchNotes.mockResolvedValueOnce({ results })
  await act(async () => void (await result.current.handleBatchNotes(ids, 'delete')))
  expect(deleted.mock.calls).toEqual([[['a', 'c']]])
})

it('announces nothing when every deletion of a batch fails', async () => {
  const deleted = vi.fn()
  onTestFinished(subscribeNotesDeleted(deleted))
  const { result } = await setup([item('a')])
  const ids = result.current.notes.map((note) => note.id)

  mocks.api.batchNotes.mockResolvedValueOnce({ results: [{ task_id: 'a', ok: false }] })
  await act(async () => void (await result.current.handleBatchNotes(ids, 'delete')))

  expect(deleted).not.toHaveBeenCalled()
})

it('names the number of notes in the undo toast', async () => {
  const items = ['a', 'b', 'c'].map((id) => item(id))
  const { result } = await setup(items)
  const ids = result.current.notes.map((note) => note.id)
  mocks.api.batchNotes.mockResolvedValueOnce({
    results: items.map((entry) => ({ task_id: entry.task_id, ok: true, changed: true })),
  })
  mocks.cache.fetchNotesList.mockResolvedValueOnce([])

  await act(async () => {
    expect(await result.current.handleBatchNotes(ids, 'delete')).toEqual([])
  })

  expect(mocks.notify.notifySuccess).toHaveBeenCalledWith(
    'Moved to Trash',
    '3 notes moved to Trash. You can restore them for 7 days.',
    true,
    expect.objectContaining({ label: 'Undo' }),
  )
})

it('keeps a missing move target distinct through the real batch wrapper', async () => {
  const { result } = await setup([item('a')])
  const ids = result.current.notes.map((note) => note.id)
  for (const [action, detail] of [
    ['move_folder', 'Folder not found'],
    ['move_course', 'Course not found'],
  ] as const) {
    mocks.api.batchNotes.mockRejectedValueOnce(
      Object.assign(new Error(detail), { statusCode: 404, detail }),
    )
    mocks.cache.fetchNotesList.mockResolvedValueOnce([item('a')])
    const failure = await result.current
      .handleBatchNotes(ids, action, 'gone')
      .catch((error) => error)
    expect(failure).toBeInstanceOf(NoteBatchError)
    expect(readBatchError(failure).missingTarget).toBe(detail)
  }
})

it('reports partial failure only through the returned failed notes', async () => {
  const items = ['a', 'b'].map((id) => item(id))
  const { result } = await setup(items)
  const ids = result.current.notes.map((note) => note.id)
  mocks.api.batchNotes.mockResolvedValueOnce({
    results: [
      { task_id: 'a', ok: true, changed: true },
      { task_id: 'b', ok: false, error: 'failed' },
    ],
  })
  mocks.cache.fetchNotesList.mockResolvedValueOnce([items[1]])

  let failed: string[] = []
  await act(async () => {
    failed = await result.current.handleBatchNotes(ids, 'move_folder', 'f1')
  })

  expect(failed).toEqual([ids[1]])
  expect(mocks.notify.notifyError).not.toHaveBeenCalled()
})

it('refreshes the list after a failed batch request and leaves the error to the caller', async () => {
  const items = ['a', 'b'].map((id) => item(id))
  const { result } = await setup(items)
  const ids = result.current.notes.map((note) => note.id)
  mocks.api.batchNotes.mockRejectedValueOnce(new Error('504'))
  mocks.cache.fetchNotesList.mockResolvedValueOnce(items)

  await act(async () => {
    await expect(result.current.handleBatchNotes(ids, 'delete')).rejects.toThrow('504')
  })

  expect(mocks.cache.fetchNotesList).toHaveBeenCalledTimes(2)
  expect(mocks.notify.notifyError).not.toHaveBeenCalled()
  expect(result.current.notes).toHaveLength(2)
})

it('clears a selected note that disappeared after an uncertain delete response', async () => {
  const items = [item('a'), item('b')]
  const { result } = await setup(items)
  const selected = result.current.notes[0].id
  act(() => result.current.handleSelectNote(selected))
  expect(result.current.selectedNoteId).toBe(selected)
  mocks.api.batchNotes.mockRejectedValueOnce(new Error('504'))
  mocks.cache.fetchNotesList.mockResolvedValueOnce([items[1]])

  await act(async () => {
    await expect(result.current.handleBatchNotes([selected], 'delete')).rejects.toThrow('504')
  })

  expect(result.current.notes.map((entry) => entry.taskId)).toEqual(['b'])
  expect(result.current.selectedNoteId).toBeNull()
})

it('keeps partial delete results, remaining ids and every confirmed deletion undoable when a later chunk fails', async () => {
  const items = Array.from({ length: 205 }, (_, index) => item(`t${index}`))
  const { result } = await setup(items)
  const ids = result.current.notes.map((entry) => entry.id)
  const failureCause = new Error('timeout')
  mocks.api.batchNotes
    .mockResolvedValueOnce({
      results: items.slice(0, 100).map((entry) => ({ task_id: entry.task_id, ok: true, changed: true })),
    })
    .mockRejectedValueOnce(failureCause)
  mocks.cache.fetchNotesList.mockResolvedValueOnce(items.slice(100))

  let failure: unknown
  await act(async () => {
    failure = await result.current.handleBatchNotes(ids, 'delete').catch((error) => error)
  })

  expect(failure).toBeInstanceOf(NoteBatchError)
  const batchFailure = failure as NoteBatchError
  expect(batchFailure.results).toHaveLength(100)
  expect(batchFailure.cause).toBe(failureCause)
  expect(batchFailure.remainingIds).toEqual(ids.slice(100))
  expect(mocks.api.batchNotes.mock.calls.map(([taskIds]) => taskIds.length)).toEqual([100, 100])
  expect(result.current.notes.map((entry) => entry.taskId)).toEqual(items.slice(100).map((entry) => entry.task_id))
  expect(mocks.notify.notifySuccess).toHaveBeenCalledWith(
    'Moved to Trash',
    '100 notes moved to Trash. You can restore them for 7 days.',
    true,
    expect.objectContaining({ label: 'Undo' }),
  )
  expect(mocks.notify.notifyError).not.toHaveBeenCalled()

  mocks.api.batchNotes.mockImplementation(async (taskIds: string[]) => ({
    results: taskIds.map((taskId) => ({ task_id: taskId, ok: true, changed: true })),
  }))
  mocks.cache.fetchNotesList.mockResolvedValueOnce(items.slice(100))
  await act(async () => {
    await mocks.notify.notifySuccess.mock.calls[0][3].onClick()
  })
  const restoreCalls = mocks.api.batchNotes.mock.calls.slice(2)
  expect(restoreCalls.map(([taskIds]) => taskIds.length)).toEqual([100])
  expect(restoreCalls.flatMap(([taskIds]) => taskIds)).toEqual(items.slice(0, 100).map((entry) => entry.task_id))

  mocks.api.batchNotes.mockClear()
  mocks.api.batchNotes.mockImplementation(async (taskIds: string[]) => ({
    results: taskIds.map((taskId) => ({ task_id: taskId, ok: true, changed: true })),
  }))
  mocks.cache.fetchNotesList.mockResolvedValueOnce([])
  let remaining: string[] = []
  await act(async () => {
    remaining = await result.current.handleBatchNotes(batchFailure.remainingIds, 'delete')
  })
  expect(mocks.api.batchNotes.mock.calls.map(([taskIds]) => taskIds.length)).toEqual([100, 5])
  expect(mocks.api.batchNotes.mock.calls.flatMap(([taskIds]) => taskIds)).toEqual(
    items.slice(100).map((entry) => entry.task_id),
  )
  expect(remaining).toEqual([])
})

it('shows the delete undo toast only after the list refresh finishes', async () => {
  const items = Array.from({ length: 101 }, (_, index) => item(`t${index}`))
  const { result } = await setup(items)
  const ids = result.current.notes.map((entry) => entry.id)
  mocks.api.batchNotes
    .mockResolvedValueOnce({
      results: items.slice(0, 100).map((entry) => ({ task_id: entry.task_id, ok: true, changed: true })),
    })
    .mockRejectedValueOnce(new Error('timeout'))
  let resolveRefresh: (value: HtmlNoteItem[]) => void = () => undefined
  mocks.cache.fetchNotesList.mockReturnValueOnce(
    new Promise<HtmlNoteItem[]>((resolve) => {
      resolveRefresh = resolve
    }),
  )

  let pending: Promise<string[]> = Promise.resolve([])
  act(() => {
    pending = result.current.handleBatchNotes(ids, 'delete')
  })
  await waitFor(() => expect(mocks.cache.fetchNotesList).toHaveBeenCalledTimes(2))
  expect(mocks.notify.notifySuccess).not.toHaveBeenCalled()

  let failure: unknown
  await act(async () => {
    resolveRefresh([items[100]])
    failure = await pending.catch((error) => error)
  })

  expect(failure).toBeInstanceOf(NoteBatchError)
  expect(mocks.notify.notifySuccess).toHaveBeenCalledWith(
    'Moved to Trash',
    '100 notes moved to Trash. You can restore them for 7 days.',
    true,
    expect.objectContaining({ label: 'Undo' }),
  )
})

it('keeps partial move results and remaining ids when a later chunk reports a missing target', async () => {
  const items = Array.from({ length: 205 }, (_, index) => item(`t${index}`))
  const { result } = await setup(items)
  const ids = result.current.notes.map((entry) => entry.id)
  const failureCause = Object.assign(new Error('Folder not found'), { statusCode: 404, detail: 'Folder not found' })
  mocks.api.batchNotes
    .mockResolvedValueOnce({
      results: items.slice(0, 100).map((entry) => ({ task_id: entry.task_id, ok: true })),
    })
    .mockRejectedValueOnce(failureCause)
  mocks.cache.fetchNotesList.mockResolvedValueOnce(
    items.map((entry, index) => (index < 100 ? { ...entry, folder_id: 'f1' } : entry)),
  )

  let failure: unknown
  await act(async () => {
    failure = await result.current.handleBatchNotes(ids, 'move_folder', 'f1').catch((error) => error)
  })

  expect(failure).toBeInstanceOf(NoteBatchError)
  expect(readBatchError(failure).missingTarget).toBe('Folder not found')
  expect((failure as NoteBatchError).cause).toBe(failureCause)
  expect((failure as NoteBatchError).remainingIds).toEqual(ids.slice(100))
  expect(mocks.api.batchNotes.mock.calls.map(([taskIds]) => taskIds.length)).toEqual([100, 100])
  expect(result.current.notes.slice(0, 100).every((entry) => entry.folderId === 'f1')).toBe(true)
  expect(result.current.notes.slice(100).every((entry) => entry.folderId === null)).toBe(true)
})

it('sends more than 100 notes in chunks, merges failures and undoes every changed note', async () => {
  const items = Array.from({ length: 205 }, (_, index) => item(`t${index}`))
  const { result } = await setup(items)
  const ids = result.current.notes.map((note) => note.id)
  const deleted = (offset: number, count: number, failedIndex = -1) =>
    items.slice(offset, offset + count).map((entry, index) => ({
      task_id: entry.task_id,
      ok: index !== failedIndex,
      changed: index === failedIndex ? undefined : true,
    }))
  mocks.api.batchNotes
    .mockResolvedValueOnce({ results: deleted(0, 100) })
    .mockResolvedValueOnce({ results: deleted(100, 100, 5) })
    .mockResolvedValueOnce({ results: deleted(200, 5) })
  mocks.cache.fetchNotesList.mockResolvedValueOnce([items[105]])

  let failed: string[] = []
  await act(async () => {
    failed = await result.current.handleBatchNotes(ids, 'delete')
  })

  expect(mocks.api.batchNotes.mock.calls.map(([taskIds]) => taskIds.length)).toEqual([100, 100, 5])
  expect(failed).toEqual([ids[105]])
  expect(mocks.notify.notifySuccess).toHaveBeenCalledWith(
    'Moved to Trash',
    '204 notes moved to Trash. You can restore them for 7 days.',
    true,
    expect.objectContaining({ label: 'Undo' }),
  )

  const changedTaskIds = items.filter((entry) => entry.task_id !== 't105').map((entry) => entry.task_id)
  mocks.api.batchNotes.mockImplementation(async (taskIds: string[]) => ({
    results: taskIds.map((taskId) => ({ task_id: taskId, ok: true, changed: true })),
  }))
  mocks.cache.fetchNotesList.mockResolvedValueOnce([])
  await act(async () => {
    await mocks.notify.notifySuccess.mock.calls[0][3].onClick()
  })

  const restoreCalls = mocks.api.batchNotes.mock.calls.slice(3)
  expect(restoreCalls.map(([taskIds]) => taskIds.length)).toEqual([100, 100, 4])
  expect(restoreCalls.flatMap(([taskIds]) => taskIds)).toEqual(changedTaskIds)
})

describe('renaming', () => {
  it.each(['new.md', 'old.md'])('reloads the renamed note body and version when the file is %s', async (fileName) => {
    mocks.cache.fetchNotesList.mockResolvedValue([item('t1', { file_name: 'old.md', display_name: 'Old' })])
    vi.mocked(fetchNoteContent)
      .mockResolvedValueOnce({ task_id: 't1', format: 'markdown', content: '# Old', version: 1, updated_at: null })
      .mockResolvedValueOnce({ task_id: 't1', format: 'markdown', content: '# New', version: 2, updated_at: null })
    mocks.api.renameNote.mockResolvedValue({ success: true, new_title: 'New', new_file_name: fileName })
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 't1' }))
    await waitFor(() => expect(result.current.noteContentData?.version).toBe(1))

    const noteId = result.current.notes[0].id
    await act(() => result.current.handleRenameNote(noteId, 'New'))

    await waitFor(() => expect(result.current.noteContentData).toMatchObject({ content: '# New', version: 2 }))
    expect(result.current.selectedNote).toMatchObject({ title: 'New', fileName })
    expect(vi.mocked(fetchNoteContent)).toHaveBeenCalledTimes(2)
  })

  it('finishes a rename after the open note holds the renamed body', async () => {
    mocks.cache.fetchNotesList.mockResolvedValue([item('t1', { file_name: 'old.md', display_name: 'Old' })])
    const renamed = Promise.withResolvers<Awaited<ReturnType<typeof fetchNoteContent>>>()
    vi.mocked(fetchNoteContent)
      .mockResolvedValueOnce({ task_id: 't1', format: 'markdown', content: '# Old', version: 1, updated_at: null })
      .mockReturnValue(renamed.promise)
    mocks.api.renameNote.mockResolvedValue({ success: true, new_title: 'New', new_file_name: 'new.md' })
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 't1' }))
    await waitFor(() => expect(result.current.noteContentData?.version).toBe(1))

    const settled = vi.fn()
    act(() => void result.current.handleRenameNote(result.current.notes[0].id, 'New').then(settled))
    await waitFor(() => expect(vi.mocked(fetchNoteContent)).toHaveBeenCalledTimes(2))
    await act(async () => {})
    expect(settled).not.toHaveBeenCalled()

    renamed.resolve({ task_id: 't1', format: 'markdown', content: '# New', version: 2, updated_at: null })
    await waitFor(() => expect(settled).toHaveBeenCalled())
    expect(result.current.noteContentData?.version).toBe(2)
  })

  it('keeps the title unchanged while the rename request is in flight', async () => {
    mocks.cache.fetchNotesList.mockResolvedValue([item('t1', { file_name: 'old.md', display_name: 'Old' })])
    const pending = Promise.withResolvers<{ success: true; new_title: string; new_file_name: string }>()
    mocks.api.renameNote.mockReturnValue(pending.promise)
    const { result } = renderHook(() => useNoteManagement({ initialTaskId: 't1' }))
    await waitFor(() => expect(result.current.selectedNote?.title).toBe('Old'))

    let renaming!: Promise<void>
    act(() => {
      renaming = result.current.handleRenameNote(result.current.notes[0].id, 'New')
    })
    expect(result.current.selectedNote?.title).toBe('Old')
    await act(async () => {
      pending.resolve({ success: true, new_title: 'New', new_file_name: 'new.md' })
      await renaming
    })
    expect(result.current.selectedNote).toMatchObject({ title: 'New', fileName: 'new.md' })
  })
})


const TASK = 't1'

function noteContent(content: string, version: number): NoteContent {
  return { task_id: TASK, format: 'markdown', content, version, updated_at: null }
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 409 ? 'Conflict' : 'OK',
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

interface EditorHarnessHandle {
  management: UseNoteManagementReturn | null
  editorRef: { current: TiptapEditorRef | null }
}

function EditorHarness({ handle }: { handle: EditorHarnessHandle }) {
  const [reloadKey, setReloadKey] = useState(0)
  const management = useNoteManagement({
    initialTaskId: TASK,
    editorRef: handle.editorRef,
    onEditorReload: () => setReloadKey((value) => value + 1),
  })
  handle.management = management
  const note = management.selectedNote
  const data = management.noteContentData
  return (
    <>
      <div data-testid="reload-key">{reloadKey}</div>
      <div data-testid="note-content">{data?.content ?? ''}</div>
      <div data-testid="note-version">{String(data?.version ?? '')}</div>
      {note?.noteType === 'markdown' &&
        (management.loadingNoteContent ? (
          <p role="status">Loading…</p>
        ) : management.noteContentError || !data ? (
          <div role="alert">
            <button type="button" onClick={management.retryLoadNoteContent}>
              Retry
            </button>
          </div>
        ) : (
          <TiptapEditor
            key={`${note.taskId}:${reloadKey}`}
            ref={handle.editorRef}
            content={markdownToEditorHtml(data.content)}
            contentType="html"
            editable
            taskId={note.taskId}
            initialVersion={data.version}
            initialMarkdown={data.content}
            autoSaveDebounceMs={60_000}
            showSaveStatus={false}
            showToolbar={false}
            ariaLabel="Note editor"
            onSaveComplete={(version, markdown) =>
              management.setNoteContentData((previous) =>
                previous?.task_id === note.taskId ? { ...previous, content: markdown, version } : previous,
              )
            }
          />
        ))}
    </>
  )
}

async function setupEditor(fileName = 'Title.md', content = '# Original\n\nBody.', version = 1) {
  mocks.cache.fetchNotesList.mockResolvedValue([item(TASK, { file_name: fileName, display_name: 'Title' })])
  vi.mocked(fetchNoteContent).mockResolvedValue(noteContent(content, version))
  const handle: EditorHarnessHandle = { management: null, editorRef: { current: null } }
  const view = render(<EditorHarness handle={handle} />)
  await waitFor(() => expect(handle.editorRef.current).toBeTruthy())
  await waitFor(() => expect(handle.editorRef.current?.savedMarkdown()).toBe(content))
  return { ...view, handle }
}

function typeIntoEditor(handle: EditorHarnessHandle, text: string) {
  const editor = handle.editorRef.current?.getEditor()
  expect(editor).toBeTruthy()
  act(() => {
    editor!.commands.insertContent(text)
  })
}

async function refreshListWithFileName(handle: EditorHarnessHandle, fileName: string) {
  mocks.cache.fetchNotesList.mockResolvedValueOnce([item(TASK, { file_name: fileName, display_name: 'Title' })])
  await act(async () => {
    await handle.management!.fetchNotes()
  })
}

describe('refresh of the open note', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_ENABLE_NOTE_EDIT', 'true')
    const emptyRects = { length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }
    Range.prototype.getClientRects = () => emptyRects as unknown as DOMRectList
    Range.prototype.getBoundingClientRect = () => new DOMRect()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
        observe() {
          this.callback([{ isIntersecting: true }])
        }
        disconnect() {}
      },
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it('keeps typed text and shows the conflict banner when a list refresh renames the open note', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, { detail: 'Version conflict' }, { 'X-Server-Version': '2' }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handle } = await setupEditor()
    typeIntoEditor(handle, 'typed words')
    await waitFor(() => expect(handle.editorRef.current?.savedMarkdown()).toBeNull())
    const before = handle.editorRef.current!.getEditor()
    await refreshListWithFileName(handle, 'note.md')

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('This note changed in another place'))
    expect(screen.getByTestId('tiptap-editor')).toHaveTextContent('typed words')
    expect(handle.editorRef.current?.getEditor()).toBe(before)
    expect(screen.getByTestId('reload-key')).toHaveTextContent('0')
    expect(screen.getByTestId('note-content')).toHaveTextContent('# Original')
    expect(vi.mocked(fetchNoteContent)).toHaveBeenCalledTimes(1)
  })

  it('keeps the text and conflict banner when another refresh follows a conflict', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, { detail: 'Version conflict' }, { 'X-Server-Version': '2' }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handle } = await setupEditor()
    typeIntoEditor(handle, 'kept after conflict')
    await act(async () => {
      await handle.editorRef.current!.save()
    })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('This note changed in another place'))
    const before = handle.editorRef.current!.getEditor()

    await refreshListWithFileName(handle, 'note.md')

    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(screen.getByRole('alert')).toHaveTextContent('This note changed in another place')
    expect(screen.getByTestId('tiptap-editor')).toHaveTextContent('kept after conflict')
    expect(handle.editorRef.current?.getEditor()).toBe(before)
    expect(screen.getByTestId('reload-key')).toHaveTextContent('0')
    expect(vi.mocked(fetchNoteContent)).toHaveBeenCalledTimes(1)
  })

  it('keeps unsaved editor text when an external agent write refreshes the open note', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, { detail: 'Version conflict' }, { 'X-Server-Version': '2' }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handle } = await setupEditor()
    typeIntoEditor(handle, 'agent edited words')
    await waitFor(() => expect(handle.editorRef.current?.savedMarkdown()).toBeNull())
    const before = handle.editorRef.current!.getEditor()

    let latest: NoteContent | null = null
    await act(async () => {
      latest = await handle.management!.refreshOpenNote(TASK)
    })

    expect(latest).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toHaveTextContent('This note changed in another place')
    expect(screen.getByTestId('tiptap-editor')).toHaveTextContent('agent edited words')
    expect(handle.editorRef.current?.getEditor()).toBe(before)
    expect(screen.getByTestId('reload-key')).toHaveTextContent('0')
    expect(vi.mocked(fetchNoteContent)).toHaveBeenCalledTimes(1)
  })

  it('loads the generated body into a clean editor and remounts it', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const { handle } = await setupEditor()
    const before = handle.editorRef.current!.getEditor()
    vi.mocked(fetchNoteContent).mockResolvedValueOnce(noteContent('# Generated\n\nNew body.', 2))

    await refreshListWithFileName(handle, 'note.md')

    await waitFor(() => expect(screen.getByTestId('reload-key')).toHaveTextContent('1'))
    await waitFor(() => expect(screen.getByTestId('tiptap-editor')).toHaveTextContent('New body.'))
    expect(handle.editorRef.current?.getEditor()).not.toBe(before)
    expect(screen.getByTestId('note-version')).toHaveTextContent('2')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the editor mounted when only the file name changed at the same version', async () => {
    const { handle } = await setupEditor()
    const before = handle.editorRef.current!.getEditor()
    vi.mocked(fetchNoteContent).mockResolvedValueOnce(noteContent('# Server copy', 1))

    await refreshListWithFileName(handle, 'note.md')

    await waitFor(() => expect(vi.mocked(fetchNoteContent)).toHaveBeenCalledTimes(2))
    expect(handle.editorRef.current?.getEditor()).toBe(before)
    expect(screen.getByTestId('reload-key')).toHaveTextContent('0')
    expect(screen.getByTestId('tiptap-editor')).toHaveTextContent('Body.')
    expect(screen.getByTestId('note-content')).toHaveTextContent('# Original')
  })

  it('keeps text typed while the latest body is loading', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, { detail: 'Version conflict' }, { 'X-Server-Version': '2' }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { handle } = await setupEditor()
    const before = handle.editorRef.current!.getEditor()
    const pending = Promise.withResolvers<NoteContent>()
    vi.mocked(fetchNoteContent).mockReturnValueOnce(pending.promise)

    await refreshListWithFileName(handle, 'note.md')
    await waitFor(() => expect(vi.mocked(fetchNoteContent)).toHaveBeenCalledTimes(2))
    expect(handle.editorRef.current?.getEditor()).toBe(before)

    typeIntoEditor(handle, 'typed during load')
    expect(screen.getByTestId('tiptap-editor')).toHaveTextContent('typed during load')

    await act(async () => {
      pending.resolve(noteContent('# Generated', 2))
    })

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('This note changed in another place'))
    expect(screen.getByTestId('tiptap-editor')).toHaveTextContent('typed during load')
    expect(handle.editorRef.current?.getEditor()).toBe(before)
    expect(screen.getByTestId('reload-key')).toHaveTextContent('0')
    expect(screen.getByTestId('note-version')).toHaveTextContent('1')
    expect(fetchMock).toHaveBeenCalled()
  })
})
