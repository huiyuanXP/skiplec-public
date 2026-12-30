import { cloneElement, type ReactElement } from 'react'
import { ensureTooltipLayer } from '@/lib/tooltipLayer'

ensureTooltipLayer()

interface TooltipProps {
  /** One control. Its `aria-label` is its accessible name and the hint's first line. */
  children: ReactElement
  /** Keys that trigger the control, shown in the hint with their platform-neutral text. */
  shortcut?: string
  /** Behaviour the name does not carry, e.g. a disabled reason; also the control's description. */
  hint?: string
}

/** Modifier names `aria-keyshortcuts` accepts, keyed by the text the hint shows. */
const MODIFIER_NAMES: Record<string, string> = { '⌘': 'Meta', Ctrl: 'Control', Alt: 'Alt', Shift: 'Shift' }

/**
 * The key sequence a displayed shortcut stands for: `⌘/Ctrl+K` reaches the control through
 * `Meta+K` or `Control+K`. Text the notation cannot express (`Alt+Shift+L/R/T`) yields `null`,
 * so the control's own `aria-keyshortcuts` stays the source.
 */
function shortcutKeys(shortcut: string): string | null {
  const segments = shortcut.split('/').map((segment) => segment.split('+').map((token) => token.trim()))
  const finalKeys = segments[segments.length - 1] ?? []
  const key = finalKeys[finalKeys.length - 1]
  if (!key) return null
  const sequences: string[] = []
  for (const [index, tokens] of segments.entries()) {
    const modifiers = index === segments.length - 1 ? tokens.slice(0, -1) : tokens
    if (modifiers.length === 0) {
      sequences.push(key)
      continue
    }
    const names = modifiers.map((token) => MODIFIER_NAMES[token])
    if (names.some((name) => !name)) return null
    sequences.push([...names, key].join('+'))
  }
  return sequences.join(' ')
}

/**
 * Shows the control's accessible name on pointer hover and keyboard focus, and gives screen
 * readers the hint as the control's description. Wrap controls so the name stays one string.
 */
export function Tooltip({ children, shortcut, hint }: TooltipProps): ReactElement {
  const control = children as ReactElement<Record<string, unknown>>
  const keys = shortcut ? shortcutKeys(shortcut) : null
  return cloneElement(control, {
    'data-tooltip': '',
    ...(shortcut ? { 'data-tooltip-shortcut': shortcut } : {}),
    ...(hint ? { 'data-tooltip-hint': hint, 'aria-description': hint } : {}),
    ...(keys && !control.props['aria-keyshortcuts'] ? { 'aria-keyshortcuts': keys } : {}),
  })
}
