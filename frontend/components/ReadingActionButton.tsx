import type { ReadingActionDefinition, ReadingActionContext } from '../lib/actions/types'
import { executeReadingAction } from '../lib/actions/registry'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { useTranslation } from 'react-i18next'

export type ReadingActionButtonVariant = 'top' | 'floating' | 'contextual' | 'lightbox'

interface ReadingActionButtonProps {
  action: ReadingActionDefinition
  label?: string
  context: ReadingActionContext
  variant?: ReadingActionButtonVariant
  iconOnly?: boolean
  pressed?: boolean
  onActivate?: () => void
  disabled?: boolean
  onMouseDown?: (event: React.MouseEvent<HTMLButtonElement>) => void
  className?: string
  tooltipHint?: string
  rovingProps?: Record<string, unknown>
  showShortcut?: boolean
}

const variantClass: Record<ReadingActionButtonVariant, string> = {
  top: controlBandButton,
  floating: cn(controlBandButton, 'h-8 w-auto shrink-0 gap-1.5 px-2 text-xs'),
  contextual: cn(controlBandButton, 'h-7 w-auto gap-1 px-1.5 text-[11px]'),
  lightbox: cn(controlBandButton, 'h-8 w-auto gap-1.5 px-2 text-xs'),
}

export function ReadingActionButton({
  action,
  label,
  context,
  variant = 'floating',
  iconOnly = false,
  pressed,
  onActivate,
  disabled = false,
  onMouseDown,
  className,
  tooltipHint,
  rovingProps,
  showShortcut = true,
}: ReadingActionButtonProps): JSX.Element {
  const { t } = useTranslation()
  const Icon = action.icon
  const text = t(label ?? action.label)
  const compact = iconOnly
  return (
    <Tooltip shortcut={showShortcut ? action.shortcut : undefined} hint={tooltipHint}>
      <button
        type="button"
        aria-label={text}
        aria-pressed={pressed}
        disabled={disabled}
        onMouseDown={onMouseDown}
        onClick={() => {
          if (onActivate) onActivate()
          else void Promise.resolve(executeReadingAction(action, context)).catch((error) => {
            console.error('Reading action failed', error)
          })
        }}
        data-reading-action={action.id}
        className={cn(
          variantClass[variant],
          variant === 'top' && !iconOnly && 'w-auto gap-1 px-2 text-xs font-medium',
          variant === 'floating' && iconOnly && 'size-8 shrink-0 px-0',
          variant === 'lightbox' && iconOnly && 'size-8 shrink-0 px-0',
          variant === 'contextual' && iconOnly && 'px-1',
          className,
        )}
        {...rovingProps}
      >
        <Icon aria-hidden="true" />
        {!compact && <span>{text}</span>}
      </button>
    </Tooltip>
  )
}
