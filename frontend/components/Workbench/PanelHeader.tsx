import { forwardRef, type HTMLAttributes } from 'react'
import { cn } from '@/lib/utils'
import { panelBand } from '@/components/ui/controls'

/** First row of a panel; pointer presses on it start moving the panel. */
export const PanelHeader = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function PanelHeader({ className, ...props }, ref) {
    return <div {...props} ref={ref} data-panel-handle="" className={cn(panelBand, className)} />
  },
)
