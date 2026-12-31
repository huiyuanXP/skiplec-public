import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { controlButton, focusRing, pageFrame, pageTitle, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { Tooltip } from '@/components/ui/Tooltip'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { useModelCatalog } from '../contexts/ModelCatalogContext'
import { settingsSectionUrl } from './Settings/settingsRouting'

export function ApiConfig(): JSX.Element {
  const { t } = useTranslation()
  const { sources, status, error, refresh } = useModelCatalog()
  const loading = status === 'loading' && sources.length === 0 && !error

  return (
    <div className="min-h-full bg-background">
      <div className={pageFrame}>
        <div className="grid gap-tight">
          <h1 className={pageTitle}>{t('API Configuration')}</h1>
          <p className="text-sm text-muted-foreground">
            {t(IS_LOCAL_AUTH_MODE ? 'api_config_source_local' : 'api_config_source_hosted')}{' '}
            <Link
              to={settingsSectionUrl('models', 'endpoints')}
              className={cn('rounded-sm text-foreground underline underline-offset-2', focusRing)}
            >
              {t(IS_LOCAL_AUTH_MODE ? 'api_config_change_local' : 'api_config_change_hosted')}
            </Link>
          </p>
        </div>

        {error && (
          <div className="flex flex-wrap items-center justify-between gap-row">
            <p role="alert" className="min-w-0 text-sm text-destructive">
              {explainError(error || t('Failed to load models'), t)}
            </p>
            <Tooltip>
              <button type="button" onClick={() => void refresh()} className={controlButton}>
                {t('Retry')}
              </button>
            </Tooltip>
          </div>
        )}

        {loading ? (
          <p className="text-sm text-muted-foreground">{t('Loading…')}</p>
        ) : sources.length === 0 ? (
          error ? null : <p className="text-sm text-muted-foreground">{t('No models available')}</p>
        ) : (
          sources.map((source) => {
            const reason = !source.usable && source.reason ? explainError(source.reason, t) : ''
            return (
              <PageSection
                key={source.source}
                title={source.label}
                note={reason && source.models.length > 0 ? reason : undefined}
              >
                {source.models.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{reason || t('No models available')}</p>
                ) : (
                  <ul className={rowList}>
                    {source.models.map((model) => (
                      <li key={model.id} className="flex flex-wrap items-baseline justify-between gap-row py-3">
                        <span className="min-w-0 break-all text-sm text-foreground">{model.label}</span>
                        {model.id !== model.label && (
                          <span className="ml-auto min-w-0 break-all text-xs text-muted-foreground">{model.id}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </PageSection>
            )
          })
        )}
      </div>
    </div>
  )
}
