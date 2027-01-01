import { useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { PageSection } from '@/components/ui/PageSection'
import { rowList } from '@/components/ui/controls'
import { pluginStore } from '../../platform/optionalPlugins'
import type { UninstalledPlugin } from '@/services/api/pluginsApi'
import { PluginDocumentsDialog } from './PluginDocumentsDialog'
import { interfaceLanguage, uninstalledTitle } from './pluginText'
import { UninstalledPluginRow } from './UninstalledPluginRow'
import { usePluginDialogRefresh } from './usePluginDialogRefresh'

interface OpenDialog {
  pluginId: string
  title: string
}

/** Documents left behind by plugins that are no longer installed. */
export function UninstalledPluginsSettings(): JSX.Element | null {
  const { t, i18n } = useTranslation()
  const snapshot = useSyncExternalStore(pluginStore.subscribe, pluginStore.getSnapshot)
  const [openDialog, setOpenDialog] = useState<OpenDialog | null>(null)
  const { open: openDialogRefresh, close: closeDialogRefresh, onChanged: onDialogChanged } = usePluginDialogRefresh()
  const language = interfaceLanguage(i18n?.resolvedLanguage || i18n?.language)

  function openDocuments(row: UninstalledPlugin) {
    openDialogRefresh()
    setOpenDialog({ pluginId: row.id, title: uninstalledTitle(row, language) })
  }

  function closeDocuments() {
    setOpenDialog(null)
    closeDialogRefresh()
  }

  if (snapshot.uninstalled.length === 0) return null

  return (
    <PageSection
      title={t('Content left by uninstalled plugins')}
      note={t('The plugin is gone; the content is still yours.')}
    >
      <ul className={rowList}>
        {snapshot.uninstalled.map((row) => (
          <UninstalledPluginRow
            key={row.id}
            row={row}
            name={uninstalledTitle(row, language)}
            onView={() => openDocuments(row)}
          />
        ))}
      </ul>
      {openDialog && (
        <PluginDocumentsDialog
          pluginId={openDialog.pluginId}
          title={openDialog.title}
          onClose={closeDocuments}
          onChanged={onDialogChanged}
        />
      )}
    </PageSection>
  )
}
