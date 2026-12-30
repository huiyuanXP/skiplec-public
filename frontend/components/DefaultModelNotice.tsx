import { useTranslation } from 'react-i18next'
import { useOptionalModelDefaults } from '../contexts/ModelDefaultsContext'
import { explainFailure } from '../lib/providerErrors'
import { cn } from '../lib/utils'
import { controlChip } from './ui/controls'

export function DefaultModelNotice({ model, className }: { model: string; className?: string }) {
  const { t } = useTranslation()
  const context = useOptionalModelDefaults()
  if (model || context?.defaults !== null || !context.error) return null

  return (
    <p
      role="alert"
      className={cn(
        'mb-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive ring-1 ring-inset ring-destructive/20',
        className,
      )}
    >
      <span className="block">{explainFailure('Could not load your default model.', context.error, t)}</span>
      {t('Choose a model or retry.')}
      <button
        type="button"
        className={cn(controlChip, 'ml-2')}
        disabled={context.loading}
        onClick={() => void context.refreshDefaults()}
      >
        {t('Retry')}
      </button>
    </p>
  )
}
