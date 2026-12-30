/**
 * Cheat sheets of one course: the stored list, the sheet on screen, and generation.
 * Opening loads the newest sheet. Generating queues a task, follows it to the end and puts
 * the new sheet on screen; a request already in flight is followed instead of repeated.
 * Leaving the page stops the polling only, the task keeps running on the worker.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiService, ApiError } from '../../services/api'
import type { CheatSheet, CheatSheetScope, CheatSheetSummary } from '../../services/api/cheatSheetApi'
import { captureError } from '../../lib/errors'
import { TaskFailed, type TaskProgress } from '../../lib/pollTask'
import { pollCheatSheetTask } from './pollCheatSheetTask'

/** Validation answers (4xx) are shown as the server's message; anything else is reported. */
function describeError(error: unknown, context: string): string {
  if (error instanceof ApiError && error.statusCode < 500) return error.message
  return captureError(error, context)
}

export interface UseCheatSheetsReturn {
  sheets: CheatSheetSummary[]
  current: CheatSheet | null
  loading: boolean
  loadError: string | null
  generating: boolean
  /** The worker's current step and percentage while `generating`. */
  progress: TaskProgress | null
  generateError: string | null
  /** The generated sheet whose content did not load; `reloadSheet` reads this id again. */
  sheetToReload: string | null
  reloadingSheet: boolean
  select: (sheetId: string) => Promise<void>
  generate: (model?: { model: string; provider?: string }) => Promise<void>
  /** Reads the generated sheet that failed to load again; repeats on failure. */
  reloadSheet: () => Promise<void>
  /** Reloads the stored sheets and opens the newest one. */
  reload: () => Promise<void>
  /** Moves a sheet to the trash, then opens the next stored sheet. */
  remove: (sheetId: string) => Promise<void>
}

export function useCheatSheets(scope: CheatSheetScope): UseCheatSheetsReturn {
  const [sheets, setSheets] = useState<CheatSheetSummary[]>([])
  const [current, setCurrent] = useState<CheatSheet | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [generating, setGenerating] = useState(false)
  const [progress, setProgress] = useState<TaskProgress | null>(null)
  const [generateError, setGenerateError] = useState<string | null>(null)
  const [sheetToReload, setSheetToReload] = useState<string | null>(null)
  const [reloadingSheet, setReloadingSheet] = useState(false)
  const requestRef = useRef(0)
  const pollingRef = useRef<AbortController | null>(null)
  const { type, id } = scope

  const open = useCallback(async (sheetId: string, request: number) => {
    const sheet = await apiService.getCheatSheet(sheetId)
    if (request === requestRef.current) setCurrent(sheet)
  }, [])

  const reload = useCallback(async () => {
    const request = ++requestRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const list = await apiService.listCheatSheets({ type, id })
      if (request !== requestRef.current) return
      setSheets(list)
      if (list.length > 0) await open(list[0].id, request)
      else setCurrent(null)
    } catch (error) {
      if (request === requestRef.current) setLoadError(describeError(error, 'cheatsheet-load'))
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [type, id, open])

  useEffect(() => {
    void reload()
    return () => {
      requestRef.current += 1
    }
  }, [reload])

  const remove = useCallback(
    async (sheetId: string) => {
      await apiService.deleteCheatSheet(sheetId)
      setSheets((previous) => previous.filter((item) => item.id !== sheetId))
      setCurrent((previous) => (previous?.id === sheetId ? null : previous))
      await reload()
    },
    [reload],
  )

  const select = useCallback(
    async (sheetId: string) => {
      const request = ++requestRef.current
      setLoadError(null)
      try {
        await open(sheetId, request)
      } catch (error) {
        if (request === requestRef.current) setLoadError(describeError(error, 'cheatsheet-load'))
      }
    },
    [open],
  )

  useEffect(
    () => () => {
      pollingRef.current?.abort()
    },
    [],
  )

  const generate = useCallback(async (model?: { model: string; provider?: string }) => {
    pollingRef.current?.abort()
    const polling = new AbortController()
    pollingRef.current = polling
    setGenerating(true)
    setProgress({ step: 'starting', percent: 0 })
    setGenerateError(null)
    setSheetToReload(null)
    try {
      const scope = { type, id }
      const started = model
        ? await apiService.startCheatSheetGeneration(scope, model)
        : await apiService.startCheatSheetGeneration(scope)
      const sheetId = await pollCheatSheetTask(started.task_id, {
        getStatus: (taskId, signal) => apiService.getTaskStatus(taskId, signal),
        onProgress: setProgress,
        signal: polling.signal,
      })
      let sheet: CheatSheet
      try {
        sheet = await apiService.getCheatSheet(sheetId)
      } catch (error) {
        if (polling.signal.aborted) return
        setSheetToReload(sheetId)
        setGenerateError(describeError(error, 'cheatsheet-load'))
        return
      }
      if (polling.signal.aborted) return
      setCurrent(sheet)
      setSheets((previous) => (previous.some((item) => item.id === sheet.id) ? previous : [sheet, ...previous]))
    } catch (error) {
      if (polling.signal.aborted) return
      setGenerateError(
        error instanceof TaskFailed ? error.message : describeError(error, 'cheatsheet-generate'),
      )
    } finally {
      if (!polling.signal.aborted) {
        setGenerating(false)
        setProgress(null)
      }
    }
  }, [type, id])

  const reloadSheet = useCallback(async () => {
    if (!sheetToReload) return
    const request = ++requestRef.current
    setReloadingSheet(true)
    setGenerateError(null)
    try {
      const sheet = await apiService.getCheatSheet(sheetToReload)
      if (request !== requestRef.current) return
      setCurrent(sheet)
      setSheets((previous) => (previous.some((item) => item.id === sheet.id) ? previous : [sheet, ...previous]))
      setSheetToReload(null)
    } catch (error) {
      if (request === requestRef.current) setGenerateError(describeError(error, 'cheatsheet-load'))
    } finally {
      setReloadingSheet(false)
    }
  }, [sheetToReload])

  return {
    sheets,
    current,
    loading,
    loadError,
    generating,
    progress,
    generateError,
    sheetToReload,
    reloadingSheet,
    select,
    generate,
    reloadSheet,
    reload,
    remove,
  }
}
