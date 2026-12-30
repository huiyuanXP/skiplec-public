import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OverflowMenu } from './OverflowMenu'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

describe('OverflowMenu', () => {
  afterEach(cleanup)

  it('opens its menu, focuses the first enabled item and closes on selection', async () => {
    const user = userEvent.setup()
    const onDownload = vi.fn()
    render(
      <OverflowMenu
        label="More actions"
        items={[
          { id: 'download', label: 'Download', onSelect: onDownload },
          { id: 'remove', label: 'Remove', onSelect: vi.fn(), danger: true },
        ]}
      />,
    )

    const trigger = screen.getByRole('button', { name: 'More actions' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    await user.click(trigger)
    const menu = screen.getByRole('menu', { name: 'More actions' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(within(menu).getByRole('menuitem', { name: 'Download' })).toHaveFocus()

    await user.click(within(menu).getByRole('menuitem', { name: 'Download' }))
    expect(onDownload).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('supports arrow keys, Escape and radio choices', async () => {
    const user = userEvent.setup()
    const onSort = vi.fn()
    render(
      <OverflowMenu
        label="More actions"
        items={[
          { id: 'manual', label: 'Manual order', checked: true, onSelect: vi.fn() },
          { id: 'name', label: 'Name', checked: false, onSelect: onSort },
          { id: 'disabled', label: 'Disabled', disabled: true, onSelect: vi.fn() },
        ]}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    const menu = screen.getByRole('menu')
    expect(within(menu).getByRole('menuitemradio', { name: 'Manual order' })).toHaveAttribute('aria-checked', 'true')
    expect(within(menu).getByRole('menuitemradio', { name: 'Manual order' })).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(within(menu).getByRole('menuitemradio', { name: 'Name' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(within(menu).getByRole('menuitemradio', { name: 'Manual order' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(within(menu).getByRole('menuitemradio', { name: 'Name' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onSort).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'More actions' })).toHaveFocus()
  })

  it('focuses the checked radio item when a radio group opens', async () => {
    const user = userEvent.setup()
    render(
      <OverflowMenu
        label="More actions"
        items={[
          { id: 'name', label: 'Name', checked: false, onSelect: vi.fn() },
          { id: 'manual', label: 'Manual order', checked: true, onSelect: vi.fn() },
        ]}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitemradio', { name: 'Manual order' })).toHaveFocus()
  })
})
