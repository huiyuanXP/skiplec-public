import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureTooltipLayer, resetTooltipLayer } from './tooltipLayer'

/** jsdom ships no PointerEvent, so build one with the fields the layer reads. */
function pointerEvent(type: string, pointerType: string): Event {
  if (typeof PointerEvent !== 'undefined') return new PointerEvent(type, { bubbles: true, pointerType })
  return Object.assign(new Event(type, { bubbles: true }), { pointerType })
}

function control(label: string, attributes: Record<string, string> = {}): HTMLButtonElement {
  const button = document.createElement('button')
  button.setAttribute('aria-label', label)
  button.setAttribute('data-tooltip', '')
  for (const [name, value] of Object.entries(attributes)) button.setAttribute(name, value)
  document.body.append(button)
  return button
}

function layer(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-tooltip-layer]')
  if (!element) throw new Error('tooltip layer missing')
  return element
}

function hover(target: Element, pointerType = 'mouse') {
  target.dispatchEvent(pointerEvent('pointerover', pointerType))
}

function leave(target: Element) {
  target.dispatchEvent(pointerEvent('pointerout', 'mouse'))
}

beforeEach(() => {
  vi.useFakeTimers()
  ensureTooltipLayer()
})

afterEach(() => {
  resetTooltipLayer()
  vi.useRealTimers()
  for (const button of document.body.querySelectorAll('button')) button.remove()
})

describe('tooltip layer', () => {
  it('shows the accessible name after a short hover delay', () => {
    const button = control('Close panel')
    hover(button)
    expect(layer().style.display).toBe('none')

    vi.advanceTimersByTime(400)
    expect(layer().textContent).toBe('Close panel')
    expect(layer().querySelector('[data-tooltip-name]')?.textContent).toBe('Close panel')
    expect(layer().style.display).toBe('flex')
    expect(layer().getAttribute('role')).toBe('tooltip')
    expect(layer().className).toContain('pointer-events-none')
  })

  it('shows the shortcut next to the name', () => {
    const button = control('Search notes', { 'data-tooltip-shortcut': 'Ctrl+K' })
    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().textContent).toBe('Search notesCtrl+K')
  })

  it('hides when the pointer leaves', () => {
    const button = control('Close panel')
    hover(button)
    vi.advanceTimersByTime(400)
    leave(button)
    expect(layer().style.display).toBe('none')
  })

  it('stays hidden when the pointer leaves before the delay', () => {
    const button = control('Close panel')
    hover(button)
    leave(button)
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('none')
  })

  it('shows on keyboard focus without waiting', () => {
    const button = control('Close panel')
    button.focus()
    expect(layer().textContent).toBe('Close panel')
    expect(layer().style.display).toBe('flex')
  })

  it('keeps a hint closed when a menu returns focus to its trigger after a mouse click', () => {
    const trigger = control('Sort notes')
    const item = control('Manual order')
    trigger.dispatchEvent(pointerEvent('pointerdown', 'mouse'))
    trigger.dispatchEvent(pointerEvent('pointerup', 'mouse'))
    trigger.focus()
    expect(layer().style.display).toBe('none')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    item.focus()
    expect(layer().textContent).toBe('Manual order')
    expect(layer().style.display).toBe('flex')
  })

  it('closes on Escape', () => {
    const button = control('Close panel')
    button.focus()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(layer().style.display).toBe('none')
  })

  it('keeps a touch tap quiet and shows the hint again when Tab follows', () => {
    const tapped = control('Close panel')
    tapped.dispatchEvent(pointerEvent('pointerdown', 'touch'))
    tapped.dispatchEvent(pointerEvent('pointerup', 'touch'))
    hover(tapped, 'touch')
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('none')

    tapped.focus()
    expect(layer().style.display).toBe('none')

    const next = control('Open panel')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    next.focus()
    expect(layer().textContent).toBe('Open panel')
    expect(layer().style.display).toBe('flex')
  })

  it('shows and hides the hint of a disabled control, which receives no pointer events itself', () => {
    const wrapper = document.createElement('div')
    const button = control('Zoom in', { disabled: '' })
    wrapper.append(button)
    document.body.append(wrapper)
    // jsdom has no hit testing; the browser returns the disabled button for these coordinates.
    let hit: Element | null = button
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => hit })

    hover(wrapper)
    vi.advanceTimersByTime(400)
    expect(layer().textContent).toBe('Zoom in')
    expect(layer().style.display).toBe('flex')

    hit = null
    leave(wrapper)
    expect(layer().style.display).toBe('none')
    Reflect.deleteProperty(document, 'elementFromPoint')
  })

  it('cancels a hover delay when Escape arrives before it fires', () => {
    const button = control('Close panel')
    hover(button)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('none')
  })

  it('keeps a dismissed hint closed while the pointer moves inside the control', () => {
    const button = control('Close panel')
    const icon = document.createElement('span')
    button.append(icon)
    hover(button)
    vi.advanceTimersByTime(400)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => button })

    // The pointer crosses from the icon to the button padding, then back inside.
    icon.dispatchEvent(pointerEvent('pointerout', 'mouse'))
    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('none')
    Reflect.deleteProperty(document, 'elementFromPoint')
  })

  it('keeps a dismissed hint closed until the pointer leaves the control', () => {
    const button = control('Close panel')
    hover(button)
    vi.advanceTimersByTime(400)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(layer().style.display).toBe('none')

    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('none')

    leave(button)
    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('flex')
  })

  it('skips hit testing on pointerout while no hint is open and none is dismissed', () => {
    const button = control('Close panel')
    const hit = vi.fn(() => null)
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit })
    button.dispatchEvent(pointerEvent('pointerout', 'mouse'))
    expect(hit).not.toHaveBeenCalled()
    Reflect.deleteProperty(document, 'elementFromPoint')
  })

  it('clears an Escape dismissal when the hint closes for another reason', () => {
    const button = control('Close panel')
    hover(button)
    vi.advanceTimersByTime(400)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(layer().style.display).toBe('none')

    button.dispatchEvent(pointerEvent('pointerdown', 'mouse'))
    button.dispatchEvent(pointerEvent('pointerup', 'mouse'))
    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().textContent).toBe('Close panel')
    expect(layer().style.display).toBe('flex')
  })

  it('hides on a pointer press and keeps the press from re-showing it through focus', () => {
    const button = control('Close panel')
    hover(button)
    vi.advanceTimersByTime(400)
    button.dispatchEvent(pointerEvent('pointerdown', 'mouse'))
    expect(layer().style.display).toBe('none')

    button.focus()
    expect(layer().style.display).toBe('none')

    button.dispatchEvent(pointerEvent('pointerup', 'mouse'))
    leave(button)
    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('flex')
  })

  it('hides when the control leaves the page while its hint is showing', () => {
    const button = control('Close panel')
    button.focus()
    expect(layer().style.display).toBe('flex')

    button.remove()
    vi.advanceTimersByTime(600)
    expect(layer().style.display).toBe('none')
  })

  it('shows the text of a button that names itself with its text', () => {
    const button = document.createElement('button')
    button.setAttribute('data-tooltip', '')
    button.textContent = 'Refresh'
    document.body.append(button)
    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().textContent).toBe('Refresh')
    expect(layer().style.display).toBe('flex')
  })

  it('ignores elements without an accessible name', () => {
    const button = document.createElement('button')
    button.setAttribute('data-tooltip', '')
    document.body.append(button)
    hover(button)
    vi.advanceTimersByTime(400)
    expect(layer().style.display).toBe('none')
  })
})
