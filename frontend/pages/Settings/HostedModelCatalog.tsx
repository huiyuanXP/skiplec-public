import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { controlButton, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import type { EndpointConfig } from '../../services/api'

interface HostedModelCatalogProps {
  endpoints: EndpointConfig[]
  isLoading: boolean
  modelsError: string | null
  onRetry: () => void
}

/** Read-only view of the hosted built-in endpoint: hosted regular users pick models
 * from the administrator's list, so endpoint credentials stay administrator-only. */
export function HostedModelCatalog({ endpoints, isLoading, modelsError, onRetry }: HostedModelCatalogProps): JSX.Element {
  const { t } = useTranslation()
  const groups = endpoints.filter((endpoint) => endpoint.model_ids.length > 0)

  return (
    <PageSection
      title={t('Available models')}
      note={t('Maintained by the administrator. Choose one for each purpose below.')}
      aria-busy={isLoading}
    >
      {modelsError && <SectionNotice kind="failed" />}
      {modelsError ? (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          {explainError(modelsError, t)}
          <button type="button" onClick={onRetry} className={controlButton}>
            {t('Retry')}
          </button>
        </div>
      ) : groups.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {isLoading ? t('Loading models…') : t('No models are available yet. Contact the administrator.')}
        </p>
      ) : (
        groups.map((endpoint) => (
          <div key={endpoint.endpoint_id} className="grid gap-tight">
            <h3 className="text-sm font-medium text-muted-foreground">{endpoint.display_name}</h3>
            <ul aria-label={endpoint.display_name} className={rowList}>
              {endpoint.model_ids.map((modelId) => (
                <li key={modelId} className="break-all py-3 text-sm text-foreground">
                  {modelId}
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </PageSection>
  )
}
