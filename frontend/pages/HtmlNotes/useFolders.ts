/**
 * Hook for managing note folders: CRUD, drag-drop state, and persistence.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiService, NoteFolder } from '../../services/api'
import { captureError } from '../../lib/errors'
import { useTrashUndo } from '../../hooks/useTrashUndo'

/** Rename, delete, move and reorder reject after a failed save, so the list can say so and put the row back. */
export interface UseFoldersReturn {
  folders: NoteFolder[]
  loadingFolders: boolean
  fetchFolders: () => Promise<void>
  createFolder: (name: string, courseId?: string | null) => Promise<NoteFolder | null>
  renameFolder: (folderId: string, name: string) => Promise<void>
  deleteFolder: (folderId: string) => Promise<void>
  toggleFolderCollapse: (folderId: string) => Promise<void>
  moveNoteToFolder: (taskId: string, folderId: string | null) => Promise<void>
  reorderNotes: (taskIds: string[]) => Promise<void>
  reorderFolders: (folderIds: string[]) => Promise<void>
}

interface UseFoldersOptions {
  /** Called after Undo brought a deleted folder back; its notes return to it, so the caller reloads them. */
  onRestored?: () => void | Promise<void>
}

export function useFolders({ onRestored }: UseFoldersOptions = {}): UseFoldersReturn {
  const { t } = useTranslation()
  const [folders, setFolders] = useState<NoteFolder[]>([])
  const [loadingFolders, setLoadingFolders] = useState(true)

  const fetchFolders = useCallback(async () => {
    setLoadingFolders(true)
    try {
      const list = await apiService.listFolders()
      setFolders(list)
    } catch (error) {
      captureError(error, 'folders-fetch')
    } finally {
      setLoadingFolders(false)
    }
  }, [])

  useEffect(() => {
    fetchFolders()
  }, [fetchFolders])

  const notifyMovedToTrash = useTrashUndo(
    useCallback(async () => {
      await fetchFolders()
      await onRestored?.()
    }, [fetchFolders, onRestored]),
  )

  const createFolder = useCallback(async (name: string, courseId: string | null = null): Promise<NoteFolder | null> => {
    try {
      const maxOrder = folders.reduce((max, f) => Math.max(max, f.sort_order), -1)
      const folder = await apiService.createFolder(name, maxOrder + 1, courseId)
      setFolders((prev) => [...prev, folder])
      return folder
    } catch (error) {
      captureError(error, 'folder-create')
      return null
    }
  }, [folders])

  const renameFolder = useCallback(async (folderId: string, name: string) => {
    // Optimistic update
    setFolders((prev) =>
      prev.map((f) => (f.id === folderId ? { ...f, name } : f)),
    )
    try {
      await apiService.updateFolder(folderId, { name })
    } catch (error) {
      captureError(error, 'folder-rename')
      // Revert on failure
      await fetchFolders()
      throw error
    }
  }, [fetchFolders])

  const deleteFolder = useCallback(async (folderId: string) => {
    // Optimistic remove
    setFolders((prev) => prev.filter((f) => f.id !== folderId))
    try {
      await apiService.deleteFolder(folderId)
      notifyMovedToTrash('folder', folderId, t('Folder moved to Trash. You can restore it for 7 days.'))
    } catch (error) {
      captureError(error, 'folder-delete')
      await fetchFolders()
      throw error
    }
  }, [fetchFolders, notifyMovedToTrash, t])

  const toggleFolderCollapse = useCallback(async (folderId: string) => {
    const folder = folders.find((f) => f.id === folderId)
    if (!folder) return
    const newCollapsed = !folder.is_collapsed
    // Optimistic update
    setFolders((prev) =>
      prev.map((f) => (f.id === folderId ? { ...f, is_collapsed: newCollapsed } : f)),
    )
    try {
      await apiService.updateFolder(folderId, { is_collapsed: newCollapsed })
    } catch (error) {
      captureError(error, 'folder-toggle')
    }
  }, [folders])

  const moveNoteToFolder = useCallback(async (taskId: string, folderId: string | null) => {
    try {
      await apiService.moveNoteToFolder(taskId, folderId)
    } catch (error) {
      captureError(error, 'note-move-folder')
      throw error
    }
  }, [])

  const reorderNotes = useCallback(async (taskIds: string[]) => {
    try {
      await apiService.reorderNotes(taskIds)
    } catch (error) {
      captureError(error, 'notes-reorder')
      throw error
    }
  }, [])

  /** Gives the listed folders the order of the list; folders outside it (other courses) keep theirs. */
  const reorderFolders = useCallback(async (folderIds: string[]) => {
    const order = new Map(folderIds.map((id, idx) => [id, idx]))
    // Optimistic reorder
    setFolders((prev) =>
      prev
        .map((f) => (order.has(f.id) ? { ...f, sort_order: order.get(f.id) as number } : f))
        .sort((a, b) => a.sort_order - b.sort_order),
    )

    // Persist each folder's new sort_order
    try {
      await Promise.all(folderIds.map((id, idx) => apiService.updateFolder(id, { sort_order: idx })))
    } catch (error) {
      captureError(error, 'folder-reorder')
      await fetchFolders()
      throw error
    }
  }, [fetchFolders])

  return {
    folders,
    loadingFolders,
    fetchFolders,
    createFolder,
    renameFolder,
    deleteFolder,
    toggleFolderCollapse,
    moveNoteToFolder,
    reorderNotes,
    reorderFolders,
  }
}
