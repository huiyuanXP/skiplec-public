import { testChineseErrors, testLocale } from '@/test/localeI18n'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dragClickGuardLifted } from '../test/dragClickGuard'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from './Sidebar'
import { NOTE_SORT_STORAGE_KEY } from './sidebarNotes'
import type { CourseScope } from './CourseSwitcher'
import type { Note } from '../types'
import type { Course, NoteFolder } from '../services/api'
import { BatchUserMessageError } from '../services/noteBatch'

vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? {
    t: (key: string, params?: Record<string, unknown>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? '')) : key,
    i18n: { resolvedLanguage: 'en', language: 'en', changeLanguage: vi.fn() },
  },
}))
const mockNavigate = vi.fn()
vi.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { username: 'u' }, logout: vi.fn() }) }))
vi.mock('../contexts/TokenContext', () => ({ useToken: () => ({ balance: 1 }) }))
const notifications = vi.hoisted(() => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }))
vi.mock('../components/NotificationSystem', () => ({
  useTaskNotifications: () => notifications,
}))

const note = (id: string, extra: Partial<Note> = {}): Note => ({
  id,
  title: id,
  htmlContent: '',
  createdAt: new Date(0),
  taskId: id,
  courseId: null,
  folderId: null,
  ...extra,
})

const folder = (id: string, name: string, extra: Partial<NoteFolder> = {}): NoteFolder => ({
  id,
  name,
  sort_order: 0,
  is_collapsed: false,
  course_id: null,
  created_at: '',
  updated_at: '',
  ...extra,
})

const course = (id: string, name: string): Course => ({
  id,
  name,
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '',
  updated_at: '',
})

type Overrides = Partial<React.ComponentProps<typeof Sidebar>>

function sidebarProps(overrides: Overrides = {}) {
  return {
    ...defaultSidebarProps(),
    ...overrides,
  }
}

function defaultSidebarProps() {
  return {
    selectedNoteId: null,
    onSelectNote: vi.fn(),
    onNewNote: vi.fn(),
    notes: [] as Note[],
    onTogglePinNote: vi.fn().mockResolvedValue(undefined),
    onDuplicateNote: vi.fn().mockResolvedValue(undefined),
    onMoveNoteToFolder: vi.fn().mockResolvedValue(undefined),
    onReorderNotes: vi.fn().mockResolvedValue(undefined),
    onReorderFolders: vi.fn().mockResolvedValue(undefined),
    onBatchNotes: vi.fn().mockResolvedValue([]),
    onExportNotes: vi.fn(),
  }
}

function renderSidebar(overrides: Overrides = {}) {
  const props = sidebarProps(overrides)
  return { props, ...render(<Sidebar {...props} />) }
}

const rowOrder = () => Array.from(document.querySelectorAll<HTMLElement>('[data-row]')).map((row) => row.dataset.row ?? '')
const rowButton = (id: string) => {
  const button = document.querySelector<HTMLButtonElement>(`[data-row="${id}"] [data-row-open]`)
  if (!button) throw new Error(`Missing row button ${id}`)
  return button
}
const openActions = async (title: string) => {
  await userEvent.click(screen.getByRole('button', { name: `More actions for ${title}` }))
  return screen.getByRole('menu', { name: 'More actions' })
}
function StatefulSidebar({
  initialNotes,
  onNotesChange,
  ...rest
}: Overrides & { initialNotes: Note[]; onNotesChange?: (notes: Note[]) => void }) {
  const [notes, setNotes] = useState(initialNotes)
  return (
    <Sidebar
      {...rest}
      notes={notes}
      onNotesChange={(next) => {
        setNotes(next)
        onNotesChange?.(next)
      }}
    />
  )
}

const openSelectionMenu = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Actions for selected items' }))
  return screen.getByRole('menu', { name: 'Actions for selected items' })
}
const startSelectionFromBlank = async () => {
  fireEvent.contextMenu(required(document.querySelector<HTMLElement>('[data-list]')), { clientX: 20, clientY: 20 })
  await userEvent.click(screen.getByRole('menuitem', { name: 'Select multiple' }))
}
const checkbox = (name: string) => screen.getByRole('checkbox', { name: `Select ${name}` })
const chooseSort = async (label: string) => {
  await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
  await userEvent.click(screen.getByRole('menuitemradio', { name: label }))
  await userEvent.keyboard('{Escape}')
}
const openFilter = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
  return screen.getByRole('searchbox', { name: 'Search note titles' })
}
function required<T extends Element>(element: T | null): T {
  if (!element) throw new Error('Missing element')
  return element
}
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
// dnd-kit keeps swallowing clicks for a moment after a drag, so only a test that dragged waits it out.
let dragged = false

function mouseDrag(from: Element, fromPoint: [number, number], toPoint: [number, number]) {
  dragged = true
  fireEvent.mouseDown(from, { button: 0, clientX: fromPoint[0], clientY: fromPoint[1] })
  fireEvent.mouseMove(document, { clientX: fromPoint[0] + 8, clientY: fromPoint[1] })
  fireEvent.mouseMove(document, { clientX: toPoint[0], clientY: toPoint[1] })
  fireEvent.mouseUp(document, { clientX: toPoint[0], clientY: toPoint[1] })
}

beforeEach(() => {
  localStorage.clear()
  mockNavigate.mockClear()
  notifications.notifySuccess.mockClear()
  notifications.notifySuccess.mockReturnValue('toast-1')
  notifications.notifyError.mockClear()
  notifications.removeNotification.mockClear()
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  if (dragged) await dragClickGuardLifted()
  dragged = false
})

describe('note labels', () => {
  it('filters by both titles and uses the heading for actions, rename and deletion', async () => {
    const user = userEvent.setup()
    const onRenameNote = vi.fn()
    const onDeleteNote = vi.fn()
    renderSidebar({
      notes: [note('a', { title: 'note', heading: 'Vectors' })],
      folders: [folder('f', 'Week 1')],
      onRenameNote,
      onDeleteNote,
    })

    const filter = await openFilter()
    await user.type(filter, 'note')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Vectors' })).toBeVisible())
    await user.clear(filter)
    await user.type(filter, 'vec')
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'More actions for Vectors' })).toBeInTheDocument(),
    )
    await user.click(document.body)
    await user.click(within(await openActions('Vectors')).getByRole('menuitem', { name: 'Rename Note: Vectors' }))
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('Vectors')
    await user.keyboard('{Enter}')
    expect(onRenameNote).not.toHaveBeenCalled()
    await user.click(within(await openActions('Vectors')).getByRole('menuitem', { name: 'Delete Note: Vectors' }))
    expect(onDeleteNote).toHaveBeenCalledWith('a', 'Vectors')
  })

  it('shows local creation dates on duplicate default names, including old entries without headings', () => {
    const first = new Date(2026, 5, 1)
    const second = new Date(2026, 5, 2)
    renderSidebar({
      notes: [
        note('a', { title: 'note', createdAt: first }),
        note('b', { title: 'note', heading: ' ', createdAt: second }),
      ],
    })
    expect(screen.getByText(first.toLocaleDateString('en'))).toBeVisible()
    expect(screen.getByText(second.toLocaleDateString('en'))).toBeVisible()
  })

  it('keeps distinguishing text when switching to batch selection', async () => {
    renderSidebar({
      notes: [
        note('a', { title: 'Week', heading: 'Vectors' }),
        note('b', { title: 'Week', heading: 'Matrices' }),
        note('c', { title: 'note', heading: 'Geometry' }),
      ],
    })
    expect(screen.getByText('Vectors')).toBeVisible()
    const weekMenus = screen.getAllByRole('button', { name: 'More actions for Week Vectors' })
    await userEvent.click(weekMenus[0])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Select multiple' }))
    expect(screen.getByRole('checkbox', { name: 'Select Week Vectors' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'Select Week Matrices' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'Select Geometry' })).toBeVisible()
  })
})

describe('pinned notes', () => {
  const notes = [note('plain-1'), note('pinned-1', { pinned: true }), note('foldered', { folderId: 'f1' })]

  it('lists pinned notes first outside their folders', () => {
    renderSidebar({
      notes: [
        note('plain-1'),
        note('pinned-in-folder', { pinned: true, folderId: 'f1' }),
        note('in-folder', { folderId: 'f1' }),
      ],
      folders: [folder('f1', 'Week 1')],
    })
    expect(rowOrder()).toEqual(['pinned-in-folder', 'in-folder', 'plain-1'])
  })

  it('pins and unpins a note from its actions menu', async () => {
    const { props } = renderSidebar({ notes })
    await userEvent.click(within(await openActions('plain-1')).getByRole('menuitem', { name: 'Pin to top' }))
    expect(props.onTogglePinNote).toHaveBeenCalledWith('plain-1', true)

    await userEvent.click(within(await openActions('pinned-1')).getByRole('menuitem', { name: 'Unpin' }))
    expect(props.onTogglePinNote).toHaveBeenCalledWith('pinned-1', false)
  })

  it('keeps pinned notes of other courses out of the current course list', () => {
    const scope: CourseScope = {
      courses: [],
      loading: false,
      currentCourseId: 'c1',
      onSelectCourse: vi.fn(),
      onMoveNoteToCourse: vi.fn(),
    }
    renderSidebar({
      notes: [note('mine', { courseId: 'c1', pinned: true }), note('theirs', { courseId: 'c2', pinned: true })],
      courseScope: scope,
    })
    expect(rowOrder()).toEqual(['mine'])
  })
})

describe('duplicate', () => {
  it('asks to duplicate the chosen note', async () => {
    const { props } = renderSidebar({ notes: [note('a'), note('b')] })
    await userEvent.click(within(await openActions('b')).getByRole('menuitem', { name: 'Duplicate' }))
    expect(props.onDuplicateNote).toHaveBeenCalledTimes(1)
    expect(props.onDuplicateNote).toHaveBeenCalledWith('b')
  })

  it('offers only reading progress when note operations are unavailable', async () => {
    renderSidebar({
      notes: [note('a')],
      onTogglePinNote: undefined,
      onDuplicateNote: undefined,
      onMoveNoteToFolder: undefined,
      onDeleteNote: undefined,
      onBatchNotes: undefined,
      onExportNotes: undefined,
    })
    const actions = within(await openActions('a')).getAllByRole('menuitem')
    expect(actions).toHaveLength(1)
    expect(actions[0]).toHaveAccessibleName('Reading progress')
  })
})

describe('Move to folder', () => {
  const folders = [folder('f1', 'Week 1'), folder('f2', 'Week 2')]

  it('moves a note into a folder and to the top level', async () => {
    const { props } = renderSidebar({ notes: [note('n1')], folders })
    await userEvent.click(within(await openActions('n1')).getByRole('menuitem', { name: 'Move to folder' }))
    expect(screen.getByRole('menuitemradio', { name: 'Top level' })).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Week 2' }))
    expect(props.onMoveNoteToFolder).toHaveBeenCalledWith('n1', 'f2')
  })

  it('moves a foldered note back to the top level', async () => {
    const { props } = renderSidebar({ notes: [note('n1', { folderId: 'f1' })], folders })
    await userEvent.click(within(await openActions('n1')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Top level' }))
    expect(props.onMoveNoteToFolder).toHaveBeenCalledWith('n1', null)
  })

  it('checks the note current folder, and New folder creates one and moves the note in', async () => {
    const { props } = renderSidebar({ notes: [note('n1', { folderId: 'f1' })], folders, onCreateFolder: vi.fn().mockResolvedValue({ ...folders[0], id: 'f9' }) })
    await userEvent.click(within(await openActions('n1')).getByRole('menuitem', { name: 'Move to folder' }))
    expect(screen.getByRole('menuitemradio', { name: 'Week 1' })).toHaveAttribute('aria-checked', 'true')
    const items = screen.getAllByRole('menuitemradio').map((item) => item.textContent)
    expect(items).toEqual(['Week 1', 'Week 2', 'Top level'])
    const newFolder = screen.getByRole('menuitem', { name: 'New folder…' })
    expect(newFolder).toBeInTheDocument()
    await userEvent.click(newFolder)
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveFocus()
    await userEvent.keyboard('Week 3{Enter}')
    await waitFor(() => expect(props.onMoveNoteToFolder).toHaveBeenCalledWith('n1', 'f9'))
  })

  it('is absent when the note is already at the top with no folders to move to', async () => {
    renderSidebar({ notes: [note('n1')], folders: [] })
    const menu = await openActions('n1')
    expect(within(menu).queryByRole('menuitem', { name: 'Move to folder' })).not.toBeInTheDocument()
  })

  it('works from the keyboard and returns focus on Escape', async () => {
    const user = userEvent.setup()
    const { props } = renderSidebar({ notes: [note('n1')], folders })
    const trigger = screen.getByRole('button', { name: 'More actions for n1' })
    trigger.focus()
    await user.keyboard('{Enter}')
    const move = screen.getByRole('menuitem', { name: 'Move to folder' })
    move.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('menuitemradio', { name: 'Week 1' })).toHaveFocus()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(props.onMoveNoteToFolder).toHaveBeenCalledWith('n1', 'f2')
  })

  it('steps back from the folder list on Escape before closing the menu', async () => {
    const user = userEvent.setup()
    renderSidebar({ notes: [note('n1')], folders })
    await user.click(screen.getByRole('button', { name: 'More actions for n1' }))
    await user.click(screen.getByRole('menuitem', { name: 'Move to folder' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('menuitem', { name: 'Move to folder' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('rolls back and explains a move into a folder that was deleted meanwhile', async () => {
    const onMoveNoteToFolder = vi.fn().mockRejectedValue(new Error('The target folder no longer exists.'))
    renderSidebar({
      notes: [note('n1')],
      folders: [folder('f1', 'Week 1')],
      onMoveNoteToFolder,
    })
    await userEvent.click(within(await openActions('n1')).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Week 1' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not move the note')
    expect(alert).toHaveTextContent('The target folder no longer exists.')
    expect(document.querySelector('[data-top] [data-row="n1"]')).not.toBeNull()
  })
})

describe('note rename conflicts', () => {
  it('keeps the typed name and explains a rename conflict', async () => {
    const onRenameNote = vi.fn().mockRejectedValue(new Error('Name taken'))
    renderSidebar({ notes: [note('a', { title: 'Alpha' })], onRenameNote })
    await userEvent.click(within(await openActions('Alpha')).getByRole('menuitem', { name: 'Rename Note: Alpha' }))
    const input = screen.getByRole('textbox', { name: 'New name' })
    await userEvent.clear(input)
    await userEvent.type(input, 'Taken{Enter}')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save the new name.')
    expect(alert).toHaveTextContent('Name taken')
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveValue('Taken')
    expect(screen.getByRole('textbox', { name: 'New name' })).toHaveFocus()
  })
})

describe('sort options', () => {
  const notes = [
    note('beta', { title: 'beta', createdAt: new Date(100), modifiedAt: new Date(900) }),
    note('alpha', { title: 'Alpha', createdAt: new Date(300), modifiedAt: new Date(100) }),
    note('gamma', { title: 'gamma', createdAt: new Date(200), modifiedAt: new Date(500) }),
  ]

  it('keeps the given order in manual mode by default', () => {
    renderSidebar({ notes })
    expect(rowOrder()).toEqual(['beta', 'alpha', 'gamma'])
  })

  it.each([
    ['Name', ['alpha', 'beta', 'gamma']],
    ['Recent first', ['beta', 'gamma', 'alpha']],
    ['Date created', ['alpha', 'gamma', 'beta']],
  ])('orders by %s', async (label, expected) => {
    renderSidebar({ notes })
    await chooseSort(label)
    expect(rowOrder()).toEqual(expected)
  })

  it('remembers the choice for the next visit', async () => {
    const first = renderSidebar({ notes })
    await chooseSort('Name')
    expect(localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('name')
    first.unmount()

    renderSidebar({ notes })
    expect(rowOrder()).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('orders notes inside each folder', async () => {
    renderSidebar({
      notes: [note('zeta', { title: 'zeta', folderId: 'f1' }), note('alpha', { title: 'alpha', folderId: 'f1' })],
      folders: [folder('f1', 'Week 1')],
    })
    await chooseSort('Name')
    expect(rowOrder()).toEqual(['alpha', 'zeta'])
  })
})

describe('title filter', () => {
  const notes = [
    note('Linear Algebra', { folderId: 'f1' }),
    note('Calculus', { folderId: 'f1' }),
    note('Biology notes'),
    note('Chemistry', { folderId: 'f2' }),
  ]
  const folders = [folder('f1', 'Week 1'), folder('f2', 'Lab work'), folder('f3', 'Empty folder')]

  it('filters notes by title, ignoring case, and counts the matches', async () => {
    const user = userEvent.setup()
    renderSidebar({ notes, folders })
    const filter = await openFilter()
    await user.type(filter, 'ALGEBRA')
    const scope = screen.getByRole('button', { name: 'All notes: Switch and list actions' })
    await waitFor(() => expect(scope).toHaveTextContent('1'))
    expect(screen.getByText('Linear Algebra')).toBeInTheDocument()
    for (const hidden of ['Calculus', 'Biology notes', 'Chemistry']) {
      expect(screen.queryByText(hidden)).not.toBeInTheDocument()
    }
  })

  it('hides folders without a match and keeps the matching note folder', async () => {
    const user = userEvent.setup()
    renderSidebar({ notes, folders })
    await user.type(await openFilter(), 'algebra')
    await waitFor(() => expect(screen.queryByText('Lab work')).not.toBeInTheDocument())
    expect(screen.queryByText('Empty folder')).not.toBeInTheDocument()
    expect(screen.getByText('Week 1')).toBeInTheDocument()
  })

  it('counts a pinned folder match and displays it once at the top', async () => {
    renderSidebar({ notes: [note('p', { pinned: true, folderId: 'f1' }), note('other')], folders })
    await userEvent.type(await openFilter(), 'week')
    await waitFor(() => expect(rowOrder()).toEqual(['p']))
    expect(document.querySelector('[data-pinned] [data-row="p"]')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Week 1/ })).toHaveTextContent(/Week 1\s*1$/)
    expect(screen.getByRole('button', { name: 'All notes: Switch and list actions' })).toHaveTextContent('1')
  })

  it('shows every note of a folder whose name matches', async () => {
    const user = userEvent.setup()
    renderSidebar({ notes, folders })
    await user.type(await openFilter(), 'week')
    await waitFor(() => expect(screen.queryByText('Biology notes')).not.toBeInTheDocument())
    expect(screen.getByText('Linear Algebra')).toBeInTheDocument()
    expect(screen.getByText('Calculus')).toBeInTheDocument()
  })

  it('opens a collapsed folder that holds a match', async () => {
    const user = userEvent.setup()
    renderSidebar({ notes, folders: [folder('f1', 'Week 1', { is_collapsed: true })] })
    expect(screen.queryByText('Linear Algebra')).not.toBeInTheDocument()
    await user.type(await openFilter(), 'linear')
    await waitFor(() => expect(screen.getByText('Linear Algebra')).toBeInTheDocument())
  })

  it('explains where notes and papers live when there are no notes', async () => {
    renderSidebar({ notes: [] })
    expect(screen.getByRole('heading', { name: 'No notes yet' })).toBeVisible()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.getByText('Create a note or generate one from your materials.')).toBeVisible()
    const openPaperReader = screen.getByRole('button', { name: 'Open Paper Reader' })
    await userEvent.click(openPaperReader)
    expect(mockNavigate).toHaveBeenCalledWith('/paper-reader')
  })

  it('reports when nothing matches and restores the list on clear conditions', async () => {
    const user = userEvent.setup()
    renderSidebar({ notes, folders })
    const filter = await openFilter()
    await user.type(filter, 'zzz')
    await user.click(document.body)
    expect(await screen.findByText('No matching items')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear conditions' }))
    await waitFor(() => expect(screen.queryByText('No matching items')).not.toBeInTheDocument())
    expect(screen.getByText('Biology notes')).toBeInTheDocument()
  })

  it('clears the query with the one-step clear button', async () => {
    const user = userEvent.setup()
    renderSidebar({ notes, folders })
    const filter = await openFilter()
    await user.type(filter, 'bio')
    await user.click(screen.getByRole('button', { name: 'Clear filters and search' }))
    await waitFor(() => expect(screen.getByText('Calculus')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Clear filters and search' })).not.toBeInTheDocument()
    expect((await openFilter())).toHaveValue('')
  })

  it('clears the query when clearFilterToken changes', async () => {
    const user = userEvent.setup()
    const { rerender } = renderSidebar({ notes, folders, clearFilterToken: 0 })
    await user.type(await openFilter(), 'bio')
    await user.click(document.body)
    await waitFor(() => expect(screen.queryByText('Calculus')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('Biology notes')).toBeInTheDocument())
    rerender(<Sidebar {...sidebarProps({ notes, folders })} clearFilterToken={1} />)
    await waitFor(() => expect(screen.getByText('Calculus')).toBeInTheDocument())
  })
})

describe('folder menu and description', () => {
  it('groups folder actions in its menu, not as row buttons', async () => {
    const { props } = renderSidebar({
      notes: [note('n1')],
      folders: [folder('f1', 'Week 1')],
      onRenameFolder: vi.fn(),
      onDeleteFolder: vi.fn(),
    })
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Folder' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Week 1' }))
    const menu = screen.getByRole('menu', { name: 'More actions' })
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      'Rename',
      'New note in folder',
      'Delete Folder',
    ])
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'New note in folder' }))
    expect(props.onNewNote).toHaveBeenCalledWith('f1')
  })

  it('leaves a note that appears after opening the folder dialog alone', async () => {
    const { props, rerender } = renderSidebar({
      notes: [note('a')],
      folders: [folder('f1', 'Week 1')],
    })
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Week 1' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'New note in folder' }))
    expect(props.onNewNote).toHaveBeenCalledWith('f1')

    await act(async () => rerender(<Sidebar {...props} notes={[note('a'), note('other-task')]} />))
    expect(props.onMoveNoteToFolder).not.toHaveBeenCalled()
  })

  it('renames a folder from its menu when there is no conflict', async () => {
    const onRenameFolder = vi.fn().mockResolvedValue(undefined)
    renderSidebar({ notes: [], folders: [folder('f1', 'Week 1')], onRenameFolder })
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Week 1' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'New name' })
    await userEvent.clear(input)
    await userEvent.type(input, 'Reading{Enter}')
    await waitFor(() => expect(onRenameFolder).toHaveBeenCalledWith('f1', 'Reading'))
  })
})

describe('drag and drop', () => {
  const notes = [
    note('a', { title: 'Alpha' }),
    note('b', { title: 'Beta' }),
    note('c', { title: 'Gamma' }),
  ]
  const courseScope: CourseScope = {
    currentCourseId: null,
    courses: [course('c2', 'Other')],
    loading: false,
    onSelectCourse: vi.fn(),
    onMoveNoteToCourse: vi.fn(),
  }

  async function undoLastMove() {
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalled())
    const action = notifications.notifySuccess.mock.calls.at(-1)?.[3]
    expect(action.label).toBe('Undo')
    await act(async () => action.onClick())
  }

  const rowRects = () => ({
    '[data-row="a"]': box(0, 10, 200, 44),
    '[data-row="b"]': box(0, 60, 200, 44),
    '[data-row="c"]': box(0, 110, 200, 44),
  })

  it('saves only the destination group and preserves another tab’s order through undo', async () => {
    const initial = ['a', 'b', 'c', 'd', 'other'].map((id) => note(id, { folderId: id === 'other' ? 'y' : 'x' }))
    let saved = initial
    const props = {
      ...defaultSidebarProps(),
      folders: [folder('x', 'X'), folder('y', 'Y')],
      readNoteOrder: async () => saved.map((row) => ({ task_id: row.id, folder_id: row.folderId })),
      onReorderNotes: vi.fn(async (ids: string[]) => {
        saved = [...ids.map((id) => initial.find((item) => item.id === id)!), ...saved.filter((item) => !ids.includes(item.id))]
      }),
    }
    const tab = () => render(<StatefulSidebar {...props} initialNotes={initial} />).container
    const first = tab()
    const second = tab()
    fireEvent.keyDown(required(first.querySelector('[data-row="b"] [data-row-open]')), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    fireEvent.keyDown(required(second.querySelector('[data-row="d"] [data-row-open]')), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledTimes(2))
    expect(props.onReorderNotes.mock.calls).toEqual([[['b', 'a', 'c', 'd']], [['b', 'a', 'd', 'c']]])
    await act(async () => notifications.notifySuccess.mock.calls[0][3].onClick())
    expect(props.onReorderNotes).toHaveBeenLastCalledWith(['a', 'b', 'd', 'c'])
  })

  it('appends to the chosen folder when the target has moved to a different folder', async () => {
    const props = defaultSidebarProps()
    const initial = ['a', 'b', 'c'].map((id) => note(id, { folderId: 'x' }))
    const readNoteOrder = async () => [
      { task_id: 'a', folder_id: 'y' }, { task_id: 'b', folder_id: 'x' }, { task_id: 'c', folder_id: 'x' },
    ]
    render(
      <StatefulSidebar {...props} folders={[folder('x', 'X'), folder('y', 'Y')]}
        initialNotes={initial} readNoteOrder={readNoteOrder} />,
    )
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await act(async () => {})
    expect(props.onReorderNotes).toHaveBeenCalledWith(['c', 'b'])
    expect(rowOrder()).toEqual(['c', 'b', 'a'])
  })

  it('moves a pinned note below the boundary and undoes both writes', async () => {
    const props = defaultSidebarProps()
    const initial = [note('a', { pinned: true }), note('b'), note('c')]
    render(<StatefulSidebar {...props} initialNotes={initial} />)
    placeRects(rowRects())
    mouseDrag(rowButton('a'), [20, 30], [20, 95])
    await act(async () => {})
    expect(props.onTogglePinNote).toHaveBeenCalledWith('a', false)
    expect(props.onReorderNotes).toHaveBeenCalledWith(['b', 'a', 'c'])
    expect(rowOrder()).toEqual(['b', 'a', 'c'])
    await undoLastMove()
    expect(props.onTogglePinNote).toHaveBeenLastCalledWith('a', true)
    expect(props.onReorderNotes).toHaveBeenLastCalledWith(['a'])
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
  })

  it('shows only committed changes after a failed order write', async () => {
    const props = defaultSidebarProps()
    const onNotesChange = vi.fn()
    const initial = [note('a', { pinned: true }), note('b'), note('c')]
    props.onReorderNotes.mockRejectedValueOnce(new Error('Offline'))
    render(<StatefulSidebar {...props} initialNotes={initial} onNotesChange={onNotesChange} />)
    placeRects(rowRects())
    mouseDrag(rowButton('a'), [20, 30], [20, 95])
    await act(async () => {})
    expect(props.onTogglePinNote).toHaveBeenCalledWith('a', false)
    expect(screen.getByRole('alert')).toHaveTextContent('Offline')
    expect(props.onReorderNotes).toHaveBeenCalledTimes(1)
    const actual = onNotesChange.mock.calls.at(-1)?.[0] as Note[]
    expect(actual.find(({ id }) => id === 'a')?.pinned).toBe(false)
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('switches from another sort to manual when dropped in a position and undo restores both', async () => {
    window.localStorage.setItem(NOTE_SORT_STORAGE_KEY, 'name')
    const onReorderNotes = vi.fn().mockResolvedValue(undefined)
    const onNotesChange = vi.fn()
    placeRects(rowRects())
    const { rerender } = render(
      <Sidebar
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        notes={[note('b', { title: 'Beta' }), note('a', { title: 'Alpha' }), note('c', { title: 'Gamma' })]}
        onNotesChange={onNotesChange}
        onReorderNotes={onReorderNotes}
      />,
    )
    expect(rowOrder()).toEqual(['a', 'b', 'c'])

    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    await waitFor(() => expect(onReorderNotes).toHaveBeenCalled())
    expect(onReorderNotes).toHaveBeenCalledWith(['c', 'a', 'b'])
    expect(window.localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('manual')
    const switched = onNotesChange.mock.calls.at(-1)?.[0] as Note[]
    expect(switched.map((item) => item.id)).toEqual(['c', 'a', 'b'])
    rerender(
      <Sidebar
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        notes={switched}
        onNotesChange={onNotesChange}
        onReorderNotes={onReorderNotes}
      />,
    )
    expect(rowOrder()).toEqual(['c', 'a', 'b'])

    expect(notifications.notifySuccess).toHaveBeenCalled()
    const [title, , , action] = notifications.notifySuccess.mock.calls[0]
    expect(title).toBe('Switched to manual order')
    expect(action.label).toBe('Undo')
    await act(async () => {
      await action.onClick()
    })
    expect(window.localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('name')
    const restored = onNotesChange.mock.calls.at(-1)?.[0] as Note[]
    expect(restored.map((item) => item.id)).toEqual(['b', 'a', 'c'])
    expect(onReorderNotes).toHaveBeenLastCalledWith(['b', 'a', 'c'])
  })

  it('rolls back the list and explains a failed order save, and the next drag still works', async () => {
    window.localStorage.setItem(NOTE_SORT_STORAGE_KEY, 'name')
    const onReorderNotes = vi
      .fn()
      .mockRejectedValueOnce(new Error('Save failed'))
      .mockResolvedValue(undefined)
    const onNotesChange = vi.fn()
    placeRects(rowRects())
    const { rerender } = render(
      <Sidebar
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        notes={notes}
        onNotesChange={onNotesChange}
        onReorderNotes={onReorderNotes}
      />,
    )
    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save the new order.')
    expect(alert).toHaveTextContent('Save failed')
    expect(window.localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('name')
    const rolledBack = onNotesChange.mock.calls.at(-1)?.[0] as Note[]
    expect(rolledBack.map((item) => item.id)).toEqual(['a', 'b', 'c'])
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
    expect(notifications.notifySuccess).not.toHaveBeenCalled()

    rerender(
      <Sidebar
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        notes={notes}
        onNotesChange={onNotesChange}
        onReorderNotes={onReorderNotes}
      />,
    )
    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    await waitFor(() => expect(onReorderNotes).toHaveBeenCalledTimes(2))
    expect(onReorderNotes).toHaveBeenLastCalledWith(['c', 'a', 'b'])
    expect(window.localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('manual')
  })

  it('saves consecutive drags in order and shows the latest position right away', async () => {
    let resolveFirst: () => void = () => undefined
    let resolveSecond: () => void = () => undefined
    const onReorderNotes = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveSecond = resolve }))
    render(
      <StatefulSidebar
        initialNotes={notes}
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        onReorderNotes={onReorderNotes}
      />,
    )
    placeRects(rowRects())
    mouseDrag(rowButton('c'), [50, 132], [50, 15])
    await waitFor(() => expect(onReorderNotes).toHaveBeenCalledTimes(1))
    expect(rowOrder()).toEqual(['c', 'a', 'b'])

    mouseDrag(rowButton('b'), [50, 82], [50, 115])
    await waitFor(() => expect(rowOrder()).toEqual(['b', 'c', 'a']))
    expect(onReorderNotes).toHaveBeenCalledTimes(1)
    expect(notifications.notifySuccess).not.toHaveBeenCalled()

    await act(async () => {
      resolveFirst()
      await Promise.resolve()
    })
    await waitFor(() => expect(onReorderNotes).toHaveBeenCalledTimes(2))
    expect(onReorderNotes).toHaveBeenLastCalledWith(['b', 'c', 'a'])
    await act(async () => {
      resolveSecond()
      await Promise.resolve()
    })
    expect(notifications.notifySuccess).toHaveBeenCalledOnce()
    await undoLastMove()
    expect(onReorderNotes).toHaveBeenLastCalledWith(['c', 'a', 'b'])
    expect(rowOrder()).toEqual(['c', 'a', 'b'])
  })

  it('retires the first undo as soon as a second independent move starts', async () => {
    const props = defaultSidebarProps()
    const pending = Promise.withResolvers<void>()
    props.onReorderNotes.mockResolvedValueOnce(undefined).mockReturnValueOnce(pending.promise)
    render(<StatefulSidebar {...props} initialNotes={[...notes, note('d')]} />)
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    const first = notifications.notifySuccess.mock.calls[0][3]
    fireEvent.keyDown(rowButton('d'), { key: 'ArrowUp', altKey: true })
    expect(notifications.removeNotification).toHaveBeenCalledWith('toast-1')
    await act(async () => pending.resolve())
    expect(notifications.notifySuccess).toHaveBeenCalledTimes(2)
    await act(async () => first.onClick())
    expect(props.onReorderNotes).toHaveBeenCalledTimes(2)
    expect(rowOrder()).toEqual(['b', 'a', 'd', 'c'])
    await undoLastMove()
    expect(props.onReorderNotes).toHaveBeenLastCalledWith(['b', 'a', 'c', 'd'])
  })

  it('shares one undo between folder moves and note moves', async () => {
    const props = defaultSidebarProps()
    render(<StatefulSidebar {...props} initialNotes={notes} folders={[folder('f1', 'One'), folder('f2', 'Two')]} />)
    const moveFolder = () => fireEvent.keyDown(
      required(document.querySelector('[data-folder-head="f2"] [data-folder-open]')),
      { key: 'ArrowUp', altKey: true },
    )
    moveFolder()
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    const first = notifications.notifySuccess.mock.calls[0][3]
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledTimes(2))
    await act(async () => first.onClick())
    expect(props.onReorderFolders.mock.calls).toEqual([[['f2', 'f1']]])
    const second = notifications.notifySuccess.mock.calls[1][3]
    moveFolder()
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledTimes(3))
    await act(async () => second.onClick())
    expect(props.onReorderNotes).toHaveBeenCalledOnce()
    await undoLastMove()
    expect(props.onReorderFolders).toHaveBeenLastCalledWith(['f1', 'f2'])
    expect(rowOrder()).toEqual(['b', 'a', 'c'])
  })

  it('restores the sort and order preceding the latest successful queued move', async () => {
    localStorage.setItem(NOTE_SORT_STORAGE_KEY, 'name')
    const props = defaultSidebarProps()
    const pending = Promise.withResolvers<void>()
    props.onReorderNotes.mockReturnValueOnce(pending.promise)
    render(<StatefulSidebar {...props} initialNotes={notes} />)
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    fireEvent.keyDown(rowButton('c'), { key: 'ArrowUp', altKey: true })
    await act(async () => pending.reject(new Error('Offline')))
    expect(props.onReorderNotes).toHaveBeenLastCalledWith(['c', 'a', 'b'])
    expect(notifications.notifySuccess.mock.calls[0][0]).toBe('Switched to manual order')
    await undoLastMove()
    expect(props.onReorderNotes).toHaveBeenLastCalledWith(['a', 'b', 'c'])
    expect(localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('name')
    expect(rowOrder()).toEqual(['a', 'b', 'c'])
  })

  it('reorders folders and moves a note into a folder by drag', async () => {
    const onReorderFolders = vi.fn().mockResolvedValue(undefined)
    const onMoveNoteToFolder = vi.fn().mockResolvedValue(undefined)
    placeRects({
      '[data-row="n1"]': box(0, 10, 200, 44),
      '[data-folder="f1"]': box(0, 100, 200, 44),
      '[data-folder-head="f1"]': box(0, 100, 200, 44),
      '[data-folder="f2"]': box(0, 150, 200, 44),
      '[data-folder-head="f2"]': box(0, 150, 200, 44),
      '[data-folder="f3"]': box(0, 200, 200, 44),
      '[data-folder-head="f3"]': box(0, 200, 200, 44),
    })
    const { rerender } = render(
      <Sidebar
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        notes={[note('n1')]}
        folders={[folder('f1', 'One'), folder('f2', 'Two'), folder('f3', 'Three')]}
        onReorderFolders={onReorderFolders}
        onMoveNoteToFolder={onMoveNoteToFolder}
      />,
    )
    const f1Head = required(document.querySelector<HTMLElement>('[data-folder-head="f1"]'))
    mouseDrag(f1Head, [50, 122], [50, 235])
    await waitFor(() => expect(onReorderFolders).toHaveBeenCalledWith(['f2', 'f3', 'f1']))
    await undoLastMove()
    expect(onReorderFolders).toHaveBeenLastCalledWith(['f1', 'f2', 'f3'])
    notifications.notifySuccess.mockClear()

    rerender(
      <Sidebar
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        notes={[note('n1')]}
        folders={[folder('f1', 'One'), folder('f2', 'Two'), folder('f3', 'Three')]}
        onReorderFolders={onReorderFolders}
        onMoveNoteToFolder={onMoveNoteToFolder}
      />,
    )
    const folderNode = required(document.querySelector<HTMLElement>('[data-folder="f2"]'))
    mouseDrag(rowButton('n1'), [50, 32], [50, 172])
    await waitFor(() => expect(onMoveNoteToFolder).toHaveBeenCalledWith('n1', 'f2'))
    expect(folderNode).toBeInTheDocument()
    await undoLastMove()
    expect(onMoveNoteToFolder).toHaveBeenLastCalledWith('n1', null)
  })

  it('restores each selected note to its own folder without changing the sort', async () => {
    localStorage.setItem(NOTE_SORT_STORAGE_KEY, 'name')
    const { props } = renderSidebar({
      notes: [note('a', { folderId: 'f1' }), note('b')],
      folders: [folder('f1', 'One'), folder('f2', 'Two')],
    })
    await startSelectionFromBlank()
    await userEvent.click(checkbox('a'))
    await userEvent.click(checkbox('b'))
    placeRects({
      '[data-row="a"]': box(0, 10, 200, 44),
      '[data-row="b"]': box(0, 60, 200, 44),
      '[data-folder="f2"]': box(0, 150, 200, 44),
      '[data-folder-head="f2"]': box(0, 150, 200, 44),
    })
    mouseDrag(rowButton('a'), [50, 32], [50, 172])
    await waitFor(() => expect(props.onBatchNotes).toHaveBeenCalledWith(['a', 'b'], 'move_folder', 'f2'))
    await undoLastMove()
    expect(props.onMoveNoteToFolder).toHaveBeenCalledWith('a', 'f1')
    expect(props.onMoveNoteToFolder).toHaveBeenCalledWith('b', null)
    expect(props.onReorderNotes).not.toHaveBeenCalled()
    expect(localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('name')
  })

  const folderNotes = [note('a'), note('b'), note('c'), note('d'), note('e', { folderId: 'f' })]

  async function dragSelectionAboveFolderNote() {
    await startSelectionFromBlank()
    await userEvent.click(checkbox('c'))
    await userEvent.click(checkbox('d'))
    dragAboveFolderNote()
  }

  function dragAboveFolderNote() {
    placeRects({
      '[data-row="c"]': box(0, 160, 200, 44),
      '[data-row="d"]': box(0, 210, 200, 44),
      '[data-row="e"]': box(0, 10, 200, 44),
    })
    mouseDrag(rowButton('c'), [50, 182], [50, 15])
  }

  async function dropSelectionAboveFolderNote(onBatchNotes: NonNullable<Overrides['onBatchNotes']>) {
    const props = { ...defaultSidebarProps(), onBatchNotes }
    render(<StatefulSidebar {...props} initialNotes={folderNotes} folders={[folder('f', 'Week')]} />)
    await dragSelectionAboveFolderNote()
    await waitFor(() => expect(onBatchNotes).toHaveBeenCalledWith(['c', 'd'], 'move_folder', 'f'))
    return props
  }

  it('keeps the saved folder and restores the prior order and sort when the order write fails', async () => {
    localStorage.setItem(NOTE_SORT_STORAGE_KEY, 'name')
    const props = defaultSidebarProps()
    const onNotesChange = vi.fn()
    props.onReorderNotes.mockRejectedValueOnce(new Error('Offline'))
    render(
      <StatefulSidebar {...props} initialNotes={folderNotes} folders={[folder('f', 'Week')]} onNotesChange={onNotesChange} />,
    )
    dragAboveFolderNote()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the new order.')
    expect(props.onMoveNoteToFolder.mock.calls).toEqual([['c', 'f']])
    expect(localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('name')
    const saved = onNotesChange.mock.calls.at(-1)?.[0] as Note[]
    expect(saved.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(rowOrder()).toEqual(['c', 'e', 'a', 'b', 'd'])
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('keeps saved folders when undo fails partway through the folder writes', async () => {
    localStorage.setItem(NOTE_SORT_STORAGE_KEY, 'name')
    const props = await dropSelectionAboveFolderNote(vi.fn().mockResolvedValue([]))
    await waitFor(() => expect(notifications.notifySuccess).toHaveBeenCalledOnce())
    props.onMoveNoteToFolder.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Offline'))
    await undoLastMove()
    expect(screen.getByRole('alert')).toHaveTextContent('Offline')
    expect(screen.getByRole('alert')).toHaveTextContent('Could not move the note')
    expect(props.onReorderNotes).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem(NOTE_SORT_STORAGE_KEY)).toBe('manual')
    expect(rowOrder()).toEqual(['d', 'e', 'a', 'b', 'c'])
  })

  it('reports a late batch failure once after the sidebar is gone', async () => {
    const pending = Promise.withResolvers<void>()
    const props = defaultSidebarProps()
    const folders = [folder('f', 'Week'), folder('g', 'Other week')]
    const view = render(<Sidebar {...props} notes={folderNotes} folders={folders} courseScope={courseScope} />)
    props.onBatchNotes.mockReturnValueOnce(pending.promise.then(() => ['c', 'd']))
    await dragSelectionAboveFolderNote()
    await waitFor(() => expect(props.onBatchNotes).toHaveBeenCalledOnce())
    view.unmount()
    await act(async () => pending.resolve())
    expect(notifications.notifyError).toHaveBeenCalledOnce()
    expect(notifications.notifyError).toHaveBeenCalledWith('Task failed', expect.stringContaining('c, d'))
    expect(notifications.notifySuccess).not.toHaveBeenCalled()
  })

  it('keeps a queued batch tied to the course where the drag started', async () => {
    const pending = Promise.withResolvers<void>()
    const { props, rerender } = renderSidebar({
      notes: [...folderNotes, note('other', { courseId: 'c2' })],
      folders: [folder('f', 'Week')],
      courseScope,
      onReorderNotes: vi.fn().mockReturnValueOnce(pending.promise),
      onBatchNotes: vi.fn().mockResolvedValue(['c', 'd']),
    })
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await dragSelectionAboveFolderNote()
    expect(props.onBatchNotes).not.toHaveBeenCalled()
    rerender(<Sidebar {...props} courseScope={{ ...courseScope, currentCourseId: 'c2' }} />)
    await act(async () => pending.resolve())
    expect(props.onBatchNotes).toHaveBeenCalledOnce()
    expect(notifications.notifyError).toHaveBeenCalledOnce()
    expect(notifications.notifyError).toHaveBeenCalledWith('Task failed', expect.stringContaining('c, d'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('keeps edits and reapplies the saved order after the batch refreshes the list', async () => {
    const pending = Promise.withResolvers<string[]>()
    const onNotesChange = vi.fn()
    const { props, rerender } = renderSidebar({
      notes: folderNotes,
      folders: [folder('f', 'Week')],
      onNotesChange,
      onBatchNotes: vi.fn().mockReturnValue(pending.promise),
    })
    await dragSelectionAboveFolderNote()
    await waitFor(() => expect(props.onBatchNotes).toHaveBeenCalledOnce())
    const refreshed = [
      note('a'), note('b'), note('e', { folderId: 'f' }),
      note('c', { folderId: 'f', title: 'Edited' }), note('d', { folderId: 'f' }),
    ]
    rerender(<Sidebar {...props} notes={refreshed} />)
    await act(async () => pending.resolve([]))
    const saved = onNotesChange.mock.calls.at(-1)?.[0] as Note[]
    expect(saved.map((item) => item.title)).toEqual(['a', 'b', 'Edited', 'd', 'e'])
    rerender(<Sidebar {...props} notes={saved} />)
    expect(rowOrder()).toEqual(['c', 'd', 'e', 'a', 'b'])
    await undoLastMove()
    const restored = onNotesChange.mock.calls.at(-1)?.[0] as Note[]
    expect(restored.map((item) => item.title)).toEqual(['a', 'b', 'Edited', 'd', 'e'])
  })

  it('keeps filtered slots when one member of a cross-folder drop fails', async () => {
    const props = defaultSidebarProps()
    props.onBatchNotes.mockResolvedValue(['c'])
    render(
      <StatefulSidebar {...props} folders={[folder('f', 'Week')]} initialNotes={[
        note('e', { folderId: 'f', title: 'Match E' }), note('hidden', { folderId: 'f' }),
        note('c', { title: 'Match C' }), note('d', { title: 'Match D' }),
      ]} />,
    )
    await userEvent.type(await openFilter(), 'match')
    await userEvent.click(document.body)
    await waitFor(() => expect(rowOrder()).toEqual(['e', 'c', 'd']))
    await startSelectionFromBlank()
    await userEvent.click(checkbox('Match C'))
    await userEvent.click(checkbox('Match D'))
    dragAboveFolderNote()
    await waitFor(() => expect(props.onReorderNotes).toHaveBeenCalledOnce())
    expect(props.onReorderNotes).toHaveBeenCalledWith(['d', 'hidden', 'e'])
    await undoLastMove()
    expect(props.onReorderNotes).toHaveBeenLastCalledWith(['c', 'd'])
  })

  it('keeps the source folder while pinning and restores it with one undo', async () => {
    const props = defaultSidebarProps()
    const onSaveMovePin = vi.fn().mockResolvedValue(undefined)
    render(
      <StatefulSidebar {...props} onSaveMovePin={onSaveMovePin} folders={[folder('x', 'X'), folder('y', 'Y')]}
        initialNotes={[note('a', { pinned: true, folderId: 'x' }), note('b', { folderId: 'y' })]} />,
    )
    fireEvent.keyDown(rowButton('b'), { key: 'ArrowUp', altKey: true })
    await undoLastMove()
    expect(onSaveMovePin.mock.calls).toEqual([['b', true], ['b', false]])
    expect(props.onMoveNoteToFolder).not.toHaveBeenCalled()
    expect(document.querySelector('[data-folder="y"] [data-row="b"]')).toBeInTheDocument()
  })

  it('reorders and undoes only successful notes after a partial move onto a folder row', async () => {
    const props = await dropSelectionAboveFolderNote(vi.fn().mockResolvedValue(['c']))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update these notes: c')
    expect(props.onReorderNotes).toHaveBeenCalledWith(['d', 'e'])
    expect(rowOrder()).toEqual(['d', 'e', 'a', 'b', 'c'])
    expect(checkbox('c')).toBeChecked()
    expect(checkbox('d')).not.toBeChecked()
    await undoLastMove()
    expect(props.onMoveNoteToFolder.mock.calls).toEqual([['d', null]])
    expect(props.onReorderNotes).toHaveBeenLastCalledWith(['a', 'b', 'c', 'd'])
    expect(rowOrder()).toEqual(['e', 'a', 'b', 'c', 'd'])
  })

  it('returns failed batch members to their previous folders and undoes only saved moves', async () => {
    const onMoveNoteToFolder = vi.fn().mockResolvedValue(undefined)
    render(
      <StatefulSidebar
        {...defaultSidebarProps()}
        initialNotes={[note('a'), note('b')]}
        folders={[folder('f', 'Week')]}
        onBatchNotes={vi.fn().mockResolvedValue(['b'])}
        onMoveNoteToFolder={onMoveNoteToFolder}
      />,
    )
    await startSelectionFromBlank()
    await userEvent.click(checkbox('a'))
    await userEvent.click(checkbox('b'))
    placeRects({
      '[data-row="a"]': box(0, 10, 200, 44),
      '[data-row="b"]': box(0, 60, 200, 44),
      '[data-folder="f"]': box(0, 150, 200, 44),
      '[data-folder-head="f"]': box(0, 150, 200, 44),
    })
    mouseDrag(rowButton('a'), [50, 32], [50, 172])
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update these notes: b')
    expect(document.querySelector('[data-top] [data-row="b"]')).not.toBeNull()
    await undoLastMove()
    expect(onMoveNoteToFolder.mock.calls).toEqual([['a', null]])
  })

  it('keeps the saved position and explains an undo that failed', async () => {
    const onReorderNotes = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Offline'))
    render(<StatefulSidebar {...defaultSidebarProps()} initialNotes={notes} onReorderNotes={onReorderNotes} />)
    rowButton('a').focus()
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await undoLastMove()
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline')
    expect(rowOrder()).toEqual(['b', 'a', 'c'])
  })

  it('persists a manual keyboard move through the same write path', async () => {
    const onReorderNotes = vi.fn().mockResolvedValue(undefined)
    renderSidebar({ notes, onReorderNotes })
    rowButton('a').focus()
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}')
    await waitFor(() => expect(onReorderNotes).toHaveBeenCalledWith(['b', 'a', 'c']))
    await undoLastMove()
    expect(onReorderNotes).toHaveBeenLastCalledWith(['a', 'b', 'c'])
  })
})

describe('batch note selection', () => {
  async function start(extra: Overrides = {}) {
    const view = renderSidebar({
      notes: [note('a'), note('b'), note('c'), note('d')],
      ...extra,
    })
    await startSelectionFromBlank()
    return view
  }

  it('waits for known counts before offering or rendering selection', async () => {
    const onBatchNotes = vi.fn().mockResolvedValue([])
    const onExportNotes = vi.fn()
    const { props, rerender } = renderSidebar({
      notes: [],
      folders: [folder('f', 'Week')],
      loadingNotes: true,
      onBatchNotes,
      onExportNotes,
    })
    fireEvent.contextMenu(required(document.querySelector<HTMLElement>('[data-list]')), { clientX: 20, clientY: 20 })
    expect(screen.queryByRole('menuitem', { name: 'Select multiple' })).not.toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    rerender(
      <Sidebar
        {...props}
        notes={[]}
        folders={[folder('f', 'Week')]}
        loadingNotes={false}
        onBatchNotes={onBatchNotes}
        onExportNotes={onExportNotes}
      />,
    )
    fireEvent.contextMenu(required(document.querySelector<HTMLElement>('[data-list]')), { clientX: 20, clientY: 20 })
    expect(screen.getByRole('menuitem', { name: 'Select multiple' })).toBeInTheDocument()
  })

  it('selects a range in rendered order and exits with Escape', async () => {
    const user = userEvent.setup()
    const { props } = await start({ notes: [note('a'), note('b'), note('c'), note('d', { pinned: true })] })
    await user.click(checkbox('d'))
    fireEvent.click(rowButton('b'), { shiftKey: true, detail: 1 })
    for (const id of ['d', 'a', 'b']) expect(checkbox(id)).toBeChecked()
    expect(checkbox('c')).not.toBeChecked()
    expect(props.onSelectNote).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('exports a collapsed folder including pinned members and clears all', async () => {
    const { props } = await start({
      notes: [note('a', { folderId: 'f' }), note('b', { folderId: 'f', pinned: true }), note('c')],
      folders: [folder('f', 'Week', { is_collapsed: true })],
    })
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select Week' }))
    expect(checkbox('Week')).toHaveAttribute('aria-checked', 'true')
    expect(checkbox('b')).toBeChecked()
    const menu = await openSelectionMenu()
    expect(within(menu).getByRole('menuitem', { name: 'Select all' })).toBeInTheDocument()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Export' }))
    expect(props.onExportNotes).toHaveBeenCalledWith(['a', 'b'])
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  const scope: CourseScope = {
    currentCourseId: null,
    courses: [course('c2', 'Other')],
    loading: false,
    onSelectCourse: vi.fn(),
    onMoveNoteToCourse: vi.fn(),
  }

  it('clears the range on course changes and exports only the current course', async () => {
    const { props, rerender } = await start({
      notes: [note('a'), note('b'), note('c'), note('d', { courseId: 'c2' })],
      courseScope: scope,
    })
    fireEvent.click(rowButton('a'), { detail: 1 })
    fireEvent.click(rowButton('c'), { shiftKey: true, detail: 1 })
    expect(checkbox('b')).toBeChecked()
    rerender(
      <Sidebar
        {...props}
        notes={[note('a'), note('b'), note('c'), note('d', { courseId: 'c2' })]}
        courseScope={{ ...scope, currentCourseId: 'c2' }}
      />,
    )
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    await startSelectionFromBlank()
    const menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Select all' }))
    const exportMenu = await openSelectionMenu()
    await userEvent.click(within(exportMenu).getByRole('menuitem', { name: 'Export' }))
    expect(props.onExportNotes).toHaveBeenCalledWith(['d'])
  })

  it('moves across folders and courses and keeps only failed notes selected', async () => {
    const onBatchNotes = vi.fn().mockResolvedValueOnce(['a']).mockResolvedValueOnce([])
    await start({
      onBatchNotes,
      courseScope: scope,
      folders: [folder('f', 'Week')],
    })
    let menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Select all' }))
    menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Week' }))
    expect(onBatchNotes).toHaveBeenCalledWith(['a', 'b', 'c', 'd'], 'move_folder', 'f')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not update these notes: a. Retry the remaining selection.')
    expect(checkbox('a')).toBeChecked()
    for (const id of ['b', 'c', 'd']) expect(checkbox(id)).not.toBeChecked()
    menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to course' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Other' }))
    expect(onBatchNotes).toHaveBeenCalledWith(['a'], 'move_course', 'c2')
    await waitFor(() => expect(screen.queryByRole('checkbox')).not.toBeInTheDocument())
  })

  it('right-clicks a selected row to act on every selected note', async () => {
    await start({ folders: [folder('f', 'Week')] })
    await userEvent.click(checkbox('a'))
    await userEvent.click(checkbox('c'))
    fireEvent.contextMenu(rowButton('a'), { clientX: 40, clientY: 40 })
    const menu = screen.getByRole('menu', { name: 'More actions' })
    expect(within(menu).getByRole('menuitem', { name: 'Delete 2 notes' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Move to folder' })).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(screen.getByText('2 selected')).toBeVisible()
  })

  it('shows a toast for a stale partial failure after switching courses', async () => {
    let resolveBatch: (failed: string[]) => void = () => undefined
    const onBatchNotes = vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          resolveBatch = resolve
        }),
    )
    const scoped: CourseScope = {
      currentCourseId: 'c1',
      courses: [course('c2', 'Other')],
      loading: false,
      onSelectCourse: vi.fn(),
      onMoveNoteToCourse: vi.fn(),
    }
    const { props, rerender } = await start({
      notes: [note('a', { courseId: 'c1' }), note('b', { courseId: 'c2' })],
      folders: [folder('f', 'Week', { course_id: 'c1' })],
      courseScope: scoped,
      onBatchNotes,
    })
    await userEvent.click(checkbox('a'))
    const menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Week' }))
    rerender(
      <Sidebar
        {...props}
        notes={[note('a', { courseId: 'c1' }), note('b', { courseId: 'c2' })]}
        folders={[folder('f', 'Week', { course_id: 'c1' })]}
        courseScope={{ ...scoped, currentCourseId: 'c2' }}
        onBatchNotes={onBatchNotes}
      />,
    )
    await startSelectionFromBlank()
    await userEvent.click(checkbox('b'))
    await act(async () => {
      resolveBatch(['a'])
      await Promise.resolve()
    })
    expect(notifications.notifyError).toHaveBeenCalledWith('Task failed', expect.stringContaining('a'))
    expect(checkbox('b')).toBeChecked()
  })

  it('shows a failed request in the notice line after leaving selection', async () => {
    let rejectBatch: (error: unknown) => void = () => undefined
    const onBatchNotes = vi.fn(
      () =>
        new Promise<string[]>((_, reject) => {
          rejectBatch = reject
        }),
    )
    await start({ onBatchNotes, notes: [note('a')], folders: [folder('f', 'Week')] })
    await userEvent.click(checkbox('a'))
    const menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Week' }))
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    await act(async () => {
      rejectBatch(new BatchUserMessageError('The target folder no longer exists.'))
      await Promise.resolve()
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('The target folder no longer exists.')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('keeps selected notes hidden by the title filter and acts on all of them', async () => {
    const user = userEvent.setup()
    const { props } = await start({ notes: [note('Linear Algebra'), note('Calculus'), note('Biology')] })
    await user.click(checkbox('Linear Algebra'))
    await user.click(checkbox('Biology'))
    const filter = await openFilter()
    await user.type(filter, 'algebra')
    await user.click(document.body)
    expect(await screen.findByText('2 selected, 1 hidden')).toBeInTheDocument()
    const menu = await openSelectionMenu()
    await user.click(within(menu).getByRole('menuitem', { name: 'Export' }))
    expect(props.onExportNotes).toHaveBeenCalledWith(['Linear Algebra', 'Biology'])
  })

  it('keeps only the remaining notes selected when a batch request fails', async () => {
    const onBatchNotes = vi.fn().mockRejectedValue(
      new BatchUserMessageError('Some notes failed. Retry the remaining selection.', {
        remainingIds: ['b'],
      }),
    )
    await start({
      onBatchNotes,
      notes: [note('a'), note('b'), note('c')],
      folders: [folder('f', 'Week')],
    })
    let menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Select all' }))
    menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Move to folder' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Week' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Some notes failed. Retry the remaining selection.',
    )
    expect(checkbox('b')).toBeChecked()
    expect(checkbox('a')).not.toBeChecked()
    expect(checkbox('c')).not.toBeChecked()
  })

  it('shows notes whose folder is not loaded and lets them be unchecked', async () => {
    const { props } = await start({
      notes: [note('shown'), note('hidden', { folderId: 'unloaded' })],
      folders: [],
      onCreateFolder: vi.fn(),
    })
    let menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Select all' }))
    expect(checkbox('shown')).toBeChecked()
    expect(checkbox('hidden')).toBeChecked()
    expect(screen.getByText('2 selected')).toBeVisible()

    await userEvent.click(checkbox('hidden'))
    expect(checkbox('hidden')).not.toBeChecked()
    expect(screen.getByText('1 selected')).toBeVisible()
    menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Export' }))
    expect(props.onExportNotes).toHaveBeenCalledWith(['shown'])
  })

  it('prunes removed ids including an empty refresh', async () => {
    const { props, rerender } = await start()
    const menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Select all' }))
    rerender(<Sidebar {...props} notes={[note('b'), note('e')]} />)
    expect(checkbox('b')).toBeChecked()
    expect(checkbox('e')).not.toBeChecked()
    rerender(<Sidebar {...props} notes={[]} />)
    expect(screen.getByText('0 selected')).toBeVisible()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  testChineseErrors('explains a batch rejection', async (message, expected) => {
    renderSidebar({
      onBatchNotes: vi.fn().mockRejectedValueOnce(new BatchUserMessageError(message)),
      notes: [note('a')],
      folders: [folder('f', 'Week')],
    })
    fireEvent.contextMenu(required(document.querySelector<HTMLElement>('[data-list]')), { clientX: 20, clientY: 20 })
    await userEvent.click(screen.getByRole('menuitem', { name: '多选' }))
    await userEvent.click(screen.getByRole('checkbox', { name: '选择 a' }))
    await userEvent.click(screen.getByRole('button', { name: '对选中的操作' }))
    await userEvent.click(screen.getByRole('menuitem', { name: '移到文件夹' }))
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Week' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('confirms before trashing and shows a network failure', async () => {
    const onBatchNotes = vi.fn().mockRejectedValue(new Error('timeout'))
    await start({ onBatchNotes })
    await userEvent.click(checkbox('a'))
    const menu = await openSelectionMenu()
    await userEvent.click(within(menu).getByRole('menuitem', { name: /^Delete Note/ }))
    expect(onBatchNotes).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Delete selected' })).toBeInTheDocument()
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    expect(onBatchNotes).toHaveBeenCalledWith(['a'], 'delete', undefined)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not update notes. timeout')
    expect(checkbox('a')).toBeChecked()
  })
})
