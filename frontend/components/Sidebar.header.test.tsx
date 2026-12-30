import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from './Sidebar'
import type { Note } from '../types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
        : key,
    i18n: { resolvedLanguage: 'en', language: 'en', changeLanguage: vi.fn() },
  }),
}))
const navigate = vi.fn()
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { username: 'u' }, logout: vi.fn() }) }))
vi.mock('../contexts/TokenContext', () => ({ useToken: () => ({ balance: 1 }) }))
vi.mock('./NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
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

function sidebarProps(overrides: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  return {
    selectedNoteId: null,
    onSelectNote: vi.fn(),
    onNewNote: vi.fn(),
    notes: [note('Alpha'), note('Beta')],
    onCreateFolder: vi.fn().mockResolvedValue(undefined),
    onRefresh: vi.fn(),
    ...overrides,
  }
}

function required<T extends Element>(element: T | null): T {
  if (!element) throw new Error('Missing element')
  return element
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('Sidebar header', () => {
  it('shows the name, count, filter and folder actions in the panel title row', () => {
    render(<Sidebar {...sidebarProps()} />)

    const scope = screen.getByRole('button', { name: 'All notes: Switch and list actions' })
    expect(scope).toHaveTextContent('All notes')
    expect(scope).toHaveTextContent('2')
    expect(screen.getByTestId('sidebar-header')).toHaveAttribute('data-panel-handle', '')
    expect(screen.getByRole('button', { name: 'Filter and search' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New Folder' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Collapse' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand Sidebar' })).not.toBeInTheDocument()
  })

  it('hides the count until the list is known and shows the loading line', () => {
    const { rerender } = render(
      <Sidebar {...sidebarProps({ notes: [], folders: [], loadingNotes: true })} />,
    )
    const scope = screen.getByRole('button', { name: 'All notes: Switch and list actions' })
    expect(scope).not.toHaveTextContent('0')
    expect(scope.querySelector('span.text-xs')).toBeNull()
    expect(screen.getByText('Loading notes…')).toBeInTheDocument()

    rerender(<Sidebar {...sidebarProps({ notes: [note('Alpha')], loadingNotes: false })} />)
    expect(scope).toHaveTextContent('1')
    expect(screen.queryByText('Loading notes…')).not.toBeInTheDocument()
  })

  it('offers a blank-area refresh that is disabled and spinning while loading', async () => {
    const onRefresh = vi.fn()
    const { rerender } = render(<Sidebar {...sidebarProps({ onRefresh, loadingNotes: true })} />)

    fireEvent.contextMenu(required(document.querySelector<HTMLElement>('[data-list]')), { clientX: 30, clientY: 30 })
    const refresh = screen.getByRole('menuitem', { name: 'Refresh' })
    expect(refresh).toBeDisabled()
    expect(refresh.querySelector('.lucide-refresh-cw')).toHaveClass('animate-spin')

    rerender(<Sidebar {...sidebarProps({ onRefresh, loadingNotes: false })} />)
    fireEvent.contextMenu(required(document.querySelector<HTMLElement>('[data-list]')), { clientX: 30, clientY: 30 })
    await userEvent.click(screen.getByRole('menuitem', { name: 'Refresh' }))
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('lists courses, management and list actions in the scope menu', async () => {
    const scope = {
      courses: [{ id: 'c1', name: 'Calculus', sort_order: 0, prerequisite_ids: [], created_at: '', updated_at: '' }],
      loading: false,
      currentCourseId: 'c1' as string | null,
      onSelectCourse: vi.fn(),
      onMoveNoteToCourse: vi.fn().mockResolvedValue(undefined),
    }
    render(
      <Sidebar
        {...sidebarProps({
          notes: [note('Alpha', { courseId: 'c1' })],
          courseScope: scope,
          onBatchNotes: vi.fn().mockResolvedValue([]),
          onExportNotes: vi.fn(),
        })}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Calculus: Switch and list actions' }))
    const menu = screen.getByRole('menu', { name: 'Calculus' })
    expect(within(menu).getByRole('menuitemradio', { name: 'Calculus' })).toHaveAttribute('aria-checked', 'true')
    expect(within(menu).getByRole('menuitemradio', { name: /Uncategorized/ })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'New Folder' })).toBeInTheDocument()
    expect(within(menu).getByRole('menuitem', { name: 'Select multiple' })).toBeInTheDocument()
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Manage courses' }))
    expect(navigate).toHaveBeenCalledWith('/courses')
  })

  it('offers Retry on a notes list error and keeps existing notes visible', () => {
    const onRefresh = vi.fn()
    const { rerender } = render(
      <Sidebar
        {...sidebarProps({
          notes: [],
          notesError: new Error('Document storage is temporarily unavailable'),
          onRefresh,
        })}
      />,
    )
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(
      'Your notes could not be loaded. Document storage is temporarily unavailable. Try again in a moment.',
    )
    expect(screen.queryByText('No notes yet')).not.toBeInTheDocument()
    fireEvent.click(within(alert).getByText('Retry'))
    expect(onRefresh).toHaveBeenCalledTimes(1)

    rerender(
      <Sidebar {...sidebarProps({ notes: [note('Alpha')], notesError: new Error('offline'), loadingNotes: true, onRefresh })} />,
    )
    expect(within(screen.getByRole('alert')).getByText('Retry')).toBeDisabled()
    expect(screen.getByText('Alpha')).toBeVisible()
  })
})
