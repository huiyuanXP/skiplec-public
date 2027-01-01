import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { accountSession } from '../lib/accountSession'
import { apiService } from '../services/api'
import { ApiError } from '../services/api/client'
import type { SuggestionDecisionResult } from '../services/api/knowledgeApi'

const POLL_MS = 2_000
const AFTER_SAVE_MS = 20_000
const scans = new Map<string, ReturnType<typeof watchNote>>()
type Refresh = (decision?: SuggestionDecisionResult) => void

export interface NoteSuggestionsState {
  refresh: Refresh
  failure: string | null
  /** 'unknown' precedes the first reply. 'off' means the note has automatic suggestions disabled. */
  status: 'unknown' | 'idle' | 'running' | 'off'
  enable: () => void
  retry: () => void
}

type ScanRequest = 'open' | 'saved' | 'enable' | 'retry'
type Snapshot = Pick<NoteSuggestionsState, 'status' | 'failure'>
const initial: Snapshot = { status: 'unknown', failure: null }

function isManual(request: ScanRequest | undefined) {
  return request === 'enable' || request === 'retry'
}

function notifyOpenNotes(account: string | null, decision?: SuggestionDecisionResult) {
  const prefix = `${account ?? ''}\n`
  for (const [key, scan] of scans) if (key.startsWith(prefix)) scan.refresh(decision)
}

/** Re-matches the open notes of the current account and refreshes their mind maps without a suggestion scan. */
export function refreshKnowledge() {
  notifyOpenNotes(accountSession.getSnapshot())
}

function watchNote(taskId: string) {
  const listeners = new Set<{ sync: () => void; refresh: Refresh }>()
  const controller = new AbortController()
  const { signal } = controller
  let saveTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let jobId: string | null = null
  let previous: { progress: number; current_step?: string } | undefined
  let pending: ScanRequest | undefined = 'open'
  let busy = false
  // Retry repeats the request that failed, so only a failed enable switches the note on again.
  let enableFailed = false
  let snapshot = initial

  function refresh(decision?: SuggestionDecisionResult) {
    for (const listener of listeners) listener.refresh(decision)
  }

  function update(status: Snapshot['status'], failure: string | null, contentChanged = false) {
    // Keep the user's action visible while an earlier request finishes.
    if (isManual(pending)) {
      status = 'running'
      failure = null
    }
    const failureChanged = failure !== snapshot.failure
    const statusChanged = status !== snapshot.status
    if (statusChanged || failureChanged) {
      snapshot = { status, failure }
      for (const listener of listeners) listener.sync()
    }
    if (contentChanged || failureChanged || (statusChanged && status === 'off')) refresh()
  }

  async function poll(id: string) {
    const task = await apiService.getTaskStatus(id, signal)
    if (signal.aborted || document.hidden) return
    const done = ['completed', 'failed', 'error', 'cancelled', 'timed_out'].includes(task.status)
    if (done) jobId = null
    let failure = snapshot.failure
    if (['failed', 'error', 'timed_out'].includes(task.status)) {
      failure = task.error_message ?? null
    } else if (done || task.status === 'pending' || task.status === 'processing') {
      failure = null
    }
    // A save during the scan needs another request after completion to process the new content.
    if (task.status === 'completed') pending ??= 'open'
    const progressed = previous?.progress !== task.progress || previous?.current_step !== task.current_step
    update(done ? 'idle' : 'running', failure, done || progressed)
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
        const options = request === 'enable' ? { changed: true, enable: true } : { changed: request !== 'open' }
        const scan = await apiService.scanNoteSuggestions(taskId, options, signal)
        if (signal.aborted) return
        enableFailed = false
        if (jobId !== scan.job_id) previous = undefined
        jobId = scan.state === 'running' ? scan.job_id : null
        update(scan.state, scan.error ?? null)
      } else if (jobId) {
        await poll(jobId)
      }
    } catch (error) {
      if (signal.aborted) return
      console.warn('Knowledge suggestion scan failed', error)
      if (request) {
        enableFailed ||= request === 'enable'
        const showError = isManual(request) || (error instanceof ApiError && error.statusCode > 0)
        const failure = showError && error instanceof Error ? error.message : snapshot.failure
        update(jobId ? 'running' : 'idle', failure)
      } else if (error instanceof ApiError && [401, 403, 404, 410].includes(error.statusCode)) {
        jobId = null
        update('idle', snapshot.failure)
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
    get snapshot() { return snapshot },
    start(action: 'enable' | 'retry') {
      if (pending !== 'enable') pending = enableFailed ? 'enable' : action
      update('running', null)
      void run()
    },
    saved() {
      clearTimeout(saveTimer)
      if (pending === 'saved') pending = undefined
      saveTimer = setTimeout(() => {
        if (!isManual(pending)) pending = 'saved'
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

/** All views of a note share its scan, save delay and refresh notifications. */
export function useNoteSuggestions(
  taskId: string,
  version: number | undefined,
  refresh: Refresh,
): NoteSuggestionsState {
  const account = useSyncExternalStore(accountSession.subscribe, accountSession.getSnapshot)
  const latest = useRef(refresh)
  const saved = useRef(version)
  const key = `${account ?? ''}\n${taskId}`
  useEffect(() => { latest.current = refresh }, [refresh])

  const subscribe = useCallback((sync: () => void) => {
    const scan = scans.get(key) ?? watchNote(taskId)
    scans.set(key, scan)
    const listener = { sync, refresh: (decision?: SuggestionDecisionResult) => latest.current(decision) }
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
  const state = useSyncExternalStore(subscribe, () => scans.get(key)?.snapshot ?? initial)
  const enable = useCallback(() => scans.get(key)?.start('enable'), [key])
  const retry = useCallback(() => scans.get(key)?.start('retry'), [key])

  useEffect(() => {
    if (version === undefined) return
    if (saved.current !== undefined && version !== saved.current) scans.get(key)?.saved()
    saved.current = version
  }, [key, version])

  // Undo can outlive its note. Point and suggestion decisions affect every note in this account.
  const refreshAll = useCallback<Refresh>((decision) => {
    if (account !== accountSession.getSnapshot()) return
    notifyOpenNotes(account, decision)
  }, [account])

  return { ...state, refresh: refreshAll, enable, retry }
}
