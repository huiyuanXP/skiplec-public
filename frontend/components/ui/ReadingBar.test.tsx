import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '../../test/pointerEvent'
import { ReadingBar } from './ReadingBar'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

function rect(top: number, left = 0, width = 500): DOMRect {
  return {
    x: left,
    y: top,
    top,
    left,
    right: left + width,
    bottom: top,
    width,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect
}

function move(init: { clientY: number; clientX?: number; buttons?: number; pointerType?: string }) {
  fireEvent.pointerMove(window, {
    clientX: init.clientX ?? 100,
    clientY: init.clientY,
    buttons: init.buttons ?? 0,
    pointerType: init.pointerType ?? 'mouse',
  })
}

afterEach(() => {
  document.body.replaceChildren()
})

describe('ReadingBar', () => {
  it('draws the position as a percentage and names the progressbar', () => {
    const { rerender } = render(<ReadingBar position={0.42} />)
    const bar = screen.getByRole('progressbar', { name: 'Reading progress' })
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')
    expect(bar).toHaveAttribute('aria-valuenow', '42')
    expect(bar.querySelector('[data-reading-bar-fill]')).toHaveStyle({ width: '42%' })
    expect(bar.querySelector('[data-reading-bar-label]')).toHaveTextContent('42%')

    rerender(<ReadingBar position={1.4} />)
    expect(bar).toHaveAttribute('aria-valuenow', '100')
    expect(bar.querySelector('[data-reading-bar-fill]')).toHaveStyle({ width: '100%' })

    rerender(<ReadingBar position={-0.2} />)
    expect(bar).toHaveAttribute('aria-valuenow', '0')
    expect(bar.querySelector('[data-reading-bar-fill]')).toHaveStyle({ width: '0%' })
  })

  it('is a hairline at rest and thickens with the percentage near the pointer', () => {
    render(<ReadingBar position={0.5} />)
    const bar = screen.getByRole('progressbar')
    Object.defineProperty(bar, 'getBoundingClientRect', { configurable: true, value: () => rect(100) })
    const track = bar.firstElementChild as HTMLElement
    const label = bar.querySelector('[data-reading-bar-label]') as HTMLElement
    expect(bar).not.toHaveAttribute('data-hot')
    expect(track).toHaveClass('h-0.5')
    expect(label).toHaveClass('opacity-0')
    expect(bar).toHaveClass('pointer-events-none')

    move({ clientY: 104 })
    expect(bar).toHaveAttribute('data-hot', 'true')
    expect(track).toHaveClass('h-1.5')
    expect(label).toHaveClass('opacity-100')

    move({ clientY: 108 })
    expect(bar).not.toHaveAttribute('data-hot')
    expect(track).toHaveClass('h-0.5')
    expect(label).toHaveClass('opacity-0')
  })

  it('senses 5px above and 7px below the line and keeps the sides bounded', () => {
    render(<ReadingBar position={0.5} />)
    const bar = screen.getByRole('progressbar')
    Object.defineProperty(bar, 'getBoundingClientRect', { configurable: true, value: () => rect(100) })
    const label = bar.querySelector('[data-reading-bar-label]') as HTMLElement
    expect(label.style.left).toContain('clamp(')
    expect(label.style.left).toContain('100% - 50px')

    move({ clientY: 95 })
    expect(bar).toHaveAttribute('data-hot', 'true')
    move({ clientY: 94 })
    expect(bar).not.toHaveAttribute('data-hot')

    move({ clientY: 107 })
    expect(bar).toHaveAttribute('data-hot', 'true')
    move({ clientY: 108 })
    expect(bar).not.toHaveAttribute('data-hot')

    move({ clientY: 104, clientX: -1 })
    expect(bar).not.toHaveAttribute('data-hot')
    move({ clientY: 104, clientX: 501 })
    expect(bar).not.toHaveAttribute('data-hot')
  })

  it('stays thin while selecting, for touch, and while a menu or dialog is open', () => {
    render(<ReadingBar position={0.5} />)
    const bar = screen.getByRole('progressbar')
    Object.defineProperty(bar, 'getBoundingClientRect', { configurable: true, value: () => rect(100) })
    move({ clientY: 104 })
    expect(bar).toHaveAttribute('data-hot', 'true')

    move({ clientY: 104, buttons: 1 })
    expect(bar).not.toHaveAttribute('data-hot')
    move({ clientY: 104 })
    expect(bar).toHaveAttribute('data-hot', 'true')

    move({ clientY: 104, pointerType: 'touch' })
    expect(bar).not.toHaveAttribute('data-hot')
    move({ clientY: 104 })
    expect(bar).toHaveAttribute('data-hot', 'true')

    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.append(menu)
    move({ clientY: 104 })
    expect(bar).not.toHaveAttribute('data-hot')
    menu.remove()

    move({ clientY: 104 })
    expect(bar).toHaveAttribute('data-hot', 'true')
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)
    move({ clientY: 104 })
    expect(bar).not.toHaveAttribute('data-hot')
    dialog.remove()
  })

  it('drops the transitions when the reader prefers reduced motion', () => {
    render(<ReadingBar position={0.3} />)
    const bar = screen.getByRole('progressbar')
    expect(bar.firstElementChild).toHaveClass('motion-reduce:transition-none')
    expect(bar.querySelector('[data-reading-bar-fill]')).toHaveClass('motion-reduce:transition-none')
    expect(bar.querySelector('[data-reading-bar-label]')).toHaveClass('motion-reduce:transition-none')
  })
})
