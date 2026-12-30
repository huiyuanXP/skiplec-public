import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'

/**
 * One tooltip element for the whole page. Any element marked with `data-tooltip`
 * shows its `aria-label` on pointer hover and on keyboard focus, so the
 * accessible name and the visible hint are the same string.
 *
 * `components/ui/Tooltip` adds the marker for React elements; components that
 * build DOM by hand (Tiptap decorations) set `data-tooltip` on their own nodes.
 */

const HOVER_DELAY_MS = 350
const INSTALLED_FLAG = '__skiplecTooltipLayerInstalled'
const LAYER_GAP_PX = 6
const LAYER_CLASS =
  'pointer-events-none fixed left-0 top-0 z-[100] flex max-w-[20rem] flex-col gap-0.5 rounded-md bg-popover px-2 py-1 text-xs leading-snug text-popover-foreground shadow-lg ring-1 ring-border'
// The system's own font draws key symbols such as ⌘; Inter keeps them in a separate 105 KB file.
const SHORTCUT_CLASS =
  '[font-family:system-ui,sans-serif] rounded border border-border px-1 text-[10px] text-muted-foreground'
const HINT_CLASS = 'block text-[10px] text-muted-foreground'

let layer: HTMLDivElement | null = null
let anchor: HTMLElement | null = null
let stopPositioning: (() => void) | null = null
let connectionCheck: number | null = null
let hoverTimer: number | null = null
let lastPointerType = 'mouse'
/** Pointer types that show hints; a touch finger covers the control, so it stays silent. */
function showsHint(): boolean {
  return lastPointerType !== 'touch'
}

/** A press is focusing the control; do not pop a hint the user just dismissed by clicking. */
let pointerFocus = false
/** Focus shows a hint when the last input was the keyboard, as `:focus-visible` does. */
let keyboardInput = true

/** jsdom answers selector queries with no matcher for `:focus-visible`; browsers answer true. */
const focusVisibleSupported = (() => {
  const css = (globalThis as { CSS?: { supports?: (value: string) => boolean } }).CSS
  try {
    return css?.supports?.('selector(:focus-visible)') === true
  } catch {
    return false
  }
})()

/** A hint follows focus only when the focus is keyboard focus. */
function focusShowsHint(target: HTMLElement): boolean {
  if (!keyboardInput) return false
  if (!focusVisibleSupported) return true
  try {
    return target.matches(':focus-visible')
  } catch {
    return true
  }
}
/** A control whose hint the user just dismissed with Escape, until the pointer leaves it. */
let dismissed: HTMLElement | null = null

function markerFor(node: EventTarget | null): HTMLElement | null {
  return node instanceof Element ? node.closest<HTMLElement>('[data-tooltip]') : null
}

function ensureLayer(): HTMLDivElement {
  if (layer) return layer
  // Keep the element of an earlier module instance, so a hot reload leaves one layer.
  const existing = document.querySelector<HTMLDivElement>('[data-tooltip-layer]')
  if (existing) {
    layer = existing
    return existing
  }
  const element = document.createElement('div')
  element.setAttribute('role', 'tooltip')
  element.setAttribute('data-tooltip-layer', '')
  element.className = LAYER_CLASS
  element.style.display = 'none'
  document.body.append(element)
  layer = element
  return element
}

function drawLayer(label: string, shortcut: string | null, hint: string | null): HTMLDivElement {
  const element = ensureLayer()
  element.replaceChildren()
  const line = document.createElement('span')
  line.className = 'flex items-center gap-1.5'
  const text = document.createElement('span')
  text.setAttribute('data-tooltip-name', '')
  text.textContent = label
  line.append(text)
  if (shortcut) {
    const keys = document.createElement('kbd')
    keys.className = SHORTCUT_CLASS
    keys.textContent = shortcut
    line.append(keys)
  }
  element.append(line)
  if (hint) {
    const note = document.createElement('span')
    note.className = HINT_CLASS
    note.textContent = hint
    element.append(note)
  }
  return element
}

function clearHoverTimer(): void {
  if (hoverTimer !== null) window.clearTimeout(hoverTimer)
  hoverTimer = null
}

export function hideTooltip(): void {
  clearHoverTimer()
  if (connectionCheck !== null) window.clearInterval(connectionCheck)
  connectionCheck = null
  stopPositioning?.()
  stopPositioning = null
  anchor = null
  dismissed = null
  if (layer) {
    layer.style.display = 'none'
    layer.replaceChildren()
  }
}

function positionLayer(target: HTMLElement, element: HTMLDivElement): void {
  if (!target.isConnected) {
    hideTooltip()
    return
  }
  void computePosition(target, element, {
    placement: 'top',
    strategy: 'fixed',
    middleware: [offset(LAYER_GAP_PX), flip({ padding: 8 }), shift({ padding: 8 })],
  }).then(({ x, y }) => {
    if (layer !== element || anchor !== target) return
    element.style.left = `${Math.round(x)}px`
    element.style.top = `${Math.round(y)}px`
  })
}

/** The accessible name: `aria-label` when set, else the control's own text. */
function controlName(target: HTMLElement): string {
  const label = target.getAttribute('aria-label')?.trim()
  if (label) return label
  return (target.textContent ?? '').replace(/\s+/g, ' ').trim()
}

function showTooltip(target: HTMLElement): void {
  const label = controlName(target)
  if (!label) return
  const element = drawLayer(
    label,
    target.getAttribute('data-tooltip-shortcut')?.trim() || null,
    target.getAttribute('data-tooltip-hint')?.trim() || null,
  )
  element.style.display = 'flex'
  anchor = target
  stopPositioning?.()
  stopPositioning = autoUpdate(target, element, () => positionLayer(target, element), {
    elementResize: typeof ResizeObserver !== 'undefined',
  })
  // A control that unmounts while focused or hovered gets no blur, so the hint would stay.
  if (connectionCheck !== null) window.clearInterval(connectionCheck)
  connectionCheck = window.setInterval(() => {
    if (!target.isConnected) hideTooltip()
  }, 500)
}

function scheduleTooltip(target: HTMLElement): void {
  clearHoverTimer()
  hoverTimer = window.setTimeout(() => {
    hoverTimer = null
    if (showsHint()) showTooltip(target)
  }, HOVER_DELAY_MS)
}

/** Disabled form controls take no pointer events, so fall back to hit-testing the coordinates. */
function controlAt(event: PointerEvent): HTMLElement | null {
  return markerFor(event.target) ?? controlUnderPointer(event)
}

function controlUnderPointer(event: PointerEvent): HTMLElement | null {
  if (typeof document.elementFromPoint !== 'function') return null
  return markerFor(document.elementFromPoint(event.clientX, event.clientY))
}

function handlePointerOver(event: PointerEvent): void {
  lastPointerType = event.pointerType || 'mouse'
  const target = controlAt(event)
  if (!target || target === anchor || target === dismissed) return
  dismissed = null
  hideTooltip()
  if (!showsHint()) return
  scheduleTooltip(target)
}

function handlePointerOut(event: PointerEvent): void {
  const left = markerFor(event.target)
  // Hit testing only matters while a hint is open or a dismissal waits for the pointer to leave.
  const over = anchor || dismissed ? controlUnderPointer(event) : null
  // Moving between the control's own children keeps it dismissed; leaving it clears the dismissal.
  if (dismissed && over !== dismissed) dismissed = null
  if (!left) {
    if (!anchor) return
  } else {
    const next = event.relatedTarget as Node | null
    if (next && left.contains(next)) return
  }
  if (!anchor) {
    // The pending hover delay belongs to the control being left.
    clearHoverTimer()
    return
  }
  if (over === anchor) return
  hideTooltip()
  if (over && showsHint()) scheduleTooltip(over)
}

function handlePointerDown(event: PointerEvent): void {
  lastPointerType = event.pointerType || 'mouse'
  pointerFocus = true
  keyboardInput = false
  hideTooltip()
}

function handlePointerUp(): void {
  pointerFocus = false
}

function handleFocusIn(event: FocusEvent): void {
  const target = markerFor(event.target)
  if (!target || target === anchor || pointerFocus || !showsHint() || !focusShowsHint(target)) return
  clearHoverTimer()
  showTooltip(target)
}

function handleFocusOut(event: FocusEvent): void {
  if (!anchor) return
  const next = event.relatedTarget as Node | null
  if (next && anchor.contains(next)) return
  hideTooltip()
}

function handleKeyDown(event: KeyboardEvent): void {
  pointerFocus = false
  keyboardInput = true
  // A key follows a touch tap on hybrid devices; the next focus shows its hint.
  lastPointerType = 'mouse'
  if (event.key !== 'Escape') return
  // Escape also cancels a hover delay that has not fired yet.
  clearHoverTimer()
  if (!anchor) return
  const target = anchor
  hideTooltip()
  dismissed = target
}

/** Clear the singleton's interaction state; the layer element and its listeners stay installed. */
export function resetTooltipLayer(): void {
  hideTooltip()
  lastPointerType = 'mouse'
  pointerFocus = false
  keyboardInput = true
  dismissed = null
}

/** Listen once per document; calling it again is a no-op, including after a hot reload. */
export function ensureTooltipLayer(): void {
  if (typeof document === 'undefined') return
  // The window flag survives a hot reload, which re-runs this module and would add a second listener set.
  const scope = window as unknown as Record<string, boolean>
  if (scope[INSTALLED_FLAG]) return
  scope[INSTALLED_FLAG] = true
  ensureLayer()
  document.addEventListener('pointerover', handlePointerOver)
  document.addEventListener('pointerout', handlePointerOut)
  document.addEventListener('pointerdown', handlePointerDown, true)
  document.addEventListener('pointerup', handlePointerUp, true)
  document.addEventListener('pointercancel', handlePointerUp, true)
  document.addEventListener('focusin', handleFocusIn)
  document.addEventListener('focusout', handleFocusOut)
  document.addEventListener('keydown', handleKeyDown, true)
}
