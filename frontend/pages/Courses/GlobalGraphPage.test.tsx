import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { globalMapFixture } from '../../components/KnowledgeMap/mapFixtures'
import { GlobalGraphPage } from './GlobalGraphPage'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api, captureError } = vi.hoisted(() => ({
  api: { getGlobalMap: vi.fn() },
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
  return <p data-testid="where">{location.pathname}</p>
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/courses/graph']}>
      <Where />
      <Routes>
        <Route path="/courses/graph" element={<GlobalGraphPage />} />
        <Route path="/courses/:courseId/map" element={<div>course map</div>} />
        <Route path="/courses" element={<div>courses page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('GlobalGraphPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.getGlobalMap.mockResolvedValue(globalMapFixture())
  })

  it('names the graph while loading and explains the prerequisite direction when ready', async () => {
    renderPage()
    expect(screen.getByRole('heading', { level: 1, name: 'Course graph' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Course graph')
    expect(await screen.findByRole('group', { name: 'Course graph' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: /Arrows point from a prerequisite course/ })).toHaveTextContent(
      'Prerequisite → Dependent course',
    )
    expect(screen.getByRole('link', { name: 'Courses' })).toHaveAttribute('href', '/courses')
  })

  it('draws the user node and one node per course, and no knowledge points', async () => {
    renderPage()
    expect(await screen.findByRole('button', { name: 'You' })).toBeInTheDocument()
    for (const name of ['Calculus', 'Linear algebra', 'Machine learning', 'Art history']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getAllByRole('button').filter((node) => node.hasAttribute('data-node-id'))).toHaveLength(5)
  })

  it('opens the course map of a clicked course', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'Linear algebra' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/courses/la/map')
  })

  it('keeps the user node in place when it is clicked', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(await screen.findByRole('button', { name: 'You' }))
    expect(screen.getByTestId('where')).toHaveTextContent('/courses/graph')
  })

  it('mentions notes outside any course', async () => {
    api.getGlobalMap.mockResolvedValue({ ...globalMapFixture(), uncategorized_note_count: 4 })
    renderPage()
    expect(await screen.findByText('4 notes are not in a course.')).toBeInTheDocument()
  })

  it('shows an empty state without courses', async () => {
    api.getGlobalMap.mockResolvedValue({ courses: [], edges: [], uncategorized_note_count: 0 })
    renderPage()
    expect(await screen.findByText('No courses yet')).toBeInTheDocument()
  })

  testChineseErrors('loading the global graph', async (message, expected) => {
    api.getGlobalMap.mockRejectedValueOnce(new Error(message))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows a failure with Retry', async () => {
    const user = userEvent.setup()
    api.getGlobalMap.mockRejectedValueOnce(new ApiError('boom', 500))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'You' })).toBeInTheDocument()
  })
})
