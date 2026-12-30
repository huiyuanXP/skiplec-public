import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'

export interface BranchNavigation {
  /** One-based position among the siblings. */
  index: number
  count: number
  disabled?: boolean
  onPrevious: () => void
  onNext: () => void
}

/** Moves between the sibling answers or questions that share one parent, shown as `< 2/3 >`. */
export function BranchNavigator({ index, count, disabled = false, onPrevious, onNext }: BranchNavigation): JSX.Element | null {
  const { t } = useTranslation()
  const positionId = useId()
  if (count <= 1) return null
  return (
    <div className="flex items-center gap-0.5" data-testid="branch-navigator">
      <Tooltip>
        <button
          type="button"
          onClick={onPrevious}
          disabled={disabled || index <= 1}
          className={cn(controlIconButton, 'size-6 disabled:opacity-40')}
          aria-label={t('Previous branch')}
          aria-describedby={positionId}
        >
          <ChevronLeft className="size-3.5" aria-hidden="true" />
        </button>
      </Tooltip>
      <span
        id={positionId}
        className="text-xs tabular-nums text-muted-foreground"
        data-testid="branch-position"
        aria-live="polite"
        aria-atomic="true"
      >
        {index}/{count}
      </span>
      <Tooltip>
        <button
          type="button"
          onClick={onNext}
          disabled={disabled || index >= count}
          className={cn(controlIconButton, 'size-6 disabled:opacity-40')}
          aria-label={t('Next branch')}
          aria-describedby={positionId}
        >
          <ChevronRight className="size-3.5" aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  )
}
