import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Tooltip } from '@/components/ui/Tooltip'
import { HIGHLIGHT_COLORS, type HighlightColor } from '@/lib/highlightColors'
import { cn } from '@/lib/utils'

interface HighlightColorSwatchesProps {
  onPick: (color: HighlightColor) => void
  selected?: HighlightColor
  disabled?: boolean
  busy?: boolean
  autoFocus?: boolean
  preserveSelection?: boolean
  onEscape?: () => void
  ariaLabel: string
  className?: string
}

/** Five shared highlight swatches with arrow-key roving focus and Escape handling. */
export function HighlightColorSwatches({
  onPick,
  selected,
  disabled = false,
  busy = false,
  autoFocus = false,
  preserveSelection = false,
  onEscape,
  ariaLabel,
  className,
}: HighlightColorSwatchesProps): JSX.Element {
  const { t } = useTranslation()
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([])

  useEffect(() => {
    if (!autoFocus) return
    const selectedIndex = HIGHLIGHT_COLORS.findIndex(({ color }) => color === selected)
    buttonsRef.current[Math.max(0, selectedIndex)]?.focus()
  }, [autoFocus, selected])

  const moveFocus = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onEscape?.()
      return
    }
    if (!['ArrowRight', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    const buttons = buttonsRef.current.filter((button): button is HTMLButtonElement => !!button && !button.disabled)
    if (!buttons.length) return
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : (Math.max(current, 0) +
              (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) +
              buttons.length) %
            buttons.length
    buttons[next]?.focus()
  }

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      aria-busy={busy || undefined}
      className={cn('flex items-center gap-2', className)}
      onKeyDown={moveFocus}
    >
      {HIGHLIGHT_COLORS.map(({ color, label }, index) => (
        <Tooltip key={color}>
          <button
            ref={(button) => {
              buttonsRef.current[index] = button
            }}
            type="button"
            aria-label={t(label)}
            aria-pressed={selected === undefined ? undefined : selected === color}
            disabled={disabled}
            aria-disabled={disabled || busy || undefined}
            onMouseDown={preserveSelection ? (event) => event.preventDefault() : undefined}
            onClick={() => {
              if (!busy) onPick(color)
            }}
            className={cn(
              `highlight-swatch highlight-${color}`,
              'cursor-pointer transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
              selected === color && 'ring-2 ring-foreground/40 ring-offset-2 ring-offset-popover',
            )}
          />
        </Tooltip>
      ))}
    </div>
  )
}
