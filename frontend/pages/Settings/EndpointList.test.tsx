import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dragClickGuardLifted } from '../../test/dragClickGuard'
import type { EndpointConfig } from '../../services/api'
import { EndpointList } from './EndpointList'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

function endpoint(id: string, displayName: string): EndpointConfig {
  return {
    endpoint_id: id,
    display_name: displayName,
    driver: 'openai_chat',
    base_url: `https://${id}.test/v1`,
    models_url: '',
    default_model: 'model',
    model_ids: ['model'],
    is_active: id === 'one',
    is_system: false,
    enabled: true,
    api_key_configured: true,
  }
}

const endpoints = [endpoint('one', 'One'), endpoint('two', 'Two'), endpoint('three', 'Three')]

function setup() {
  const onReorder = vi.fn()
  const onSelect = vi.fn()
  render(
    <EndpointList
      endpoints={endpoints}
      selectedEndpointId="one"
      status={{}}
      onSelect={onSelect}
      onReorder={onReorder}
    />,
  )
  return { onReorder, onSelect }
}

const list = () => screen.getByRole('list', { name: 'Endpoints' })
const rows = () => within(list()).getAllByRole('listitem')

function layoutRows() {
  vi.spyOn(list(), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 132))
  rows().forEach((row, index) => {
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, index * 44, 500, 44))
  })
}

describe('EndpointList', () => {
  afterEach(dragClickGuardLifted)

  it('renders rows without a drag handle', () => {
    setup()
    expect(rows()).toHaveLength(3)
    expect(screen.queryByRole('button', { name: /Reorder/ })).not.toBeInTheDocument()
  })

  it('keeps clicking a row selecting its endpoint', async () => {
    const { onSelect } = setup()
    await userEvent.click(within(rows()[2]).getByRole('button', { name: /Three/ }))
    expect(onSelect).toHaveBeenCalledWith(endpoints[2])
  })

  it('reorders a whole row with the mouse', () => {
    const { onReorder, onSelect } = setup()
    layoutRows()
    const button = within(rows()[2]).getByRole('button', { name: /Three/ })
    fireEvent.mouseDown(button, { button: 0, clientX: 20, clientY: 110 })
    fireEvent.mouseMove(document, { clientX: 20, clientY: 90 })
    fireEvent.mouseMove(document, { clientX: 20, clientY: 22 })
    fireEvent(list(), new MouseEvent('pointerup', { bubbles: true, clientX: 20, clientY: 22 }))
    fireEvent.mouseUp(document, { clientX: 20, clientY: 22 })
    expect(onReorder).toHaveBeenCalledWith(['three', 'one', 'two'])
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('moves a row with Alt+Arrow Up/Down and announces the new position', async () => {
    const { onReorder } = setup()
    const user = userEvent.setup()
    within(rows()[2]).getByRole('button', { name: /Three/ }).focus()
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}')
    expect(onReorder).toHaveBeenCalledWith(['one', 'three', 'two'])
    expect(screen.getByText('Moved Three to position 2 of 3')).toBeInTheDocument()
  })

  it('moves a row after a 400ms touch hold and ignores a short touch', () => {
    const { onReorder } = setup()
    layoutRows()
    const target = within(rows()[2]).getByText('Three')
    const touch = (y: number) => ({ touches: [{ clientX: 20, clientY: y, identifier: 1, target }] })
    vi.useFakeTimers()
    fireEvent.touchStart(target, touch(110))
    act(() => vi.advanceTimersByTime(300))
    fireEvent.touchMove(target, touch(22))
    fireEvent.touchEnd(target, { changedTouches: [{ clientX: 20, clientY: 22, identifier: 1 }] })
    act(() => vi.advanceTimersByTime(100))
    expect(onReorder).not.toHaveBeenCalled()

    fireEvent.touchStart(target, touch(110))
    act(() => vi.advanceTimersByTime(400))
    fireEvent.touchMove(target, touch(22))
    fireEvent(list(), new MouseEvent('pointerup', { bubbles: true, clientX: 20, clientY: 22 }))
    fireEvent.touchEnd(target, { changedTouches: [{ clientX: 20, clientY: 22, identifier: 1 }] })
    act(() => vi.advanceTimersByTime(100))
    vi.useRealTimers()
    expect(onReorder).toHaveBeenCalledWith(['three', 'one', 'two'])
  })
})
