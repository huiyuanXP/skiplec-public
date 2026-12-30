import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Course, CourseCard } from '../../services/api'
import { NotificationContainer, NotificationProvider } from '../../components/NotificationSystem'
import { controlPrimaryButton } from '@/components/ui/controls'
import { CoursesPage } from './CoursesPage'
import { renderSlotTree, settleLazyContent } from '../../test/slotHarness'
import { CURRENT_COURSE_STORAGE_KEY } from './currentCourse'
import { __resetAvailableModelsCache } from '../../components/UserModelSelector'
import { setTestLanguage, testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api, captureError } = vi.hoisted(() => ({
  api: {
    listCourses: vi.fn(),
    createCourse: vi.fn(),
    updateCourse: vi.fn(),
    deleteCourse: vi.fn(),
    restoreTrashItem: vi.fn(),
    reorderCourses: vi.fn(),
    setCoursePrerequisites: vi.fn(),
    listCheatSheets: vi.fn(),
    listCourseProgress: vi.fn(),
    getAvailableModels: vi.fn(),
  },
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))

vi.mock('../../lib/errors', () => ({ captureError }))

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useEndpointConfig: () => ({
    activeEndpoint: { endpoint_id: 'p1', display_name: 'Endpoint One', model_ids: [] },
    endpoints: [],
    chatModels: [],
    isLoading: false,
    modelsError: null,
  }),
}))

vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => null,
}))

import { ApiError } from '../../services/api'

const course = (id: string, name: string, sort_order: number, prerequisite_ids: string[] = []): Course => ({
  id,
  name,
  sort_order,
  prerequisite_ids,
  created_at: '2026-12-10T00:00:00',
  updated_at: '2026-12-10T00:00:00',
})

const calculus = course('c1', 'Calculus I', 0)
const algebra = course('c2', 'Linear Algebra', 1, ['c1'])
const ml = course('c3', 'Machine Learning', 2)

function NotesWorkbench() {
  const { search } = useLocation()
  return <div>notes workbench{search}</div>
}

function renderPage() {
  return renderSlotTree((slotProps) => (
    <NotificationProvider>
      <NotificationContainer />
      <MemoryRouter initialEntries={['/courses']}>
        <Routes>
          <Route path="/courses" element={<CoursesPage renderSlot={slotProps.renderSlot} />} />
          <Route path="/html-notes" element={<NotesWorkbench />} />
        </Routes>
      </MemoryRouter>
    </NotificationProvider>
  ))
}

const summary = (completion: number, to_verify = false) => ({
  completion,
  status: completion >= 0.8 ? ('done' as const) : completion > 0 ? ('in_progress' as const) : ('unread' as const),
  to_verify,
  total: 2,
  done: 1,
  started: 1,
  to_verify_count: 0,
})

const calculusCard: CourseCard = {
  id: 'c1',
  name: 'Calculus I',
  summary: summary(0.62),
  lesson_count: 8,
  last_read: { task_id: 't2', title: 'Derivatives', completion: 0.35, at: '2026-12-20T10:30:00+00:00' },
  due_count: 2,
  at_risk_count: 1,
  lessons: [
    { task_id: 't1', title: 'Limits', completion: 0.9, status: 'done' },
    { task_id: 't2', title: 'Derivatives', completion: 0.35, status: 'in_progress' },
  ],
}

const ready = () => screen.findByRole('link', { name: 'Calculus I' })
const row = (name: string) => screen.getByRole('link', { name }).closest('li') as HTMLElement
const courseNames = () => screen.getAllByRole('listitem').map((item) => within(item).getByRole('heading').textContent)
const primaryButtons = () =>
  screen
    .getAllByRole('button')
    .filter((button) => controlPrimaryButton.split(' ').every((token) => button.classList.contains(token)))
const addCourse = () => userEvent.click(screen.getByRole('button', { name: 'Add course' }))

async function chooseAction(courseName: string, action: string) {
  await userEvent.click(
    within(row(courseName)).getByRole('button', { name: (name) => name.endsWith(`: ${courseName}`), expanded: false }),
  )
  await userEvent.click(screen.getByRole('menuitem', { name: action }))
}

describe('CoursesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    __resetAvailableModelsCache()
    api.listCourses.mockResolvedValue([calculus, algebra, ml])
    api.listCourseProgress.mockResolvedValue([])
    api.getAvailableModels.mockResolvedValue({
      note_generation: [],
      slide_parsing: [],
      lecture_parsing: [],
      parsing: [],
    })
  })

  it('shows a loading state before the list arrives', () => {
    api.listCourses.mockReturnValue(new Promise(() => undefined))
    renderPage()
    expect(screen.getByText('Loading courses...')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('focuses the empty first course name without submitting', async () => {
    api.listCourses.mockResolvedValue([])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Create course' }))
    expect(screen.getByLabelText('Course name')).toHaveFocus()
    expect(api.createCourse).not.toHaveBeenCalled()
  })

  it('makes creating the first course the sole primary action and keeps Uncategorized available', async () => {
    api.listCourses.mockResolvedValue([])
    api.createCourse.mockRejectedValueOnce(new ApiError('Invalid name', 422)).mockResolvedValue(calculus)
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Start with one course' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Uncategorized notes' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add course' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Course graph' })).not.toBeInTheDocument()
    const create = screen.getByRole('button', { name: 'Create course' })
    expect(primaryButtons()).toEqual([create])
    await userEvent.type(screen.getByLabelText('Course name'), 'Calculus I')
    await userEvent.click(create)
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid name')
    expect(screen.getByLabelText('Course name')).toHaveValue('Calculus I')
    await userEvent.click(create)
    await ready()
    expect(api.createCourse).toHaveBeenLastCalledWith('Calculus I', 0)
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add course' })).toBeInTheDocument()
  })

  it('lists courses in order with their prerequisites', async () => {
    renderPage()
    await ready()
    expect(courseNames()).toEqual(['Calculus I', 'Linear Algebra', 'Machine Learning'])
    expect(within(row('Linear Algebra')).getByText('Prerequisites: Calculus I')).toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Remove prerequisite: Calculus I')).not.toBeInTheDocument()
  })

  it('lists multiple prerequisites in Chinese and shows the translated lesson count', async () => {
    setTestLanguage('zh')
    api.listCourses.mockResolvedValue([calculus, algebra, { ...ml, prerequisite_ids: ['c1', 'c2'] }])
    api.listCourseProgress.mockResolvedValue([calculusCard])
    renderPage()
    await ready()
    expect(within(row('Machine Learning')).getByText('先修：Calculus I、Linear Algebra')).toBeInTheDocument()
    expect(within(row('Calculus I')).getByText('1 / 8 课')).toBeInTheDocument()
    expect(within(row('Calculus I')).getByRole('link', { name: '还有 6 课' })).toHaveTextContent('+6')
    expect(screen.getByRole('button', { name: '继续读' })).toBeInTheDocument()
  })

  it('links every course to its knowledge map and the header to the graph of all courses', async () => {
    renderPage()
    await ready()
    expect(screen.getByRole('link', { name: 'Knowledge map: Linear Algebra' })).toHaveAttribute(
      'href',
      '/courses/c2/map',
    )
    expect(screen.getByRole('link', { name: 'Course graph' })).toHaveAttribute('href', '/courses/graph')
  })

  testChineseErrors('loading courses', async (message, expected) => {
    api.listCourses.mockRejectedValueOnce(new Error(message))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('updating one course', async (message, expected) => {
    api.setCoursePrerequisites.mockRejectedValueOnce(new ApiError(message, 409))
    renderPage()
    await ready()
    await chooseAction('Calculus I', '先修课程')
    await userEvent.selectOptions(screen.getByLabelText('添加先修课程: Calculus I'), 'c2')
    expect(await within(row('Calculus I')).findByRole('alert')).toHaveTextContent(expected)
  })

  it('surfaces a load failure and retries', async () => {
    api.listCourses.mockRejectedValueOnce(new Error('Backend unreachable'))
    renderPage()
    expect(await screen.findByText('Backend unreachable')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await ready()).toBeInTheDocument()
    expect(screen.queryByText('Backend unreachable')).not.toBeInTheDocument()
  })

  it('creates a course after the last one and clears the field', async () => {
    api.createCourse.mockResolvedValue(course('c4', 'Thinking in Systems', 3))
    renderPage()
    await ready()

    await addCourse()
    expect(screen.getByLabelText('Course name')).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Course name'), '  Thinking in Systems  ')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(api.createCourse).toHaveBeenCalledWith('Thinking in Systems', 3)
    expect(await screen.findByRole('link', { name: 'Thinking in Systems' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Course name')).not.toBeInTheDocument()
    await addCourse()
    expect(screen.getByLabelText('Course name')).toHaveValue('')
  })

  it('closes the add form on Escape or Cancel and restores focus', async () => {
    renderPage()
    await ready()
    await addCourse()
    await userEvent.keyboard('Draft')
    await addCourse()
    expect(screen.getByLabelText('Course name')).toHaveFocus()
    expect(screen.getByLabelText('Course name')).toHaveValue('Draft')
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add course' })).toHaveFocus()
    await addCourse()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(api.createCourse).not.toHaveBeenCalled()
  })

  it('shows the server message when creating fails and keeps the typed name', async () => {
    api.createCourse.mockRejectedValue(new ApiError('Course name must not be empty', 422, 'Unprocessable'))
    renderPage()
    await ready()

    await addCourse()
    await userEvent.type(screen.getByLabelText('Course name'), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Course name must not be empty')
    expect(screen.getByLabelText('Course name')).toHaveValue('x')
    expect(captureError).not.toHaveBeenCalled()
  })

  it('renames a course inline', async () => {
    api.updateCourse.mockResolvedValue({ ...calculus, name: 'Calculus II' })
    renderPage()
    await ready()

    await chooseAction('Calculus I', 'Rename course')
    const input = screen.getByLabelText('Rename course')
    await userEvent.clear(input)
    await userEvent.type(input, 'Calculus II{Enter}')

    expect(api.updateCourse).toHaveBeenCalledWith('c1', { name: 'Calculus II' })
    expect(await screen.findByRole('link', { name: 'Calculus II' })).toBeInTheDocument()
  })

  it('ignores Enter during composition, cancels with Escape and commits on blur', async () => {
    api.updateCourse.mockResolvedValue({ ...calculus, name: '微积分' })
    renderPage()
    await ready()
    await chooseAction('Calculus I', 'Rename course')
    const input = screen.getByLabelText('Rename course')
    expect(input).toHaveFocus()
    await userEvent.type(input, ' draft')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(input).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(api.updateCourse).not.toHaveBeenCalled()
    await chooseAction('Calculus I', 'Rename course')
    await userEvent.clear(screen.getByLabelText('Rename course'))
    await userEvent.keyboard('微积分{Tab}')
    expect(api.updateCourse).toHaveBeenCalledTimes(1)
    expect(api.updateCourse).toHaveBeenCalledWith('c1', { name: '微积分' })
    expect(await screen.findByRole('link', { name: '微积分' })).toBeInTheDocument()
  })

  it('deletes a course after confirmation and drops it from other courses prerequisites', async () => {
    api.deleteCourse.mockResolvedValue({ success: true })
    renderPage()
    await ready()

    await chooseAction('Calculus I', 'Delete Course')
    expect(screen.getByText(/Its notes and folders move to Uncategorized/)).toBeInTheDocument()
    expect(api.deleteCourse).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(screen.queryByRole('link', { name: 'Calculus I' })).not.toBeInTheDocument())
    expect(api.deleteCourse).toHaveBeenCalledWith('c1')
    expect(within(row('Linear Algebra')).queryByText(/Prerequisites:/)).not.toBeInTheDocument()
    await chooseAction('Linear Algebra', 'Prerequisites')
    expect(within(row('Linear Algebra')).queryByLabelText(/Remove prerequisite/)).not.toBeInTheDocument()
  })

  it('offers Undo after deleting a course and brings it back through the trash API', async () => {
    api.deleteCourse.mockResolvedValue({ success: true })
    api.restoreTrashItem.mockResolvedValue({ success: true })
    api.listCourseProgress.mockResolvedValueOnce([]).mockResolvedValue([calculusCard])
    renderPage()
    await ready()
    await chooseAction('Calculus I', 'Delete Course')
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Calculus I' })).not.toBeInTheDocument())
    api.listCourses.mockClear()
    api.listCourses.mockResolvedValue([calculus, algebra, ml])

    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }))

    expect(api.restoreTrashItem).toHaveBeenCalledWith('course', 'c1')
    expect(await screen.findByRole('heading', { name: 'Derivatives' })).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Calculus I' })).toBeInTheDocument()
    expect(api.listCourses).toHaveBeenCalledTimes(1)
  })

  it('shows no Undo when deleting a course fails', async () => {
    api.deleteCourse.mockRejectedValue(new ApiError('Course not found', 404, 'Not Found'))
    renderPage()
    await ready()

    await chooseAction('Calculus I', 'Delete Course')
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await within(row('Calculus I')).findByRole('alert')

    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('keeps the course and shows the error when deleting fails', async () => {
    api.deleteCourse.mockRejectedValue(new ApiError('Course not found', 404, 'Not Found'))
    renderPage()
    await ready()

    await chooseAction('Calculus I', 'Delete Course')
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(await within(row('Calculus I')).findByRole('alert')).toHaveTextContent('Course not found')
  })

  it('reorders with move buttons and shows the order the server returns', async () => {
    api.reorderCourses.mockResolvedValue([algebra, calculus, ml].map((c, i) => ({ ...c, sort_order: i })))
    renderPage()
    await ready()

    await userEvent.click(screen.getByRole('button', { name: 'More actions: Calculus I' }))
    expect(screen.getByRole('menuitem', { name: 'Move up' })).toBeDisabled()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Move down' }))

    expect(api.reorderCourses).toHaveBeenCalledWith(['c2', 'c1', 'c3'])
    await waitFor(() => expect(courseNames()).toEqual(['Linear Algebra', 'Calculus I', 'Machine Learning']))
    expect(api.setCoursePrerequisites).not.toHaveBeenCalled()
    expect(within(row('Linear Algebra')).getByText('Prerequisites: Calculus I')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'More actions: Machine Learning' }))
    expect(screen.getByRole('menuitem', { name: 'Move down' })).toBeDisabled()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Move up' }))
    expect(api.reorderCourses).toHaveBeenLastCalledWith(['c2', 'c3', 'c1'])
  })

  it('adds and removes prerequisites', async () => {
    api.setCoursePrerequisites.mockImplementation(async (id: string, ids: string[]) => ({
      ...([calculus, algebra, ml].find((c) => c.id === id) as Course),
      prerequisite_ids: ids,
    }))
    renderPage()
    await ready()

    await chooseAction('Machine Learning', 'Prerequisites')
    await userEvent.selectOptions(screen.getByLabelText('Add prerequisite: Machine Learning'), 'c2')
    expect(api.setCoursePrerequisites).toHaveBeenCalledWith('c3', ['c2'])
    expect(
      await within(row('Machine Learning')).findByLabelText('Remove prerequisite: Linear Algebra'),
    ).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(within(row('Machine Learning')).getByText('Prerequisites: Linear Algebra')).toBeInTheDocument()
    await chooseAction('Linear Algebra', 'Prerequisites')
    await userEvent.click(within(row('Linear Algebra')).getByLabelText('Remove prerequisite: Calculus I'))
    expect(api.setCoursePrerequisites).toHaveBeenLastCalledWith('c2', [])
  })

  it('does not offer a course as its own prerequisite', async () => {
    renderPage()
    await ready()
    await chooseAction('Calculus I', 'Prerequisites')
    const select = screen.getByLabelText('Add prerequisite: Calculus I')
    expect(within(select).queryByRole('option', { name: 'Calculus I' })).not.toBeInTheDocument()
  })

  it('shows the validation message when a prerequisite would create a cycle', async () => {
    api.setCoursePrerequisites.mockRejectedValue(
      new ApiError('These prerequisites would create a cycle', 409, 'Conflict'),
    )
    renderPage()
    await ready()

    await chooseAction('Calculus I', 'Prerequisites')
    await userEvent.selectOptions(screen.getByLabelText('Add prerequisite: Calculus I'), 'c2')

    expect(await within(row('Calculus I')).findByRole('alert')).toHaveTextContent(
      'These prerequisites would create a cycle',
    )
    expect(within(row('Calculus I')).queryByLabelText(/Remove prerequisite/)).not.toBeInTheDocument()
    expect(captureError).not.toHaveBeenCalled()
  })

  it('reports unexpected server errors', async () => {
    api.setCoursePrerequisites.mockRejectedValue(new ApiError('boom', 500, 'Server Error'))
    renderPage()
    await ready()

    await chooseAction('Calculus I', 'Prerequisites')
    await userEvent.selectOptions(screen.getByLabelText('Add prerequisite: Calculus I'), 'c2')

    await waitFor(() => expect(captureError).toHaveBeenCalledWith(expect.any(ApiError), 'course-prerequisites'))
  })

  it('opens the notes workbench scoped to a course, or to Uncategorized', async () => {
    renderPage()
    await ready()

    await userEvent.click(within(row('Linear Algebra')).getByRole('button', { name: 'Open notes' }))
    expect(await screen.findByText('notes workbench')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c2')
  })

  it('opens the cheat sheet dialog of the course whose row was used, and closes it', async () => {
    api.listCheatSheets.mockResolvedValue([])
    renderPage()
    await ready()
    // The row action and the dialog it opens are lazy chunks.
    await settleLazyContent()

    await userEvent.click(within(row('Linear Algebra')).getByRole('button', { name: 'Cheat sheet: Linear Algebra' }))
    await settleLazyContent()

    expect(await screen.findByRole('dialog', { name: 'Cheat sheet: Linear Algebra' })).toBeInTheDocument()
    expect(api.listCheatSheets).toHaveBeenCalledWith({ type: 'course', id: 'c2' })

    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens Uncategorized and clears the stored course', async () => {
    localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, 'c2')
    renderPage()
    await ready()

    await userEvent.click(screen.getByRole('button', { name: 'Uncategorized notes' }))

    expect(await screen.findByText('notes workbench')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBeNull()
  })
  describe('progress', () => {
    beforeEach(() => setTestLanguage('en'))

    it('continues the most recent lesson across courses without changing their order', async () => {
      api.listCourseProgress.mockResolvedValue([
        calculusCard,
        {
          ...calculusCard,
          id: 'c2',
          name: 'Linear Algebra',
          last_read: {
            task_id: 't/9',
            title: 'Vectors',
            completion: 0.47,
            at: '2026-12-20T07:00:00-04:00',
          },
        },
        { ...calculusCard, id: 'c3', name: 'Machine Learning', last_read: null },
      ])
      renderPage()
      await ready()
      expect(courseNames()).toEqual(['Calculus I', 'Linear Algebra', 'Machine Learning'])
      expect(screen.getByText('Linear Algebra · Last read')).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Vectors' })).toBeInTheDocument()
      expect(screen.getByRole('progressbar', { name: 'Lesson progress: Vectors' })).toHaveAttribute(
        'aria-valuenow',
        '47',
      )
      const resume = screen.getByRole('button', { name: 'Continue reading' })
      expect(primaryButtons()).toEqual([resume])
      await userEvent.click(resume)
      expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c2')
      expect(await screen.findByText('notes workbench?note=t%2F9')).toBeInTheDocument()
    })

    it('keeps lesson links but hides the recent lesson when nothing has been read', async () => {
      api.listCourseProgress.mockResolvedValue([{ ...calculusCard, last_read: null }])
      renderPage()
      await ready()
      expect(screen.getByRole('link', { name: 'Limits 90%' })).toBeInTheDocument()
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Continue reading' })).not.toBeInTheDocument()
    })

    it('removes the recent lesson when its course is deleted', async () => {
      api.listCourseProgress.mockResolvedValue([calculusCard])
      api.deleteCourse.mockResolvedValue({ success: true })
      renderPage()
      await ready()
      expect(screen.getByRole('heading', { name: 'Derivatives' })).toBeInTheDocument()
      await chooseAction('Calculus I', 'Delete Course')
      await userEvent.click(screen.getByRole('button', { name: 'Delete' }))
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Continue reading' })).not.toBeInTheDocument()
    })

    it('links each lesson segment and the full list, and shows totals and review status', async () => {
      api.listCourseProgress.mockResolvedValue([calculusCard])
      renderPage()
      await ready()
      const card = within(row('Calculus I'))
      const limits = card.getByRole('link', { name: 'Limits 90%' })
      expect(limits).toHaveAttribute('href', '/courses/c1/lessons/t1')
      expect(limits).toHaveAttribute('data-tooltip')
      expect(card.getByRole('link', { name: 'Derivatives 35%' })).toHaveAttribute('href', '/courses/c1/lessons/t2')
      expect(card.getByRole('link', { name: 'Calculus I' })).toHaveAttribute('href', '/courses/c1')
      const more = card.getByRole('link', { name: '6 more lessons' })
      expect(more).toHaveTextContent('+6')
      expect(more).toHaveAttribute('href', '/courses/c1')
      expect(card.getByText('1 / 8 lessons')).toBeInTheDocument()
      expect(card.getByText('2 due for review')).toBeInTheDocument()
      expect(card.getByText('1 at risk')).toBeInTheDocument()
    })

    it('only links to additional lessons when the preview is incomplete', async () => {
      api.listCourseProgress.mockResolvedValue([
        { ...calculusCard, lesson_count: 2 },
        { ...calculusCard, id: 'c2', lesson_count: 3 },
      ])
      renderPage()
      await ready()
      expect(within(row('Calculus I')).queryByText(/^\+\d+$/)).not.toBeInTheDocument()
      expect(within(row('Linear Algebra')).getByRole('link', { name: '1 more lesson' })).toHaveTextContent('+1')
    })

    it.each([
      [1, '0 / 1 lesson'],
      [2, '0 / 2 lessons'],
    ] as const)('uses the English lesson count for a total of %i', async (total, label) => {
      api.listCourseProgress.mockResolvedValue([
        {
          ...calculusCard,
          summary: { ...summary(0), total, done: 0, started: 0 },
          lesson_count: total,
          last_read: null,
          lessons: calculusCard.lessons.slice(0, total).map((item) => ({ ...item, completion: 0, status: 'unread' })),
        },
      ])
      renderPage()
      await ready()
      expect(await within(row('Calculus I')).findByText(label)).toBeInTheDocument()
    })

    it('says so when a course has no lessons to track', async () => {
      api.listCourseProgress.mockResolvedValue([
        { ...calculusCard, lesson_count: 0, last_read: null, lessons: [], due_count: 0, at_risk_count: 0 },
      ])
      renderPage()
      await ready()

      expect(await within(row('Calculus I')).findByText('No lessons yet')).toBeInTheDocument()
    })

    it('retries a failed progress report without reloading the course list', async () => {
      api.listCourseProgress.mockRejectedValueOnce(new ApiError('progress down', 503)).mockResolvedValue([calculusCard])
      renderPage()
      await ready()

      const alert = await screen.findByRole('alert')
      expect(alert).toHaveTextContent('progress down')
      await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))

      expect(await screen.findByRole('progressbar')).toHaveAttribute('aria-valuenow', '35')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(api.listCourses).toHaveBeenCalledTimes(1)
    })

    it('keeps the course list usable when the progress report fails', async () => {
      api.listCourseProgress.mockRejectedValue(new Error('progress down'))
      renderPage()

      expect(await ready()).toBeInTheDocument()
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
      expect(within(row('Calculus I')).getByRole('button', { name: 'Open notes' })).toBeInTheDocument()
    })
  })
})
