import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Menu, MenuButton, useContextMenu, type MenuEntry } from './Menu'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function firePointerEvent(
  element: Element,
  type: 'pointermove' | 'pointerdown' | 'pointerup' | 'pointerover',
  init: { clientX?: number; clientY?: number; pointerType?: string } = {},
): void {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(event, {
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    pointerType: init.pointerType ?? 'mouse',
  })
  fireEvent(element, event)
}

function setRect(element: Element, rect: { left: number; top: number; right: number; bottom: number }): void {
  const full = {
    ...rect,
    x: rect.left,
    y: rect.top,
    width: rect.right - rect.left,
    height: rect.bottom - rect.top,
    toJSON: () => ({}),
  }
  element.getBoundingClientRect = () => full as DOMRect
}

function renderButton(entries: readonly MenuEntry[], props: { align?: 'start' | 'end'; label?: string } = {}) {
  return render(
    <MenuButton label={props.label ?? 'Actions'} entries={entries} align={props.align}>
      <span>Open</span>
    </MenuButton>,
  )
}

function openMenu(label = 'Actions'): HTMLElement {
  const trigger = screen.getByRole('button', { name: label })
  fireEvent.click(trigger)
  return trigger
}

describe('Menu', () => {
  it('expands a submenu on hover', () => {
    renderButton([
      { id: 'move', label: 'Move to folder', kind: 'submenu', entries: [{ id: 'folder-a', label: 'Folder A', onSelect: vi.fn() }] },
    ])
    openMenu()
    const item = screen.getByRole('menuitem', { name: 'Move to folder' })
    expect(item).toHaveAttribute('aria-haspopup', 'menu')
    expect(item).toHaveAttribute('aria-expanded', 'false')

    firePointerEvent(item, 'pointermove', { clientX: 10, clientY: 10 })

    expect(screen.getByRole('menu', { name: 'Move to folder' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'Folder A' })).toBeVisible()
    expect(item).toHaveAttribute('aria-expanded', 'true')
  })

  it('keeps a clicked submenu pinned while hovering other items and switches when another arrow item is clicked', () => {
    renderButton([
      {
        id: 'folder',
        label: 'Move to folder',
        kind: 'submenu',
        entries: [{ id: 'folder-a', label: 'Folder A', onSelect: vi.fn() }],
      },
      {
        id: 'course',
        label: 'Move to course',
        kind: 'submenu',
        entries: [{ id: 'course-a', label: 'Course A', onSelect: vi.fn() }],
      },
      { id: 'rename', label: 'Rename', onSelect: vi.fn() },
    ])
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to folder' }))
    expect(screen.getByRole('menu', { name: 'Move to folder' })).toBeVisible()

    firePointerEvent(screen.getByRole('menuitem', { name: 'Rename' }), 'pointermove', { clientX: 10, clientY: 10 })
    firePointerEvent(screen.getByRole('menuitem', { name: 'Rename' }), 'pointermove', { clientX: 100, clientY: 100 })
    expect(screen.getByRole('menu', { name: 'Move to folder' })).toBeVisible()

    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to course' }))
    expect(screen.queryByRole('menu', { name: 'Move to folder' })).not.toBeInTheDocument()
    expect(screen.getByRole('menu', { name: 'Move to course' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'Course A' })).toBeVisible()
  })

  it('collapses an unpinned submenu when the pointer moves to another item', () => {
    renderButton([
      {
        id: 'folder',
        label: 'Move to folder',
        kind: 'submenu',
        entries: [{ id: 'folder-a', label: 'Folder A', onSelect: vi.fn() }],
      },
      { id: 'rename', label: 'Rename', onSelect: vi.fn() },
    ])
    openMenu()
    firePointerEvent(screen.getByRole('menuitem', { name: 'Move to folder' }), 'pointermove', { clientX: 10, clientY: 10 })
    expect(screen.getByRole('menu', { name: 'Move to folder' })).toBeVisible()

    firePointerEvent(screen.getByRole('menuitem', { name: 'Rename' }), 'pointermove', { clientX: 10, clientY: 10 })

    expect(screen.queryByRole('menu', { name: 'Move to folder' })).not.toBeInTheDocument()
  })

  it('keeps an unpinned submenu while the pointer moves diagonally toward it and switches after 300ms on another item', () => {
    vi.useFakeTimers()
    renderButton([
      {
        id: 'folder',
        label: 'Move to folder',
        kind: 'submenu',
        entries: [{ id: 'folder-a', label: 'Folder A', onSelect: vi.fn() }],
      },
      {
        id: 'course',
        label: 'Move to course',
        kind: 'submenu',
        entries: [{ id: 'course-a', label: 'Course A', onSelect: vi.fn() }],
      },
    ])
    openMenu()
    const folderItem = screen.getByRole('menuitem', { name: 'Move to folder' })
    firePointerEvent(folderItem, 'pointermove', { clientX: 10, clientY: 150 })
    const folderMenu = screen.getByRole('menu', { name: 'Move to folder' })
    setRect(folderMenu, { left: 200, top: 100, right: 400, bottom: 200 })

    const courseItem = screen.getByRole('menuitem', { name: 'Move to course' })
    firePointerEvent(courseItem, 'pointermove', { clientX: 30, clientY: 150 })
    act(() => {
      vi.advanceTimersByTime(299)
    })
    expect(folderMenu).toBeVisible()

    firePointerEvent(screen.getByRole('menuitem', { name: 'Folder A' }), 'pointermove', { clientX: 210, clientY: 150 })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.getByRole('menu', { name: 'Move to folder' })).toBeVisible()

    firePointerEvent(folderItem, 'pointermove', { clientX: 10, clientY: 150 })
    firePointerEvent(courseItem, 'pointermove', { clientX: 30, clientY: 150 })
    act(() => {
      vi.advanceTimersByTime(300)
    })
    expect(screen.queryByRole('menu', { name: 'Move to folder' })).not.toBeInTheDocument()
    expect(screen.getByRole('menu', { name: 'Move to course' })).toBeVisible()
  })

  it('opens on a touch tap and collapses on a second tap of the same item', () => {
    renderButton([
      {
        id: 'folder',
        label: 'Move to folder',
        kind: 'submenu',
        entries: [{ id: 'folder-a', label: 'Folder A', onSelect: vi.fn() }],
      },
    ])
    openMenu()
    const item = screen.getByRole('menuitem', { name: 'Move to folder' })

    firePointerEvent(item, 'pointerdown', { pointerType: 'touch' })
    fireEvent.click(item)
    expect(screen.getByRole('menu', { name: 'Move to folder' })).toBeVisible()

    firePointerEvent(item, 'pointerdown', { pointerType: 'touch' })
    fireEvent.click(item)
    expect(screen.queryByRole('menu', { name: 'Move to folder' })).not.toBeInTheDocument()
  })

  it('moves into a submenu with ArrowRight or Enter and returns with ArrowLeft or Escape', () => {
    renderButton([
      {
        id: 'folder',
        label: 'Move to folder',
        kind: 'submenu',
        entries: [
          { id: 'folder-a', label: 'Folder A', onSelect: vi.fn() },
          { id: 'folder-b', label: 'Folder B', onSelect: vi.fn() },
        ],
      },
      { id: 'rename', label: 'Rename', onSelect: vi.fn() },
    ])
    openMenu()
    const folderItem = screen.getByRole('menuitem', { name: 'Move to folder' })
    expect(folderItem).toHaveFocus()

    fireEvent.keyDown(folderItem, { key: 'ArrowRight' })
    const first = screen.getByRole('menuitem', { name: 'Folder A' })
    expect(first).toHaveFocus()

    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    expect(screen.queryByRole('menu', { name: 'Move to folder' })).not.toBeInTheDocument()
    expect(folderItem).toHaveFocus()

    fireEvent.keyDown(folderItem, { key: 'Enter' })
    expect(screen.getByRole('menuitem', { name: 'Folder A' })).toHaveFocus()

    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Folder A' }), { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: 'Move to folder' })).not.toBeInTheDocument()
    expect(folderItem).toHaveFocus()

    fireEvent.keyDown(folderItem, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Actions' })).toHaveFocus()
  })


  it('closes a pinned submenu with Escape before closing the outer menu', () => {
    renderButton([
      {
        id: 'folder',
        label: 'Move to folder',
        kind: 'submenu',
        entries: [{ id: 'folder-a', label: 'Folder A', onSelect: vi.fn() }],
      },
    ])
    openMenu()
    const folderItem = screen.getByRole('menuitem', { name: 'Move to folder' })
    fireEvent.click(folderItem)
    expect(screen.getByRole('menu', { name: 'Move to folder' })).toBeVisible()

    fireEvent.keyDown(folderItem, { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: 'Move to folder' })).not.toBeInTheDocument()
    expect(screen.getByRole('menu')).toBeVisible()
    expect(folderItem).toHaveFocus()

    fireEvent.keyDown(folderItem, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Actions' })).toHaveFocus()
  })

  it('stops Escape keydown propagation from the menu', () => {
    const parentKeyDown = vi.fn()
    render(
      <div onKeyDown={parentKeyDown}>
        <MenuButton label="Actions" entries={[{ id: 'one', label: 'One', onSelect: vi.fn() }]}>
          <span>Open</span>
        </MenuButton>
      </div>,
    )
    openMenu()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'One' }), { key: 'Escape' })
    expect(parentKeyDown).not.toHaveBeenCalled()
  })

  it('keeps unmatched letters in the menu and lets Ctrl+K and Cmd+K reach the page', () => {
    renderButton([{ id: 'rename', label: 'Rename', onSelect: vi.fn() }])
    openMenu()
    const item = screen.getByRole('menuitem', { name: 'Rename' })
    expect(item).toHaveFocus()
    const pageKeyDown = vi.fn()
    document.addEventListener('keydown', pageKeyDown)
    try {
      fireEvent.keyDown(item, { key: 'h' })
      expect(pageKeyDown).not.toHaveBeenCalled()
      fireEvent.keyDown(item, { key: 'k', ctrlKey: true })
      fireEvent.keyDown(item, { key: 'k', metaKey: true })
      expect(pageKeyDown).toHaveBeenCalledTimes(2)
    } finally {
      document.removeEventListener('keydown', pageKeyDown)
    }
  })

  it('focuses the trigger before running onSelect and closes the menu', () => {
    const triggerFocusAtSelect: Array<Element | null> = []
    const onSelect = vi.fn(() => {
      triggerFocusAtSelect.push(document.activeElement)
    })
    renderButton([{ id: 'download', label: 'Download', onSelect }])
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Download' }))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(triggerFocusAtSelect).toEqual([screen.getByRole('button', { name: 'Actions' })])
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Actions' })).toHaveFocus()
  })

  it('keeps the menu open for keepOpen actions', () => {
    const onSelect = vi.fn()
    renderButton([
      { id: 'bigger', label: 'Bigger', keepOpen: true, onSelect },
      { id: 'reset', label: 'Reset', onSelect: vi.fn() },
    ])
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Bigger' }))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('menu')).toBeVisible()
  })

  it('skips disabled items when focusing and navigating', () => {
    const onDisabled = vi.fn()
    renderButton([
      { id: 'disabled', label: 'Disabled', disabled: true, onSelect: onDisabled },
      { id: 'enabled', label: 'Enabled', onSelect: vi.fn() },
    ])
    openMenu()
    const disabled = screen.getByRole('menuitem', { name: 'Disabled' })
    const enabled = screen.getByRole('menuitem', { name: 'Enabled' })
    expect(disabled).toBeDisabled()
    expect(enabled).toHaveFocus()

    fireEvent.keyDown(enabled, { key: 'ArrowDown' })
    expect(enabled).toHaveFocus()
    fireEvent.click(disabled)
    expect(onDisabled).not.toHaveBeenCalled()
  })

  it('supports checkbox entries, hints, headings and separators', () => {
    renderButton([
      { kind: 'heading', id: 'h', label: 'Sort' },
      { id: 'pin', label: 'Pin', hint: 'Ctrl+P', checked: true, multiple: true, onSelect: vi.fn() },
      { kind: 'separator', id: 'sep' },
    ])
    openMenu()
    const checkbox = screen.getByRole('menuitemcheckbox', { name: 'Pin' })
    expect(checkbox).toHaveAttribute('aria-checked', 'true')
    expect(within(checkbox).getByText('Ctrl+P')).toBeVisible()
    expect(screen.getByText('Sort')).toBeVisible()
    expect(screen.getByRole('separator')).toBeVisible()
  })

  it('supports keyboard navigation and typeahead in children menus', () => {
    const onClose = vi.fn()
    const anchor = { x: 20, y: 20 }
    render(
      <Menu anchor={anchor} label="Custom" onClose={onClose}>
        <button type="button" role="menuitemradio" aria-checked="true" onClick={vi.fn()}>
          Alpha
        </button>
        <button type="button" role="menuitem" onClick={vi.fn()}>
          Beta
        </button>
        <button type="button" role="menuitem" disabled onClick={vi.fn()}>
          Blocked
        </button>
        <button type="button" role="menuitem" onClick={vi.fn()}>
          Gamma
        </button>
      </Menu>,
    )
    const first = screen.getByRole('menuitemradio', { name: 'Alpha' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: 'Beta' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Beta' }), { key: 'End' })
    expect(screen.getByRole('menuitem', { name: 'Gamma' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Gamma' }), { key: 'Home' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'b' })
    expect(screen.getByRole('menuitem', { name: 'Beta' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Beta' }), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('closes on outside clicks, scrolling the trigger container and window resize', () => {
    render(
      <div data-testid="scroller">
        <MenuButton label="Actions" entries={[{ id: 'one', label: 'One', onSelect: vi.fn() }]}>
          <span>Open</span>
        </MenuButton>
      </div>,
    )
    const trigger = openMenu()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    fireEvent.click(trigger)
    fireEvent.scroll(screen.getByTestId('scroller'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    fireEvent.click(trigger)
    fireEvent(window, new Event('resize'))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('portals into the nearest dialog and stops events from reaching ancestors', () => {
    const parentClick = vi.fn()
    const parentContextMenu = vi.fn()
    render(
      <div onClick={parentClick} onContextMenu={parentContextMenu}>
        <div role="dialog" aria-label="Dialog">
          <MenuButton label="Actions" entries={[{ id: 'one', label: 'One', keepOpen: true, onSelect: vi.fn() }]}>
            <span>Open</span>
          </MenuButton>
        </div>
      </div>,
    )
    openMenu()
    const menu = screen.getByRole('menu')
    expect(screen.getByRole('dialog')).toContainElement(menu)
    parentClick.mockClear()
    parentContextMenu.mockClear()

    fireEvent.click(within(menu).getByRole('menuitem', { name: 'One' }))
    expect(parentClick).not.toHaveBeenCalled()
    const contextMenuResult = fireEvent.contextMenu(within(menu).getByRole('menuitem', { name: 'One' }))
    expect(contextMenuResult).toBe(false)
    expect(parentContextMenu).not.toHaveBeenCalled()
    fireEvent.doubleClick(within(menu).getByRole('menuitem', { name: 'One' }))
    expect(parentClick).not.toHaveBeenCalled()
  })
})

const contextEntries: readonly MenuEntry[] = [
  { id: 'rename', label: 'Rename', onSelect: vi.fn() },
  { id: 'delete', label: 'Delete', danger: true, onSelect: vi.fn() },
]

function ContextHarness({ onMenuClose }: { onMenuClose?: () => void }) {
  const menu = useContextMenu()
  return (
    <div>
      <button
        type="button"
        onKeyDown={(event) => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            menu.open(event, { label: 'Row menu', entries: contextEntries, onClose: onMenuClose })
          }
        }}
      >
        Row
      </button>
      <button type="button">Opener</button>
      <input
        aria-label="Note title"
        onContextMenu={(event) => menu.open(event, { label: 'Row menu', entries: contextEntries, onClose: onMenuClose })}
      />
      <div
        data-testid="area"
        onContextMenu={(event) => menu.open(event, { label: 'Row menu', entries: contextEntries, onClose: onMenuClose })}
      >
        Area
      </div>
      <button type="button">Outside</button>
      {menu.element}
    </div>
  )
}

describe('useContextMenu', () => {
  it('keeps the browser menu inside inputs and inside a non-empty selection', () => {
    render(<ContextHarness />)
    const input = screen.getByRole('textbox', { name: 'Note title' })
    expect(fireEvent.contextMenu(input, { clientX: 30, clientY: 30 })).toBe(true)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    const area = screen.getByTestId('area')
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      toString: () => 'selected text',
      rangeCount: 1,
      getRangeAt: () => ({
        getClientRects: () => [{ left: 10, top: 10, right: 100, bottom: 50 }],
      }),
    } as unknown as Selection)
    expect(fireEvent.contextMenu(area, { clientX: 30, clientY: 30 })).toBe(true)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(fireEvent.contextMenu(area, { clientX: 300, clientY: 300 })).toBe(false)
    expect(screen.getByRole('menu', { name: 'Row menu' })).toBeVisible()
  })

  it('opens a mouse menu at the pointer, focuses the container, and returns focus to the opener on Escape', () => {
    const onClose = vi.fn()
    render(<ContextHarness onMenuClose={onClose} />)
    const opener = screen.getByRole('button', { name: 'Opener' })
    opener.focus()
    const area = screen.getByTestId('area')
    expect(fireEvent.contextMenu(area, { clientX: 120, clientY: 80 })).toBe(false)
    const menu = screen.getByRole('menu', { name: 'Row menu' })
    expect(menu).toHaveFocus()
    expect(screen.getByRole('menuitem', { name: 'Rename' })).not.toHaveFocus()

    fireEvent.keyDown(menu, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('opens a keyboard menu on the focused element with the first item focused', () => {
    render(<ContextHarness />)
    const row = screen.getByRole('button', { name: 'Row' })
    row.focus()
    expect(fireEvent.keyDown(row, { key: 'F10', shiftKey: true })).toBe(false)
    expect(screen.getByRole('menu', { name: 'Row menu' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'Rename' })).toHaveFocus()
  })

  it('selects an item after focusing the opener and calls onClose once', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    function Harness() {
      const menu = useContextMenu()
      return (
        <div>
          <button type="button">Opener</button>
          <div
            data-testid="area"
            onContextMenu={(event) =>
              menu.open(event, {
                label: 'Row menu',
                entries: [{ id: 'select', label: 'Select', onSelect }],
                onClose,
              })
            }
          >
            Area
          </div>
          {menu.element}
        </div>
      )
    }
    render(<Harness />)
    const opener = screen.getByRole('button', { name: 'Opener' })
    opener.focus()
    fireEvent.contextMenu(screen.getByTestId('area'), { clientX: 10, clientY: 10 })
    act(() => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Select' }))
    })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(opener).toHaveFocus()
  })

  it('closes on an outside click and on scroll of a coordinate menu', () => {
    render(<ContextHarness />)
    fireEvent.contextMenu(screen.getByTestId('area'), { clientX: 10, clientY: 10 })
    expect(screen.getByRole('menu')).toBeVisible()
    fireEvent.mouseDown(screen.getByRole('button', { name: 'Outside' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    fireEvent.contextMenu(screen.getByTestId('area'), { clientX: 10, clientY: 10 })
    fireEvent.scroll(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('opens inside the dialog that was right-clicked', () => {
    render(
      <div role="dialog" aria-label="Drawer">
        <ContextHarness />
      </div>,
    )
    fireEvent.contextMenu(screen.getByTestId('area'), { clientX: 10, clientY: 10 })
    expect(within(screen.getByRole('dialog')).getByRole('menu')).toBeVisible()
  })
})

describe('Menu with a search field', () => {
  const renderSearch = () => {
    const onSelect = vi.fn()
    render(
      <MenuButton
        label="Filter"
        header={<input autoFocus aria-label="Search" />}
        entries={[{ id: 'name', label: 'Name', hint: 'A-Z', onSelect }]}
      >
        <span>Open</span>
      </MenuButton>,
    )
    openMenu('Filter')
    return screen.getByRole('textbox', { name: 'Search' })
  }

  it('leaves typing to the field and moves to the entries with the arrow keys', () => {
    const field = renderSearch()
    expect(field).toHaveFocus()
    for (const key of ['n', 'Home', 'ArrowLeft', 'Enter']) expect(fireEvent.keyDown(field, { key })).toBe(true)
    expect(field).toHaveFocus()
    fireEvent.keyDown(field, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitem', { name: 'Name' })).toHaveFocus()
    expect(screen.getByRole('menuitem', { name: 'Name' })).toHaveAccessibleDescription('A-Z')
  })

  it('stays open when the on-screen keyboard resizes the window', () => {
    const field = renderSearch()
    fireEvent(window, new Event('resize'))
    expect(field).toBeInTheDocument()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Filter' })).toHaveFocus()
  })
})

it('keeps Escape in the menu when hover replaces the focused submenu', () => {
  renderButton([
    { id: 'folder', label: 'Move to folder', kind: 'submenu', entries: [{ id: 'a', label: 'Folder A', onSelect: vi.fn() }] },
    { id: 'course', label: 'Move to course', kind: 'submenu', entries: [{ id: 'b', label: 'Course B', onSelect: vi.fn() }] },
  ])
  const trigger = openMenu()
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
  expect(screen.getByRole('menuitem', { name: 'Folder A' })).toHaveFocus()
  const course = screen.getByRole('menuitem', { name: 'Move to course' })
  firePointerEvent(course, 'pointermove', { clientX: 10, clientY: 10 })
  expect(screen.getByRole('menuitem', { name: 'Course B' })).toBeVisible()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(screen.queryAllByRole('menu')).toHaveLength(1)
  expect(course).toHaveFocus()
  fireEvent.keyDown(course, { key: 'Escape' })
  expect(trigger).toHaveFocus()
  expect(screen.queryByRole('menu')).toBeNull()
})

it('scrolls the last item into view on End', () => {
  renderButton(Array.from({ length: 50 }, (_, i) => ({ id: String(i), label: String(i), onSelect: vi.fn() })))
  openMenu()
  const last = screen.getByRole('menuitem', { name: '49' })
  last.scrollIntoView = vi.fn()
  fireEvent.keyDown(document.activeElement!, { key: 'End' })
  expect(last).toHaveFocus()
  expect(last.scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: 'nearest' }))
})
