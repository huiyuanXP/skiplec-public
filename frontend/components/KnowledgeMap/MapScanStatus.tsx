import { useTranslation } from 'react-i18next'
import type { NoteSuggestionsState } from '@/hooks/useNoteSuggestions'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { ModelSetupLink } from '../ModelSetupLink'
import { controlButton } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'

export function MapScanStatus({ scan, enabled }: { scan: NoteSuggestionsState; enabled: boolean }) {
  const { t } = useTranslation()
  const { status, failure, enable, retry } = scan
  const button = cn(controlButton, 'h-7 px-2 text-xs')
  let content
  if (status === 'running') {
    content = t('Finding the knowledge points of this note...')
  } else if (failure) {
    content = (
      <>
        <span className="min-w-0 break-words text-foreground">
          {t('Knowledge points could not be generated: {{reason}}', { reason: explainError(failure, t) })}
          <ModelSetupLink className="ml-1" />
        </span>
        <Tooltip>
          <button type="button" className={button} onClick={retry}>
            {t('Retry')}
          </button>
        </Tooltip>
      </>
    )
  } else if (status === 'off' || (status === 'unknown' && !enabled)) {
    content = (
      <>
        <span>{t('Knowledge points are not generated automatically for this note.')}</span>
        <Tooltip hint={t('Uses the model for knowledge suggestions in Settings → Models.')}>
          <button type="button" className={button} onClick={enable}>
            {t('Generate knowledge points')}
          </button>
        </Tooltip>
      </>
    )
  } else {
    return null
  }

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1 text-xs text-muted-foreground"
    >
      {content}
    </div>
  )
}
