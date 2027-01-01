import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DeleteConfirmDialog } from '@/components/DeleteConfirmDialog'
import { OverflowMenu } from '@/components/ui/OverflowMenu'
import { controlButton } from '@/components/ui/controls'
import { useTrashUndo } from '@/hooks/useTrashUndo'
import { contentLabel } from '@/lib/contentLabel'
import { captureError } from '@/lib/errors'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { refreshPlugins } from '../../platform/optionalPlugins'
import type { UninstalledPlugin } from '@/services/api/pluginsApi'
import { deletePluginDocuments, exportPluginDocuments, loadAllPluginDocuments } from './pluginDocuments'

interface UninstalledPluginRowProps {
  row: UninstalledPlugin
  name: string
  onView: () => void
}

/** One uninstalled plugin whose documents remain, with view, export and delete-all actions. */
export function UninstalledPluginRow({ row, name, onView }: UninstalledPluginRowProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [alertText, setAlertText] = useState('')
  const showUndo = useTrashUndo(async () => {
    await refreshPlugins()
  })
  const busy = deleting || exporting
  const updated = new Date(row.updated_at).toLocaleDateString(i18n?.resolvedLanguage || i18n?.language)

  async function exportAll() {
    if (busy) return
    setExporting(true)
    setAlertText('')
    try {
      const documents = await loadAllPluginDocuments(row.id)
      await exportPluginDocuments(documents, name)
    } catch (cause) {
      captureError(cause, 'plugin-document-export')
      setAlertText(explainFailure('Failed to export content', cause, t))
    } finally {
      setExporting(false)
    }
  }

  async function deleteAll() {
    if (deleting) return
    setDeleting(true)
    setAlertText('')
    try {
      const documents = await loadAllPluginDocuments(row.id)
      const result = await deletePluginDocuments(documents.map((document) => document.id))
      if (result.deleted.length > 0) {
        showUndo(
          'plugin_document',
          result.deleted,
          t('{{count}} documents moved to Trash', { count: result.deleted.length }),
        )
        await refreshPlugins()
      }
      if (result.failed.length > 0) {
        const reason = explainError(result.firstFailure, t)
        setAlertText(
          result.deleted.length > 0
            ? t('Deleted {{deleted}}; {{failed}} not deleted: {{reason}}', {
                deleted: result.deleted.length,
                failed: result.failed.length,
                reason,
              })
            : t('Nothing was deleted: {{reason}}', { reason }),
        )
      }
    } catch (cause) {
      captureError(cause, 'plugin-document-delete')
      setAlertText(explainFailure('Could not delete content.', cause, t))
    } finally {
      setDeleting(false)
      setConfirmOpen(false)
    }
  }

  return (
    <li data-uninstalled-plugin={row.id} className="flex flex-col gap-1 py-3">
      <div className="flex items-center justify-between gap-3">
        <div className="grid min-w-0 flex-1 gap-0.5">
          <p {...contentLabel(name)} className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
            {name}
          </p>
          <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {t('{{count}} contents · Updated {{date}}', { count: row.document_count, date: updated })}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" className={controlButton} onClick={onView}>
            {t('View')}
          </button>
          <OverflowMenu
            items={[
              { id: 'export', label: t('Export all'), disabled: busy, onSelect: () => void exportAll() },
              { id: 'delete', label: t('Delete all'), danger: true, disabled: busy, onSelect: () => setConfirmOpen(true) },
            ]}
            label={t('More actions for {{title}}', { title: name })}
            menuLabel={t('Content actions')}
          />
        </div>
      </div>
      {alertText && (
        <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
          {alertText}
        </p>
      )}
      <DeleteConfirmDialog
        isOpen={confirmOpen}
        noteTitle={t('{{name}} contents', { name })}
        isDeleting={deleting}
        dialogTitle={t('Move {{count}} contents to Trash', { count: row.document_count })}
        recovery="trash"
        onConfirm={() => void deleteAll()}
        onCancel={() => setConfirmOpen(false)}
      />
    </li>
  )
}
