import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import {
  loadPaperReaderTranslationSettings,
  persistPaperReaderTranslationSettings,
  savePaperReaderTranslationSettings,
  type PaperReaderTranslationSettings,
} from '../../lib/paperReaderTranslationSettings'
import { explainFailure } from '@/lib/providerErrors'
import { apiService } from '@/services/api'
import { cn } from '@/lib/utils'
import { controlButton, controlField, controlPrimaryButton, focusRing, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { settingsSectionUrl } from './settingsRouting'

const rowClass = 'flex items-center justify-between gap-row py-3 text-sm'

function isSameSettings(a: PaperReaderTranslationSettings, b: PaperReaderTranslationSettings): boolean {
  return (
    a.translateTables === b.translateTables &&
    a.translateMineruNonTranslatableText === b.translateMineruNonTranslatableText &&
    a.tableSkipWordThreshold === b.tableSkipWordThreshold &&
    a.forceTranslateTableHeaderEdges === b.forceTranslateTableHeaderEdges
  )
}

function mergeDraft(
  draft: PaperReaderTranslationSettings,
  base: PaperReaderTranslationSettings,
  loaded: PaperReaderTranslationSettings,
): PaperReaderTranslationSettings {
  // Fields the user changed after the base snapshot keep their draft values.
  return {
    translateTables: draft.translateTables !== base.translateTables ? draft.translateTables : loaded.translateTables,
    translateMineruNonTranslatableText:
      draft.translateMineruNonTranslatableText !== base.translateMineruNonTranslatableText
        ? draft.translateMineruNonTranslatableText
        : loaded.translateMineruNonTranslatableText,
    tableSkipWordThreshold:
      draft.tableSkipWordThreshold !== base.tableSkipWordThreshold
        ? draft.tableSkipWordThreshold
        : loaded.tableSkipWordThreshold,
    forceTranslateTableHeaderEdges:
      draft.forceTranslateTableHeaderEdges !== base.forceTranslateTableHeaderEdges
        ? draft.forceTranslateTableHeaderEdges
        : loaded.forceTranslateTableHeaderEdges,
  }
}

function changedSettings(
  draft: PaperReaderTranslationSettings,
  stored: PaperReaderTranslationSettings,
): Partial<PaperReaderTranslationSettings> {
  const changes: Partial<PaperReaderTranslationSettings> = {}
  if (draft.translateTables !== stored.translateTables) changes.translateTables = draft.translateTables
  if (draft.translateMineruNonTranslatableText !== stored.translateMineruNonTranslatableText) {
    changes.translateMineruNonTranslatableText = draft.translateMineruNonTranslatableText
  }
  if (draft.tableSkipWordThreshold !== stored.tableSkipWordThreshold) {
    changes.tableSkipWordThreshold = draft.tableSkipWordThreshold
  }
  if (draft.forceTranslateTableHeaderEdges !== stored.forceTranslateTableHeaderEdges) {
    changes.forceTranslateTableHeaderEdges = draft.forceTranslateTableHeaderEdges
  }
  return changes
}

interface TranslationSettingsDraftValue {
  settings: PaperReaderTranslationSettings
  stored: PaperReaderTranslationSettings
  loaded: boolean
  loading: boolean
  /** The draft differs from what is stored. */
  changed: boolean
  loadFailure: { cause: unknown } | null
  reload: () => Promise<void>
  updateSettings: (next: Partial<PaperReaderTranslationSettings>) => void
  markSaved: (submitted: PaperReaderTranslationSettings, saved: PaperReaderTranslationSettings) => void
}

const TranslationSettingsDraftContext = createContext<TranslationSettingsDraftValue | null>(null)

export function TranslationSettingsDraftProvider({ children }: { children: ReactNode }): JSX.Element {
  const [settings, setSettings] = useState<PaperReaderTranslationSettings>(() =>
    loadPaperReaderTranslationSettings(),
  )
  const [stored, setStored] = useState<PaperReaderTranslationSettings>(settings)
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadFailure, setLoadFailure] = useState<{ cause: unknown } | null>(null)
  const storedRef = useRef(stored)
  const loadId = useRef(0)

  const updateSettings = useCallback((next: Partial<PaperReaderTranslationSettings>): void => {
    setSettings((current) => ({ ...current, ...next }))
  }, [])

  const markSaved = useCallback(
    (submitted: PaperReaderTranslationSettings, saved: PaperReaderTranslationSettings): void => {
      storedRef.current = saved
      loadId.current += 1
      setLoading(false)
      setLoadFailure(null)
      setLoaded(true)
      setStored(saved)
      setSettings((draft) => mergeDraft(draft, submitted, saved))
    },
    [],
  )

  const reload = useCallback(async (): Promise<void> => {
    const id = ++loadId.current
    setLoading(true)
    try {
      // Check freshness before updating the shared cache and notifying open readers.
      const response = await apiService.getPaperReaderTranslationOptions()
      if (id !== loadId.current) return
      const next = savePaperReaderTranslationSettings({
        translateTables: response.translate_tables,
        translateMineruNonTranslatableText: response.translate_mineru_non_translatable_text,
        tableSkipWordThreshold: response.table_skip_word_threshold,
        forceTranslateTableHeaderEdges: response.force_translate_table_header_edges,
      })
      setLoadFailure(null)
      setLoaded(true)
      const base = storedRef.current
      storedRef.current = next
      setStored(next)
      setSettings((draft) => mergeDraft(draft, base, next))
    } catch (cause) {
      if (id === loadId.current) setLoadFailure({ cause })
    } finally {
      if (id === loadId.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
    return () => {
      loadId.current += 1
    }
  }, [reload])

  const changed = !isSameSettings(settings, stored)
  const value = useMemo(
    () => ({ settings, stored, loaded, loading, changed, loadFailure, reload, updateSettings, markSaved }),
    [settings, stored, loaded, loading, changed, loadFailure, reload, updateSettings, markSaved],
  )

  return <TranslationSettingsDraftContext.Provider value={value}>{children}</TranslationSettingsDraftContext.Provider>
}

function useTranslationSettingsDraft(): TranslationSettingsDraftValue {
  const value = useContext(TranslationSettingsDraftContext)
  if (!value) throw new Error('useTranslationSettingsDraft must be used within TranslationSettingsDraftProvider')
  return value
}

export function TranslationSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const {
    settings: paperReaderSettings,
    stored: storedPaperReaderSettings,
    loaded,
    loading,
    changed,
    loadFailure,
    reload,
    updateSettings,
    markSaved,
  } = useTranslationSettingsDraft()
  const [isSavingPaperReaderSettings, setIsSavingPaperReaderSettings] = useState(false)
  const [saveResult, setSaveResult] = useState<'saved' | 'failed' | null>(null)

  function updatePaperReaderSettings(next: Partial<PaperReaderTranslationSettings>): void {
    updateSettings(next)
    setSaveResult(null)
  }

  async function handleSavePaperReaderSettings(): Promise<void> {
    const submitted = paperReaderSettings
    setIsSavingPaperReaderSettings(true)
    setSaveResult(null)
    try {
      const saved = await persistPaperReaderTranslationSettings(
        changedSettings(submitted, storedPaperReaderSettings),
      )
      markSaved(submitted, saved)
      setSaveResult('saved')
    } catch {
      setSaveResult('failed')
    } finally {
      setIsSavingPaperReaderSettings(false)
    }
  }

  if (!active) return null

  // The marker stands where the link to the Models tab goes, in either word order.
  const [beforeLink, afterLink] = t('Choose the translation model under Default models on the {{tab}} tab.', {
    tab: '\u0001',
  }).split('\u0001')

  return (
    <PageSection
      title={t('Paper translation')}
      note={
        <>
          {beforeLink}
          <Link
            to={settingsSectionUrl('models', 'defaults')}
            className={cn('rounded-sm underline underline-offset-4 hover:text-foreground', focusRing)}
          >
            {t('Models')}
          </Link>
          {afterLink}
        </>
      }
    >
      {changed && <SectionNotice kind="unsaved" />}
      {(loadFailure || saveResult === 'failed') && <SectionNotice kind="failed" />}
      {loadFailure && (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          <span>{explainFailure('Could not load translation settings.', loadFailure.cause, t)}</span>
          <span>{t('Save becomes available once the settings load.')}</span>
          <button type="button" onClick={() => void reload()} className={controlButton}>
            {t('Retry')}
          </button>
        </div>
      )}
      <div className={rowList}>
        <label className={rowClass}>
          <span>{t('Translate tables')}</span>
          <input
            type="checkbox"
            checked={paperReaderSettings.translateTables}
            onChange={(event) => updatePaperReaderSettings({ translateTables: event.target.checked })}
            className="size-4 shrink-0 accent-foreground"
          />
        </label>
        <label className={rowClass}>
          <span>{t('Also translate formulas, links and other skipped text')}</span>
          <input
            type="checkbox"
            checked={paperReaderSettings.translateMineruNonTranslatableText}
            onChange={(event) =>
              updatePaperReaderSettings({ translateMineruNonTranslatableText: event.target.checked })
            }
            className="size-4 shrink-0 accent-foreground"
          />
        </label>
        <label className={rowClass}>
          <span>{t('Always translate the header row and first column')}</span>
          <input
            type="checkbox"
            checked={paperReaderSettings.forceTranslateTableHeaderEdges}
            onChange={(event) => updatePaperReaderSettings({ forceTranslateTableHeaderEdges: event.target.checked })}
            className="size-4 shrink-0 accent-foreground"
          />
        </label>
        <label className={rowClass}>
          <span>{t('Keep table cells untranslated at or below this word count')}</span>
          <input
            type="number"
            min={0}
            step={1}
            value={paperReaderSettings.tableSkipWordThreshold}
            onChange={(event) => {
              const next = Number(event.target.value)
              updatePaperReaderSettings({
                tableSkipWordThreshold: Number.isFinite(next) ? Math.max(0, Math.floor(next)) : 0,
              })
            }}
            className={cn(controlField, 'h-9 w-24 shrink-0')}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-row">
        <button
          type="button"
          onClick={() => void handleSavePaperReaderSettings()}
          disabled={!loaded || !changed || isSavingPaperReaderSettings}
          className={controlPrimaryButton}
        >
          {isSavingPaperReaderSettings && <Loader2 className="animate-spin" aria-hidden="true" />}
          {t('Save')}
        </button>
        <span role="status" className="text-sm text-muted-foreground empty:hidden">
          {loading && !loadFailure ? t('Loading...') : saveResult === 'saved' ? t('Saved') : null}
        </span>
        {saveResult === 'failed' && (
          <span role="alert" className="text-sm text-destructive">
            {t('Failed to save translation settings.')}
          </span>
        )}
      </div>
    </PageSection>
  )
}
