import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { controlButton, focusRing, pageFrame, pageTitle, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { Tooltip } from '@/components/ui/Tooltip'
import { explainFailure } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { apiService, type AvailableModelsResponse } from '../services/api'
import { captureError } from '../lib/errors'
import { settingsSectionUrl } from './Settings/settingsRouting'

export function ApiConfig(): JSX.Element {
  const { t } = useTranslation()
  const [models, setModels] = useState<AvailableModelsResponse>()
  const [failure, setFailure] = useState<{ cause: unknown }>()
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let current = true
    apiService
      .getAvailableModels()
      .then((data) => {
        if (current) setModels(data)
      })
      .catch((cause: unknown) => {
        captureError(cause, 'api-config-load')
        if (current) setFailure({ cause })
      })
    return () => {
      current = false
    }
  }, [attempt])

  const retry = () => {
    setFailure(undefined)
    setAttempt((value) => value + 1)
  }

  const sections = models && [
    { title: t('Note generation'), list: models.note_generation },
    { title: t('Parsing'), list: models.parsing },
  ]

  return (
    <div className="min-h-full bg-background">
      <div className={pageFrame}>
        <div className="grid gap-tight">
          <h1 className={pageTitle}>{t('API Configuration')}</h1>
          {/* The hosted list is the built-in Endpoint's catalog; self-hosted follows the active Endpoint. */}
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

        {failure ? (
          <div className="flex flex-wrap items-center justify-between gap-row">
            <p role="alert" className="min-w-0 text-sm text-destructive">
              {explainFailure('Failed to load models', failure.cause, t)}
            </p>
            <Tooltip>
              <button type="button" onClick={retry} className={controlButton}>
                {t('Retry')}
              </button>
            </Tooltip>
          </div>
        ) : !sections ? (
          <p className="text-sm text-muted-foreground">{t('Loading…')}</p>
        ) : (
          sections.map(({ title, list }) => (
            <PageSection key={title} title={title}>
              {list.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('No models available')}</p>
              ) : (
                <ul className={rowList}>
                  {list.map((model) => (
                    <li key={model.id} className="flex flex-wrap items-baseline justify-between gap-row py-3">
                      <span className="min-w-0 break-all text-sm text-foreground">{model.name}</span>
                      {model.id !== model.name && (
                        <span className="ml-auto min-w-0 break-all text-xs text-muted-foreground">{model.id}</span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </PageSection>
          ))
        )}
      </div>
    </div>
  )
}
