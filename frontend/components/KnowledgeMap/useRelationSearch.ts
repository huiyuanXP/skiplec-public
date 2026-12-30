import { useEffect, useRef, useState } from 'react'
import { apiService, ApiError, type TaskResult } from '../../services/api'
import {
  MAX_RELATION_DECISIONS,
  type RelationBlockedReason,
  type RelationDecisionRef,
} from '../../services/api/knowledgeApi'
import type { RelationScope, RelationSuggestion } from '../../services/api/knowledgeMapApi'
import { readBatchError } from '../../services/noteBatch'
import { describeApiError } from '../../lib/describeApiError'
import { outcomeIsUncertain } from '../../lib/outcomeIsUncertain'
import { pollTask, TaskFailed } from '../../lib/pollTask'
import { relationKey } from './relationText'

export type SearchRun =
  | { status: 'idle' }
  | { status: 'running'; step: string; percent: number; taskId?: string; cancelling?: boolean; cancelError?: string }
  | { status: 'cancelled' }
  | { status: 'done'; result: TaskResult }
  /** `reload`: the task may still be running, so read its state instead of queuing another search. */
  | { status: 'failed'; message: string; retry: 'search' | 'reload'; noBalance?: boolean }

const STARTING = { status: 'running', step: 'starting', percent: 0 } as const

export function suggestionRef({ kind, from, to, version }: RelationSuggestion): RelationDecisionRef {
  return { kind, from_id: from.id, to_id: to.id, version }
}

type Refusals = ReadonlyMap<string, RelationBlockedReason>

/** Write what a decision refused onto the suggestions it refused. */
function withRefusals(suggestions: RelationSuggestion[], refused: Refusals): RelationSuggestion[] {
  return suggestions.map((item) => {
    const reason = refused.get(relationKey(suggestionRef(item)))
    return reason ? { ...item, blocked_reason: reason } : item
  })
}

/**
 * The pending suggestions of one note or course, the search running for it and the decisions on
 * them. One mount serves one scope: the host keys the component by scope, so leaving a scope stops
 * its polling and drops its late answers. The task itself keeps running on the worker.
 */
export function useRelationSearch(scope: RelationScope, onGraphChanged: () => void) {
  const [suggestions, setSuggestions] = useState<RelationSuggestion[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [run, setRun] = useState<SearchRun>({ status: 'idle' })
  const [deciding, setDeciding] = useState(false)
  const [decisionError, setDecisionError] = useState<string | null>(null)
  /** A decision came back stale; `unread` until the list has been read since. */
  const [settledElsewhere, setSettledElsewhere] = useState<'unread' | 'read' | null>(null)
  const lifeRef = useRef(new AbortController())
  const requestRef = useRef(0)
  const startingRef = useRef(false)
  const followingRef = useRef<string | null>(null)

  async function reload(refused: Refusals = new Map()): Promise<void> {
    const { signal } = lifeRef.current
    const request = ++requestRef.current
    const current = (): boolean => !signal.aborted && request === requestRef.current
    setLoading(true)
    try {
      const found = await apiService.listRelationSuggestions(scope, { signal })
      if (!current()) return
      setSuggestions(withRefusals(found.suggestions, refused))
      setLoadError(null)
      setSettledElsewhere((value) => value && 'read')
      if (found.running_task_id) void follow(found.running_task_id)
    } catch (error) {
      if (current()) setLoadError(describeApiError(error, 'relation-suggestions-load'))
    } finally {
      if (current()) setLoading(false)
    }
  }

  async function follow(taskId: string, step = 'starting'): Promise<void> {
    if (followingRef.current) return
    followingRef.current = taskId
    const { signal } = lifeRef.current
    setRun({ ...STARTING, taskId, step })
    try {
      const task = await pollTask(taskId, {
        getStatus: (id, pollSignal) => apiService.getTaskStatus(id, pollSignal),
        onProgress: (progress) =>
          setRun((current) => (current.status === 'running' ? { ...current, ...progress } : current)),
        signal,
        // The dialog supplies the fallback in the language active when the failure is shown.
        failureMessage: '',
      })
      if (signal.aborted) return
      followingRef.current = null
      setRun({ status: 'done', result: task.result ?? {} })
      await reload()
    } catch (error) {
      if (signal.aborted) return
      followingRef.current = null
      if (error instanceof TaskFailed && error.status === 'cancelled') {
        setRun({ status: 'cancelled' })
        return
      }
      setRun(
        error instanceof TaskFailed
          ? { status: 'failed', message: error.message, retry: 'search' }
          : { status: 'failed', message: describeApiError(error, 'relation-search-poll'), retry: 'reload' },
      )
    }
  }

  async function start(): Promise<void> {
    if (startingRef.current || followingRef.current) return
    startingRef.current = true
    const { signal } = lifeRef.current
    setRun(STARTING)
    setDecisionError(null)
    setSettledElsewhere(null)
    try {
      const started = await apiService.startRelationSearch(scope)
      if (!signal.aborted) void follow(started.task_id, started.status)
    } catch (error) {
      if (signal.aborted) return
      // A lost response or proxy timeout can hide a billable search. The app's 500/503 mean dispatch failed.
      const { status } = readBatchError(error)
      const uncertain = !status || status === 408 || status === 502 || status === 504
      if (uncertain) {
        await reload()
        if (signal.aborted || followingRef.current) return
      }
      setRun({
        status: 'failed',
        message: describeApiError(error, 'relation-search-start'),
        retry: uncertain ? 'reload' : 'search',
        noBalance: error instanceof ApiError && error.statusCode === 402,
      })
    } finally {
      startingRef.current = false
    }
  }

  async function cancel(): Promise<void> {
    if (run.status !== 'running' || !run.taskId || run.cancelling) return
    const { signal } = lifeRef.current
    setRun({ ...run, cancelling: true, cancelError: undefined })
    try {
      // Polling decides which finished first, the search or its cancellation.
      await apiService.cancelTask(run.taskId)
    } catch (error) {
      if (signal.aborted || followingRef.current !== run.taskId) return
      const cancelError = describeApiError(error, 'relation-search-cancel')
      setRun((current) => (current.status === 'running' ? { ...current, cancelling: false, cancelError } : current))
    }
  }

  function retry(): void {
    if (run.status === 'failed' && run.retry === 'search') {
      void start()
      return
    }
    setRun({ status: 'idle' })
    void reload()
  }

  async function decide(accept: RelationDecisionRef[], reject: RelationDecisionRef[]): Promise<void> {
    const { signal } = lifeRef.current
    // A list requested before this decision is out of date.
    requestRef.current += 1
    setDeciding(true)
    setDecisionError(null)
    setSettledElsewhere(null)
    const settled = new Set<string>()
    const refused = new Map<string, RelationBlockedReason>()
    let accepted = 0
    let stale = 0
    let uncertain = false
    try {
      for (let at = 0; at < Math.max(accept.length, reject.length); at += MAX_RELATION_DECISIONS) {
        const result = await apiService.decideRelations({
          accept: accept.slice(at, at + MAX_RELATION_DECISIONS),
          reject: reject.slice(at, at + MAX_RELATION_DECISIONS),
        })
        accepted += result.accepted.length
        stale += result.stale.length
        for (const ref of [...result.accepted, ...result.rejected]) settled.add(relationKey(ref))
        for (const ref of result.blocked) refused.set(relationKey(ref), ref.reason)
      }
    } catch (error) {
      uncertain = outcomeIsUncertain(error)
      if (!signal.aborted) setDecisionError(describeApiError(error, 'relation-decide'))
    }
    if (signal.aborted) return
    setSuggestions((previous) =>
      withRefusals(previous, refused).filter((item) => !settled.has(relationKey(suggestionRef(item)))),
    )
    setSettledElsewhere(stale > 0 ? 'unread' : null)
    // A stale decision may have been accepted elsewhere, and an unanswered one may have been written.
    if (accepted > 0 || stale > 0 || uncertain) onGraphChanged()
    // Read again: an accepted prerequisite changes what else is blocked, and a lost answer may
    // still have been applied.
    await reload(refused)
    if (!signal.aborted) setDeciding(false)
  }

  useEffect(() => {
    const life = new AbortController()
    lifeRef.current = life
    followingRef.current = null
    void reload()
    return () => life.abort()
    // One mount serves one scope (see above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return {
    suggestions,
    loading,
    loadError,
    run,
    deciding,
    decisionError,
    handledElsewhere: settledElsewhere === 'read' && loadError === null,
    reload,
    start,
    cancel,
    retry,
    decide,
  }
}
