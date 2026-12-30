import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { accountSession } from '../../lib/accountSession'
import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { SuggestionDecisionResult } from '../../services/api/knowledgeApi'

const POLL_MS = 2_000
const AFTER_SAVE_MS = 20_000
const scans = new Map<string, ReturnType<typeof watchNote>>()
type Refresh = (decision?: SuggestionDecisionResult) => void

export interface NoteSuggestionsState {
  refresh: Refresh
  failure: string | null
}

function watchNote(taskId: string) {
  const listeners = new Set<Refresh>()
  const controller = new AbortController()
  const { signal } = controller
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let jobId: string | null = null
  let previous: { progress: number; current_step?: string } | undefined
  let pending: 'open' | 'saved' | undefined = 'open'
  let busy = false
  let failure: string | null = null

  function refresh(decision?: SuggestionDecisionResult) {
    for (const listener of listeners) listener(decision)
  }

  function setFailure(next: string | null): boolean {
    if (failure === next) return false
    failure = next
    return true
  }

  async function poll(id: string) {
    const task = await apiService.getTaskStatus(id, signal)
    if (signal.aborted || document.hidden) return
    const done = ['completed', 'failed', 'error', 'cancelled', 'timed_out'].includes(task.status)
    if (done) jobId = null
    let failureChanged = false
    if (['failed', 'error', 'timed_out'].includes(task.status)) {
      failureChanged = setFailure(task.error_message ?? null)
    } else if (done || task.status === 'pending' || task.status === 'processing') {
      failureChanged = setFailure(null)
    }
    // A save during the scan needs another request after completion to process the new content.
    if (task.status === 'completed') pending ??= 'open'
    if (done || failureChanged || previous?.progress !== task.progress || previous?.current_step !== task.current_step) refresh()
    previous = task
  }

  // Serialize scan requests and status reads, including when a save lands during a poll.
  async function run() {
    if (signal.aborted || document.hidden || busy) return
    clearTimeout(pollTimer)
    busy = true
    const request = pending
    pending = undefined
    try {
      if (request) {
        const scan = await apiService.scanNoteSuggestions(taskId, request === 'saved', signal)
        if (signal.aborted) return
        const failureChanged = setFailure(scan.error ?? null)
        if (scan.state === 'running') {
          if (jobId !== scan.job_id) previous = undefined
          jobId = scan.job_id
        }
        if (failureChanged) refresh()
      } else if (jobId) {
        await poll(jobId)
      }
    } catch (error) {
      if (signal.aborted) return
      console.warn('Knowledge suggestion scan failed', error)
      if (request) {
        if (error instanceof ApiError && error.statusCode > 0 && setFailure(error.message)) refresh()
      } else if (error instanceof ApiError && [401, 403, 404, 410].includes(error.statusCode)) {
        jobId = null
      }
    } finally {
      busy = false
      if (!signal.aborted && !document.hidden) {
        if (pending) void run()
        else if (jobId) pollTimer = setTimeout(run, POLL_MS)
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(pollTimer)
    else void run()
  }, { signal })
  // A Strict Mode probe can release the last subscriber before the initial request.
  void Promise.resolve().then(run)

  return {
    listeners,
    refresh,
    get failure() { return failure },
    saved() {
      clearTimeout(saveTimer)
      if (pending === 'saved') pending = undefined
      saveTimer = setTimeout(() => {
        pending = 'saved'
        void run()
      }, AFTER_SAVE_MS)
    },
    stop() {
      controller.abort()
      clearTimeout(pollTimer)
      clearTimeout(saveTimer)
    },
  }
}

/** Reading and editing the same note share the job, save delay, failure reason and refresh notifications. */
export function useNoteSuggestions(
  taskId: string,
  version: number | undefined,
  refresh: Refresh,
): NoteSuggestionsState {
  const account = useSyncExternalStore(accountSession.subscribe, accountSession.getSnapshot)
  const latest = useRef(refresh)
  const saved = useRef(version)
  const key = `${account ?? ''}\n${taskId}`
  const [state, setState] = useState<{ key: string; failure: string | null }>({ key, failure: null })
  useEffect(() => { latest.current = refresh }, [refresh])

  useEffect(() => {
    const scan = scans.get(key) ?? watchNote(taskId)
    scans.set(key, scan)
    const sync = () => {
      setState((current) => {
        const failure = scan.failure
        if (current.key === key && current.failure === failure) return current
        return { key, failure }
      })
    }
    sync()
    const listener: Refresh = (decision) => {
      sync()
      latest.current(decision)
    }
    scan.listeners.add(listener)
    return () => {
      saved.current = undefined
      scan.listeners.delete(listener)
      if (!scan.listeners.size) {
        scan.stop()
        scans.delete(key)
      }
    }
  }, [key, taskId])

  useEffect(() => {
    if (version === undefined) return
    if (saved.current !== undefined && version !== saved.current) scans.get(key)?.saved()
    saved.current = version
  }, [key, version])

  // Undo can outlive its note. Point and suggestion decisions affect every note in this account.
  const refreshAll = useCallback<Refresh>((decision) => {
    if (account !== accountSession.getSnapshot()) return
    for (const scan of scans.values()) scan.refresh(decision)
  }, [account])

  return { refresh: refreshAll, failure: state.key === key ? state.failure : null }
}
