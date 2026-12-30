/**
 * Paper folder list with serialized writes, optimistic updates and stale-read protection.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError, apiService, type PaperFolder } from '../../services/api'
import { captureError } from '../../lib/errors'
import { randomUuid } from '../../lib/uuid'
import { useTrashUndo } from '../../hooks/useTrashUndo'

export interface PaperFoldersApi {
  folders: PaperFolder[]
  ready: boolean
  error: unknown
  refresh: () => Promise<PaperFolder[]>
  create: (name: string, courseId: string | null) => Promise<PaperFolder>
  rename: (id: string, name: string) => Promise<void>
  remove: (id: string) => Promise<void>
  toggle: (id: string) => Promise<void>
  reorder: (ids: string[]) => Promise<void>
}

interface UsePaperFoldersOptions {
  /** Called after Undo brought a deleted folder back, so the caller reloads its papers. */
  onRestored: () => void | Promise<void>
}

const CONFLICT_MESSAGE = 'This folder was changed in another tab. The latest version is shown. Try again.'

function ordered(list: PaperFolder[]): PaperFolder[] {
  return [...list].sort((a, b) => a.sort_order - b.sort_order)
}

function isConflict(error: unknown): boolean {
  return error instanceof ApiError && error.statusCode === 409
}

function conflictError(): Error {
  return new Error(CONFLICT_MESSAGE)
}

export function usePaperFolders({ onRestored }: UsePaperFoldersOptions): PaperFoldersApi {
  const { t } = useTranslation()
  const [folders, setFolders] = useState<PaperFolder[]>([])
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const foldersRef = useRef<PaperFolder[]>([])
  // Bumped by every local update; a read applies only while it stays the newest update.
  const sequenceRef = useRef(0)
  // Writes run one after another so each reads the version returned by the previous one.
  const chainRef = useRef<Promise<unknown>>(Promise.resolve())
  const pendingCreateRef = useRef<{ key: string; id: string } | null>(null)

  const apply = useCallback((next: PaperFolder[]) => {
    sequenceRef.current += 1
    const nextOrdered = ordered(next)
    foldersRef.current = nextOrdered
    setFolders(nextOrdered)
  }, [])

  const refresh = useCallback(async () => {
    const request = ++sequenceRef.current
    try {
      const list = await apiService.listPaperFolders()
      if (request === sequenceRef.current) {
        const nextOrdered = ordered(list)
        foldersRef.current = nextOrdered
        setFolders(nextOrdered)
        setError(null)
      }
      setReady(true)
      return list
    } catch (err) {
      if (request === sequenceRef.current) setError(err)
      throw err
    }
  }, [])

  useEffect(() => {
    refresh().catch(() => undefined)
  }, [refresh])

  const reloadAfterFailure = useCallback(async () => {
    try {
      await refresh()
    } catch {
      // The write failure is the one the caller reports; a failed reload keeps the read error.
    }
  }, [refresh])

  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = chainRef.current.then(task, task)
    chainRef.current = run.then(() => undefined, () => undefined)
    return run
  }, [])

  const replaceFolder = useCallback((folder: PaperFolder) => {
    const existing = foldersRef.current
    const next = existing.some((item) => item.id === folder.id)
      ? existing.map((item) => (item.id === folder.id ? folder : item))
      : [...existing, folder]
    apply(next)
  }, [apply])

  const notifyMovedToTrash = useTrashUndo(
    useCallback(async () => {
      await refresh()
      await onRestored()
    }, [refresh, onRestored]),
  )

  const create = useCallback((name: string, courseId: string | null) => {
    const key = `${courseId ?? ''}\u0000${name.trim()}`
    const pending = pendingCreateRef.current
    const id = pending?.key === key ? pending.id : randomUuid()
    // A retried create resends the same id so an unconfirmed first attempt never makes a second folder.
    pendingCreateRef.current = { key, id }
    return enqueue(async () => {
      try {
        const folder = await apiService.createPaperFolder({ id, name, courseId })
        replaceFolder(folder)
        if (pendingCreateRef.current?.id === id) pendingCreateRef.current = null
        return folder
      } catch (err) {
        captureError(err, 'paper-folder-create')
        throw err
      }
    })
  }, [enqueue, replaceFolder])

  const rename = useCallback((id: string, name: string) => {
    apply(foldersRef.current.map((folder) => (folder.id === id ? { ...folder, name } : folder)))
    return enqueue(async () => {
      const folder = foldersRef.current.find((item) => item.id === id)
      if (!folder) throw new Error(`Unknown paper folder: ${id}`)
      try {
        const updated = await apiService.updatePaperFolder(id, { base_version: folder.version, name })
        replaceFolder(updated)
      } catch (err) {
        captureError(err, 'paper-folder-rename')
        await reloadAfterFailure()
        if (isConflict(err)) throw conflictError()
        throw err
      }
    })
  }, [apply, enqueue, reloadAfterFailure, replaceFolder])

  const toggle = useCallback((id: string) => {
    const current = foldersRef.current.find((folder) => folder.id === id)
    if (!current) return Promise.resolve()
    const collapsed = !current.is_collapsed
    apply(foldersRef.current.map((folder) => (folder.id === id ? { ...folder, is_collapsed: collapsed } : folder)))
    return enqueue(async () => {
      try {
        const folder = foldersRef.current.find((item) => item.id === id)
        if (!folder) return
        let updated: PaperFolder
        try {
          updated = await apiService.updatePaperFolder(id, { base_version: folder.version, is_collapsed: collapsed })
        } catch (err) {
          if (!isConflict(err)) throw err
          await reloadAfterFailure()
          const latest = foldersRef.current.find((item) => item.id === id)
          if (!latest) return
          updated = await apiService.updatePaperFolder(id, {
            base_version: latest.version,
            is_collapsed: collapsed,
          })
        }
        replaceFolder(updated)
      } catch (err) {
        captureError(err, 'paper-folder-toggle')
        await reloadAfterFailure()
      }
    })
  }, [apply, enqueue, reloadAfterFailure, replaceFolder])

  const remove = useCallback((id: string) => {
    return enqueue(async () => {
      const folder = foldersRef.current.find((item) => item.id === id)
      if (!folder) return
      try {
        await apiService.deletePaperFolder(id, folder.version)
      } catch (err) {
        captureError(err, 'paper-folder-remove')
        await reloadAfterFailure()
        if (isConflict(err)) throw conflictError()
        throw err
      }
      apply(foldersRef.current.filter((item) => item.id !== id))
      notifyMovedToTrash('paper_folder', id, t('Folder moved to Trash. You can restore it for 7 days.'))
    })
  }, [apply, enqueue, notifyMovedToTrash, reloadAfterFailure, t])

  const reorder = useCallback((ids: string[]) => {
    const order = new Map(ids.map((id, index) => [id, index]))
    apply(
      foldersRef.current.map((folder) =>
        order.has(folder.id) ? { ...folder, sort_order: order.get(folder.id) as number } : folder,
      ),
    )
    return enqueue(async () => {
      try {
        const payload = ids.map((id) => {
          const folder = foldersRef.current.find((item) => item.id === id)
          if (!folder) throw new Error(`Unknown paper folder: ${id}`)
          return { folder_id: id, base_version: folder.version }
        })
        const list = await apiService.reorderPaperFolders(payload)
        apply(list)
      } catch (err) {
        captureError(err, 'paper-folder-reorder')
        await reloadAfterFailure()
        if (isConflict(err)) throw conflictError()
        throw err
      }
    })
  }, [apply, enqueue, reloadAfterFailure])

  return {
    folders,
    ready,
    error,
    refresh,
    create,
    rename,
    remove,
    toggle,
    reorder,
  }
}
