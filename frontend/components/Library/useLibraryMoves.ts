import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { explainFailure } from '@/lib/providerErrors'
import { useTaskNotifications } from '../NotificationSystem'
import type { SortMode } from './types'

interface LibraryMove<T> {
  previous: T
  next: T
  apply: (from: T, to: T) => void
  refresh?: (saved: T) => Promise<T>
  /** Success toast text; undefined keeps the default "Saved". */
  describe?: (saved: T, actual: T) => string | undefined
  /** Failure notice used when the write has not named one; undefined keeps "Could not save the new order.". */
  failureLabel?: string
  /** Return the placement actually saved, or null when the batch reported every failure. */
  save: (
    saved: T,
    requested: T,
    undo: boolean,
    previous: T,
    beforeWrite: (committed: T, failureLabel?: string) => void,
  ) => Promise<T | null>
}

export function useLibraryMoves<T extends { sortMode: SortMode }>(
  setNotice: (message: string | null) => void,
  scope?: string | null,
) {
  const { t } = useTranslation()
  const { notifySuccess, notifyError, removeNotification } = useTaskNotifications()
  const queue = useRef<Promise<T> | null>(null)
  const toast = useRef<{ id: string } | null>(null)

  const dismissUndo = useCallback(() => {
    if (toast.current) removeNotification(toast.current.id)
    toast.current = null
  }, [removeNotification])

  useEffect(() => () => {
    queue.current = null
    dismissUndo()
  }, [dismissUndo, scope])

  function move(
    { previous, next, apply, refresh, describe, failureLabel: defaultFailureLabel, save }: LibraryMove<T>,
    undo = false,
  ): Promise<T> {
    dismissUndo()
    setNotice(null)
    apply(previous, next)

    // A queued move and its undo start from the last successful write.
    const pending = queue.current ?? Promise.resolve(previous)
    const run: Promise<T> = pending.then(async (queued) => {
      let saved = queued
      let committed = saved
      let failureLabel: string | undefined
      let result: T | null = null
      try {
        const persist = async () => {
          if (refresh) {
            saved = await refresh(queued)
            committed = saved
          }
          return save(saved, next, undo, previous, (placement, label) => {
            committed = placement
            failureLabel = label
          })
        }
        // The read and write belong to the same turn even when two tabs drop at once.
        result = navigator.locks?.request
          ? await navigator.locks.request('skiplec-library-order', persist)
          : await persist()
      } catch (error) {
        const message = explainFailure(
          failureLabel ?? defaultFailureLabel ?? 'Could not save the new order.',
          error,
          t,
        )
        if (queue.current === run) setNotice(message)
        else notifyError(t('Task failed'), message)
      }

      const actual = result ?? committed
      if (queue.current !== run) return actual
      queue.current = null
      if (actual !== next) apply(next, actual)
      if (result && !undo) {
        const switched = saved.sortMode !== 'manual' && actual.sortMode === 'manual'
        const current = {
          id: notifySuccess(
            switched ? t('Switched to manual order') : describe?.(saved, actual) ?? t('Saved'),
            '',
            true,
            {
              label: t('Undo'),
              onClick: async () => {
                if (toast.current !== current) return
                toast.current = null
                await move(
                  { previous: actual, next: saved, apply, refresh, describe, failureLabel: defaultFailureLabel, save },
                  true,
                )
              },
            },
          ),
        }
        toast.current = current
      }
      return actual
    })
    queue.current = run
    return run
  }

  return { move, dismissUndo }
}
