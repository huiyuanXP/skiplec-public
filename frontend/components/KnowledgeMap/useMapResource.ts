import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../../services/api/client'
import { captureError } from '../../lib/errors'

export type MapResourceState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  /** `refreshError`: the last background re-read failed, so `data` may be out of date. */
  | { status: 'ready'; data: T; refreshError?: string }
  /** The server answered 404: there is no such map (a note without Markdown, someone else's course). */
  | { status: 'missing' }
  | { status: 'failed'; message: string }

export interface MapResource<T> {
  state: MapResourceState<T>
  reload: () => void
  /** Read the map again now, keeping the one on screen until the answer arrives. */
  refresh: () => void
}

/** A map already on screen is refreshed this long after its source changed, so typing does not refetch per save. */
export const SILENT_REFRESH_DELAY_MS = 1500

/**
 * Load one map. `key` names what is loaded (null = nothing to load); a new key or `reload()` starts
 * a new request and the answer of an older one is dropped. A change of `refreshKey` alone re-reads
 * the map in the background and swaps the answer in without showing the loading state; `refresh()`
 * does the same at once. A background read that fails keeps the map on screen: the reader may be in
 * the middle of a dialog on top of it.
 */
export function useMapResource<T>(
  key: string | null,
  load: (signal: AbortSignal) => Promise<T>,
  refreshKey?: unknown,
): MapResource<T> {
  const [state, setState] = useState<MapResourceState<T>>({ status: key ? 'loading' : 'idle' })
  const [attempt, setAttempt] = useState(0)
  const [refreshes, setRefreshes] = useState(0)
  const loadRef = useRef(load)
  loadRef.current = load
  const lastRef = useRef<{ key: string | null; attempt: number; refreshes: number }>({
    key: null,
    attempt: -1,
    refreshes: 0,
  })
  const readyRef = useRef(false)
  readyRef.current = state.status === 'ready'

  useEffect(() => {
    const unchanged = lastRef.current.key === key && lastRef.current.attempt === attempt
    const delay = lastRef.current.refreshes === refreshes ? SILENT_REFRESH_DELAY_MS : 0
    lastRef.current = { key, attempt, refreshes }
    if (!key) {
      setState({ status: 'idle' })
      return undefined
    }
    const silent = unchanged && readyRef.current
    const controller = new AbortController()
    const run = (): void => {
      // The warning belongs to the previous answer; this request gets to report its own.
      if (silent) {
        setState((previous) => (previous.status === 'ready' ? { status: 'ready', data: previous.data } : previous))
      }
      new Promise<T>((resolve) => resolve(loadRef.current(controller.signal)))
        .then((data) => {
          if (!controller.signal.aborted) setState({ status: 'ready', data })
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return
          if (error instanceof ApiError && error.statusCode === 404) {
            setState({ status: 'missing' })
            return
          }
          const message = captureError(error, 'knowledge-map-load')
          setState((previous) =>
            silent && previous.status === 'ready'
              ? { ...previous, refreshError: message }
              : { status: 'failed', message },
          )
        })
    }
    if (!silent) setState({ status: 'loading' })
    const timer = silent ? setTimeout(run, delay) : undefined
    if (!silent) run()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, attempt, refreshes, refreshKey])

  const reload = useCallback(() => setAttempt((value) => value + 1), [])
  const refresh = useCallback(() => setRefreshes((value) => value + 1), [])
  return { state, reload, refresh }
}
