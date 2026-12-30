import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ReadingActionButton } from '@/components/ReadingActionButton'
import { useToolbarRoving } from '@/hooks/useToolbarRoving'
import { contextualActionsFor } from '@/lib/actions/registry'
import type {
  ActionTarget,
  ContextualTarget,
  ReadingActionCommands,
  ReadingActionContext,
  ReadingActionId,
  ReadingPanel,
} from '@/lib/actions/types'
import type { ToolbarPreferences } from '@/lib/toolbarPreferences'
import { cn } from '@/lib/utils'

interface ReadingContextualGroupProps {
  kind: ContextualTarget
  panel?: ReadingPanel
  capabilities: ReadonlySet<ReadingActionId>
  commands: ReadingActionCommands
  preferences?: Pick<ToolbarPreferences, 'hidden'>
  target?: ActionTarget
  targetBlockId?: string | null
  className?: string
}


export function ReadingContextualGroup({
  kind,
  panel = 'paper',
  capabilities,
  commands,
  preferences,
  target = kind,
  targetBlockId = null,
  className,
}: ReadingContextualGroupProps): JSX.Element {
  const { t } = useTranslation()
  const baseContext: Omit<ReadingActionContext, 'surface' | 'target' | 'contextualKind'> = {
    panel,
    capabilities,
    commands,
    targetBlockId,
  }
  const actions = contextualActionsFor(kind, baseContext, preferences?.hidden ?? [])
  const roving = useToolbarRoving(actions.length)
  const rootRef = useRef<HTMLDivElement>(null)
  const fullMeasureRef = useRef<HTMLDivElement>(null)
  const iconMeasureRef = useRef<HTMLDivElement>(null)
  const [availableWidth, setAvailableWidth] = useState(0)
  const [iconOnly, setIconOnly] = useState(false)
  const actionKey = actions.map((action) => action.id).join(',')
  const context: ReadingActionContext = {
    ...baseContext,
    surface: 'contextual',
    target,
    contextualKind: kind,
  }

  useLayoutEffect(() => {
    const element = rootRef.current
    if (!element) return undefined
    const read = () => {
      const width = element.getBoundingClientRect().width || element.clientWidth || 0
      setAvailableWidth((current) => (Math.abs(current - width) < 0.5 ? current : width))
    }
    read()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read)
      return () => window.removeEventListener('resize', read)
    }
    const observer = new ResizeObserver(() => read())
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (availableWidth <= 0) {
      setIconOnly(false)
      return
    }
    const fullWidth = fullMeasureRef.current?.getBoundingClientRect().width || 0
    setIconOnly(fullWidth > 0 && fullWidth > availableWidth)
  }, [actionKey, availableWidth])

  const measureClass =
    'pointer-events-none invisible absolute left-0 top-0 -z-10 flex h-0 w-max items-center gap-0.5 overflow-hidden'

  return (
    <div ref={rootRef} data-testid="paper-contextual-root" className={cn('flex w-full min-w-0 max-w-[45%] shrink-0 justify-end', className)}>
      <div
        role="toolbar"
        aria-label={t(kind === 'figure' ? 'Figure tools' : 'Table tools')}
        data-testid="paper-contextual-group"
        data-contextual-kind={kind}
        onKeyDown={roving.onKeyDown}
        className="relative flex w-max max-w-full items-center gap-0.5 rounded-lg bg-primary/[0.08] p-0.5 ring-1 ring-inset ring-primary/20"
      >
        <span className="px-1 text-[10px] font-semibold uppercase tracking-wide text-primary">
          {t(kind === 'figure' ? 'Figure' : 'Table')}
        </span>
        {actions.map((action, index) => (
          <ReadingActionButton
            key={action.id}
            action={action}
            context={context}
            variant="contextual"
            iconOnly={iconOnly}
            rovingProps={roving.itemProps(index)}
          />
        ))}
        <div ref={fullMeasureRef} data-measure="contextual-full" aria-hidden="true" className={measureClass}>
          {actions.map((action) => (
            <ReadingActionButton
              key={action.id}
              action={action}
              context={context}
              variant="contextual"
              onActivate={() => undefined}
              rovingProps={{ tabIndex: -1 }}
            />
          ))}
        </div>
        <div ref={iconMeasureRef} data-measure="contextual-icons" aria-hidden="true" className={measureClass}>
          {actions.map((action) => (
            <ReadingActionButton
              key={action.id}
              action={action}
              context={context}
              variant="contextual"
              iconOnly
              onActivate={() => undefined}
              rovingProps={{ tabIndex: -1 }}
            />
          ))}
        </div>
      </div>
    </div>
  )
}
