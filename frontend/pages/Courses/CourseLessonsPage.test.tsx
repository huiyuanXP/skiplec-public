import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CourseProgress, LessonProgress, PointProgress, ProgressSummary } from '../../services/api'
import { CourseLessonsPage } from './CourseLessonsPage'
import { CURRENT_COURSE_STORAGE_KEY } from './currentCourse'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const { api } = vi.hoisted(() => ({ api: { getCourseProgress: vi.fn() } }))

vi.mock('../../services/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/api')>()
  return { ...original, apiService: api }
})
vi.mock('../../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { ApiError } from '../../services/api'

const summary = (overrides: Partial<ProgressSummary> = {}): ProgressSummary => ({
  completion: 0,
  status: 'unread',
  to_verify: false,
  total: 0,
  done: 0,
  started: 0,
  to_verify_count: 0,
  ...overrides,
})

const lesson = (overrides: Partial<LessonProgress> = {}): LessonProgress => ({
  task_id: 't1',
  title: 'Limits',
  opened: true,
  last_read_at: null,
  summary: summary({ completion: 0.9, status: 'done', total: 3, done: 3, started: 3 }),
  due_count: 0,
  at_risk_count: 0,
  ...overrides,
})

const point: PointProgress = {
  id: 'p1',
  term: 'Epsilon-delta',
  kind: 'concept',
  mastery: 70,
  effective_mastery: 55,
  verified: true,
  mastery_source: 'computed',
  review: 'due',
  next_review_at: '2026-12-09T00:00:00',
}

const course = (overrides: Partial<CourseProgress> = {}): CourseProgress => ({
  id: 'c1',
  name: 'Calculus I',
  summary: summary({ completion: 0.5, status: 'in_progress', total: 2, done: 1, started: 2 }),
  lessons: [lesson(), lesson({ task_id: 't2', title: 'Derivatives', opened: false, summary: summary({ total: 0 }) })],
  due_count: 1,
  at_risk_count: 0,
  review_queue: [],
  truncated: false,
  ...overrides,
})

function NotesWorkbench() {
  return <div>notes workbench{useLocation().search}</div>
}

function renderPage(path = '/courses/c1') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/courses/:courseId" element={<CourseLessonsPage />} />
        <Route path="/courses" element={<div>course list</div>} />
        <Route path="/html-notes" element={<NotesWorkbench />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('CourseLessonsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
  })

  it('shows a loading line until the lessons arrive', () => {
    api.getCourseProgress.mockReturnValue(new Promise(() => undefined))
    renderPage()

    expect(screen.getByText('Loading progress...')).toBeInTheDocument()
  })

  it('lists each lesson with its ring and whether it was opened', async () => {
    api.getCourseProgress.mockResolvedValue(course())
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Calculus I' })).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Course progress: Calculus I' })).toHaveAttribute(
      'aria-valuenow',
      '50',
    )
    expect(screen.getByText('1 / 2 lessons')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Knowledge map: Calculus I' })).toHaveAttribute('href', '/courses/c1/map')
    expect(screen.getByRole('link', { name: 'Courses' })).toHaveAttribute('href', '/courses')
    const limits = screen.getByRole('link', { name: 'Limits' }).closest('li') as HTMLElement
    expect(within(limits).getByRole('progressbar', { name: 'Lesson progress: Limits' })).toHaveAttribute(
      'aria-valuenow',
      '90',
    )
    expect(within(limits).getByText('3 of 3 chapters done')).toBeInTheDocument()
    const derivatives = screen.getByRole('link', { name: 'Derivatives' }).closest('li') as HTMLElement
    expect(within(derivatives).getByText('Not opened yet')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Limits' })).toHaveAttribute('href', '/courses/c1/lessons/t1')
  })

  it('marks lessons with due and at-risk points and lists them in the review queue', async () => {
    api.getCourseProgress.mockResolvedValue(
      course({
        lessons: [lesson({ due_count: 2, at_risk_count: 1 })],
        review_queue: [{ task_id: 't1', lesson_title: 'Limits', point }],
      }),
    )
    renderPage()

    const lessons = within(await screen.findByRole('list', { name: 'Lessons' }))
    const row = lessons.getByRole('link', { name: 'Limits' }).closest('li') as HTMLElement
    expect(within(row).getByText('2 due for review')).toHaveAttribute('data-review', 'due')
    expect(within(row).getByText('1 at risk')).toHaveAttribute('data-review', 'at_risk')
    const queue = screen.getByRole('region', { name: 'Review queue' })
    expect(within(queue).getByText('Epsilon-delta')).toBeInTheDocument()
    expect(within(queue).getByText('Due for review')).toBeInTheDocument()
  })

  it('flags a lesson whose completion rests on reading alone as to verify', async () => {
    api.getCourseProgress.mockResolvedValue(
      course({
        lessons: [
          lesson({
            summary: summary({ completion: 0.4, status: 'in_progress', total: 2, started: 2, to_verify: true }),
          }),
        ],
      }),
    )
    renderPage()

    const row = (await screen.findByRole('link', { name: 'Limits' })).closest('li') as HTMLElement
    expect(within(row).getByText('To verify')).toHaveAttribute('data-review', 'to_verify')
    expect(within(row).getByRole('progressbar')).toHaveAttribute('data-to-verify', 'true')
  })

  it('shows the empty state for a course without lessons', async () => {
    api.getCourseProgress.mockResolvedValue(course({ lessons: [], summary: summary(), due_count: 0, review_queue: [] }))
    renderPage()

    expect(await screen.findByRole('heading', { name: 'No lessons yet' })).toBeInTheDocument()
    expect(screen.getByText(/Create a Markdown note.*Move to course/)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Review queue' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue reading' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Open notes' }))
    expect(await screen.findByText('notes workbench')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
  })

  it('continues the most recently read unfinished lesson even when an earlier one was fully read', async () => {
    api.getCourseProgress.mockResolvedValue(
      course({
        lessons: [
          lesson({
            last_read_at: '2026-12-20T10:30:00Z',
            summary: summary({ completion: 0.75, status: 'in_progress', total: 2, started: 2, to_verify: true }),
          }),
          lesson({ task_id: 't2', title: 'Derivatives', last_read_at: '2026-12-20T12:00:00Z' }),
          lesson({
            task_id: 't3',
            title: 'Integrals',
            last_read_at: '2026-12-20T07:00:00-04:00',
            summary: summary({ completion: 0.5, status: 'in_progress' }),
          }),
        ],
      }),
    )
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Continue reading' }))
    expect(await screen.findByText('notes workbench?note=t3')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
  })

  it('prefers a reading record over a reset lesson that is still marked opened', async () => {
    api.getCourseProgress.mockResolvedValue(
      course({
        lessons: [
          lesson({ opened: true, last_read_at: null, summary: summary() }),
          lesson({
            task_id: 't2',
            title: 'Derivatives',
            last_read_at: '2026-12-20T10:30:00Z',
            summary: summary({ completion: 0.5, status: 'in_progress' }),
          }),
        ],
      }),
    )
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Continue reading' }))
    expect(await screen.findByText('notes workbench?note=t2')).toBeInTheDocument()
  })

  it('continues the first unfinished lesson when none has a reading record', async () => {
    api.getCourseProgress.mockResolvedValue(
      course({ lessons: [...course().lessons, lesson({ task_id: 't3', title: 'Integrals', summary: summary() })] }),
    )
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Continue reading' }))
    expect(await screen.findByText('notes workbench?note=t2')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
  })

  it('keeps individual notes available after every lesson is done', async () => {
    api.getCourseProgress.mockResolvedValue(
      course({ lessons: [lesson()], summary: summary({ total: 1, done: 1, status: 'done' }) }),
    )
    renderPage()

    expect(await screen.findByRole('button', { name: 'Open note' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue reading' })).not.toBeInTheDocument()
  })

  it('says when the list is cut short', async () => {
    api.getCourseProgress.mockResolvedValue(course({ truncated: true }))
    renderPage()

    expect(await screen.findByText('Only the first lessons of this course are shown.')).toBeInTheDocument()
  })

  it('opens a lesson in the notes workbench scoped to its course', async () => {
    api.getCourseProgress.mockResolvedValue(course())
    renderPage()
    const row = (await screen.findByRole('link', { name: 'Limits' })).closest('li') as HTMLElement

    await userEvent.click(within(row).getByRole('button', { name: 'Open note' }))

    expect(await screen.findByText('notes workbench?note=t1')).toBeInTheDocument()
    expect(localStorage.getItem(CURRENT_COURSE_STORAGE_KEY)).toBe('c1')
  })

  it('answers a missing or foreign course with a not-found line', async () => {
    api.getCourseProgress.mockRejectedValue(new ApiError('Course not found', 404, 'Not Found'))
    renderPage('/courses/missing')

    expect(await screen.findByText('This course was not found.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows a load failure with a retry that loads again', async () => {
    api.getCourseProgress.mockRejectedValueOnce(new Error('Backend unreachable')).mockResolvedValue(course())
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { name: 'Calculus I' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
