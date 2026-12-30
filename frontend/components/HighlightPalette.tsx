import { useTranslation } from 'react-i18next'
import { useToolbarRoving } from '@/hooks/useToolbarRoving'
import { Eraser } from 'lucide-react'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { HIGHLIGHT_COLORS, type HighlightColor } from '@/lib/highlightColors'
import { READING_ACTIONS } from '@/lib/actions/registry'
import { cn } from '@/lib/utils'

export type HighlightToolChoice = HighlightColor | 'eraser'

interface HighlightPaletteProps {
  selected?: HighlightToolChoice
  onPickColor: (color: HighlightColor) => void
  onErase: () => void
  /** Floating toolbar shows the leading Highlight action button inside the palette group. */
  showTrigger?: boolean
  onTrigger?: () => void
  iconOnly?: boolean
  preserveSelection?: boolean
  className?: string
  /** Top palette is triggered by the Highlight tool itself, so its trigger is not a separate action. */
  triggerLabel?: string
  /** Measurement clones stay out of the Tab order. */
  inert?: boolean
  /** Parent roving sequence props; omit to manage focus inside the palette. */
  itemProps?: (index: number) => Record<string, unknown>
  showEraser?: boolean
  showShortcut?: boolean
}

/** Shared five-color highlight palette and eraser, used by the top and floating toolbars. */
export function HighlightPalette({
  selected,
  onPickColor,
  onErase,
  showTrigger = false,
  onTrigger,
  iconOnly = false,
  preserveSelection = false,
  className,
  triggerLabel,
  inert = false,
  itemProps,
  showEraser = true,
  showShortcut = true,
}: HighlightPaletteProps): JSX.Element {
  const { t } = useTranslation()
  const HighlightIcon = READING_ACTIONS.highlight.icon
  const preserveMouseDown = preserveSelection ? (event: React.MouseEvent<HTMLButtonElement>) => event.preventDefault() : undefined
  const selectedColor = selected === 'eraser' ? null : (selected ?? null)
  const internalRoving = useToolbarRoving((showTrigger ? 1 : 0) + HIGHLIGHT_COLORS.length + (showEraser ? 1 : 0))
  const focusProps = (index: number) => {
    if (inert) return { tabIndex: -1 }
    return itemProps ? itemProps(index) : internalRoving.itemProps(index)
  }
  let itemIndex = 0
  const triggerFocusProps = showTrigger ? focusProps(itemIndex++) : undefined
  const colorFocusProps = HIGHLIGHT_COLORS.map(() => focusProps(itemIndex++))
  const eraserFocusProps = showEraser ? focusProps(itemIndex++) : undefined
  return (
    <div
      role="group"
      aria-label={t('Highlight colors')}
      className={cn(
        'flex shrink-0 items-center gap-1 rounded-lg bg-foreground/[0.06] p-1',
        className,
      )}
      onMouseDown={preserveSelection ? (event) => event.preventDefault() : undefined}
      onKeyDown={inert || itemProps ? undefined : internalRoving.onKeyDown}
    >
      {showTrigger && (
        <Tooltip shortcut={showShortcut ? READING_ACTIONS.highlight.shortcut : undefined}>
          <button
            type="button"
            aria-label={t(triggerLabel ?? 'Highlight')}
            onMouseDown={preserveMouseDown}
            onClick={onTrigger}
            className={cn(
              controlBandButton,
              iconOnly ? 'size-7 shrink-0' : 'h-7 w-auto shrink-0 gap-1 px-1.5 text-xs',
            )}
            {...triggerFocusProps}
          >
            <HighlightIcon aria-hidden="true" />
            {!iconOnly && <span>{t(triggerLabel ?? 'Highlight')}</span>}
          </button>
        </Tooltip>
      )}
      {HIGHLIGHT_COLORS.map(({ color, label }, index) => (
        <Tooltip key={color}>
          <button
            type="button"
            aria-label={t(label)}
            aria-pressed={selectedColor === color}
            onMouseDown={preserveMouseDown}
            onClick={() => onPickColor(color)}
            style={{ width: '1rem', height: '1rem' }}
            className={cn(
              `highlight-swatch highlight-${color}`,
              'cursor-pointer transition-transform hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40',
              selectedColor === color && 'ring-2 ring-foreground/50 ring-offset-1 ring-offset-popover',
            )}
            {...colorFocusProps[index]}
          />
        </Tooltip>
      ))}
      {showEraser && (
        <Tooltip>
          <button
            type="button"
            aria-label={t('Eraser')}
            aria-pressed={selected === 'eraser'}
            data-testid="highlight-eraser"
            onMouseDown={preserveMouseDown}
            onClick={onErase}
            className={cn(controlBandButton, 'size-7 shrink-0 aria-pressed:ring-2 aria-pressed:ring-foreground/40')}
            {...eraserFocusProps}
          >
            <Eraser aria-hidden="true" />
          </button>
        </Tooltip>
      )}
    </div>
  )
}
