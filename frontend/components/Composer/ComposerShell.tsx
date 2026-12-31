import type { ReactNode } from 'react'
import { controlFieldShell } from '@/components/ui/controls'
import { cn } from '@/lib/utils'

interface ComposerShellProps {
  children: ReactNode
  /** Model picker at the start of the bottom row. */
  model?: ReactNode
  /** Space for a reasoning-effort picker between the model and the sources. */
  effort?: ReactNode
  /** Source picker after the model and effort slots. */
  sources?: ReactNode
  /** Send or stop control at the end of the bottom row. */
  actions?: ReactNode
  className?: string
}

/** Shared composer frame: the input area above one compact bottom row of controls. */
export function ComposerShell({
  children,
  model,
  effort,
  sources,
  actions,
  className,
}: ComposerShellProps): JSX.Element {
  return (
    <div data-composer="" className={cn(controlFieldShell, 'flex-col items-stretch gap-0', className)}>
      <div className="flex min-w-0 items-start gap-1 px-2 pt-2">{children}</div>
      <div data-composer-row="" className="composer-row flex min-w-0 items-center gap-0.5 p-1.5">
        {model != null && (
          <div data-composer-slot="model" className="min-w-0 shrink">
            {model}
          </div>
        )}
        {effort != null && (
          <div data-composer-slot="effort" className="shrink-0">
            {effort}
          </div>
        )}
        {sources != null && (
          <div data-composer-slot="sources" className="shrink-0">
            {sources}
          </div>
        )}
        <span className="min-w-0 flex-1" />
        {actions != null && (
          <div data-composer-slot="actions" className="flex shrink-0 items-center gap-1">
            {actions}
          </div>
        )}
      </div>
    </div>
  )
}
