import { useTranslation } from 'react-i18next'
import { useOptionalModelCatalog } from '../../contexts/ModelCatalogContext'
import { findModel, findSource } from '../../lib/modelCatalog'
import type { VibeRunContext } from './vibeAgents'

interface RetrySourceHintProps {
  /** The saved choice the retry runs with. */
  context: VibeRunContext | null
  /** The choice currently selected in the panel. */
  current: VibeRunContext | null
}

/** Names the source and model a retry uses when they differ from the current selection. */
export function RetrySourceHint({ context, current }: RetrySourceHintProps): JSX.Element | null {
  const { t } = useTranslation()
  const catalog = useOptionalModelCatalog()
  if (!context) return null
  const provider = context.provider ?? ''
  if (context.model === current?.model && provider === (current?.provider ?? '')) return null
  const sources = catalog?.sources ?? []
  const model = findModel(sources, provider, context.model)?.label ?? context.model
  const source = findSource(sources, provider)?.label ?? provider
  return (
    <p className="text-xs text-muted-foreground">
      {t('Retry uses {{model}} from {{source}}.', { model, source })}
    </p>
  )
}
