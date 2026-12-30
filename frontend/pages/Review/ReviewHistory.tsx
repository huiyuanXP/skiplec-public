import { useTranslation } from 'react-i18next'
import { controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { explainError } from '@/lib/providerErrors'
import type { ReviewStats } from '../../services/api'
import { ReviewHeatmap } from './ReviewHeatmap'

interface ReviewHistoryProps {
  stats: ReviewStats | null
  error: string | null
  onRetry: () => void
}

export function ReviewHistory({ stats, error, onRetry }: ReviewHistoryProps) {
  const { t } = useTranslation()
  const history = stats && stats.total_reviews > 0 ? stats : null
  if (!history && !error) return null

  return (
    <section aria-label={t('Review history')} className="mt-block flex flex-col gap-block border-t border-border pt-block">
      <h2 className="font-medium">{t('Review history')}</h2>
      {error && (
        <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
          <span className="[overflow-wrap:anywhere]">{explainError(error, t)}</span>
          <Tooltip>
            <button type="button" className={controlButton} onClick={onRetry}>{t('Retry')}</button>
          </Tooltip>
        </div>
      )}
      {history && (
        <>
          <dl className="grid grid-cols-3 gap-row">
            {[
              [t('Current streak'), t('{{count}} days', { count: history.current_streak })],
              [t('Longest streak'), t('{{count}} days', { count: history.longest_streak })],
              [t('Reviews in the last year'), history.total_reviews],
            ].map(([label, value]) => (
              <div key={label} className="flex flex-col-reverse justify-end gap-tight">
                <dt className="text-xs text-muted-foreground">{label}</dt>
                <dd className="text-xl font-medium tabular-nums sm:text-2xl">{value}</dd>
              </div>
            ))}
          </dl>
          <ReviewHeatmap stats={history} />
        </>
      )}
    </section>
  )
}
