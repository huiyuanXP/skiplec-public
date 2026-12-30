import { RefreshCw } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'

interface RetranslateButtonProps {
  label: string
  hint?: string
  busy: boolean
  failed: boolean
  available: boolean
  onClick: () => void
}

/** A translated paper block's retranslate control. */
export function RetranslateButton({
  label,
  hint,
  busy,
  failed,
  available,
  onClick,
}: RetranslateButtonProps): JSX.Element {
  return (
    <Tooltip hint={hint}>
      {/* `aria-disabled` keeps keyboard focus on the control while the request runs. */}
      <button
        type="button"
        className={cn(
          'retranslate-control inline-flex size-5 select-none items-center justify-center rounded transition hover:bg-foreground/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
          failed ? 'text-destructive' : 'text-muted-foreground hover:text-foreground',
          // Dimmed by color: the stylesheet raises the control's opacity on hover and touch.
          !available && 'text-muted-foreground/40 hover:text-muted-foreground/40',
        )}
        data-failed={failed || undefined}
        data-busy={busy || undefined}
        aria-label={label}
        aria-disabled={busy || !available || undefined}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (!busy && available) onClick()
        }}
      >
        <RefreshCw className="size-3" aria-hidden="true" />
      </button>
    </Tooltip>
  )
}
