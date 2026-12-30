import { CheckCircle2, Circle, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { controlButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'

const PARSE_STEPS = [
  { key: 'uploading', label: 'Uploading PDF' },
  { key: 'parsing', label: 'Parsing with MinerU' },
  { key: 'saving', label: 'Saving results' },
] as const

export interface PaperParseProgressProps {
  currentStep?: string | null
  progress?: number
}

/** The worker's `uploading`, `parsing` and `saving` steps, shared by the dialog and reader. */
export function PaperParseProgress({ currentStep, progress }: PaperParseProgressProps): JSX.Element {
  const { t } = useTranslation()
  const matchedIndex = PARSE_STEPS.findIndex((step) => step.key === currentStep)
  const currentIndex = currentStep === 'completed' ? PARSE_STEPS.length : Math.max(0, matchedIndex)
  const percent = Math.max(0, Math.min(100, Math.round(progress ?? 0)))

  return (
    <div className="space-y-2" role="status" aria-live="polite">
      {PARSE_STEPS.map((step, index) => {
        const done = index < currentIndex
        const active = index === currentIndex
        return (
          <div key={step.key} className="flex items-center gap-2 text-sm">
            {done ? (
              <CheckCircle2 className="size-4 shrink-0 text-emerald-600" aria-hidden="true" />
            ) : active ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-foreground" aria-hidden="true" />
            ) : (
              <Circle className="size-4 shrink-0 text-muted-foreground/50" aria-hidden="true" />
            )}
            <span className={cn(done || active ? 'text-foreground' : 'text-muted-foreground')}>{t(step.label)}</span>
          </div>
        )
      })}
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10" aria-hidden="true">
        <div
          className="h-full rounded-full bg-foreground/60 transition-[width]"
          style={{ width: `${percent}%` }}
        />
      </div>
    </div>
  )
}

export interface PaperParseFailureProps {
  error?: string | null
  retryError?: string | null
  isRetrying?: boolean
  onRetry: () => void
}

/** The stored parse failure reason with a retry action for the same paper. */
export function PaperParseFailure({
  error,
  retryError,
  isRetrying = false,
  onRetry,
}: PaperParseFailureProps): JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-col items-start gap-3 text-sm">
      <div>
        <p className="font-medium text-destructive">{t('Parsing failed')}</p>
        <p className="mt-1 text-muted-foreground">{explainError(error, t) || t('Paper parsing failed.')}</p>
        {retryError && <p className="mt-1 text-destructive">{explainError(retryError, t)}</p>}
      </div>
      <button type="button" onClick={onRetry} disabled={isRetrying} className={cn(controlButton, 'h-8 text-xs')}>
        {isRetrying && <Loader2 className="size-3.5 animate-spin" />}
        {t('Retry')}
      </button>
    </div>
  )
}
