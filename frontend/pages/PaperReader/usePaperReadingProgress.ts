import { useEffect, useMemo, useState, useSyncExternalStore, type RefObject } from 'react'
import { accountSession } from '../../lib/accountSession'
import { ApiError, apiService } from '../../services/api'
import { clampReadingFraction, furthestReadingFraction } from '../HtmlNotes/readingProgress'
import {
  isPermanentReadingRejection,
  REPORT_INTERVAL_MS,
  roundReadingFraction,
} from '../HtmlNotes/readingProgressReport'
import { pendingPaperReading } from './pendingPaperReading'

export interface UsePaperReadingProgressOptions {
  /** Task id of the open paper, or null when none is open. */
  paperId: string | null
  createdAt: string
  scrollerRef: RefObject<HTMLElement | null>
  /** False while the body is loading, parsing or failed. */
  enabled: boolean
  /** Changes when the layout (width, font size, content) can change height. */
  remeasureKey?: string | number | null
}

interface PaperProgressState {
  paperId: string
  createdAt: string
  pending: ReturnType<typeof pendingPaperReading>
  furthest: number
  sentFurthest: number | null
  inFlight?: { value: number; request: Promise<void> }
  timer?: ReturnType<typeof setTimeout>
  status: 'tracking' | 'paused' | 'trashed'
}

const normalizeFraction = (value: number) =>
  roundReadingFraction(clampReadingFraction(Number.isFinite(value) ? value : 0))

function createReporter(account: string | null) {
  const states = new Map<string, PaperProgressState>()
  let current: PaperProgressState | undefined

  const clearTimer = (state: PaperProgressState) => {
    clearTimeout(state.timer)
    state.timer = undefined
  }

  // A replacement owns the same report URL, so retire the old visit before flushing.
  const visitForUpload = (paperId: string, createdAt: string) => {
    const state = states.get(paperId)
    if (!state || state.createdAt === createdAt) return state
    clearTimer(state)
    states.delete(paperId)
  }

  const hasUnsent = (state: PaperProgressState) =>
    account === accountSession.getSnapshot() &&
    states.get(state.paperId) === state &&
    state.status === 'tracking' &&
    (state.sentFurthest === null || state.furthest > state.sentFurthest)

  const confirm = (state: PaperProgressState, saved: number) => {
    const confirmed = normalizeFraction(saved)
    state.pending.confirm(confirmed)
    state.sentFurthest = Math.max(state.sentFurthest ?? 0, confirmed)
  }

  const handleFailure = (state: PaperProgressState, error: unknown, operation: 'read' | 'write') => {
    const missing = error instanceof ApiError && error.statusCode === 404
    if (!missing && operation === 'write') console.warn('Paper reading progress could not be saved', error)
    // A fresh visit can establish the upload and permissions after a rejection.
    if (state.status === 'tracking' && (missing || (operation === 'write' && isPermanentReadingRejection(error)))) {
      state.status = 'paused'
      clearTimer(state)
    }
  }

  const schedule = (state: PaperProgressState) => {
    if (state.timer !== undefined || state.inFlight || !hasUnsent(state)) return
    state.timer = setTimeout(() => send(state, false), REPORT_INTERVAL_MS)
  }

  const send = (state: PaperProgressState, keepalive: boolean) => {
    clearTimer(state)
    if (!hasUnsent(state)) return
    const value = state.furthest
    if (state.inFlight?.value === value) return state.inFlight.request
    const request: Promise<void> = apiService
      .reportPaperReading(state.paperId, value, keepalive ? { keepalive: true } : {})
      .then((saved) => {
        if (saved.opened) confirm(state, saved.read_fraction)
      })
      .catch((error: unknown) => handleFailure(state, error, 'write'))
      .finally(() => {
        if (state.inFlight?.request === request) state.inFlight = undefined
        schedule(state)
      })
    state.inFlight = { value, request }
    return request
  }

  const startVisit = (paperId: string, createdAt: string, value: number) => {
    if (!account || account !== accountSession.getSnapshot()) return
    const previous = states.get(paperId)
    const pending = pendingPaperReading(account, paperId, createdAt)
    const unsent = pending.read()
    if (previous) clearTimer(previous)
    // A late 404 from a previous visit only stops that visit's reports.
    const state: PaperProgressState = {
      paperId,
      createdAt,
      pending,
      furthest: Math.max(unsent ?? 0, value),
      sentFurthest: null,
      status: 'tracking',
    }
    states.set(paperId, state)
    pending.record(state.furthest, unsent)
    void apiService
      .getPaperProgress(paperId)
      .then((saved) => {
        if (saved.opened) confirm(state, saved.read_fraction)
        schedule(state)
      })
      .catch((error: unknown) => handleFailure(state, error, 'read'))
    if (unsent === null && !previous) void send(state, false)
    else schedule(state)
    return state
  }

  const flushAll = () => {
    for (const state of states.values()) void send(state, true)
  }

  return {
    record(paperId: string, createdAt: string, fraction: number) {
      const value = normalizeFraction(fraction)
      if (!current) {
        current = startVisit(paperId, createdAt, value)
        return
      }
      if (value <= current.furthest || current.status === 'trashed') return
      if (value > (current.sentFurthest ?? -1)) current.pending.record(value, current.furthest)
      current.furthest = value
      schedule(current)
    },
    select(paperId: string | null, createdAt: string) {
      if (paperId) visitForUpload(paperId, createdAt)
      if (current) void send(current, true)
      current = undefined
    },
    async flushBeforeDelete(paperId: string, createdAt: string) {
      const state = visitForUpload(paperId, createdAt)
      if (!state) return
      await state.inFlight?.request
      await send(state, false)
    },
    pauseAfterDelete(paperId: string, createdAt: string) {
      const state = states.get(paperId)
      if (state?.createdAt !== createdAt) return
      state.status = 'trashed'
      clearTimer(state)
    },
    flushAll,
    dispose() {
      flushAll()
      states.clear()
      current = undefined
    },
  }
}

/** The bar follows the current viewport. Reports keep the furthest measured viewport bottom. */
export function usePaperReadingProgress({
  paperId,
  createdAt,
  scrollerRef,
  enabled,
  remeasureKey,
}: UsePaperReadingProgressOptions) {
  const [position, setPosition] = useState(0)
  const account = useSyncExternalStore(accountSession.subscribe, accountSession.getSnapshot)
  const reporter = useMemo(() => createReporter(account), [account])

  useEffect(() => {
    window.addEventListener('pagehide', reporter.flushAll)
    return () => {
      window.removeEventListener('pagehide', reporter.flushAll)
      reporter.dispose()
    }
  }, [reporter])

  useEffect(() => {
    reporter.select(paperId, createdAt)
    setPosition(0)
  }, [paperId, createdAt, reporter])

  useEffect(() => {
    if (!paperId || !enabled) return
    const scroller = scrollerRef.current
    if (!scroller) return
    let active = true
    const measure = () => {
      if (!active || scroller.clientHeight <= 0 || scroller.scrollHeight <= 0) return
      const scrollable = scroller.scrollHeight - scroller.clientHeight
      setPosition(scrollable > 0 ? normalizeFraction(scroller.scrollTop / scrollable) : 1)
      reporter.record(paperId, createdAt, furthestReadingFraction({ scroller }))
    }
    scroller.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure)
      observer.observe(scroller)
      const content = scroller.firstElementChild
      if (content) observer.observe(content)
    }
    measure()
    return () => {
      active = false
      scroller.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [paperId, createdAt, enabled, scrollerRef, remeasureKey, reporter])

  return { position, flushBeforeDelete: reporter.flushBeforeDelete, pauseAfterDelete: reporter.pauseAfterDelete }
}
