import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnowledgePoint, ReviewCard, ReviewStats } from '../../services/api'
import { ReviewPage } from './ReviewPage'

vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({
    t: (key: string, values?: Record<string, unknown>) =>
      Object.entries(values ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const { api } = vi.hoisted(() => ({
  api: {
    getDueReviews: vi.fn(),
    gradeReview: vi.fn(),
    getReviewStats: vi.fn(),
    listCourses: vi.fn(),
  },
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { ApiError } from '../../services/api'

function point(id: string, term: string, overrides: Partial<KnowledgePoint> = {}): KnowledgePoint {
  return {
    id,
    term,
    kind: 'concept',
    definition: `${term} explained`,
    mastery: 40,
    mastery_source: 'computed',
    needs_attention: true,
    review_step: 1,
    next_review_at: '2026-12-17T00:00:00+00:00',
    created_at: '2026-12-01T00:00:00+00:00',
    updated_at: '2026-12-01T00:00:00+00:00',
    ...overrides,
  }
}

const card = (reviewId: string, id: string, term: string, isNew = false): ReviewCard => ({
  review_id: reviewId,
  card_version: `version-${reviewId}`,
  point: point(id, term),
  is_new: isNew,
})

const stats: ReviewStats = {
  timezone: 'Asia/Shanghai',
  today: '2026-12-17',
  current_streak: 2,
  longest_streak: 5,
  total_reviews: 9,
  days: [
    { date: '2026-12-16', count: 4 },
    { date: '2026-12-17', count: 1 },
  ],
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/review']}>
      <ReviewPage />
    </MemoryRouter>,
  )
}

describe('ReviewPage', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    api.listCourses.mockResolvedValue([{ id: 'c1', name: 'Operating systems' }])
    api.getReviewStats.mockResolvedValue(stats)
    api.getDueReviews.mockResolvedValue({ items: [card('r1', 'p1', 'TLB'), card('r2', 'p2', 'Page table')], course_id: null, limit: 50 })
    api.gradeReview.mockResolvedValue({ created: true })
  })

  testChineseErrors('shows due card errors', async (message, expected) => {
    api.getDueReviews.mockRejectedValueOnce(new Error(message))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('shows stats and grade errors', async (message, expected) => {
    api.getReviewStats.mockRejectedValueOnce(new Error(message))
    api.gradeReview.mockRejectedValueOnce(new ApiError(message, 409, 'Conflict'))
    renderPage()
    await screen.findByRole('heading', { name: 'TLB' })
    await userEvent.keyboard(' 3')
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2))
    for (const alert of screen.getAllByRole('alert')) expect(alert).toHaveTextContent(expected)
  })

  it('walks two cards with Space/Enter and 1-4, then shows the session summary', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: 'TLB' })).toBeInTheDocument()
    expect(screen.queryByText('Page table explained')).not.toBeInTheDocument()
    expect(screen.getByText('Card 1 of 2')).toBeInTheDocument()
    const progress = screen.getByRole('progressbar', { name: 'Review progress' })
    expect(progress).toHaveAttribute('aria-valuenow', '1')
    expect(progress).toHaveAttribute('aria-valuemax', '2')

    await userEvent.keyboard(' ')
    expect(await screen.findByText('TLB explained')).toBeVisible()
    expect(screen.getByText('TLB explained').parentElement).toHaveFocus()
    await userEvent.keyboard('3')

    const nextHeading = await screen.findByRole('heading', { name: 'Page table' })
    await waitFor(() => expect(nextHeading).toHaveFocus())
    const tz = api.getDueReviews.mock.calls[0][2]
    expect(tz).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(api.gradeReview).toHaveBeenCalledWith('r1', 'p1', 'good', 'version-r1', tz)
    expect(progress).toHaveAttribute('aria-valuenow', '2')

    await userEvent.keyboard('{Enter}')
    expect(await screen.findByText('Page table explained')).toBeVisible()
    await userEvent.keyboard('1')

    const summary = await screen.findByRole('status')
    await waitFor(() => expect(summary).toHaveFocus())
    expect(within(summary).getByText('Session complete')).toBeInTheDocument()
    expect(within(summary).getByText('You reviewed 2 cards.')).toBeInTheDocument()
    const distribution = within(summary).getByLabelText('Grade distribution')
    expect(within(distribution).getByText('Again').parentElement).toHaveTextContent('1')
    expect(within(distribution).getByText('Hard').parentElement).toHaveTextContent('0')
    expect(within(distribution).getByText('Good').parentElement).toHaveTextContent('1')
    expect(within(distribution).getByText('Easy').parentElement).toHaveTextContent('0')
    expect(api.gradeReview).toHaveBeenLastCalledWith('r2', 'p2', 'again', 'version-r2', tz)
  })

  it.each([
    ['card_changed', '这张卡在别处改过或已经复习过，队列已更新。'],
    ['daily_limit_reached', '今天的新卡已经学满，队列已更新。'],
  ])('refreshes after %s, explains why and keeps the session grades', async (code, message) => {
    setTestLanguage('zh')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Operating systems' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TLB' })).toHaveFocus())
    await userEvent.keyboard(' 3')
    await screen.findByRole('heading', { name: 'Page table' })
    api.gradeReview.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict', { code, message: 'Conflict' }))
    api.getDueReviews.mockResolvedValueOnce({ items: [card('r3', 'p3', 'MMU')], course_id: 'c1', limit: 50 })
    await userEvent.keyboard(' 1')

    expect(await screen.findByText(message)).toBeVisible()
    expect(api.getDueReviews).toHaveBeenCalledTimes(3)
    expect(api.getDueReviews).toHaveBeenLastCalledWith('c1', 50, api.getDueReviews.mock.calls[1][2])
    expect(screen.getByRole('heading', { name: 'MMU' })).toHaveFocus()
    expect(screen.queryByText('MMU explained')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await userEvent.keyboard(' 4')
    expect(await screen.findByText('复习了 2 张')).toBeVisible()
    expect(api.gradeReview).toHaveBeenLastCalledWith('r3', 'p3', 'easy', 'version-r3', api.getDueReviews.mock.calls[2][2])
    expect(screen.queryByText(message)).not.toBeInTheDocument()
  })

  it('retains the summary when a queue refresh needs a retry and returns no cards', async () => {
    setTestLanguage('en')
    renderPage()
    await screen.findByRole('heading', { name: 'TLB' })
    await userEvent.keyboard(' 3')
    await screen.findByRole('heading', { name: 'Page table' })
    const detail = { code: 'card_changed', message: 'Conflict' }
    api.gradeReview.mockRejectedValueOnce(new ApiError(detail.message, 409, 'Conflict', detail))
    api.getDueReviews.mockRejectedValueOnce(new Error('Backend unreachable'))
    await userEvent.keyboard(' 1')

    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')
    expect(screen.queryByText(/queue has been updated/)).not.toBeInTheDocument()
    api.getDueReviews.mockResolvedValueOnce({ items: [], course_id: null, limit: 50 })
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('You reviewed 1 card.')).toBeVisible()
    expect(screen.getByText(/queue has been updated/)).toBeVisible()
    const distribution = screen.getByLabelText('Grade distribution')
    expect(within(distribution).getByText('Good').parentElement).toHaveTextContent('1')
    expect(api.gradeReview).toHaveBeenCalledTimes(2)

    await userEvent.click(screen.getByRole('button', { name: 'Start another session' }))
    await screen.findByRole('heading', { name: 'TLB' })
    expect(screen.queryByText(/queue has been updated/)).not.toBeInTheDocument()
    await userEvent.keyboard(' 3 4')
    expect(await screen.findByText('You reviewed 2 cards.')).toBeVisible()
  })

  it('refreshes the stats after a grade', async () => {
    api.getReviewStats
      .mockResolvedValueOnce(stats)
      .mockResolvedValueOnce({ ...stats, current_streak: 3, total_reviews: 10 })
    api.getDueReviews.mockResolvedValue({ items: [card('r1', 'p1', 'TLB')], course_id: null, limit: 50 })
    renderPage()
    expect(await screen.findByText('2 days')).toBeInTheDocument()

    await userEvent.keyboard(' ')
    await userEvent.keyboard('3')

    expect(await screen.findByText('3 days')).toBeInTheDocument()
    expect(screen.getByText('10')).toBeInTheDocument()
    expect(api.getReviewStats).toHaveBeenCalledTimes(2)
  })

  it('shows a refresh error while keeping the previous stats', async () => {
    api.getReviewStats
      .mockResolvedValueOnce(stats)
      .mockRejectedValueOnce(new ApiError('Stats unavailable', 503, 'Unavailable'))
    api.getDueReviews.mockResolvedValue({ items: [card('r1', 'p1', 'TLB')], course_id: null, limit: 50 })
    renderPage()
    expect(await screen.findByText('2 days')).toBeInTheDocument()

    await userEvent.keyboard(' ')
    await userEvent.keyboard('3')

    expect(await screen.findByRole('alert')).toHaveTextContent('Stats unavailable')
    expect(screen.getByText('2 days')).toBeInTheDocument()
  })

  it('retries a failed stats request without interrupting the card', async () => {
    api.getReviewStats.mockRejectedValueOnce(new Error('Stats unavailable'))
    renderPage()
    const alert = await screen.findByRole('alert')
    await userEvent.keyboard(' ')
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('2 days')).toBeVisible()
    expect(screen.getByText('TLB explained')).toBeVisible()
    expect(api.getDueReviews).toHaveBeenCalledTimes(1)
  })

  it('retries the selected grade from the error and can start a new session', async () => {
    api.getDueReviews.mockResolvedValueOnce({ items: [card('r1', 'p1', 'TLB')], course_id: null, limit: 50 })
    api.gradeReview.mockRejectedValueOnce(new Error('Try again'))
    renderPage()
    await screen.findByRole('heading', { name: 'TLB' })
    await userEvent.keyboard(' 4')
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    const submission = ['r1', 'p1', 'easy', 'version-r1', api.getDueReviews.mock.calls[0][2]]
    expect(api.gradeReview.mock.calls).toEqual([submission, submission])
    await userEvent.click(await screen.findByRole('button', { name: 'Start another session' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TLB' })).toHaveFocus())
    expect(screen.queryByText('TLB explained')).not.toBeInTheDocument()
  })

  it('reveals and grades with the mouse', async () => {
    renderPage()

    await userEvent.click(await screen.findByRole('button', { name: 'Show answer' }))
    expect(screen.getByText('TLB explained')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: /Hard/ }))

    expect(await screen.findByRole('heading', { name: 'Page table' })).toBeInTheDocument()
    expect(api.gradeReview).toHaveBeenCalledWith('r1', 'p1', 'hard', 'version-r1', api.getDueReviews.mock.calls[0][2])
  })

  it('submits one grade when a key repeats before the server answers', async () => {
    let resolveGrade: (value: unknown) => void = () => undefined
    api.gradeReview.mockReturnValue(new Promise((resolve) => (resolveGrade = resolve)))
    renderPage()
    await userEvent.keyboard(' ')
    await userEvent.keyboard('3')

    await userEvent.keyboard('34')
    expect(api.gradeReview).toHaveBeenCalledTimes(1)
    resolveGrade({ created: true })
    expect(await screen.findByRole('heading', { name: 'Page table' })).toBeInTheDocument()
  })

  it('keeps the answer open and retries the same grade after a failure', async () => {
    api.gradeReview.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
    renderPage()
    await userEvent.keyboard(' ')
    await userEvent.keyboard('3')

    expect(await screen.findByRole('alert')).toHaveTextContent('Conflict')
    expect(screen.getByText('TLB explained')).toBeVisible()
    expect(screen.getByRole('heading', { name: 'TLB' })).toBeInTheDocument()

    await userEvent.keyboard('3')
    await waitFor(() => expect(api.gradeReview).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole('heading', { name: 'Page table' })).toBeInTheDocument()
  })

  it('filters due cards by course and returns focus to the cards so shortcuts work', async () => {
    renderPage()
    await screen.findByRole('heading', { name: 'TLB' })

    await userEvent.click(screen.getByRole('button', { name: 'Operating systems' }))

    await waitFor(() =>
      expect(api.getDueReviews).toHaveBeenLastCalledWith('c1', 50, expect.any(String)),
    )
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TLB' })).toHaveFocus())
    await userEvent.keyboard(' ')
    expect(await screen.findByText('TLB explained')).toBeVisible()
  })

  it('distinguishes new cards from reviews and shows both remaining counts', async () => {
    api.getDueReviews.mockResolvedValue({
      items: [card('r1', 'p1', 'TLB'), card('r2', 'p2', 'Page table', true)],
      course_id: null,
      limit: 50,
    })
    renderPage()

    expect(await screen.findByText('New 1 · Review 1')).toBeInTheDocument()
    expect(screen.queryByText('New card')).not.toBeInTheDocument()
    expect(screen.queryByText('Review card')).not.toBeInTheDocument()

    await userEvent.keyboard(' ')
    await userEvent.keyboard('3')

    expect(await screen.findByText('New card')).toBeInTheDocument()
    expect(screen.getByText('New 1 · Review 0')).toBeInTheDocument()
  })

  it('offers a keyboard skip after a grade failure and moves to the next card', async () => {
    api.gradeReview.mockRejectedValueOnce(new ApiError('Conflict', 409, 'Conflict'))
    renderPage()
    await userEvent.keyboard(' ')
    await userEvent.keyboard('3')

    const skip = await screen.findByRole('button', { name: 'Skip card' })
    expect(screen.getByRole('alert')).toHaveTextContent('Conflict')
    skip.focus()
    expect(skip).toHaveFocus()
    await userEvent.keyboard('{Enter}')

    const nextHeading = await screen.findByRole('heading', { name: 'Page table' })
    await waitFor(() => expect(nextHeading).toHaveFocus())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.gradeReview).toHaveBeenCalledTimes(1)
  })

  it('shows streaks and an accessible table of every heatmap day', async () => {
    renderPage()

    expect(await screen.findByText('2 days')).toBeInTheDocument()
    expect(screen.getByText('5 days')).toBeInTheDocument()
    expect(screen.getByText('9')).toBeInTheDocument()
    const article = screen.getByRole('article', { name: 'Current card' })
    const history = screen.getByRole('region', { name: 'Review history' })
    expect(article.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const figure = within(history).getByRole('figure', { name: 'Daily reviews over the last year' })
    const table = within(figure).getByRole('table', { name: 'Daily reviews over the last year' })
    const rows = within(table).getAllByRole('row')
    expect(rows).toHaveLength(3)
    expect(rows[1]).toHaveTextContent('2026-12-16')
    expect(rows[1]).toHaveTextContent('4')
    expect(rows[2]).toHaveTextContent('2026-12-17')
    expect(rows[2]).toHaveTextContent('1')
    expect(within(figure).getAllByTitle(/reviews$/)).toHaveLength(2)
  })

  it('loads due cards with a retry when the request fails', async () => {
    api.getDueReviews.mockRejectedValueOnce(new Error('Backend unreachable'))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')
    api.getDueReviews.mockResolvedValue({ items: [card('r1', 'p1', 'TLB')], course_id: null, limit: 50 })
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { name: 'TLB' })).toBeInTheDocument()
  })

  it('shows an empty state when no cards are due', async () => {
    api.getDueReviews.mockResolvedValue({ items: [], course_id: null, limit: 50 })
    renderPage()

    expect(await screen.findByRole('heading', { name: 'No cards are due right now.' })).toBeVisible()
    expect(screen.getByText("You're all caught up for today.")).toBeVisible()
    expect(screen.queryByLabelText('Course')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show answer' })).not.toBeInTheDocument()
  })

  it('hides empty history and links to knowledge points before the first review', async () => {
    api.getReviewStats.mockResolvedValue({ ...stats, total_reviews: 0 })
    api.getDueReviews.mockResolvedValue({ items: [], course_id: null, limit: 50 })
    renderPage()

    expect(await screen.findByRole('link', { name: 'View knowledge points' })).toHaveAttribute('href', '/knowledge')
    expect(screen.queryByText('Review history')).not.toBeInTheDocument()
    expect(screen.queryByText('Current streak')).not.toBeInTheDocument()
    expect(screen.queryByRole('figure')).not.toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('keeps first-review guidance and a way out when the selected course is empty', async () => {
    api.getReviewStats.mockResolvedValue({ ...stats, total_reviews: 0 })
    api.getDueReviews
      .mockResolvedValueOnce({ items: [card('r1', 'p1', 'TLB', true)], course_id: null, limit: 50 })
      .mockResolvedValueOnce({ items: [], course_id: 'c1', limit: 50 })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Operating systems' }))
    await screen.findByRole('heading', { name: 'No cards are due right now.' })
    expect(screen.getByRole('link', { name: 'View knowledge points' })).toHaveAttribute('href', '/knowledge')
    expect(screen.queryByRole('figure')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Show all courses' }))
    expect(await screen.findByRole('heading', { name: 'TLB' })).toHaveFocus()
  })

  it('retries the course list independently while the answer stays open', async () => {
    api.listCourses.mockRejectedValueOnce(new Error('Courses unavailable'))
    renderPage()
    await screen.findByRole('heading', { name: 'TLB' })
    await userEvent.keyboard(' ')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Courses unavailable')
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Operating systems' })).toBeEnabled()
    expect(screen.getByText('TLB explained')).toBeVisible()
    expect(api.getDueReviews).toHaveBeenCalledTimes(1)
    expect(api.listCourses).toHaveBeenCalledTimes(2)
  })

  it('shows a due card without a filter when there are no courses', async () => {
    api.listCourses.mockResolvedValue([])
    renderPage()
    expect(await screen.findByRole('heading', { name: 'TLB' })).toBeVisible()
    expect(screen.queryByLabelText('Course')).not.toBeInTheDocument()
  })

  it('keeps the course filter during a switch and lets an empty course return to all courses', async () => {
    let finishSwitch!: () => void
    api.getDueReviews
      .mockResolvedValueOnce({ items: [card('r1', 'p1', 'TLB')], course_id: null, limit: 50 })
      .mockReturnValueOnce(new Promise((resolve) => {
        finishSwitch = () => resolve({ items: [], course_id: 'c1', limit: 50 })
      }))
    renderPage()
    const filter = await screen.findByRole('button', { name: 'Operating systems' })
    await userEvent.click(filter)
    expect(filter).toBeDisabled()
    await userEvent.keyboard(' 3')
    expect(api.gradeReview).not.toHaveBeenCalled()
    finishSwitch()
    expect(await screen.findByText('No cards are due for this course right now.')).toBeVisible()
    expect(filter).toHaveAttribute('aria-pressed', 'true')
    expect(filter).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: 'Show all courses' }))
    expect(await screen.findByRole('heading', { name: 'TLB' })).toHaveFocus()
    expect(api.getDueReviews).toHaveBeenLastCalledWith(undefined, 50, expect.any(String))
  })

  it('waits for the first cards and offers a selector for six or more options', async () => {
    let finishLoad!: () => void
    api.listCourses.mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ id: 'c' + i, name: 'Course ' + i })))
    api.getDueReviews.mockReturnValueOnce(new Promise((resolve) => {
      finishLoad = () => resolve({ items: [card('r1', 'p1', 'TLB')], course_id: null, limit: 50 })
    }))
    renderPage()
    await screen.findByText('Loading due cards...')
    expect(screen.queryByLabelText('Course')).not.toBeInTheDocument()
    expect(screen.queryByRole('figure')).not.toBeInTheDocument()
    finishLoad()
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Course' }), 'c1')
    expect(api.getDueReviews).toHaveBeenLastCalledWith('c1', 50, expect.any(String))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'TLB' })).toHaveFocus())
  })
})
