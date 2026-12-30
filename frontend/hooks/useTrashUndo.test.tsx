import { setTestLanguage, testChineseErrors, translateWithKeyLabels } from '@/test/localeI18n'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../services/api/client'
import { useTrashUndo } from './useTrashUndo'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translateWithKeyLabels }) }))

const { api, notifications, captureError } = vi.hoisted(() => ({
  api: { restoreTrashItem: vi.fn(), batchNotes: vi.fn() },
  notifications: { notifySuccess: vi.fn(), notifyError: vi.fn() },
  captureError: vi.fn(),
}))

vi.mock('../services/api', () => ({ apiService: api }))
vi.mock('../components/NotificationSystem', () => ({ useTaskNotifications: () => notifications }))
vi.mock('../lib/errors', () => ({ captureError }))

describe('useTrashUndo', () => {
  beforeEach(() => vi.clearAllMocks())

  it('shows a toast whose Undo restores the item and then reloads', async () => {
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const onRestored = vi.fn()
    const { result } = renderHook(() => useTrashUndo(onRestored))

    act(() => result.current('folder', 'f1', 'Folder moved'))
    const [title, message, autoClose, action] = notifications.notifySuccess.mock.calls[0]
    expect([title, message, autoClose, action.label]).toEqual(['Moved to Trash', 'Folder moved', true, 'Undo'])
    expect(api.restoreTrashItem).not.toHaveBeenCalled()
    await act(async () => {
      await action.onClick()
    })

    expect(api.restoreTrashItem).toHaveBeenCalledWith('folder', 'f1')
    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(notifications.notifyError).not.toHaveBeenCalled()
  })

  it('restores every id of a bulk delete in order, then reloads once', async () => {
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const onRestored = vi.fn()
    const { result } = renderHook(() => useTrashUndo(onRestored))

    act(() => result.current('knowledge_point', ['p1', 'p2', 'p3'], '3 knowledge points'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(api.restoreTrashItem.mock.calls).toEqual([
      ['knowledge_point', 'p1'],
      ['knowledge_point', 'p2'],
      ['knowledge_point', 'p3'],
    ])
    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(notifications.notifyError).not.toHaveBeenCalled()
  })

  it('reloads once when a bulk restore partly fails, so restored rows reappear', async () => {
    api.restoreTrashItem.mockRejectedValueOnce(new Error('expired')).mockResolvedValue({ success: true })
    const onRestored = vi.fn()
    const { result } = renderHook(() => useTrashUndo(onRestored))

    act(() => result.current('knowledge_point', ['p1', 'p2'], '2 knowledge points'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(api.restoreTrashItem.mock.calls).toEqual([
      ['knowledge_point', 'p1'],
      ['knowledge_point', 'p2'],
    ])
    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(notifications.notifyError).toHaveBeenCalledWith('Task failed', 'Failed to restore from Trash. expired')
  })

  it('uses a per-toast restore callback instead of the shared callback', async () => {
    api.restoreTrashItem.mockResolvedValue({ success: true })
    const shared = vi.fn()
    const perToast = vi.fn()
    const { result } = renderHook(() => useTrashUndo(shared))

    act(() => result.current('translation', 'task-a', 'Translations moved', perToast))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(shared).not.toHaveBeenCalled()
    expect(perToast).toHaveBeenCalledTimes(1)
  })

  testChineseErrors('shows why undo failed', async (message, expected) => {
    api.restoreTrashItem.mockRejectedValueOnce(new Error(message))
    const { result } = renderHook(() => useTrashUndo())
    act(() => result.current('note', 'n1', 'Note moved'))
    await act(async () => { await notifications.notifySuccess.mock.calls[0][3].onClick() })
    expect(notifications.notifyError).toHaveBeenCalledWith('任务失败', '从废纸篓恢复失败。' + expected)
  })

  it('reports a definite failed restore and skips the reload', async () => {
    api.restoreTrashItem.mockRejectedValue(Object.assign(new Error('expired'), { statusCode: 404 }))
    const onRestored = vi.fn()
    const { result } = renderHook(() => useTrashUndo(onRestored))

    act(() => result.current('note', 'n1', 'Note moved'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(onRestored).not.toHaveBeenCalled()
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), 'trash-undo')
    expect(notifications.notifyError).toHaveBeenCalledWith('Task failed', 'Failed to restore from Trash. expired')
  })

  it('tells the user to reopen Trash when a material restore finds a same-name file', async () => {
    api.restoreTrashItem.mockRejectedValueOnce(
      new ApiError('A file with this name already exists in the note', 409, 'Conflict'),
    )
    const { result } = renderHook(() => useTrashUndo())

    act(() => result.current('material', 'trash-1', 'Material moved'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(notifications.notifyError).toHaveBeenCalledWith(
      'Task failed',
      'The note already has a file with this name. Open Trash to restore it under a new name.',
    )
  })

  it('explains the same-name material conflict in Chinese', async () => {
    setTestLanguage('zh')
    api.restoreTrashItem.mockRejectedValueOnce(
      new ApiError('A file with this name already exists in the note', 409, 'Conflict'),
    )
    const { result } = renderHook(() => useTrashUndo())

    act(() => result.current('material', 'trash-1', 'Material moved'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(notifications.notifyError).toHaveBeenCalledWith(
      '任务失败',
      '笔记里已有同名文件。打开废纸篓，换个名字就能恢复。',
    )
  })
})

describe('useTrashUndo note batches', () => {
  beforeEach(() => vi.clearAllMocks())

  it('restores a note batch across chunked requests and reloads once', async () => {
    const ids = Array.from({ length: 205 }, (_, index) => `n${index}`)
    api.batchNotes.mockImplementation(async (taskIds: string[]) => ({
      results: taskIds.map((task_id) => ({ task_id, ok: true, changed: true })),
    }))
    const onRestored = vi.fn()
    const { result } = renderHook(() => useTrashUndo(onRestored))

    act(() => result.current('note', ids, '205 notes moved'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(api.batchNotes.mock.calls.map(([taskIds]) => taskIds.length)).toEqual([100, 100, 5])
    expect(api.batchNotes.mock.calls.flatMap(([taskIds]) => taskIds)).toEqual(ids)
    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(notifications.notifyError).not.toHaveBeenCalled()
  })

  it('reloads notes when the first restore batch result is uncertain', async () => {
    api.batchNotes.mockRejectedValue(Object.assign(new Error('504'), { statusCode: 504 }))
    const onRestored = vi.fn()
    const { result } = renderHook(() => useTrashUndo(onRestored))

    act(() => result.current('note', ['n1', 'n2'], '2 notes moved'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(notifications.notifyError).toHaveBeenCalledWith('Task failed', 'Failed to restore from Trash. 504')
  })

  it('reloads the notes restored before a later chunk fails', async () => {
    const ids = Array.from({ length: 205 }, (_, index) => `n${index}`)
    api.batchNotes
      .mockImplementationOnce(async (taskIds: string[]) => ({
        results: taskIds.map((task_id) => ({ task_id, ok: true, changed: true })),
      }))
      .mockRejectedValueOnce(new Error('504'))
    const onRestored = vi.fn()
    const { result } = renderHook(() => useTrashUndo(onRestored))

    act(() => result.current('note', ids, '205 notes moved'))
    await act(async () => {
      await notifications.notifySuccess.mock.calls[0][3].onClick()
    })

    expect(api.batchNotes.mock.calls.map(([taskIds]) => taskIds.length)).toEqual([100, 100])
    expect(onRestored).toHaveBeenCalledTimes(1)
    expect(notifications.notifyError).toHaveBeenCalledWith('Task failed', 'Failed to restore from Trash. 504')
  })
})
