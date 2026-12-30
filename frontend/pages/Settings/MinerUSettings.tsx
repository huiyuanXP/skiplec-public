import { useEffect, useState } from 'react'
import { Loader2, Save } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { IS_LOCAL_AUTH_MODE } from '../../contexts/AuthContext'
import { apiService } from '../../services/api'
import type { MinerUSettingsResponse } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlButton, controlField, controlQuietButton, focusRing } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'

const inputClass = cn(controlField, 'h-9')

export function MinerUSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const hostedEdition = !IS_LOCAL_AUTH_MODE
  const [mineruSettings, setMineruSettings] = useState<MinerUSettingsResponse | null>(null)
  const [mineruTokenDraft, setMineruTokenDraft] = useState('')
  const [isLoadingMineruSettings, setIsLoadingMineruSettings] = useState(false)
  const [mineruSettingsLoadFailed, setMineruSettingsLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [isSavingMineruSettings, setIsSavingMineruSettings] = useState(false)
  const [mineruSettingsStatus, setMineruSettingsStatus] = useState<{
    type: 'success' | 'error'
    message: string
  } | null>(null)

  useEffect(() => {
    if (hostedEdition || !active) return
    let cancelled = false
    setIsLoadingMineruSettings(true)
    setMineruSettingsLoadFailed(false)
    void apiService
      .getMinerUSettings()
      .then((response) => {
        if (!cancelled) setMineruSettings(response)
      })
      .catch(() => {
        if (!cancelled) setMineruSettingsLoadFailed(true)
      })
      .finally(() => {
        if (!cancelled) setIsLoadingMineruSettings(false)
      })
    return () => {
      cancelled = true
    }
  }, [hostedEdition, active, loadAttempt])

  async function handleSaveMineruSettings(): Promise<void> {
    const token = mineruTokenDraft.trim()
    if (!token) return
    setMineruSettingsStatus(null)
    setIsSavingMineruSettings(true)
    try {
      const saved = await apiService.saveMinerUSettings(token)
      setMineruSettings(saved)
      setMineruTokenDraft('')
      setMineruSettingsStatus({ type: 'success', message: t('MinerU token saved.') })
    } catch {
      setMineruSettingsStatus({ type: 'error', message: t('Failed to save MinerU token.') })
    } finally {
      setIsSavingMineruSettings(false)
    }
  }

  async function handleClearMineruSettings(): Promise<void> {
    setMineruSettingsStatus(null)
    setIsSavingMineruSettings(true)
    try {
      const saved = await apiService.saveMinerUSettings('')
      setMineruSettings(saved)
      setMineruTokenDraft('')
      setMineruSettingsStatus({ type: 'success', message: t('MinerU token cleared.') })
    } catch {
      setMineruSettingsStatus({ type: 'error', message: t('Failed to clear MinerU token.') })
    } finally {
      setIsSavingMineruSettings(false)
    }
  }

  if (!active || hostedEdition) return null

  return (
    <PageSection
      title={t('PDF parsing (MinerU)')}
      note={
        <>
          {t('Used to parse PDFs automatically. The token is stored only on the server and never shown after saving.')}{' '}
          <a
            href="https://mineru.net/apiManage/token"
            target="_blank"
            rel="noopener noreferrer"
            className={cn('rounded-sm underline underline-offset-2 decoration-foreground/30 hover:decoration-foreground/60', focusRing)}
          >
            {t('Get a token')}
          </a>
        </>
      }
    >
      {mineruTokenDraft && <SectionNotice kind="unsaved" />}
      {(mineruSettingsLoadFailed || mineruSettingsStatus?.type === 'error') && <SectionNotice kind="failed" />}
      {isLoadingMineruSettings ? (
        <p className="text-sm text-muted-foreground">{t('Loading...')}</p>
      ) : mineruSettingsLoadFailed ? (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          {t('Failed to load MinerU settings.')}
          <button type="button" onClick={() => setLoadAttempt((value) => value + 1)} className={controlButton}>
            {t('Retry')}
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-row">
          <label className="grid min-w-0 flex-1 basis-64 gap-1.5 text-sm">
            <span className="text-muted-foreground">{t('MinerU API token')}</span>
            <input
              type="password"
              autoComplete="off"
              aria-label={t('MinerU API token')}
              value={mineruTokenDraft}
              onChange={(event) => {
                setMineruTokenDraft(event.target.value)
                setMineruSettingsStatus(null)
              }}
              placeholder={
                mineruSettings?.api_token_configured
                  ? t('Token configured. Enter a new token to replace it.')
                  : t('Paste your MinerU API token')
              }
              className={inputClass}
            />
          </label>
          <button
            type="button"
            onClick={() => void handleSaveMineruSettings()}
            disabled={isSavingMineruSettings || !mineruTokenDraft.trim()}
            className={cn(controlButton, 'h-9')}
          >
            {isSavingMineruSettings ? (
              <Loader2 className="animate-spin" aria-hidden="true" />
            ) : (
              <Save aria-hidden="true" />
            )}
            {t('Save MinerU token')}
          </button>
          {mineruSettings?.api_token_configured && (
            <button
              type="button"
              onClick={() => void handleClearMineruSettings()}
              disabled={isSavingMineruSettings}
              className={cn(controlQuietButton, 'h-9')}
            >
              {t('Clear saved token')}
            </button>
          )}
        </div>
      )}
      {mineruSettingsStatus && (
        <p
          role={mineruSettingsStatus.type === 'success' ? 'status' : 'alert'}
          className={cn(
            'text-sm',
            mineruSettingsStatus.type === 'success' ? 'text-muted-foreground' : 'text-destructive',
          )}
        >
          {mineruSettingsStatus.message}
        </p>
      )}
    </PageSection>
  )
}
