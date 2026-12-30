import { useTranslation } from 'react-i18next'
import { Loader2, RotateCcw } from 'lucide-react'
import { controlButton } from '@/components/ui/controls'
import { explainError } from '../../lib/providerErrors'
import type { OutlineFallback } from '../../services/api/types'

interface OutlineFallbackNoticeProps {
  fallback: OutlineFallback
  /** Review page: retry outline generation with the model. */
  onRetry?: () => void
  retrying?: boolean
  error?: string
  errorCode?: string
  /** Note page: open stepwise regeneration with the outline steps preselected. */
  onRegenerate?: () => void
}

/** Tells the reader that the model outline failed and the outline was split deterministically instead. */
export function OutlineFallbackNotice({
  fallback,
  onRetry,
  retrying = false,
  error,
  errorCode,
  onRegenerate,
}: OutlineFallbackNoticeProps): JSX.Element {
  const { t } = useTranslation()
  const reason =
    fallback.reason === 'no_usable_chapters'
      ? t('The model returned an outline with no usable chapters')
      : t('The model returned an invalid outline')
  const split =
    fallback.split_by === 'duration'
      ? t('recording duration (15-minute chapters)')
      : t('pages')
  // The retry response can include its own retention sentence even when the code is absent.
  const primaryError = explainError(
    errorCode === 'outline_fallback' || error === 'The model still could not produce a usable outline; the current outline is kept.'
      ? 'The model still could not produce a usable outline.'
      : error,
    t,
  )
  const kept = t('The current outline and your changes are kept.')

  return (
    <section
      aria-label={t('Outline split without the model')}
      className="rounded-md bg-foreground/[0.06] px-row py-2 text-sm"
    >
      <p className="text-foreground">
        {t('{{reason}}, so this outline was split by {{split}}.', { reason, split })}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {onRetry ? (
          <>
            <span className="min-w-0 flex-auto basis-48 text-xs text-muted-foreground">
              {t('Retrying replaces the current outline and your edits.')}
            </span>
            <button
              type="button"
              disabled={retrying}
              onClick={onRetry}
              className={controlButton}
            >
              {retrying ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RotateCcw aria-hidden="true" />
              )}
              {retrying ? t('Generating the outline with the model…') : t('Retry with the model')}
            </button>
          </>
        ) : onRegenerate ? (
          <button type="button" onClick={onRegenerate} className={controlButton}>
            <RotateCcw aria-hidden="true" />
            {t('Regenerate outline')}
          </button>
        ) : null}
      </div>
      {error && (
        <div role="alert" className="mt-2 text-xs text-destructive">
          <p>{primaryError}</p>
          {errorCode !== 'task_closed' && !primaryError.includes(kept) && (
            <p className="mt-1 text-muted-foreground">{kept}</p>
          )}
        </div>
      )}
    </section>
  )
}
