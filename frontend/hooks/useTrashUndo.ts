import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useTaskNotifications } from '../components/NotificationSystem'
import { captureError } from '../lib/errors'
import { outcomeIsUncertain } from '../lib/outcomeIsUncertain'
import { apiService, type TrashKind } from '../services/api'
import { ApiError } from '../services/api/client'
import { explainFailure } from '../lib/providerErrors'
import { NoteBatchError, readBatchError, sendNoteBatch } from '../services/noteBatch'

const MATERIAL_RESTORE_CONFLICT =
  'The note already has a file with this name. Open Trash to restore it under a new name.'

type RestoreCallback = () => void | Promise<void>

/**
 * Restore each item in order; a failure leaves the rest to be attempted and the first one is
 * reported. `remaining` holds the items that can be tried again: those Trash still knows.
 */
export async function restoreTrashItems(kind: TrashKind, ids: string[]) {
  let restored = 0
  let firstFailure: unknown = null
  const remaining: string[] = []
  for (const id of ids) {
    try {
      await apiService.restoreTrashItem(kind, id)
      restored += 1
    } catch (error) {
      firstFailure ??= error
      if (readBatchError(error).status !== 404) remaining.push(id)
    }
  }
  return { restored, firstFailure, remaining }
}

/**
 * Shows the "moved to trash" toast with an Undo button after a delete. Undo restores each deleted item
 * through the trash API, then calls `onRestored` once so the caller can reload its lists. A caller
 * whose restored item needs its own handling can pass a per-toast callback as the fourth argument to
 * the returned function, binding that toast to the item it restored.
 * A bulk delete passes every id; each is attempted in order, and the list reloads whenever at least one
 * item came back, so a partly failed batch never leaves restored rows hidden.
 */
export function useTrashUndo(onRestored?: RestoreCallback) {
  const { t } = useTranslation()
  const { notifySuccess, notifyError } = useTaskNotifications()

  return useCallback(
    (kind: TrashKind, id: string | string[], message: string, onRestoredOnce?: RestoreCallback): void => {
      const ids = typeof id === 'string' ? [id] : id
      const restoreCallback = onRestoredOnce ?? onRestored
      notifySuccess(t('Moved to Trash'), message, true, {
        label: t('Undo'),
        onClick: async () => {
          let restored = 0
          let firstFailure: unknown = null
          if (kind === 'note' && Array.isArray(id)) {
            try {
              const { results } = await sendNoteBatch(ids, 'restore')
              restored = results.filter((item) => item.ok).length
              if (restored !== ids.length) firstFailure = new Error('Incomplete note restore')
            } catch (error) {
              if (error instanceof NoteBatchError) restored = error.results.filter((item) => item.ok).length
              firstFailure = error
            }
          } else {
            ;({ restored, firstFailure } = await restoreTrashItems(kind, ids))
          }
          const shouldReload = restored > 0 || (firstFailure !== null && outcomeIsUncertain(firstFailure))
          try {
            if (shouldReload && restoreCallback) await restoreCallback()
          } catch (error) {
            firstFailure ??= error
          }
          if (firstFailure) {
            captureError(firstFailure, 'trash-undo')
            // A same-name material restore needs a new name in the Trash dialog, so point the user there.
            const message = kind === 'material' && firstFailure instanceof ApiError && firstFailure.statusCode === 409
              ? t(MATERIAL_RESTORE_CONFLICT)
              : explainFailure('Failed to restore from Trash', firstFailure, t)
            notifyError(t('Task failed'), message)
          }
        },
      })
    },
    [notifySuccess, notifyError, onRestored, t],
  )
}
