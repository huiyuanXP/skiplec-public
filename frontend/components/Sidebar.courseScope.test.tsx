import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Sidebar } from './Sidebar'
import type { CourseScope } from './CourseSwitcher'
import type { Note } from '../types'
import type { Course, NoteFolder } from '../services/api'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params
        ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params[name] ?? ''))
        : key,
    i18n: { resolvedLanguage: 'en', language: 'en', changeLanguage: vi.fn() },
  }),
}))
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { username: 'u' }, logout: vi.fn() }) }))
vi.mock('../contexts/TokenContext', () => ({ useToken: () => ({ balance: 1 }) }))
vi.mock('./NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifySuccess: vi.fn(), notifyError: vi.fn(), removeNotification: vi.fn() }),
}))

const course = (id: string, name: string): Course => ({
  id,
  name,
  sort_order: 0,
  prerequisite_ids: [],
  created_at: '',
  updated_at: '',
})

const note = (id: string, courseId: string | null, folderId: string | null = null): Note => ({
  id,
  title: id,
  htmlContent: '',
  createdAt: new Date(0),
  courseId,
  folderId,
  taskId: id,
})

const folder = (id: string, name: string, courseId: string | null): NoteFolder => ({
  id,
  name,
  sort_order: 0,
  is_collapsed: false,
  course_id: courseId,
  created_at: '',
  updated_at: '',
})

const notes = [note('calc-1', 'c1'), note('calc-2', 'c1', 'f1'), note('algebra-1', 'c2'), note('loose-1', null)]
const folders = [folder('f1', 'Week 1', 'c1'), folder('f2', 'Chapter A', 'c2'), folder('f3', 'Inbox', null)]

const makeScope = (currentCourseId: string | null): CourseScope => ({
  courses: [course('c1', 'Calculus I'), course('c2', 'Linear Algebra')],
  loading: false,
  currentCourseId,
  onSelectCourse: vi.fn(),
  onMoveNoteToCourse: vi.fn().mockResolvedValue(undefined),
})

function renderSidebar(scope: CourseScope | undefined, extra: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  return render(
    <Sidebar
      selectedNoteId={null}
      onSelectNote={vi.fn()}
      onNewNote={vi.fn()}
      notes={notes}
      folders={folders}
      courseScope={scope}
      {...extra}
    />,
  )
}

describe('Sidebar course scope', () => {
  beforeEach(() => vi.clearAllMocks())

  it('shows only the current course notes and folders', () => {
    renderSidebar(makeScope('c1'))

    expect(screen.getByRole('button', { name: 'New Note' })).toHaveClass('bg-foreground')
    expect(screen.getByText('calc-1')).toBeInTheDocument()
    expect(screen.getByText('calc-2')).toBeInTheDocument()
    expect(screen.getByText('Week 1')).toBeInTheDocument()
    for (const hidden of ['algebra-1', 'loose-1', 'Chapter A', 'Inbox']) {
      expect(screen.queryByText(hidden)).not.toBeInTheDocument()
    }
  })

  it('shows uncategorized notes and folders under the default Uncategorized entry', () => {
    renderSidebar(makeScope(null))

    expect(screen.getByText('loose-1')).toBeInTheDocument()
    expect(screen.getByText('Inbox')).toBeInTheDocument()
    expect(screen.queryByText('calc-1')).not.toBeInTheDocument()
    expect(screen.queryByText('Week 1')).not.toBeInTheDocument()
  })

  it('counts only the notes in scope and lists course names with their counts', async () => {
    renderSidebar(makeScope('c1'))
    const scope = screen.getByRole('button', { name: 'Calculus I: Switch and list actions' })
    expect(scope).toHaveTextContent('Calculus I')
    expect(scope).toHaveTextContent('2')

    await userEvent.click(scope)
    const menu = screen.getByRole('menu', { name: 'Calculus I' })
    expect(within(menu).getByRole('menuitemradio', { name: 'Calculus I' })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(within(menu).getByRole('menuitemradio', { name: 'Calculus I' })).toHaveTextContent('2')
    expect(within(menu).getByRole('menuitemradio', { name: 'Linear Algebra' })).toHaveTextContent('1')
    expect(within(menu).getByRole('menuitemradio', { name: 'Uncategorized' })).toHaveTextContent('1')
  })

  it('shows the empty state for a course without notes while other courses have notes', () => {
    renderSidebar({ ...makeScope('c1'), currentCourseId: 'c3' })
    expect(screen.getByRole('button', { name: 'New Note' })).toHaveClass('bg-foreground')
    expect(screen.queryByText('calc-1')).not.toBeInTheDocument()
    expect(screen.queryByText('loose-1')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No notes yet' })).toBeVisible()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(screen.getByText('Create a note or generate one from your materials.')).toBeVisible()
  })

  it('shows only the folder empty hint when a course has folders but no notes', () => {
    renderSidebar(
      { ...makeScope('c1'), currentCourseId: 'c3' },
      { folders: [folder('f4', 'Empty Week', 'c3')] },
    )
    expect(screen.getByText('Empty Week')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New Note' })).toHaveClass('bg-foreground')
    expect(screen.getAllByText('Drop notes here').length).toBeGreaterThan(0)
    expect(screen.queryByText('No notes yet')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Filter and search' })).toBeVisible()
  })

  it('creates new folders inside the current course', async () => {
    const onCreateFolder = vi.fn().mockResolvedValue(undefined)
    renderSidebar(makeScope('c2'), { onCreateFolder })

    await userEvent.click(screen.getByRole('button', { name: 'New Folder' }))
    await userEvent.type(screen.getByPlaceholderText('Folder name'), 'Chapter B{Enter}')

    expect(onCreateFolder).toHaveBeenCalledWith('Chapter B', 'c2')
  })

  it('moves a note to another course from its row menu with the current course checked', async () => {
    const scope = makeScope('c1')
    renderSidebar(scope)

    await userEvent.click(screen.getByRole('button', { name: 'More actions for calc-1' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Move to course: calc-1' }))
    expect(screen.getByRole('menuitemradio', { name: 'Calculus I' })).toHaveAttribute('aria-checked', 'true')
    await userEvent.click(screen.getByRole('menuitemradio', { name: 'Linear Algebra' }))

    expect(scope.onMoveNoteToCourse).toHaveBeenCalledWith('calc-1', 'c2')
  })

  it('moves from the keyboard and returns to the course action with ArrowLeft', async () => {
    const user = userEvent.setup()
    const scope = makeScope('c1')
    renderSidebar(scope)
    await user.click(screen.getByRole('button', { name: 'More actions for calc-1' }))
    const item = screen.getByRole('menuitem', { name: 'Move to course: calc-1' })
    item.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('menuitemradio', { name: 'Calculus I' })).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(screen.getByRole('menuitem', { name: 'Move to course: calc-1' })).toHaveFocus()
    await user.keyboard('{ArrowRight}{End}{Enter}')
    expect(scope.onMoveNoteToCourse).toHaveBeenCalledWith('calc-1', null)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('checks Uncategorized when already there and closes on Tab', async () => {
    const user = userEvent.setup()
    const scope = makeScope(null)
    renderSidebar(scope)
    await user.click(screen.getByRole('button', { name: 'More actions for loose-1' }))
    await user.click(screen.getByRole('menuitem', { name: 'Move to course: loose-1' }))
    expect(screen.getByRole('menuitemradio', { name: 'Uncategorized' })).toHaveAttribute('aria-checked', 'true')
    await user.tab()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(scope.onMoveNoteToCourse).not.toHaveBeenCalled()
  })

  it('shows every note under the All notes label when no course scope is given', () => {
    renderSidebar(undefined)

    for (const title of ['calc-1', 'algebra-1', 'loose-1']) {
      expect(screen.getByText(title)).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'All notes: Switch and list actions' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Course:/ })).not.toBeInTheDocument()
  })

  it('shows the current course name in the title row and clears the search when switching courses', async () => {
    const { rerender } = renderSidebar(makeScope('c2'))
    expect(screen.getByRole('button', { name: 'Linear Algebra: Switch and list actions' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search note titles' }), 'algebra')
    expect(screen.getByRole('searchbox')).toHaveValue('algebra')

    rerender(
      <Sidebar
        selectedNoteId={null}
        onSelectNote={vi.fn()}
        onNewNote={vi.fn()}
        notes={notes}
        folders={folders}
        courseScope={makeScope('c1')}
      />,
    )
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Filter and search' }))
    expect(screen.getByRole('searchbox', { name: 'Search note titles' })).toHaveValue('')
  })
})
