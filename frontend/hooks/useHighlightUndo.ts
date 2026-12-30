import { useCallback, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useTaskNotifications } from '../components/NotificationSystem'
import { captureError } from '../lib/errors'
import { explainFailure } from '../lib/providerErrors'
import { isEditableTarget } from './useReadingShortcuts'

export type HighlightChange = 'added' | 'recolored' | 'removed' | 'note-removed'

type Entry = Promise<string | null>
type Track = (change: HighlightChange, quote: string, groupId: Entry) => void

const titles = {
  added: 'Highlight added',
  recolored: 'Highlight recolored',
  removed: 'Highlight removed',
  'note-removed': 'Note deleted',
}

export function useHighlightUndo({
  taskId,
  enabled,
  undo,
}: {
  taskId: string | null
  enabled: boolean
  undo: (taskId: string, groupId: string) => Promise<boolean>
}): { track: Track } {
  const { t } = useTranslation()
  const callbacks = { t, enabled, undo, ...useTaskNotifications() }
  const latest = useRef(callbacks)
  latest.current = callbacks

  const record = useRef<Track>()
  const track = useCallback<Track>((change, quote, groupId) => {
    // The caller reports save failures. Each call gets a distinct entry even for a shared promise.
    const entry = groupId.catch(() => null)
    record.current?.(change, quote, entry)
  }, [])

  useLayoutEffect(() => {
    if (!taskId) return
    const stack: Entry[] = []
    let queue = Promise.resolve()
    let active = true
    let toast: string | undefined
    let pendingToast: Entry | undefined

    const dismiss = () => {
      pendingToast = undefined
      if (toast) latest.current.removeNotification(toast)
      toast = undefined
    }

    const take = (entry: Entry) => {
      const index = stack.lastIndexOf(entry)
      if (index < 0) return false
      stack.splice(index, 1)
      return true
    }

    const requestUndo = (entry: Entry) => {
      // Reserve the entry before waiting so consecutive keystrokes select distinct changes.
      if (!active || !take(entry)) return
      dismiss()
      queue = queue.then(async () => {
        const groupId = await entry
        if (!active || groupId === null) return
        try {
          const restored = await latest.current.undo(taskId, groupId)
          if (restored || !active) return
          dismiss()
          const { t, notifyInfo } = latest.current
          toast = notifyInfo(
            t('Newer highlight changes kept'),
            t('These highlights were changed again elsewhere, so the newer version stays.'),
          )
        } catch (error) {
          captureError(error, 'highlight-undo')
          if (!active) return
          dismiss()
          const { t, notifyError } = latest.current
          const status = (error as { statusCode?: number } | null)?.statusCode
          const retry = status !== 404 && status !== 410
          if (retry) stack.push(entry)
          toast = notifyError(
            t('Task failed'),
            explainFailure('Failed to undo the highlight change', error, t),
            false,
            retry ? { label: t('Retry'), onClick: () => requestUndo(entry) } : undefined,
          )
        }
      })
    }

    record.current = (change, quote, entry) => {
      dismiss()
      stack.push(entry)
      pendingToast = entry
      void entry.then((groupId) => {
        if (groupId === null) {
          take(entry)
          return
        }
        if (pendingToast !== entry) return
        const { t, notifySuccess } = latest.current
        const preview = Array.from(quote.trim().replace(/\s+/g, ' ')).slice(0, 60).join('')
        toast = notifySuccess(t(titles[change]), preview, true, {
          label: t('Undo'),
          onClick: () => requestUndo(entry),
        })
      })
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (!latest.current.enabled || !stack.length || event.defaultPrevented || event.isComposing || event.repeat)
        return
      if (event.shiftKey || event.altKey || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return
      if (isEditableTarget(event.target) || document.querySelector('[role="dialog"][aria-modal="true"]')) return
      event.preventDefault()
      requestUndo(stack[stack.length - 1])
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      active = false
      record.current = undefined
      stack.length = 0
      dismiss()
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [taskId])

  return { track }
}
