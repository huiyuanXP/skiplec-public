import { act, createRef, forwardRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dragClickGuardLifted } from '../../test/dragClickGuard'
import userEvent from '@testing-library/user-event'
import { MobileDrawer } from '../MobileDrawer'
import { Plus } from 'lucide-react'
import '../../test/pointerEvent'
import { Library } from './Library'
import { HOVER_CARD_DELAY_MS } from './useRowHoverCard'
import type {
  LibraryFolder,
  LibraryItem,
  LibraryProps,
  LibraryScope,
  LibrarySelectionActions,
  SortMode,
} from './types'
import type { MenuEntry } from '@/components/ui/Menu'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
        : key,
  }),
}))

const DEFAULT_ITEMS: LibraryItem[] = [
  { id: 'note-a', title: 'Alpha', folderId: null },
  { id: 'note-b', title: 'Beta', folderId: null },
  { id: 'note-c', title: 'Gamma', folderId: 'f1' },
  { id: 'note-d', title: 'Delta', folderId: 'f1' },
  { id: 'note-e', title: 'Epsilon', folderId: 'f2' },
  { id: 'note-p', title: 'Pinned note', folderId: null, pinned: true },
]

const DEFAULT_FOLDERS: LibraryFolder[] = [
  { id: 'f1', name: 'Review', collapsed: false },
  { id: 'f2', name: 'Class', collapsed: true },
  { id: 'f3', name: 'Archive', collapsed: false },
]

const DEFAULT_SCOPE_ENTRIES: MenuEntry[] = [
  { id: 'scope-current', label: 'Course 101', checked: true, onSelect: vi.fn() },
  { id: 'manage-courses', label: 'Manage courses', onSelect: vi.fn() },
]

const DEFAULT_BLANK_MENU: MenuEntry[] = [
  { id: 'refresh', label: 'Refresh list', onSelect: vi.fn() },
]

interface HarnessProps extends Omit<Partial<LibraryProps>, 'scope' | 'primary'> {
  initialSort?: SortMode
  initialQuery?: string
  scope?: Partial<LibraryScope>
  primary?: Partial<LibraryProps['primary']>
}

const Harness = forwardRef<LibrarySelectionActions, HarnessProps>(function Harness(props, ref) {
  const { initialSort = 'manual', initialQuery = '', ...overrides } = props
  const [sortMode, setSortMode] = useState<SortMode>(overrides.sortMode ?? initialSort)
  const [query, setQuery] = useState(overrides.query ?? initialQuery)
  const currentSort = overrides.sortMode ?? sortMode
  const currentQuery = overrides.query ?? query
  const scope: LibraryScope = {
    label: 'Course 101',
    count: 6,
    entries: DEFAULT_SCOPE_ENTRIES,
    active: false,
    ...overrides.scope,
  }
  const primary: LibraryProps['primary'] = {
    label: 'New Note',
    icon: <Plus aria-hidden="true" />,
    onSelect: vi.fn(),
    onboarding: 'new-note',
    ...overrides.primary,
  }
  const hasFolders = Object.prototype.hasOwnProperty.call(overrides, 'folders')
  const defaultItemMenu = vi.fn((ids: string[]): MenuEntry[] => [
    { id: 'info', label: `Items ${ids.join(',')}`, onSelect: vi.fn() },
  ])

  return (
    <Library
      kind={overrides.kind ?? 'note'}
      items={overrides.items ?? DEFAULT_ITEMS}
      folders={hasFolders ? overrides.folders : DEFAULT_FOLDERS}
      selectedId={overrides.selectedId ?? 'note-a'}
      sortMode={currentSort}
      onSortModeChange={(mode) => {
        setSortMode(mode)
        overrides.onSortModeChange?.(mode)
      }}
      query={currentQuery}
      onQueryChange={(next) => {
        setQuery(next)
        overrides.onQueryChange?.(next)
      }}
      sortModes={overrides.sortModes ?? ['manual', 'modified', 'name', 'created']}
      baseSortMode={overrides.baseSortMode ?? 'manual'}
      itemMenu={overrides.itemMenu ?? defaultItemMenu}
      blankMenu={overrides.blankMenu ?? DEFAULT_BLANK_MENU}
      onOpen={overrides.onOpen ?? vi.fn()}
      scope={scope}
      primary={primary}
      empty={overrides.empty ?? <p>Empty content</p>}
      onRename={overrides.onRename}
      onRenameFolder={overrides.onRenameFolder}
      onCreateFolder={overrides.onCreateFolder ?? vi.fn()}
      onToggleFolder={overrides.onToggleFolder}
      onDrop={overrides.onDrop}
      onOpenTrash={overrides.onOpenTrash}
      onDropFiles={overrides.onDropFiles}
      loading={overrides.loading}
      problem={overrides.problem}
      notice={overrides.notice}
      footerContent={overrides.footerContent}
      highlightFolderId={overrides.highlightFolderId}
      busy={overrides.busy}
      headerProps={overrides.headerProps}
      filterGroups={overrides.filterGroups}
      folderMenu={overrides.folderMenu}
      renderCard={overrides.renderCard}
      ref={ref}
    />
  )
})

function renderLibrary(props: HarnessProps = {}) {
  const ref = createRef<LibrarySelectionActions>()
  const result = render(<Harness {...props} ref={ref} />)
  return { ...result, ref }
}

const rowButton = (title: string) =>
  screen.getByRole('button', { name: new RegExp(`^${title}(?:\\s|$)`) })
const folderButton = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) })
const filterButton = () => screen.getByRole('button', { name: 'Filter and search' })

const box = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect

function placeRects(rects: Record<string, DOMRect>) {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    for (const [selector, rect] of Object.entries(rects)) if (this.matches(selector)) return rect
    return box(0, 0, 0, 0)
  })
}

const press = (element: Element, x: number, y: number) =>
  fireEvent.mouseDown(element, { button: 0, clientX: x, clientY: y })
const moveTo = (x: number, y: number) =>
  fireEvent.mouseMove(document, { clientX: x, clientY: y })
const release = (x: number, y: number) =>
  fireEvent.mouseUp(document, { clientX: x, clientY: y })
const touchPoint = (element: Element, x: number, y: number) => ({
  identifier: 1,
  target: element,
  clientX: x,
  clientY: y,
  pageX: x,
  pageY: y,
})
const touchStart = (element: Element, x: number, y: number) => {
  const touch = touchPoint(element, x, y)
  fireEvent.touchStart(element, { touches: [touch], changedTouches: [touch], targetTouches: [touch] })
}
const touchMove = (element: Element, x: number, y: number) => {
  const touch = touchPoint(element, x, y)
  fireEvent.touchMove(element, { touches: [touch], changedTouches: [touch], targetTouches: [touch] })
}
const touchEnd = (element: Element, x: number, y: number) => {
  const touch = touchPoint(element, x, y)
  fireEvent.touchEnd(element, { touches: [], changedTouches: [touch], targetTouches: [] })
}

afterEach(async () => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Library header and filter popover', () => {
  it('renders the scope name and count, the filter and folder buttons, and keeps them at 240px', () => {
    const { container } = renderLibrary()
    const header = container.querySelector<HTMLElement>('[data-library-header]')
    expect(header).not.toBeNull()
    expect(header).toHaveClass('h-11')
    expect(screen.getByRole('button', { name: 'Course 101: Switch and list actions' })).toHaveTextContent('Course 101')
    expect(screen.getByRole('button', { name: 'Course 101: Switch and list actions' })).toHaveTextContent('6')
    expect(screen.getByRole('button', { name: 'New Folder' })).toBeInTheDocument()
    expect(filterButton()).toBeInTheDocument()
    const name = screen.getByText('Course 101')
    expect(name).toHaveClass('truncate')
    const scopeRoot = screen.getByRole('button', { name: 'Course 101: Switch and list actions' }).parentElement
    expect(scopeRoot?.className).toContain('min-w-0')
    expect(scopeRoot).not.toHaveClass('flex-1')
    expect(name.closest('button')).not.toHaveClass('w-full')

    const root = container.querySelector<HTMLElement>('[data-library-root]')
    if (!root) throw new Error('missing library root')
    root.style.width = '240px'
    expect(screen.getByRole('button', { name: 'New Folder' })).toBeVisible()
    expect(filterButton()).toBeVisible()
  })

  it('reserves 40px touch targets for header and row actions on coarse pointers', () => {
    renderLibrary({ scope: { active: true }, folderMenu: () => DEFAULT_BLANK_MENU })
    for (const name of [
      'New Folder',
      'Filter and search',
      'Clear filters and search',
      'More actions for Review',
      'More actions for Gamma',
    ]) {
      expect(screen.getByRole('button', { name })).toHaveClass('[@media(pointer:coarse)]:size-10')
    }
  })

  it('opens the scope menu from the name button', () => {
    const onSelect = vi.fn()
    renderLibrary({
      scope: { entries: [{ id: 'scope-1', label: 'Course 101', checked: true, onSelect }] },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Course 101: Switch and list actions' }))
    const item = screen.getByRole('menuitemradio', { name: 'Course 101' })
    expect(item).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(item)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('opens the filter popover with a focused search box, applies typing immediately and clears in one step', async () => {
    const onQueryChange = vi.fn()
    renderLibrary({ onQueryChange })
    fireEvent.click(filterButton())
    const search = screen.getByRole('searchbox', { name: 'Search note titles' })
    await waitFor(() => expect(search).toHaveFocus())
    fireEvent.change(search, { target: { value: 'alp' } })
    expect(onQueryChange).toHaveBeenLastCalledWith('alp')
    expect(search).toHaveValue('alp')
    await waitFor(() => expect(screen.queryByText('Beta')).not.toBeInTheDocument())
    expect(screen.getByText('Alpha')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Clear filters and search' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters and search' }))
    expect(onQueryChange).toHaveBeenLastCalledWith('')
    await waitFor(() => expect(screen.getByText('Beta')).toBeVisible())
    expect(screen.queryByRole('button', { name: 'Clear filters and search' })).not.toBeInTheDocument()
  })

  it('clears just the title on Escape before closing the filter on the next Escape', async () => {
    renderLibrary({ initialSort: 'name', initialQuery: 'alpha' })
    fireEvent.click(filterButton())
    const input = screen.getByRole('searchbox')
    await waitFor(() => expect(input).toHaveFocus())
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
    expect(input).toHaveValue('alpha')
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('')
    expect(screen.getByRole('menuitemradio', { name: 'Name' })).toBeChecked()
    await waitFor(() => expect(rowButton('Beta')).toBeVisible())
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(filterButton()).toHaveFocus()
  })

  it('clears the scope from the one-step clear button', () => {
    const onClear = vi.fn()
    renderLibrary({ scope: { active: true, onClear } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters and search' }))
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('moves from the search field into the menu items with the arrow keys', async () => {
    renderLibrary()
    fireEvent.click(filterButton())
    const search = screen.getByRole('searchbox', { name: 'Search note titles' })
    await waitFor(() => expect(search).toHaveFocus())
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(screen.getByRole('menuitemradio', { name: 'Manual order' })).toHaveFocus()
  })

  it('keeps the filter popover open while choosing a sort mode and switches to manual order', () => {
    renderLibrary()
    fireEvent.click(filterButton())
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Name' }))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(screen.getByRole('menuitemradio', { name: 'Name' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('button', { name: 'Clear filters and search' })).toBeInTheDocument()

    const rows = screen.getAllByRole('button', { name: /^(Alpha|Beta|Gamma|Delta)$/ })
    expect(rows.map((row) => row.textContent)).toEqual(['Delta', 'Gamma', 'Alpha', 'Beta'])
  })

  it('shows consumer filter groups, keeps choices open, and offers Clear all last', () => {
    const onCourse = vi.fn()
    renderLibrary({
      initialQuery: 'a',
      filterGroups: [
        {
          heading: 'Courses',
          entries: [{ id: 'course-math', label: 'Math', checked: false, onSelect: onCourse }],
        },
      ],
    })
    fireEvent.click(filterButton())
    expect(screen.getByText('Courses')).toBeInTheDocument()
    const math = screen.getByRole('menuitemradio', { name: 'Math' })
    fireEvent.click(math)
    expect(onCourse).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    const clear = screen.getByRole('menuitem', { name: 'Clear all' })
    const buttons = screen.getByRole('menu').querySelectorAll('[role^="menuitem"]')
    expect(buttons[buttons.length - 1]).toBe(clear)
  })

  it('hides the new folder entry when the library has no folders', () => {
    renderLibrary({ folders: undefined, folderMenu: undefined })
    expect(screen.queryByRole('button', { name: 'New Folder' })).not.toBeInTheDocument()
    expect(document.querySelector('[data-folder]')).toBeNull()
    expect(screen.getByText('Alpha')).toBeVisible()
  })
})

describe('Library rows, folders and empty states', () => {
  it('opens a row after a single click, marks the current row, and shows its detail and trailing action', async () => {
    const onOpen = vi.fn()
    const onTrailing = vi.fn()
    renderLibrary({
      items: [
        { id: 'note-a', title: 'Alpha', folderId: null, detail: '12/25', trailing: <button type="button" onClick={onTrailing}>Retry</button> },
        { id: 'note-b', title: 'Beta', folderId: null },
      ],
      folders: undefined,
      selectedId: 'note-a',
      onOpen,
    })
    expect(rowButton('Alpha')).toHaveAttribute('aria-current', 'true')
    expect(screen.getByText('12/25')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onTrailing).toHaveBeenCalledTimes(1)
    expect(onOpen).not.toHaveBeenCalled()

    fireEvent.click(rowButton('Beta'), { detail: 1 })
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'note-b' })))
  })

  it('shows only the matching folder content, expands collapsed folders while searching, and shows all items when the folder name matches', () => {
    renderLibrary()
    expect(screen.queryByText('Epsilon')).not.toBeInTheDocument()
    fireEvent.click(filterButton())
    const search = screen.getByRole('searchbox', { name: 'Search note titles' })

    fireEvent.change(search, { target: { value: 'epsilon' } })
    expect(screen.getByText('Epsilon')).toBeVisible()
    expect(screen.getByText('Class')).toBeVisible()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'review' } })
    expect(screen.getByText('Gamma')).toBeVisible()
    expect(screen.getByText('Delta')).toBeVisible()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
  })

  it('calls onToggleFolder when a folder is clicked and shows the empty folder placeholder', () => {
    const onToggleFolder = vi.fn()
    renderLibrary({
      folders: [
        { id: 'f1', name: 'Empty folder', collapsed: false },
        { id: 'f2', name: 'Closed', collapsed: true },
      ],
      items: [{ id: 'note-a', title: 'Alpha', folderId: null }],
      onToggleFolder,
    })
    expect(screen.getByText('Drop notes here')).toBeVisible()
    fireEvent.click(folderButton('Empty folder'))
    expect(onToggleFolder).toHaveBeenCalledWith('f1')
  })

  it('uses paper wording for an empty folder and the file drop overlay', () => {
    const onDropFiles = vi.fn()
    renderLibrary({
      kind: 'paper',
      folders: [{ id: 'f1', name: 'Empty folder', collapsed: false }],
      items: [],
      onDropFiles,
    })
    expect(screen.getByText('Drop papers here')).toBeVisible()
    const root = document.querySelector<HTMLElement>('[data-library-root]')
    if (!root) throw new Error('missing library root')
    const file = new File(['x'], 'paper.pdf', { type: 'application/pdf' })
    fireEvent.dragEnter(root, { dataTransfer: { types: ['Files'] } })
    expect(screen.getByText('Drop files to upload')).toBeVisible()
    fireEvent.drop(root, { dataTransfer: { types: ['Files'], files: [file] } })
    expect(onDropFiles).toHaveBeenCalledWith([file], null)
    expect(screen.queryByText('Drop files to upload')).not.toBeInTheDocument()
  })

  it('drops paper files onto a folder with its id and highlights only that folder', () => {
    const onDropFiles = vi.fn()
    renderLibrary({
      kind: 'paper',
      folders: [
        { id: 'f1', name: 'Reading', collapsed: false },
        { id: 'f2', name: 'Other', collapsed: false },
      ],
      items: [],
      onDropFiles,
    })
    const folder = document.querySelector<HTMLElement>('[data-folder="f1"]')
    if (!folder) throw new Error('missing folder')
    const file = new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })
    const dataTransfer = { types: ['Files'], files: [file] }

    fireEvent.dragEnter(folder, { dataTransfer })
    fireEvent.dragOver(folder, { dataTransfer })
    expect(folder).toHaveAttribute('data-drop-into', 'true')
    expect(document.querySelector('[data-folder="f2"]')).not.toHaveAttribute('data-drop-into')
    expect(screen.queryByText('Drop files to upload')).not.toBeInTheDocument()

    fireEvent.drop(folder, { dataTransfer })
    expect(onDropFiles).toHaveBeenCalledWith([file], 'f1')
    expect(folder).not.toHaveAttribute('data-drop-into')
  })

  it('passes null for paper files dropped on the blank area and keeps the panel overlay', () => {
    const onDropFiles = vi.fn()
    renderLibrary({
      kind: 'paper',
      folders: [{ id: 'f1', name: 'Reading', collapsed: false }],
      items: [],
      onDropFiles,
    })
    const blank = document.querySelector<HTMLElement>('[data-blank]')
    if (!blank) throw new Error('missing blank area')
    const file = new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })
    const dataTransfer = { types: ['Files'], files: [file] }

    fireEvent.dragEnter(blank, { dataTransfer })
    fireEvent.dragOver(blank, { dataTransfer })
    expect(screen.getByText('Drop files to upload')).toBeVisible()
    expect(document.querySelector('[data-drop-into]')).toBeNull()

    fireEvent.drop(blank, { dataTransfer })
    expect(onDropFiles).toHaveBeenCalledWith([file], null)
    expect(screen.queryByText('Drop files to upload')).not.toBeInTheDocument()
  })

  it('drops paper files onto a collapsed folder with its id', () => {
    const onDropFiles = vi.fn()
    renderLibrary({
      kind: 'paper',
      folders: [
        { id: 'f1', name: 'Reading', collapsed: false },
        { id: 'f2', name: 'Class', collapsed: true },
      ],
      items: [{ id: 'p1', title: 'Paper', folderId: 'f2' }],
      onDropFiles,
    })
    const folder = document.querySelector<HTMLElement>('[data-folder="f2"]')
    const head = document.querySelector<HTMLElement>('[data-folder-head="f2"]')
    if (!folder || !head) throw new Error('missing collapsed folder')
    const file = new File(['%PDF'], 'paper.pdf', { type: 'application/pdf' })
    const dataTransfer = { types: ['Files'], files: [file] }

    fireEvent.dragEnter(head, { dataTransfer })
    fireEvent.dragOver(head, { dataTransfer })
    expect(folder).toHaveAttribute('data-drop-into', 'true')
    expect(screen.queryByText('Drop files to upload')).not.toBeInTheDocument()

    fireEvent.drop(head, { dataTransfer })
    expect(onDropFiles).toHaveBeenCalledWith([file], 'f2')
  })

  it('keeps note file drops on the whole panel and passes only the files', () => {
    const onDropFiles = vi.fn()
    renderLibrary({
      kind: 'note',
      folders: [{ id: 'f1', name: 'Review', collapsed: false }],
      onDropFiles,
    })
    const folder = document.querySelector<HTMLElement>('[data-folder="f1"]')
    if (!folder) throw new Error('missing folder')
    const file = new File(['x'], 'note.md', { type: 'text/markdown' })
    const dataTransfer = { types: ['Files'], files: [file] }

    fireEvent.dragEnter(folder, { dataTransfer })
    fireEvent.dragOver(folder, { dataTransfer })
    expect(screen.getByText('Drop files to create a new note')).toBeVisible()
    expect(document.querySelector('[data-drop-into]')).toBeNull()

    fireEvent.drop(folder, { dataTransfer })
    expect(onDropFiles).toHaveBeenCalledWith([file])
  })

  it('shows a folder detail after its name as small truncated text', () => {
    renderLibrary({
      kind: 'paper',
      folders: [{ id: 'f1', name: 'Reading', collapsed: false, detail: 'Physics 201' }],
      items: [],
    })
    const name = screen.getByText('Reading')
    const detail = screen.getByText('Physics 201')
    expect(detail).toBeVisible()
    expect(detail).toHaveClass('text-xs')
    expect(detail).toHaveClass('truncate')
    expect(detail).toHaveAttribute('lang', 'en')
    expect(name.compareDocumentPosition(detail) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows loading, error and notice lines between the header and list', () => {
    const { rerender } = render(
      <Harness loading items={[]} folders={[]} />,
    )
    expect(screen.getByText('Loading notes…')).toBeVisible()

    rerender(<Harness loading={false} problem="Storage is down" notice="Could not move that item" items={[]} folders={[]} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Storage is down')
    expect(screen.getByText('Could not move that item')).toBeVisible()
    expect(screen.queryByText('Empty content')).not.toBeInTheDocument()

    rerender(<Harness problem={undefined} notice={undefined} items={[]} folders={[]} />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Empty content')).toBeVisible()
  })

  it('shows no-match empty state with a clear conditions action when narrowed', () => {
    renderLibrary({ items: [], folders: [], initialQuery: 'zzz' })
    expect(screen.getByText('No matching items')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Clear conditions' }))
    expect(screen.getByText('Empty content')).toBeVisible()
  })

  it('renders footer content before the 56px blank right-click area', () => {
    renderLibrary({ footerContent: <p>Unfinished tasks</p> })
    const footer = screen.getByText('Unfinished tasks')
    const blank = document.querySelector<HTMLElement>('[data-blank]')
    if (!blank) throw new Error('missing blank area')
    expect(blank).toHaveClass('h-14')
    expect(footer.compareDocumentPosition(blank) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('Library rename', () => {
  it('opens on the first click of a double click and starts rename on the second', async () => {
    const onOpen = vi.fn()
    const onRename = vi.fn()
    renderLibrary({ onOpen, onRename })
    const row = rowButton('Alpha')
    fireEvent.click(row, { detail: 1 })
    expect(onOpen).toHaveBeenCalledTimes(1)
    fireEvent.click(row, { detail: 2 })
    fireEvent.doubleClick(row)
    const input = await screen.findByRole('textbox', { name: 'New name' })
    expect(input).toHaveValue('Alpha')
    expect(input).toHaveFocus()
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('keeps the focused rename input across note loading rerenders', async () => {
    const onRename = vi.fn()
    const props = { onRename, items: DEFAULT_ITEMS, folders: DEFAULT_FOLDERS }
    const { rerender } = render(<Harness {...props} />)
    fireEvent.keyDown(rowButton('Alpha'), { key: 'F2' })
    const input = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.change(input, { target: { value: 'Draft' } })
    expect(input).toHaveFocus()

    rerender(<Harness {...props} loading />)
    const loadingInput = screen.getByRole('textbox', { name: 'New name' })
    expect(loadingInput).toHaveValue('Draft')
    expect(loadingInput).toHaveFocus()

    rerender(<Harness {...props} loading={false} />)
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveFocus()
  })

  it('saves on Enter, on blur and ignores Enter while composing', async () => {
    const onRename = vi.fn().mockResolvedValue(undefined)
    renderLibrary({ onRename })
    const row = rowButton('Alpha')
    fireEvent.keyDown(row, { key: 'F2' })
    const input = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.change(input, { target: { value: 'Renamed' } })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(onRename).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('Renamed')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onRename).toHaveBeenCalledWith('note-a', 'Renamed'))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument())

    fireEvent.keyDown(rowButton('Beta'), { key: 'F2' })
    const second = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.change(second, { target: { value: 'Blurred' } })
    fireEvent.blur(second)
    await waitFor(() => expect(onRename).toHaveBeenCalledWith('note-b', 'Blurred'))
  })

  it('cancels on Escape without saving', async () => {
    const onRename = vi.fn()
    renderLibrary({ onRename })
    fireEvent.keyDown(rowButton('Alpha'), { key: 'F2' })
    const input = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.change(input, { target: { value: 'Draft' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
    expect(onRename).not.toHaveBeenCalled()
  })

  it('keeps the typed value and shows the reason when saving the new name fails', async () => {
    const onRename = vi.fn().mockRejectedValue(new Error('Name taken'))
    renderLibrary({ onRename })
    fireEvent.keyDown(rowButton('Alpha'), { key: 'F2' })
    const input = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.change(input, { target: { value: 'Taken' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save the new name.')
    expect(alert).toHaveTextContent('Name taken')
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('Taken')
  })

  it('renames a folder from the menu handle and cancels on Escape', async () => {
    const onRenameFolder = vi.fn()
    const { ref } = renderLibrary({ onRenameFolder })
    act(() => ref.current?.startRename('f1'))
    const input = await screen.findByRole('textbox', { name: 'New name' })
    expect(input).toHaveValue('Review')
    fireEvent.change(input, { target: { value: 'Reading' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onRenameFolder).toHaveBeenCalledWith('f1', 'Reading'))
  })
})

describe('Library folder creation', () => {
  it('creates a folder from a rename row and cancels when left empty or escaped', async () => {
    const onCreateFolder = vi.fn().mockResolvedValue(undefined)
    const { ref } = renderLibrary({ onCreateFolder })

    fireEvent.click(screen.getByRole('button', { name: 'New Folder' }))
    const input = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.change(input, { target: { value: 'Fresh' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith('Fresh', undefined))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument())

    act(() => ref.current?.startCreateFolder())
    const second = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.keyDown(second, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()

    act(() => ref.current?.startCreateFolder())
    const third = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.blur(third)
    expect(screen.queryByRole('textbox', { name: 'New name' })).not.toBeInTheDocument()
    expect(onCreateFolder).toHaveBeenCalledTimes(1)
  })

  it('keeps the name and shows the reason when creating a folder fails', async () => {
    const onCreateFolder = vi.fn().mockRejectedValue(new Error('Folder exists'))
    renderLibrary({ onCreateFolder })
    fireEvent.click(screen.getByRole('button', { name: 'New Folder' }))
    const input = await screen.findByRole('textbox', { name: 'New name' })
    fireEvent.change(input, { target: { value: 'Existing' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not create the folder.')
    expect(alert).toHaveTextContent('Folder exists')
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('Existing')
  })
})

describe('Library selection', () => {
  it('enters multi-select on Ctrl click, toggles on click and Space, and exits with Done or Escape', async () => {
    const onOpen = vi.fn()
    const { ref } = renderLibrary({ onOpen })
    fireEvent.click(rowButton('Beta'), { ctrlKey: true, detail: 1 })
    expect(screen.getByRole('checkbox', { name: 'Select Beta' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('1 selected')).toBeVisible()

    fireEvent.click(rowButton('Alpha'))
    expect(screen.getByRole('checkbox', { name: 'Select Alpha' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('2 selected')).toBeVisible()
    expect(onOpen).not.toHaveBeenCalled()

    fireEvent.keyDown(rowButton('Alpha'), { key: ' ' })
    expect(screen.getByRole('checkbox', { name: 'Select Alpha' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText('1 selected')).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(document.querySelector<HTMLElement>('[data-list]')).toHaveFocus()

    act(() => ref.current?.startSelect(['note-a']))
    fireEvent.keyDown(rowButton('Alpha'), { key: 'Escape' })
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(document.querySelector<HTMLElement>('[data-list]')).toHaveFocus()
  })

  it('extends a Shift range across the visible rows, skipping collapsed folder contents', () => {
    renderLibrary()
    fireEvent.click(rowButton('Gamma'), { ctrlKey: true, detail: 1 })
    const beta = rowButton('Beta')
    fireEvent.click(beta, { shiftKey: true, detail: 1 })
    expect(screen.getByText('4 selected')).toBeVisible()
    for (const title of ['Gamma', 'Delta', 'Alpha', 'Beta']) {
      expect(screen.getByRole('checkbox', { name: `Select ${title}` })).toHaveAttribute('aria-checked', 'true')
    }
    expect(screen.queryByRole('checkbox', { name: 'Select Epsilon' })).not.toBeInTheDocument()
  })

  it.each(['checkbox click', 'checkbox space', 'row space'])('extends from the initial anchor with Shift and %s', async (method) => {
    const user = userEvent.setup()
    const { ref } = renderLibrary()
    act(() => ref.current?.startSelect())
    const check = (title: string) => screen.getByRole('checkbox', { name: `Select ${title}` })
    check('Gamma').focus()
    await user.keyboard('[Space]')
    await user.keyboard('{Shift>}')
    if (method === 'checkbox click') {
      await user.click(check('Beta'))
    } else {
      const target = method === 'row space' ? rowButton('Beta') : check('Beta')
      target.focus()
      await user.keyboard('[Space]')
    }
    expect(screen.getByText('4 selected')).toBeVisible()
    await user.click(rowButton('Delta'))
    await user.keyboard('{/Shift}')
    expect(screen.getByText('2 selected')).toBeVisible()
    expect(check('Gamma')).toBeChecked()
    expect(check('Delta')).toBeChecked()
  })

  it('only toggles matching folder members and preserves prior hidden selections', () => {
    const { ref } = renderLibrary({ initialQuery: 'Gamma' })
    act(() => ref.current?.startSelect())
    const folder = screen.getByRole('checkbox', { name: 'Select Review' })
    fireEvent.click(folder)
    expect(screen.getByText('1 selected')).toBeVisible()
    expect(folder).toBeChecked()
    act(() => ref.current?.startSelect(['note-d']))
    expect(folder).toHaveAttribute('aria-checked', 'false')
    fireEvent.keyDown(folderButton('Review'), { key: ' ' })
    expect(screen.getByText('2 selected, 1 hidden')).toBeVisible()
    fireEvent.click(folder)
    expect(screen.getByText('1 selected, 1 hidden')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for selected items' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select all' }))
    expect(screen.getByText('2 selected, 1 hidden')).toBeVisible()
  })

  it('counts a matching pinned member once and includes it in the folder checkbox', () => {
    const { ref } = renderLibrary({ items: [{ id: 'pin', title: 'Pinned', folderId: 'f1', pinned: true }] })
    act(() => ref.current?.startSelect())
    expect(folderButton('Review')).toHaveTextContent('Review1')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Review' }))
    expect(screen.getByRole('checkbox', { name: 'Select Pinned' })).toBeChecked()
  })

  it('gives the folder checkbox a 40px touch target around the 16px mark', () => {
    const { ref } = renderLibrary()
    act(() => ref.current?.startSelect())
    const check = screen.getByRole('checkbox', { name: 'Select Review' })
    expect(check).toHaveClass('[@media(pointer:coarse)]:size-10')
    expect(check.firstElementChild).toHaveClass('size-4')
  })

  it('checks a folder group with its indeterminate state and selects all from the footer menu', () => {
    const { ref } = renderLibrary()
    act(() => ref.current?.startSelect(['note-c']))
    const folderCheck = screen.getByRole('checkbox', { name: 'Select Review' })
    expect(folderCheck).toHaveAttribute('aria-checked', 'mixed')
    fireEvent.click(folderCheck)
    expect(screen.getByRole('checkbox', { name: 'Select Review' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: 'Select Gamma' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('checkbox', { name: 'Select Delta' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Review' }))
    expect(screen.getByRole('checkbox', { name: 'Select Review' })).toHaveAttribute('aria-checked', 'false')

    act(() => ref.current?.startSelect([]))
    fireEvent.click(screen.getByRole('button', { name: 'Actions for selected items' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Select all' }))
    expect(screen.getByText('6 selected')).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'Select Review' })).toHaveAttribute('aria-checked', 'true')
  })

  it('counts selected rows hidden by the filter', () => {
    const { ref } = renderLibrary()
    act(() => ref.current?.startSelect(['note-a', 'note-e']))
    expect(screen.getByText('2 selected')).toBeVisible()
    fireEvent.click(filterButton())
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search note titles' }), {
      target: { value: 'alpha' },
    })
    expect(screen.getByText('2 selected, 1 hidden')).toBeVisible()
  })

  const folderMenu = (id: string): MenuEntry[] => [
    { id: 'folder-action', label: `Folder action ${id}`, onSelect: vi.fn() },
  ]

  it('opens the nested note menu on right-click even when its folder has actions', () => {
    renderLibrary({ folderMenu })
    fireEvent.contextMenu(screen.getByText('Gamma'))
    expect(screen.getByRole('menu')).toHaveTextContent('Items note-c')
  })

  it.each(['right-click', 'more'])('runs batch actions from the nested %s menu', (trigger) => {
    const onAction = vi.fn()
    renderLibrary({
      folderMenu,
      itemMenu: (ids, context) => [
        { id: 'move', label: 'Move', onSelect: () => onAction(ids, context?.selecting) },
      ],
    })
    fireEvent.click(rowButton('Gamma'), { ctrlKey: true })
    fireEvent.click(rowButton('Delta'))
    if (trigger === 'right-click') fireEvent.contextMenu(rowButton('Delta'))
    else fireEvent.click(screen.getByRole('button', { name: 'More actions for Delta' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }))
    expect(onAction).toHaveBeenCalledWith(['note-c', 'note-d'], true)
  })

  it('opens folder actions on the heading and list actions in empty folder space', () => {
    renderLibrary({ folderMenu })
    fireEvent.contextMenu(folderButton('Review'))
    expect(screen.getByRole('menu')).toHaveTextContent('Folder action f1')
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    fireEvent.contextMenu(screen.getByText('Drop notes here'))
    expect(screen.getByRole('menu')).toHaveTextContent('Refresh list')
  })

  it('right-clicks a selected row for all selected rows and clears the selection for an unselected row', () => {
    const itemMenu = vi.fn((ids: string[]): MenuEntry[] => [
      { id: 'act', label: `Act ${ids.join(',')}`, onSelect: vi.fn() },
    ])
    const { ref } = renderLibrary({ itemMenu })
    act(() => ref.current?.startSelect(['note-a', 'note-b']))
    fireEvent.contextMenu(rowButton('Alpha'), { clientX: 10, clientY: 10 })
    expect(screen.getByRole('menuitem', { name: 'Act note-a,note-b' })).toBeVisible()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.getByText('2 selected')).toBeVisible()

    fireEvent.contextMenu(rowButton('Gamma'), { clientX: 10, clientY: 10 })
    expect(screen.getByRole('menuitem', { name: 'Act note-c' })).toBeVisible()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New Note' })).toBeVisible()
  })

  it('opens the focused row menu with Shift+F10 and the blank menu on empty space', () => {
    const itemMenu = (ids: string[]): MenuEntry[] => [
      { id: 'act', label: `Act ${ids.join(',')}`, onSelect: vi.fn() },
    ]
    renderLibrary({
      itemMenu,
      blankMenu: [{ id: 'blank', label: 'Blank action', onSelect: vi.fn() }],
    })
    const alpha = rowButton('Alpha')
    alpha.focus()
    fireEvent.keyDown(alpha, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menuitem', { name: 'Act note-a' })).toBeVisible()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })

    const list = document.querySelector<HTMLElement>('[data-list]')
    if (!list) throw new Error('missing list')
    fireEvent.contextMenu(list, { clientX: 30, clientY: 30 })
    expect(screen.getByRole('menu', { name: 'List actions' })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: 'Blank action' })).toBeVisible()
  })
})

describe('Library drag and drop', () => {
  afterEach(async () => {
    vi.useRealTimers()
    await dragClickGuardLifted()
  })

  const rects = () => ({
    '[data-row="note-a"]': box(0, 200, 200, 44),
    '[data-row="note-b"]': box(0, 250, 200, 44),
    '[data-row="note-c"]': box(16, 60, 184, 44),
    '[data-row="note-d"]': box(16, 110, 184, 44),
    '[data-row="note-p"]': box(0, 10, 200, 44),
    '[data-folder="f1"]': box(0, 50, 200, 120),
    '[data-folder-head="f1"]': box(0, 50, 200, 44),
    '[data-folder="f2"]': box(0, 300, 200, 44),
    '[data-folder-head="f2"]': box(0, 300, 200, 44),
    '[data-folder="f3"]': box(0, 350, 200, 44),
    '[data-folder-head="f3"]': box(0, 350, 200, 44),
  })

  function scrollingList() {
    const list = document.querySelector<HTMLElement>('[data-list]')!
    list.style.overflowY = 'auto'
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this === list) return box(0, 0, 200, 340)
      for (const [selector, rect] of Object.entries(rects())) {
        if (this.matches(selector)) return box(rect.left, rect.top - list.scrollTop, rect.width, rect.height)
      }
      return box(0, 0, 0, 0)
    })
    return list
  }

  it.each(['mouse', 'touch'])('tracks the folder under a stationary %s after scrolling', (pointer) => {
    vi.useFakeTimers()
    const onDrop = vi.fn()
    renderLibrary({ onDrop })
    const list = scrollingList()
    const alpha = rowButton('Alpha')
    if (pointer === 'touch') {
      touchStart(alpha, 20, 220)
      act(() => vi.advanceTimersByTime(400))
      touchMove(alpha, 20, 320)
    } else {
      press(alpha, 20, 220)
      moveTo(20, 230)
      moveTo(20, 320)
    }
    expect(document.querySelector('[data-drop-into]')).toHaveAttribute('data-folder', 'f2')
    list.scrollTop = 50
    fireEvent.scroll(list)
    expect(document.querySelector('[data-drop-into]')).toHaveAttribute('data-folder', 'f3')
    if (pointer === 'touch') touchEnd(alpha, 20, 320)
    else release(20, 320)
    expect(onDrop).toHaveBeenCalledWith({ type: 'into-folder', ids: ['note-a'], folderId: 'f3' })
  })

  it('previews and saves the visible paper row after scrolling', () => {
    const onDrop = vi.fn()
    renderLibrary({ kind: 'paper', folders: undefined, items: DEFAULT_ITEMS.slice(0, 2), onDrop })
    const list = scrollingList()
    press(rowButton('Beta'), 20, 270)
    moveTo(20, 258)
    moveTo(20, 155)
    list.scrollTop = 50
    fireEvent.scroll(list)
    expect(document.querySelector('[data-row="note-a"] [data-drop-line="before"]')).toBeVisible()
    release(20, 155)
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({
      target: { id: 'note-a', placement: 'before' },
      order: ['note-b', 'note-a'],
    }))
  })

  it('sorts folders at the insertion line after scrolling', () => {
    const onDrop = vi.fn()
    renderLibrary({ onDrop })
    const list = scrollingList()
    press(folderButton('Review'), 20, 70)
    moveTo(20, 80)
    moveTo(20, 330)
    list.scrollTop = 50
    fireEvent.scroll(list)
    expect(document.querySelector('[data-folder="f3"] [data-drop-line="after"]')).toBeVisible()
    release(20, 330)
    expect(onDrop).toHaveBeenCalledWith({ type: 'folders', order: ['f2', 'f3', 'f1'] })
  })

  it('ignores folder targets clipped outside the visible list', () => {
    placeRects({ ...rects(), '[data-list]': box(0, 0, 200, 300) })
    const onDrop = vi.fn()
    renderLibrary({ onDrop })
    press(folderButton('Review'), 20, 70)
    moveTo(20, 80)
    moveTo(20, 330)
    expect(document.querySelector('[data-drop-line]')).toBeNull()
    release(20, 330)
    expect(onDrop).not.toHaveBeenCalled()
  })

  it('starts a mouse drag only after 6px and ignores presses on action buttons', () => {
    placeRects(rects())
    const onDrop = vi.fn()
    renderLibrary({ onDrop })

    press(rowButton('Beta'), 20, 270)
    moveTo(23, 272)
    release(23, 272)
    expect(onDrop).not.toHaveBeenCalled()

    press(screen.getByRole('button', { name: 'New Folder' }), 20, 20)
    moveTo(20, 280)
    release(20, 280)
    expect(onDrop).not.toHaveBeenCalled()
  })

  it('starts a touch drag after a 400ms hold and treats movement beyond 8px earlier as scrolling', () => {
    vi.useFakeTimers()
    placeRects(rects())
    const onDrop = vi.fn()
    const onOpen = vi.fn()
    renderLibrary({ onDrop, onOpen })

    const beta = rowButton('Beta')
    touchStart(beta, 20, 270)
    touchMove(beta, 20, 265)
    act(() => vi.advanceTimersByTime(430))
    touchMove(beta, 20, 205)
    touchEnd(beta, 20, 205)
    expect(onDrop).toHaveBeenCalledWith({
      type: 'items',
      ids: ['note-b'],
      folderId: null,
      order: ['note-p', 'note-c', 'note-d', 'note-e', 'note-b', 'note-a'],
      from: 'manual',
      target: { id: 'note-a', placement: 'before' },
    })
    expect(onOpen).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(60))
    onDrop.mockClear()

    const second = rowButton('Beta')
    touchStart(second, 20, 270)
    touchMove(second, 20, 258)
    act(() => vi.advanceTimersByTime(430))
    touchMove(second, 20, 205)
    touchEnd(second, 20, 205)
    expect(onDrop).not.toHaveBeenCalled()
  })

  it('suppresses native long-press menus during a nested touch drag', () => {
    vi.useFakeTimers()
    try {
      placeRects(rects())
      const onDrop = vi.fn()
      renderLibrary({ onDrop, folderMenu: () => DEFAULT_BLANK_MENU })
      const row = rowButton('Delta')
      touchStart(row, 40, 130)
      act(() => {
        vi.advanceTimersByTime(430)
      })
      fireEvent.contextMenu(row, { clientX: 40, clientY: 130 })
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      touchMove(row, 40, 65)
      touchEnd(row, 40, 65)
      expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ ids: ['note-d'], folderId: 'f1' }))
      act(() => {
        vi.advanceTimersByTime(60)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does nothing after a long press released without moving and ignores contextmenus while dragging', () => {
    vi.useFakeTimers()
    placeRects(rects())
    const onDrop = vi.fn()
    const onOpen = vi.fn()
    renderLibrary({ onDrop, onOpen })
    const beta = rowButton('Beta')
    touchStart(beta, 20, 270)
    act(() => vi.advanceTimersByTime(430))
    fireEvent.contextMenu(beta, { clientX: 20, clientY: 270 })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    touchEnd(beta, 20, 270)
    fireEvent.click(beta)
    expect(onDrop).not.toHaveBeenCalled()
    expect(onOpen).not.toHaveBeenCalled()

    act(() => vi.advanceTimersByTime(60))
    const alpha = rowButton('Alpha')
    press(alpha, 20, 220)
    moveTo(20, 208)
    moveTo(20, 285)
    fireEvent.contextMenu(rowButton('Beta'), { clientX: 20, clientY: 270 })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    release(20, 285)
    expect(onDrop).toHaveBeenCalled()
  })

  it('keeps hidden rows in place when dragging across folders in a search', () => {
    placeRects(rects())
    const onDrop = vi.fn()
    renderLibrary({
      initialQuery: 'match',
      items: [
        { id: 'note-c', title: 'Match 1', folderId: 'f1' },
        { id: 'note-d', title: 'Hidden', folderId: 'f1' },
        { id: 'note-b', title: 'Match 2', folderId: 'f2' },
      ],
      onDrop,
    })
    press(rowButton('Match 2'), 40, 270)
    moveTo(40, 258)
    moveTo(40, 65)
    release(40, 65)
    expect(onDrop).toHaveBeenCalledWith({
      type: 'items', ids: ['note-b'], folderId: 'f1', order: ['note-b', 'note-d', 'note-c'], from: 'manual',
      target: { id: 'note-c', placement: 'before' },
    })
  })

  it('drops a row before another row and shows the insertion line', () => {
    placeRects(rects())
    const onDrop = vi.fn()
    renderLibrary({ onDrop })
    press(rowButton('Beta'), 20, 270)
    moveTo(20, 258)
    moveTo(20, 205)
    expect(document.querySelector('[data-row="note-a"] [data-drop-line="before"]')).not.toBeNull()
    release(20, 205)
    expect(onDrop).toHaveBeenCalledWith({
      type: 'items',
      ids: ['note-b'],
      folderId: null,
      order: ['note-p', 'note-c', 'note-d', 'note-e', 'note-b', 'note-a'],
      from: 'manual',
      target: { id: 'note-a', placement: 'before' },
    })
  })

  it('drops a row into a folder and a folder between folders', () => {
    placeRects(rects())
    const onDrop = vi.fn()
    const { rerender } = renderLibrary({ onDrop })

    press(rowButton('Alpha'), 20, 220)
    moveTo(20, 208)
    moveTo(20, 320)
    expect(document.querySelector('[data-folder="f2"][data-drop-into="true"]')).not.toBeNull()
    release(20, 320)
    expect(onDrop).toHaveBeenLastCalledWith({ type: 'into-folder', ids: ['note-a'], folderId: 'f2' })

    onDrop.mockClear()
    rerender(<Harness onDrop={onDrop} />)
    placeRects(rects())
    press(screen.getByRole('button', { name: /^Review/ }), 20, 70)
    moveTo(20, 60)
    moveTo(20, 330)
    expect(document.querySelector('[data-folder="f2"] [data-drop-line="after"]')).not.toBeNull()
    release(20, 330)
    expect(onDrop).toHaveBeenLastCalledWith({ type: 'folders', order: ['f2', 'f1', 'f3'] })
  })

  it('drags all selected rows together and shows their count on the drag preview', () => {
    placeRects(rects())
    const onDrop = vi.fn()
    const { ref } = renderLibrary({ onDrop })
    act(() => ref.current?.startSelect(['note-a', 'note-b']))
    press(rowButton('Alpha'), 20, 220)
    moveTo(20, 208)
    const overlay = document.querySelector<HTMLElement>('[data-library-drag-overlay]')
    if (!overlay) throw new Error('missing drag preview')
    expect(overlay.parentElement).toHaveStyle({ pointerEvents: 'none' })
    expect(within(overlay).getByText('2')).toBeVisible()
    moveTo(20, 145)
    release(20, 145)
    expect(onDrop).toHaveBeenLastCalledWith({
      type: 'items',
      ids: ['note-a', 'note-b'],
      folderId: 'f1',
      order: ['note-p', 'note-c', 'note-d', 'note-a', 'note-b', 'note-e'],
      from: 'manual',
      target: { id: 'note-d', placement: 'after' },
    })
  })

  it('previews and drops before a pinned row', () => {
    placeRects(rects())
    const onDrop = vi.fn()
    renderLibrary({ onDrop })
    press(rowButton('Beta'), 20, 270)
    moveTo(20, 258)
    moveTo(20, 25)
    expect(document.querySelector('[data-row="note-p"] [data-drop-line="before"]')).toBeVisible()
    release(20, 25)
    expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({
      target: { id: 'note-p', placement: 'before' },
      order: ['note-b', 'note-p', 'note-c', 'note-d', 'note-e', 'note-a'],
    }))
  })

  it('cancels with Escape or touch cancel', () => {
    vi.useFakeTimers()
    placeRects(rects())
    const onDrop = vi.fn()
    renderLibrary({ onDrop })
    press(rowButton('Beta'), 20, 270)
    moveTo(20, 258)
    moveTo(20, 205)
    expect(document.querySelector('[data-drop-line]')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' })
    release(20, 205)
    expect(onDrop).not.toHaveBeenCalled()
    expect(document.querySelector('[data-drop-line]')).toBeNull()

    const beta = rowButton('Beta')
    touchStart(beta, 20, 270)
    act(() => vi.advanceTimersByTime(430))
    touchMove(beta, 20, 205)
    fireEvent.touchCancel(beta)
    touchEnd(beta, 20, 205)
    expect(onDrop).not.toHaveBeenCalled()
    expect(document.querySelector('[data-drop-line]')).toBeNull()
  })

  it('does not open the row when the click that ends a drag fires', async () => {
    placeRects(rects())
    const onOpen = vi.fn()
    const onDrop = vi.fn()
    renderLibrary({ onOpen, onDrop })
    const alpha = rowButton('Alpha')
    press(alpha, 20, 220)
    moveTo(20, 208)
    moveTo(20, 285)
    release(20, 285)
    fireEvent.click(rowButton('Alpha'))
    expect(onOpen).not.toHaveBeenCalled()
    expect(onDrop).toHaveBeenCalled()
  })

  it('computes the order from the sorted list and reports the previous sort mode', () => {
    placeRects(rects())
    const onDrop = vi.fn()
    renderLibrary({ onDrop, initialSort: 'name' })
    press(rowButton('Beta'), 20, 270)
    moveTo(20, 258)
    moveTo(20, 205)
    release(20, 205)
    expect(onDrop).toHaveBeenCalledWith({
      type: 'items',
      ids: ['note-b'],
      folderId: null,
      order: ['note-p', 'note-d', 'note-c', 'note-e', 'note-b', 'note-a'],
      from: 'name',
      target: { id: 'note-a', placement: 'before' },
    })
  })

  it('drags with Alt+Arrow on the focused row or folder and announces the new position', () => {
    const onDrop = vi.fn()
    renderLibrary({ onDrop })
    const alpha = rowButton('Alpha')
    alpha.focus()
    fireEvent.keyDown(alpha, { key: 'ArrowDown', altKey: true })
    expect(onDrop).toHaveBeenLastCalledWith({
      type: 'items',
      ids: ['note-a'],
      folderId: null,
      order: ['note-p', 'note-c', 'note-d', 'note-e', 'note-b', 'note-a'],
      from: 'manual',
      target: { id: 'note-b', placement: 'after' },
    })
    expect(document.querySelector('[data-library-announcement]')).toHaveTextContent('Moved Alpha to position 5 of 5')

    const review = screen.getByRole('button', { name: /^Review/ })
    review.focus()
    fireEvent.keyDown(review, { key: 'ArrowDown', altKey: true })
    expect(onDrop).toHaveBeenLastCalledWith({ type: 'folders', order: ['f2', 'f1', 'f3'] })
    expect(document.querySelector('[data-library-announcement]')).toHaveTextContent('Moved Review to position 2 of 3')
  })
})

describe('Library footer and messages', () => {
  it('calls primary and trash actions from the footer', () => {
    const onPrimary = vi.fn()
    const onOpenTrash = vi.fn()
    renderLibrary({ primary: { label: 'New Note', icon: <Plus aria-hidden="true" />, onSelect: onPrimary, onboarding: 'new-note' }, onOpenTrash })
    const primary = screen.getByRole('button', { name: 'New Note' })
    expect(primary).toHaveAttribute('data-onboarding', 'new-note')
    fireEvent.click(primary)
    expect(onPrimary).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    expect(onOpenTrash).toHaveBeenCalledTimes(1)
  })

  it('keeps the folder menu on folders and highlights the located folder', () => {
    const onFolderAction = vi.fn()
    renderLibrary({
      folderMenu: (id) => [{ id: `folder-${id}`, label: `Folder action ${id}`, onSelect: onFolderAction }],
      highlightFolderId: 'f1',
    })
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Review' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Folder action f1' }))
    expect(onFolderAction).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-folder-head="f1"]')?.className).toContain('ring-ring')
  })

  it('marks a busy list with aria-busy', () => {
    const { container } = renderLibrary({ busy: true })
    expect(container.querySelector('[data-library-root]')).toHaveAttribute('aria-busy', 'true')
  })
})

describe('Library study card', () => {
  const hover = (element: Element) => fireEvent.pointerOver(element, { pointerType: 'mouse' })
  const leave = (element: Element, relatedTarget: EventTarget = document.body) =>
    fireEvent.pointerOut(element, { pointerType: 'mouse', relatedTarget })
  const advance = (ms: number) => {
    act(() => {
      vi.advanceTimersByTime(ms)
    })
  }

  it.each(['note', 'paper'] as const)('opens %s progress from either row menu in a drawer and restores row focus', (kind) => {
    vi.useFakeTimers()
    const onClose = vi.fn()
    const onOpen = vi.fn()
    render(
      <MobileDrawer isOpen onClose={onClose}>
        <Harness kind={kind} onOpen={onOpen} renderCard={(id) => <span>Summary {id}</span>} />
      </MobileDrawer>,
    )
    const row = rowButton('Beta')
    const trigger = screen.getByRole('button', { name: 'More actions for Beta' })
    for (const source of ['touch', 'context']) {
      if (source === 'touch') {
        fireEvent.pointerDown(trigger, { pointerType: 'touch' })
        fireEvent.click(trigger)
      } else fireEvent.contextMenu(row)
      fireEvent.click(screen.getByRole('menuitem', { name: 'Reading progress' }))
      const dialog = screen.getByRole('dialog', { name: 'Reading progress' })
      expect(within(dialog).getByText('Summary note-b')).toBeVisible()
      if (source === 'touch') fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      else fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(dialog).not.toBeInTheDocument()
      expect(row).toHaveFocus()
      advance(HOVER_CARD_DELAY_MS)
      expect(screen.queryByText('Summary note-b')).not.toBeInTheDocument()
    }
    expect(onClose).not.toHaveBeenCalled()
    expect(onOpen).not.toHaveBeenCalled()
  })

  it('appears after the delay, stays outside the row with pointer events off, switches rows directly and hides on leave', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')
    const beta = rowButton('Beta')

    hover(alpha)
    expect(renderCard).not.toHaveBeenCalled()
    advance(HOVER_CARD_DELAY_MS - 1)
    expect(renderCard).not.toHaveBeenCalled()
    advance(1)

    const card = screen.getByRole('tooltip')
    expect(card).toHaveTextContent('Card note-a')
    expect(card).toHaveClass('pointer-events-none')
    expect(renderCard).toHaveBeenLastCalledWith('note-a')
    expect(alpha).toHaveAttribute('aria-describedby', card.id)
    expect(document.body).toContainElement(card)

    hover(beta)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-b')
    expect(beta).toHaveAttribute('aria-describedby', card.id)
    expect(alpha).not.toHaveAttribute('aria-describedby')
    expect(renderCard).toHaveBeenLastCalledWith('note-b')

    leave(beta)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(beta).not.toHaveAttribute('aria-describedby')
  })

  it('cancels a pending card when the pointer leaves before the delay and never shows on touch', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')

    hover(alpha)
    advance(HOVER_CARD_DELAY_MS - 100)
    leave(alpha)
    advance(1000)
    expect(renderCard).not.toHaveBeenCalled()

    fireEvent.pointerOver(alpha, { pointerType: 'touch' })
    advance(1000)
    expect(renderCard).not.toHaveBeenCalled()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('hides immediately on press and does not come back until the pointer moves to another row', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')
    const beta = rowButton('Beta')

    hover(alpha)
    advance(300)
    fireEvent.pointerDown(alpha)
    advance(1000)
    expect(renderCard).not.toHaveBeenCalled()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    hover(alpha)
    advance(1000)
    expect(renderCard).not.toHaveBeenCalled()

    hover(beta)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-b')
  })

  it('hides when a row is right-clicked or a menu opens and stays hidden while the menu is open', async () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')
    const beta = rowButton('Beta')

    hover(alpha)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    fireEvent.contextMenu(alpha)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    advance(1000)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()

    leave(alpha, beta)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-b')

    fireEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    hover(alpha)
    advance(1000)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('hides when the list scrolls and does not reopen on the same row', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')
    const beta = rowButton('Beta')

    hover(alpha)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    const list = document.querySelector<HTMLElement>('[data-list]')
    if (!list) throw new Error('missing list')
    fireEvent.scroll(list)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    hover(alpha)
    advance(1000)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    hover(beta)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-b')
  })

  it('hides during selection and rename and does not show while either is active', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    const { ref } = renderLibrary({ renderCard, onRename: vi.fn() })
    const alpha = rowButton('Alpha')
    const beta = rowButton('Beta')

    hover(alpha)
    advance(HOVER_CARD_DELAY_MS)
    act(() => ref.current?.startSelect(['note-a']))
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    hover(beta)
    advance(1000)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    act(() => ref.current?.exitSelection())

    hover(beta)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-b')
    act(() => ref.current?.startRename('note-b'))
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    hover(alpha)
    advance(1000)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('shows for keyboard focus after the delay, links the row to the card and closes on Escape or blur', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')

    fireEvent.keyDown(document, { key: 'Tab' })
    act(() => alpha.focus())
    expect(renderCard).not.toHaveBeenCalled()
    advance(HOVER_CARD_DELAY_MS)
    const card = screen.getByRole('tooltip')
    expect(card).toHaveTextContent('Card note-a')
    expect(alpha).toHaveAttribute('aria-describedby', card.id)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(alpha).not.toHaveAttribute('aria-describedby')

    act(() => alpha.blur())
    fireEvent.keyDown(document, { key: 'Tab' })
    act(() => alpha.focus())
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    act(() => alpha.blur())
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    fireEvent.pointerDown(alpha)
    act(() => alpha.focus())
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('hides for a keyboard-opened context menu and keeps the card closed while it is open', async () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')

    fireEvent.keyDown(document, { key: 'Tab' })
    act(() => alpha.focus())
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-a')

    fireEvent.keyDown(alpha, { key: 'ContextMenu' })
    expect(screen.getByRole('menu', { name: 'More actions' })).toBeInTheDocument()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    advance(1000)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('hides for a keyboard-opened row actions menu and keeps the card closed while it is open', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')
    const actions = screen.getByRole('button', { name: 'More actions for Alpha' })

    fireEvent.keyDown(document, { key: 'Tab' })
    act(() => alpha.focus())
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-a')

    fireEvent.keyDown(actions, { key: 'Tab' })
    act(() => actions.focus())
    expect(document.querySelector('[data-library-card]')).toHaveTextContent('Card note-a')

    fireEvent.click(actions)
    expect(screen.getByRole('menu', { name: 'More actions' })).toBeInTheDocument()
    expect(document.querySelector('[data-library-card]')).toBeNull()
    advance(1000)
    expect(document.querySelector('[data-library-card]')).toBeNull()
  })

  it('keeps the card when content outside the list scrolls and hides when an ancestor of the list scrolls', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')

    hover(alpha)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    const content = document.createElement('div')
    document.body.appendChild(content)
    fireEvent.scroll(content)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Card note-a')
    content.remove()

    fireEvent.scroll(document)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('hides on Escape while letting the key reach an outer handler', () => {
    vi.useFakeTimers()
    const renderCard = vi.fn((id: string) => <div>Card {id}</div>)
    renderLibrary({ renderCard })
    const alpha = rowButton('Alpha')

    hover(alpha)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    const input = document.createElement('input')
    document.body.appendChild(input)
    const onKeyDown = vi.fn()
    input.addEventListener('keydown', onKeyDown)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(onKeyDown).toHaveBeenCalledTimes(1)
    expect((onKeyDown.mock.calls[0][0] as KeyboardEvent).defaultPrevented).toBe(false)
    input.remove()
  })

  it('listens for Escape only while the card is pending or shown', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    vi.useFakeTimers()
    renderLibrary({ renderCard: (id: string) => <div>Card {id}</div> })
    const keyAdds = () => addSpy.mock.calls.filter(([type]) => type === 'keydown').length
    const keyRemoves = () => removeSpy.mock.calls.filter(([type]) => type === 'keydown').length
    expect(keyAdds()).toBe(0)

    const alpha = rowButton('Alpha')
    hover(alpha)
    expect(keyAdds()).toBe(1)
    leave(alpha)
    expect(keyRemoves()).toBe(1)

    hover(alpha)
    advance(HOVER_CARD_DELAY_MS)
    expect(screen.getByRole('tooltip')).toBeInTheDocument()
    expect(keyAdds()).toBe(2)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(keyRemoves()).toBe(2)
  })

  it('does not render a card when the library has no renderCard', () => {
    vi.useFakeTimers()
    renderLibrary()
    const alpha = rowButton('Alpha')
    hover(alpha)
    advance(1000)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(alpha).not.toHaveAttribute('aria-describedby')
  })
})
