import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { courseMapFixture, suggestionsFixture } from '../../components/KnowledgeMap/mapFixtures'
import { CourseMapPage } from './CourseMapPage'
import { CURRENT_COURSE_STORAGE_KEY } from './currentCourse'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api, captureError } = vi.hoisted(() => ({
  api: { getCourseMap: vi.fn(), listRelationSuggestions: vi.fn(), decideRelations: vi.fn() },
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({ captureError }))

import { ApiError } from '../../services/api'

function Where(): JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return (
    <>
      <p data-testid="where">{`${location.pathname}${location.search}`}</p>
      <button type="button" onClick={() => navigate(-1)}>
        history back
      </button>
    </>
  )
}

function renderPage(entry = '/courses/course-1/map') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Where />
      <Routes>
        <Route path="/courses/:courseId/map" element={<CourseMapPage />} />
        <Route path="/courses" element={<div>courses page</div>} />
        <Route path="/html-notes" element={<div>notes workbench</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('CourseMapPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    api.getCourseMap.mockResolvedValue(courseMapFixture())
    api.listRelationSuggestions.mockResolvedValue({ suggestions: [], running_task_id: null })
  })

  it('offers the relation search for the course and explains the drawn lines', async () => {
    renderPage()
    expect(await screen.findByRole('button', { name: 'Find relations' })).toBeInTheDocument()
    // The button is in the DOM before the effect that reads the suggestions has run.
    await waitFor(() =>
      expect(api.listRelationSuggestions).toHaveBeenCalledWith(
        { scope_type: 'course', scope_id: 'course-1' },
        expect.anything(),
      ),
    )
    expect(screen.getByRole('list', { name: 'Legend' })).toHaveTextContent('Requires (arrow points to the dependent)')
  })

  it('draws the course points in lanes and requests the course by its route id', async () => {
    renderPage()
    expect(await screen.findByRole('button', { name: 'Eigenvalue' })).toBeInTheDocument()
    expect(api.getCourseMap).toHaveBeenCalledWith('course-1', expect.objectContaining({ signal: expect.anything() }))
    expect(screen.getByRole('button', { name: 'Lecture 1' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Knowledge map of Linear algebra' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Course graph' })).toHaveAttribute('href', '/courses/graph')
    expect(screen.getByRole('link', { name: 'Courses' })).toHaveAttribute('href', '/courses')
  })

  it('selects a point into the URL and lists where it appears', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Matrix' }))

    expect(screen.getByTestId('where')).toHaveTextContent('/courses/course-1/map?node=p-matrix')
    const detail = screen.getByTestId('course-point-detail')
    expect(detail).toHaveTextContent('Matrix')
    expect(detail).toHaveTextContent('Lecture 1')
    expect(detail).toHaveTextContent('Lecture 2')
  })

  it('highlights the node the URL names', async () => {
    renderPage('/courses/course-1/map?node=p-eigen')
    const node = await screen.findByRole('button', { name: 'Eigenvalue' })
    expect(node).toHaveAttribute('aria-current', 'true')
    expect(screen.getByTestId('course-point-detail')).toHaveTextContent('Eigenvalue')
  })

  it('opens an occurrence at its section in that note, with the course set as current', async () => {
    const user = userEvent.setup()
    renderPage('/courses/course-1/map?node=p-matrix')
    await user.click(
      within(await screen.findByTestId('course-point-detail')).getByRole('button', { name: 'Lecture 2' }),
    )

    expect(screen.getByTestId('where')).toHaveTextContent('/html-notes?note=task-2&sec=spectra&panel=map&node=p-matrix')
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('course-1')
  })

  it('opens a note from its lane head', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Lecture 1' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/html-notes?note=task-1&panel=map')
  })

  it('starts a new note about a point inside the course', async () => {
    const user = userEvent.setup()
    renderPage('/courses/course-1/map?node=p-eigen')
    await user.click(await screen.findByRole('button', { name: 'Create a note about this' }))

    expect(screen.getByTestId('where')).toHaveTextContent('/html-notes?newNote=Eigenvalue')
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('course-1')
  })

  it('Back from an opened note returns to the course map at the same node', async () => {
    const user = userEvent.setup()
    renderPage('/courses/course-1/map?node=p-matrix')
    await user.click(
      within(await screen.findByTestId('course-point-detail')).getByRole('button', { name: 'Lecture 2' }),
    )
    expect(screen.getByText('notes workbench')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'history back' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/courses/course-1/map?node=p-matrix')
    expect(await screen.findByTestId('course-point-detail')).toHaveTextContent('Matrix')
  })

  it('shows an empty state for a course without knowledge points', async () => {
    api.getCourseMap.mockResolvedValue({ ...courseMapFixture(), points: [], edges: [] })
    renderPage()
    expect(await screen.findByText('No knowledge points in this course yet')).toBeInTheDocument()
  })

  it('says so when the course does not exist', async () => {
    api.getCourseMap.mockRejectedValue(new ApiError('Not found', 404))
    renderPage()
    expect(await screen.findByText('This course was not found.')).toBeInTheDocument()
  })

  testChineseErrors('loading the course map', async (message, expected) => {
    api.getCourseMap.mockRejectedValueOnce(new Error(message))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows a server failure with a Retry that loads again', async () => {
    const user = userEvent.setup()
    api.getCourseMap.mockRejectedValueOnce(new ApiError('boom', 500))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Eigenvalue' })).toBeInTheDocument())
    expect(api.getCourseMap).toHaveBeenCalledTimes(2)
  })

  it('keeps the map and the search dialog when the re-read after an accepted suggestion fails', async () => {
    const [first, second] = suggestionsFixture()
    api.listRelationSuggestions.mockResolvedValue({ suggestions: [first, second], running_task_id: null })
    api.decideRelations.mockResolvedValue({
      accepted: [{ kind: first.kind, from_id: first.from.id, to_id: first.to.id }],
      rejected: [],
      blocked: [],
      stale: [],
    })
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: /^Find relations/ }))
    const dialog = screen.getByRole('dialog', { name: 'Find relations' })
    const accept = await within(dialog).findByRole('button', { name: 'Accept: Matrix contains Vector' })
    api.listRelationSuggestions.mockResolvedValue({ suggestions: [second], running_task_id: null })
    api.getCourseMap.mockRejectedValueOnce(new Error('Failed to fetch'))

    await user.click(accept)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The map could not be updated. It may be out of date.')
    expect(alert).toHaveTextContent('Failed to fetch')
    expect(screen.getByRole('button', { name: 'Eigenvalue' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Find relations' })).toBe(dialog)
    expect(within(dialog).getAllByRole('button', { name: /^Accept: / })).toHaveLength(1)

    await user.keyboard('{Escape}')
    let answer: (value: unknown) => void = () => undefined
    api.getCourseMap.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    await user.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Eigenvalue' })).toBeInTheDocument()
    const updated = courseMapFixture()
    updated.edges.push({ from_id: 'p-matrix', to_id: 'p-vector', kind: 'contains', source: 'model', confidence: 61 })
    await act(async () => answer(updated))

    expect(
      screen.getByRole('img', { name: 'Matrix contains Vector · Suggested by the model, confidence 61%' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('notes that only the first notes of a long course are shown', async () => {
    api.getCourseMap.mockResolvedValue({ ...courseMapFixture(), notes_truncated: true })
    renderPage()
    expect(await screen.findByText('Only the first notes of the course are shown.')).toBeInTheDocument()
  })
})
