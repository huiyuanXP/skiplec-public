import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../../test/pointerEvent'
import { Divider, type DividerProps, type DividerState } from './Divider'

const down = (element: Element, clientX = 0, clientY = 0) =>
  fireEvent.pointerDown(element, { button: 0, isPrimary: true, pointerId: 1, clientX, clientY })
const move = (clientX: number, clientY = 0) =>
  fireEvent.pointerMove(window, { pointerId: 1, isPrimary: true, clientX, clientY })
const up = (clientX: number, clientY = 0) =>
  fireEvent.pointerUp(window, { pointerId: 1, isPrimary: true, clientX, clientY })

const baseProps = (overrides: Partial<DividerProps> = {}): DividerProps => ({
  orientation: 'vertical',
  label: 'Resize sidebar',
  value: 300,
  min: 220,
  max: 500,
  step: 16,
  collapseBelow: 110,
  onReset: vi.fn(),
  ...overrides,
})

describe('Divider', () => {
  beforeEach(() => {
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('draws a plain separator that announces its value range', () => {
    render(<Divider {...baseProps()} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    expect(divider).toHaveAttribute('tabindex', '0')
    expect(divider).toHaveAttribute('aria-orientation', 'vertical')
    expect(divider).toHaveAttribute('aria-valuenow', '300')
    expect(divider).toHaveAttribute('aria-valuemin', '220')
    expect(divider).toHaveAttribute('aria-valuemax', '500')
    expect(divider).toHaveClass('touch-none', '-mx-1.5', 'w-3')
    expect(divider.querySelectorAll('span')).toHaveLength(1)
  })

  it('scales the announced value for a percentage share', () => {
    render(<Divider {...baseProps({ value: 0.5, min: 0.2, max: 0.8, step: 0.02, ariaScale: 100, collapseBelow: undefined })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    expect(divider).toHaveAttribute('aria-valuenow', '50')
    expect(divider).toHaveAttribute('aria-valuemin', '20')
    expect(divider).toHaveAttribute('aria-valuemax', '80')
  })

  it('previews a drag and commits its value on release', () => {
    const onPreview = vi.fn()
    const onChange = vi.fn()
    render(<Divider {...baseProps({ onPreview, onChange })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })

    down(divider, 300)
    expect(divider).toHaveAttribute('data-resizing', 'true')
    expect(document.body.style.cursor).toBe('col-resize')
    expect(document.body.style.userSelect).toBe('none')

    move(360)
    expect(onPreview).toHaveBeenLastCalledWith({ value: 360, startValue: 300, collapsed: false })
    expect(onChange).not.toHaveBeenCalled()

    up(360)
    expect(onChange).toHaveBeenCalledWith({ value: 360, startValue: 300, collapsed: false })
    expect(divider).toHaveAttribute('data-resizing', 'false')
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
  })

  it('sends nothing for a click without travel', () => {
    const onPreview = vi.fn()
    const onChange = vi.fn()
    render(<Divider {...baseProps({ onPreview, onChange })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    down(divider, 300)
    move(300)
    up(300)
    expect(onPreview).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
    expect(divider).toHaveAttribute('data-resizing', 'false')
  })

  it('turns pointer travel around for a right-edge slot and reads the starting size when asked', () => {
    const onChange = vi.fn()
    render(<Divider {...baseProps({ orientation: 'horizontal', direction: -1, value: 300, getValue: () => 420, onChange })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    down(divider, 0, 100)
    move(0, 80)
    up(0, 80)
    expect(onChange).toHaveBeenCalledWith({ value: 440, startValue: 420, collapsed: false })
  })

  it('stops at the minimum, hides below half of it and collapses on release', () => {
    const onPreview = vi.fn()
    const onChange = vi.fn()
    render(<Divider {...baseProps({ onPreview, onChange })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })

    down(divider, 300)
    move(150)
    expect(onPreview).toHaveBeenLastCalledWith({ value: 220, startValue: 300, collapsed: false })

    move(90)
    expect(onPreview).toHaveBeenLastCalledWith({ value: 220, startValue: 300, collapsed: true })

    move(150)
    expect(onPreview).toHaveBeenLastCalledWith({ value: 220, startValue: 300, collapsed: false })

    move(90)
    up(90)
    expect(onChange).toHaveBeenCalledWith({ value: 220, startValue: 300, collapsed: true })
  })

  it('resets on double click and Enter, and collapses on Enter when it owns collapse', () => {
    const onReset = vi.fn()
    const onEnter = vi.fn()
    const { rerender } = render(<Divider {...baseProps({ onReset })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    fireEvent.doubleClick(divider)
    fireEvent.keyDown(divider, { key: 'Enter' })
    expect(onReset).toHaveBeenCalledTimes(2)

    rerender(<Divider {...baseProps({ onReset, onEnter })} />)
    fireEvent.keyDown(divider, { key: 'Enter' })
    expect(onEnter).toHaveBeenCalledTimes(1)
    expect(onReset).toHaveBeenCalledTimes(2)
  })

  it('steps with the arrow keys and jumps to the limits with Home and End', () => {
    function Controlled(props: Partial<DividerProps>) {
      const [value, setValue] = useState(300)
      const handleChange = (state: DividerState) => {
        onChange(state)
        setValue(state.value)
      }
      return <Divider {...baseProps({ ...props, value, onChange: handleChange })} />
    }
    const onChange = vi.fn()
    render(<Controlled />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })

    fireEvent.keyDown(divider, { key: 'ArrowRight' })
    expect(divider).toHaveAttribute('aria-valuenow', '316')
    expect(onChange).toHaveBeenLastCalledWith({ value: 316, startValue: 300, collapsed: false })

    fireEvent.keyDown(divider, { key: 'ArrowLeft' })
    expect(divider).toHaveAttribute('aria-valuenow', '300')

    fireEvent.keyDown(divider, { key: 'Home' })
    expect(divider).toHaveAttribute('aria-valuenow', '220')

    fireEvent.keyDown(divider, { key: 'End' })
    expect(divider).toHaveAttribute('aria-valuenow', '500')
  })

  it('ignores modified arrow keys', () => {
    const onChange = vi.fn()
    render(<Divider {...baseProps({ onChange })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    fireEvent.keyDown(divider, { key: 'ArrowRight', altKey: true })
    fireEvent.keyDown(divider, { key: 'Home', ctrlKey: true })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('ends on pointercancel and window blur while keeping the current value', () => {
    const onChange = vi.fn()
    render(<Divider {...baseProps({ onChange })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })

    down(divider, 300)
    move(360)
    fireEvent.pointerCancel(window, { pointerId: 1 })
    expect(onChange).toHaveBeenCalledWith({ value: 360, startValue: 300, collapsed: false })
    expect(document.body.style.cursor).toBe('')
    move(400)
    expect(onChange).toHaveBeenCalledTimes(1)

    down(divider, 300)
    move(340)
    fireEvent(window, new Event('blur'))
    expect(onChange).toHaveBeenLastCalledWith({ value: 340, startValue: 300, collapsed: false })
    move(400)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('cleans up an in-flight drag when it unmounts', () => {
    const onChange = vi.fn()
    const { unmount } = render(<Divider {...baseProps({ onChange })} />)
    const divider = screen.getByRole('separator', { name: 'Resize sidebar' })
    down(divider, 300)
    expect(document.body.style.cursor).toBe('col-resize')

    unmount()
    expect(document.body.style.cursor).toBe('')
    expect(document.body.style.userSelect).toBe('')
    move(360)
    expect(onChange).not.toHaveBeenCalled()
  })
})
