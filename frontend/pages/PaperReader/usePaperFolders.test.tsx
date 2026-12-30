import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type PaperFolder } from '../../services/api'
import { usePaperFolders } from './usePaperFolders'

const api = vi.hoisted(() => ({
  listPaperFolders: vi.fn(),
  createPaperFolder: vi.fn(),
  updatePaperFolder: vi.fn(),
  reorderPaperFolders: vi.fn(),
  deletePaperFolder: vi.fn(),
  restoreTrashItem: vi.fn(),
}))
const notifications = vi.hoisted(() => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }))
const captureError = vi.hoisted(() => vi.fn())
const randomUuid = vi.hoisted(() => vi.fn())

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../components/NotificationSystem', () => ({ useTaskNotifications: () => notifications }))
vi.mock('../../lib/errors', () => ({ captureError }))
vi.mock('../../lib/uuid', () => ({ randomUuid }))
vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))

const folder = (id: string, sortOrder: number, overrides: Partial<PaperFolder> = {}): PaperFolder => ({
  id,
  name: id,
  sort_order: sortOrder,
  is_collapsed: false,
  course_id: null,
  version: 1,
  created_at: '',
  updated_at: '',
  ...overrides,
})

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

let uuidCounter = 0

beforeEach(() => {
  vi.clearAllMocks()
  uuidCounter = 0
  randomUuid.mockImplementation(() => `uuid-${++uuidCounter}`)
})

async function setup(initial: PaperFolder[] = [folder('f1', 0), folder('f2', 1)]) {
  api.listPaperFolders.mockResolvedValue(initial)
  const onRestored = vi.fn()
  const hook = renderHook(() => usePaperFolders({ onRestored }))
  await waitFor(() => expect(hook.result.current.ready).toBe(true))
  return { ...hook, onRestored }
}

describe('usePaperFolders reads', () => {
  it('starts before the first read completes and exposes the latest read failure', async () => {
    api.listPaperFolders.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => usePaperFolders({ onRestored: vi.fn() }))
    await waitFor(() => expect(result.current.error).toEqual(new Error('offline')))
    expect(result.current.ready).toBe(false)
    expect(result.current.folders).toEqual([])

    api.listPaperFolders.mockResolvedValueOnce([folder('f1', 0)])
    await act(async () => {
      await result.current.refresh()
    })
    expect(result.current.ready).toBe(true)
    expect(result.current.error).toBeNull()
  })

  it('ignores a read that resolves after a later write updated the list', async () => {
    const { result } = await setup([folder('f1', 0, { name: 'Old', version: 1 })])
    api.listPaperFolders.mockClear()
    const stale = deferred<PaperFolder[]>()
    api.listPaperFolders.mockReturnValueOnce(stale.promise)
    let refreshing!: Promise<PaperFolder[]>
    act(() => {
      refreshing = result.current.refresh()
    })

    api.updatePaperFolder.mockResolvedValueOnce(folder('f1', 0, { name: 'Fresh', version: 2 }))
    await act(async () => {
      await result.current.rename('f1', 'Fresh')
    })
    expect(result.current.folders[0]).toMatchObject({ name: 'Fresh', version: 2 })

    await act(async () => {
      stale.resolve([folder('f1', 0, { name: 'Old', version: 1 })])
      await refreshing
    })
    expect(result.current.folders[0]).toMatchObject({ name: 'Fresh', version: 2 })
  })

  it('ignores an earlier read that resolves after a later read', async () => {
    const { result } = await setup([folder('f1', 0, { name: 'Initial' })])
    api.listPaperFolders.mockClear()
    const first = deferred<PaperFolder[]>()
    const second = deferred<PaperFolder[]>()
    api.listPaperFolders.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    let firstRefresh!: Promise<PaperFolder[]>
    let secondRefresh!: Promise<PaperFolder[]>
    act(() => {
      firstRefresh = result.current.refresh()
      secondRefresh = result.current.refresh()
    })

    await act(async () => {
      second.resolve([folder('f1', 0, { name: 'Newer' })])
      await secondRefresh
    })
    expect(result.current.folders[0].name).toBe('Newer')

    await act(async () => {
      first.resolve([folder('f1', 0, { name: 'Older' })])
      await firstRefresh
    })
    expect(result.current.folders[0].name).toBe('Newer')
  })
})

describe('usePaperFolders create', () => {
  it('reuses the id while a create retry is pending and clears it after success', async () => {
    const initial = [folder('f1', 0)]
    const { result } = await setup(initial)
    api.listPaperFolders.mockClear()
    const first = deferred<PaperFolder>()
    api.createPaperFolder
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(folder('uuid-1', 1, { name: 'Math', course_id: 'c1' }))

    let firstCreate!: Promise<PaperFolder>
    let secondCreate!: Promise<PaperFolder>
    act(() => {
      firstCreate = result.current.create('Math', 'c1')
      secondCreate = result.current.create('Math', 'c1')
    })
    await act(async () => {
      first.resolve(folder('uuid-1', 1, { name: 'Math', course_id: 'c1' }))
      await Promise.all([firstCreate, secondCreate])
    })

    expect(api.createPaperFolder.mock.calls.map(([payload]) => payload.id)).toEqual(['uuid-1', 'uuid-1'])
    expect(result.current.folders.map((item) => item.id)).toEqual(['f1', 'uuid-1'])

    api.createPaperFolder.mockResolvedValueOnce(folder('uuid-2', 2, { name: 'Math', course_id: 'c1' }))
    await act(async () => {
      await result.current.create('Math', 'c1')
    })
    expect(api.createPaperFolder).toHaveBeenLastCalledWith({ id: 'uuid-2', name: 'Math', courseId: 'c1' })
  })

  it('reuses the same id when a failed create is retried and rejects the failure', async () => {
    const { result } = await setup([])
    api.createPaperFolder.mockRejectedValueOnce(new Error('offline'))

    await act(() => expect(result.current.create('Math', null)).rejects.toThrow('offline'))
    expect(captureError).toHaveBeenCalled()

    api.createPaperFolder.mockResolvedValueOnce(folder('uuid-1', 0, { name: 'Math' }))
    await act(async () => {
      await result.current.create('Math', null)
    })
    expect(api.createPaperFolder.mock.calls.map(([payload]) => payload.id)).toEqual(['uuid-1', 'uuid-1'])
    expect(result.current.folders).toHaveLength(1)
  })
})

describe('usePaperFolders updates', () => {
  it('refreshes and reports a conflict after a rename hits 409', async () => {
    const initial = [folder('f1', 0, { name: 'Old', version: 3 })]
    const { result } = await setup(initial)
    api.listPaperFolders.mockClear()
    api.listPaperFolders.mockResolvedValueOnce([folder('f1', 0, { name: 'Server', version: 4 })])
    api.updatePaperFolder.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))

    await act(() =>
      expect(result.current.rename('f1', 'Mine')).rejects.toThrow(
        'This folder was changed in another tab. The latest version is shown. Try again.',
      ),
    )

    expect(api.updatePaperFolder).toHaveBeenCalledWith('f1', { base_version: 3, name: 'Mine' })
    expect(api.listPaperFolders).toHaveBeenCalledTimes(1)
    expect(result.current.folders[0]).toMatchObject({ name: 'Server', version: 4 })
  })

  it('restores the saved list and rethrows when a rename save fails', async () => {
    const initial = [folder('f1', 0, { name: 'Saved', version: 1 })]
    const { result } = await setup(initial)
    api.listPaperFolders.mockClear()
    api.listPaperFolders.mockResolvedValue(initial)
    api.updatePaperFolder.mockRejectedValueOnce(new Error('server error'))

    await act(() => expect(result.current.rename('f1', 'Changed')).rejects.toThrow('server error'))

    expect(api.listPaperFolders).toHaveBeenCalledTimes(1)
    expect(result.current.folders[0].name).toBe('Saved')
    expect(captureError).toHaveBeenCalled()
  })

  it('serializes writes so a reorder right after a rename uses the new version', async () => {
    const initial = [folder('f1', 0, { version: 1 }), folder('f2', 1, { version: 5 })]
    const { result } = await setup(initial)
    api.updatePaperFolder.mockResolvedValueOnce(folder('f1', 0, { name: 'Renamed', version: 2 }))
    api.reorderPaperFolders.mockResolvedValueOnce([
      folder('f2', 0, { version: 5 }),
      folder('f1', 1, { name: 'Renamed', version: 2 }),
    ])

    await act(async () => {
      const renaming = result.current.rename('f1', 'Renamed')
      const reordering = result.current.reorder(['f2', 'f1'])
      await Promise.all([renaming, reordering])
    })

    expect(api.updatePaperFolder).toHaveBeenCalledWith('f1', { base_version: 1, name: 'Renamed' })
    expect(api.reorderPaperFolders).toHaveBeenCalledWith([
      { folder_id: 'f2', base_version: 5 },
      { folder_id: 'f1', base_version: 2 },
    ])
    expect(result.current.folders.map((item) => item.id)).toEqual(['f2', 'f1'])
  })

  it('restores the list and rethrows when a reorder save fails', async () => {
    const initial = [folder('f1', 0), folder('f2', 1)]
    const { result } = await setup(initial)
    api.listPaperFolders.mockClear()
    api.listPaperFolders.mockResolvedValue(initial)
    api.reorderPaperFolders.mockRejectedValueOnce(new Error('server error'))

    await act(() => expect(result.current.reorder(['f2', 'f1'])).rejects.toThrow('server error'))

    expect(api.listPaperFolders).toHaveBeenCalledTimes(1)
    expect(result.current.folders.map((item) => item.id)).toEqual(['f1', 'f2'])
  })

  it('retries a toggle once with the refreshed version after 409', async () => {
    const initial = [folder('f1', 0, { is_collapsed: false, version: 2 })]
    const { result } = await setup(initial)
    api.listPaperFolders.mockClear()
    api.listPaperFolders.mockResolvedValueOnce([folder('f1', 0, { is_collapsed: false, version: 7 })])
    api.updatePaperFolder
      .mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      .mockResolvedValueOnce(folder('f1', 0, { is_collapsed: true, version: 7 }))

    await act(async () => {
      await result.current.toggle('f1')
    })

    expect(api.updatePaperFolder.mock.calls).toEqual([
      ['f1', { base_version: 2, is_collapsed: true }],
      ['f1', { base_version: 7, is_collapsed: true }],
    ])
    expect(result.current.folders[0].is_collapsed).toBe(true)
    expect(captureError).not.toHaveBeenCalled()
  })

  it('captures the error and restores the list when a toggle still fails after 409', async () => {
    const initial = [folder('f1', 0, { is_collapsed: false, version: 2 })]
    const { result } = await setup(initial)
    api.listPaperFolders.mockClear()
    api.listPaperFolders.mockResolvedValue([folder('f1', 0, { is_collapsed: false, version: 7 })])
    api.updatePaperFolder
      .mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
      .mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))

    await act(async () => {
      await result.current.toggle('f1')
    })

    expect(captureError).toHaveBeenCalled()
    expect(api.listPaperFolders).toHaveBeenCalledTimes(2)
    expect(result.current.folders[0].is_collapsed).toBe(false)
  })
})

describe('usePaperFolders deletion', () => {
  it('removes a folder, offers Undo, and refreshes folders plus papers after restore', async () => {
    const initial = [folder('f1', 0, { version: 3 })]
    const { result, onRestored } = await setup(initial)
    api.listPaperFolders.mockClear()
    api.listPaperFolders.mockResolvedValue(initial)
    api.deletePaperFolder.mockResolvedValue({ success: true })
    api.restoreTrashItem.mockResolvedValue({ success: true })

    await act(async () => {
      await result.current.remove('f1')
    })
    expect(api.deletePaperFolder).toHaveBeenCalledWith('f1', 3)
    expect(result.current.folders).toEqual([])
    const [title, message, , action] = notifications.notifySuccess.mock.calls[0]
    expect([title, message, action.label]).toEqual([
      'Moved to Trash',
      'Folder moved to Trash. You can restore it for 7 days.',
      'Undo',
    ])

    await act(async () => {
      await action.onClick()
    })
    expect(api.restoreTrashItem).toHaveBeenCalledWith('paper_folder', 'f1')
    expect(api.listPaperFolders).toHaveBeenCalledTimes(1)
    expect(result.current.folders).toHaveLength(1)
    expect(onRestored).toHaveBeenCalledTimes(1)
  })

  it('keeps the folder and rethrows when deletion fails', async () => {
    const initial = [folder('f1', 0, { version: 3 })]
    const { result } = await setup(initial)
    api.listPaperFolders.mockClear()
    api.listPaperFolders.mockResolvedValue(initial)
    api.deletePaperFolder.mockRejectedValueOnce(new Error('server error'))

    await act(() => expect(result.current.remove('f1')).rejects.toThrow('server error'))

    expect(api.listPaperFolders).toHaveBeenCalledTimes(1)
    expect(result.current.folders).toHaveLength(1)
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })
})
