import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { controlButton, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { explainFailure } from '@/lib/providerErrors'
import { pluginStore, refreshPlugins } from '../../platform/optionalPlugins'
import type { PluginView } from '@/services/api/pluginsApi'
import { interfaceLanguage, pluginName } from './pluginText'
import { PluginRow } from './PluginRow'
import { PluginDocumentsDialog } from './PluginDocumentsDialog'
import { usePluginDialogRefresh } from './usePluginDialogRefresh'

const POLL_INTERVAL_MS = 10_000

interface OpenDialog {
  pluginId: string
  title: string
}

/** A plugin needs attention when it failed on either side, is offline or has undelivered events. */
function isPluginProblem(plugin: PluginView, clientErrors: Readonly<Record<string, string>>): boolean {
  return (
    plugin.status === 'failed' ||
    plugin.status === 'offline' ||
    plugin.failed_events > 0 ||
    plugin.id in clientErrors
  )
}

function sortPlugins(
  plugins: readonly PluginView[],
  clientErrors: Readonly<Record<string, string>>,
  language: string,
): PluginView[] {
  return plugins
    .map((plugin, index) => ({
      plugin,
      index,
      problem: isPluginProblem(plugin, clientErrors),
      name: pluginName(plugin, language),
    }))
    .sort((left, right) => {
      if (left.problem !== right.problem) return left.problem ? -1 : 1
      // Problem rows keep the server order so the failure report stays predictable.
      if (left.problem) return left.index - right.index
      return left.name.localeCompare(right.name, language) || left.index - right.index
    })
    .map((entry) => entry.plugin)
}

function LoadError({ error, onRetry }: { error: unknown; onRetry: () => void }): JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
      <span>{explainFailure('Could not load plugins.', error, t)}</span>
      <button type="button" className={controlButton} onClick={onRetry}>
        {t('Retry')}
      </button>
    </div>
  )
}

export function PluginsSettings({ active = true }: { active?: boolean } = {}): JSX.Element {
  const { t, i18n } = useTranslation()
  const snapshot = useSyncExternalStore(pluginStore.subscribe, pluginStore.getSnapshot)
  const [openDialog, setOpenDialog] = useState<OpenDialog | null>(null)
  const { open: openDialogRefresh, close: closeDialogRefresh, onChanged: onDialogChanged } = usePluginDialogRefresh()
  const wasActive = useRef(false)
  const language = interfaceLanguage(i18n?.resolvedLanguage || i18n?.language)

  useEffect(() => {
    if (active && !wasActive.current) void refreshPlugins()
    wasActive.current = active
  }, [active])

  const hasOffline = snapshot.plugins.some((plugin) => plugin.status === 'offline')
  useEffect(() => {
    if (!active || !hasOffline) return
    const timer = window.setInterval(() => void refreshPlugins(), POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [active, hasOffline])

  function openDocuments(plugin: PluginView) {
    openDialogRefresh()
    setOpenDialog({ pluginId: plugin.id, title: pluginName(plugin, language) })
  }

  function closeDocuments() {
    setOpenDialog(null)
    closeDialogRefresh()
  }

  const initialLoading = snapshot.status === 'loading' && snapshot.plugins.length === 0
  const initialError = snapshot.status === 'error' && snapshot.plugins.length === 0
  const listError = snapshot.status === 'error' && snapshot.plugins.length > 0 ? snapshot.error : null
  const hasRowFailure = snapshot.plugins.some(
    (plugin) => plugin.status === 'failed' || plugin.id in snapshot.clientErrors,
  )
  const sorted = sortPlugins(snapshot.plugins, snapshot.clientErrors, language)
  const showNote = !initialLoading && !initialError

  return (
    <PageSection
      title={t('Plugins')}
      note={showNote ? t('Switches apply to your account. Disabling stops its running tasks; existing content stays.') : undefined}
      aria-busy={initialLoading || undefined}
    >
      {hasRowFailure && <SectionNotice kind="failed" />}
      {initialLoading ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('Loading…')}
        </p>
      ) : initialError ? (
        <LoadError error={snapshot.error} onRetry={() => void refreshPlugins()} />
      ) : (
        <>
          {listError !== null && <LoadError error={listError} onRetry={() => void refreshPlugins()} />}
          {sorted.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('No plugins installed.')}</p>
          ) : (
            <ul className={rowList}>
              {sorted.map((plugin) => (
                <PluginRow
                  key={plugin.id}
                  plugin={plugin}
                  clientError={plugin.id in snapshot.clientErrors ? snapshot.clientErrors[plugin.id] : undefined}
                  language={language}
                  onOpenDocuments={() => openDocuments(plugin)}
                />
              ))}
            </ul>
          )}
        </>
      )}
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
