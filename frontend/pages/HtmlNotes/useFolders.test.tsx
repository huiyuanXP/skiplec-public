import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NoteFolder } from '../../services/api'
import { useFolders } from './useFolders'

const api = vi.hoisted(() => ({
  listFolders: vi.fn(),
  updateFolder: vi.fn(),
  deleteFolder: vi.fn(),
  restoreTrashItem: vi.fn(),
}))
const notifications = vi.hoisted(() => ({ notifySuccess: vi.fn(), notifyError: vi.fn() }))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../components/NotificationSystem', () => ({ useTaskNotifications: () => notifications }))
vi.mock('../../services/api', () => ({ apiService: api }))
vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))

const folder = (id: string, sortOrder: number, courseId: string | null): NoteFolder => ({
  id,
  name: id,
  sort_order: sortOrder,
  is_collapsed: false,
  course_id: courseId,
  created_at: '',
  updated_at: '',
})

const serverFolders = [folder('a1', 0, 'c1'), folder('b1', 1, 'c2'), folder('a2', 2, 'c1'), folder('a3', 3, 'c1')]

async function setup() {
  api.listFolders.mockResolvedValue(serverFolders)
  const hook = renderHook(() => useFolders())
  await waitFor(() => expect(hook.result.current.folders).toHaveLength(4))
  return hook
}

beforeEach(() => {
  vi.clearAllMocks()
  api.updateFolder.mockResolvedValue({})
})

describe('reorderFolders', () => {
  it('reorders the listed folders, keeps folders of other courses, and saves each position', async () => {
    const { result } = await setup()

    await act(() => result.current.reorderFolders(['a3', 'a1', 'a2']))

    expect(result.current.folders.map((f) => f.id).sort()).toEqual(['a1', 'a2', 'a3', 'b1'])
    const course1 = result.current.folders.filter((f) => f.course_id === 'c1')
    expect(course1.map((f) => f.id)).toEqual(['a3', 'a1', 'a2'])
    expect(result.current.folders.find((f) => f.id === 'b1')).toMatchObject({ sort_order: 1, course_id: 'c2' })
    expect(api.updateFolder).toHaveBeenCalledTimes(3)
    expect(api.updateFolder).toHaveBeenCalledWith('a3', { sort_order: 0 })
    expect(api.updateFolder).toHaveBeenCalledWith('a1', { sort_order: 1 })
    expect(api.updateFolder).toHaveBeenCalledWith('a2', { sort_order: 2 })
  })

  it('reloads the folders when saving fails', async () => {
    const { result } = await setup()
    api.updateFolder.mockRejectedValue(new Error('server error'))
    api.listFolders.mockClear()

    await act(() => expect(result.current.reorderFolders(['a3', 'a1', 'a2'])).rejects.toThrow('server error'))

    expect(api.listFolders).toHaveBeenCalledTimes(1)
    expect(result.current.folders.map((f) => f.id)).toEqual(['a1', 'b1', 'a2', 'a3'])
  })

  it('reports a failed rename to the caller and shows the saved name again', async () => {
    const { result } = await setup()
    api.updateFolder.mockRejectedValue(new Error('server error'))

    await act(() => expect(result.current.renameFolder('a1', 'Changed')).rejects.toThrow('server error'))

    expect(result.current.folders[0].name).toBe('a1')
  })
})

const weekFolder = { id: 'f1', name: 'Week 1', sort_order: 0, is_collapsed: false, created_at: '', updated_at: '' }

describe('useFolders deletion', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(api.listFolders).mockResolvedValue([weekFolder])
  })

  it('removes the folder, offers Undo, and reloads folders and notes when Undo restores it', async () => {
    vi.mocked(api.deleteFolder).mockResolvedValue({ success: true })
    vi.mocked(api.restoreTrashItem).mockResolvedValue({ success: true })
    const onRestored = vi.fn()
    const { result } = renderHook(() => useFolders({ onRestored }))
    await waitFor(() => expect(result.current.folders).toHaveLength(1))

    await act(async () => {
      await result.current.deleteFolder('f1')
    })
    expect(result.current.folders).toHaveLength(0)
    const action = notifications.notifySuccess.mock.calls[0][3]
    await act(async () => {
      await action.onClick()
    })

    expect(api.restoreTrashItem).toHaveBeenCalledWith('folder', 'f1')
    expect(api.listFolders).toHaveBeenCalledTimes(2)
    expect(onRestored).toHaveBeenCalledTimes(1)
  })

  it('keeps the folder and shows no Undo when the delete fails', async () => {
    vi.mocked(api.deleteFolder).mockRejectedValue(new Error('server error'))
    const { result } = renderHook(() => useFolders())
    await waitFor(() => expect(result.current.folders).toHaveLength(1))

    await act(() => expect(result.current.deleteFolder('f1')).rejects.toThrow('server error'))

    await waitFor(() => expect(result.current.folders).toHaveLength(1))
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })
})
