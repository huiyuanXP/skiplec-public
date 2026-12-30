import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationContainer, NotificationProvider } from '../../components/NotificationSystem'
import { captureError } from '../../lib/errors'
import { ApiError } from '../../services/api'
import type { KnowledgePointListItem, KnowledgePointPage } from '../../services/api/knowledgeApi'
import { KnowledgePage } from './KnowledgePage'
import { testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => {
  const { keyLabelMock } = await import('@/test/localeI18n')
  return {
    useTranslation: () => {
      const value = keyLabelMock.useTranslation()
      return { i18n: { language: 'en' }, ...value }
    },
  }
})

const { api } = vi.hoisted(() => ({
  api: {
    listKnowledgePoints: vi.fn(),
    getReviewStats: vi.fn(),
    getKnowledgePoint: vi.fn(),
    createKnowledgePoint: vi.fn(),
    updateKnowledgePoint: vi.fn(),
    bulkUpdateKnowledgePoints: vi.fn(),
    deleteKnowledgePoints: vi.fn(),
    undoKnowledgeChange: vi.fn(),
    restoreKnowledgePoints: vi.fn(),
    exportKnowledgePoints: vi.fn(),
    mergeKnowledgePoints: vi.fn(),
    listPointRelations: vi.fn(),
    listCourses: vi.fn(),
    listTrash: vi.fn(),
    restoreTrashItem: vi.fn(),
    listKnowledgeAnswers: vi.fn(),
  },
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

function item(id: string, term: string, overrides: Partial<KnowledgePointListItem> = {}): KnowledgePointListItem {
  return {
    id,
    term,
    kind: 'concept',
    definition_excerpt: `${term} explained`,
    mastery: 40,
    mastery_source: 'computed',
    needs_attention: true,
    review_step: 0,
    next_review_at: null,
    last_answered_at: null,
    updated_at: '2026-12-01T09:00:00+00:00',
    course_id: null,
    ...overrides,
  }
}

function page(items: KnowledgePointListItem[], total = items.length): KnowledgePointPage {
  return { items, total, limit: 25, offset: 0 }
}

const TLB = item('p1', 'TLB', { kind: 'memory', mastery: 80, next_review_at: '2020-01-01T00:00:00+00:00', course_id: 'c1' })
const PAGE_TABLE = item('p2', 'Page table', { course_id: 'gone' })
const CACHE = item('p3', 'Cache')

function lastQuery(): Record<string, unknown> {
  return api.listKnowledgePoints.mock.calls.at(-1)?.[0] ?? {}
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}{location.search}</output>
}

/** The page with the real notification provider, so toasts can be clicked as a reader would. */
function renderKnowledgePage(url = '/knowledge') {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <LocationProbe />
      <NotificationProvider>
        <NotificationContainer />
        <KnowledgePage />
      </NotificationProvider>
    </MemoryRouter>,
  )
}

async function renderPage(points: KnowledgePointListItem[] = [TLB, PAGE_TABLE, CACHE], url = '/knowledge') {
  api.listKnowledgePoints.mockResolvedValue(page(points))
  renderKnowledgePage(url)
  await screen.findByText(points[0]?.term ?? 'unreachable')
}

describe('KnowledgePage list', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.getReviewStats.mockResolvedValue({ total_reviews: 0 })
    api.getKnowledgePoint.mockResolvedValue({ ...TLB, definition: 'Caches translations', version: 'v1', answers: [] })
    api.listCourses.mockResolvedValue([{ id: 'c1', name: 'Operating systems' }])
    api.listTrash.mockResolvedValue([])
    api.listKnowledgeAnswers.mockResolvedValue({ items: [], total: 0 })
  })

  it('lists points with kind, course, mastery, due marker and header actions', async () => {
    await renderPage()

    const tlbRow = screen.getByText('TLB').closest('tr') as HTMLElement
    expect(within(tlbRow).getByText('Memory')).toBeInTheDocument()
    expect(within(tlbRow).getByText('Operating systems')).toHaveAttribute('title', 'Operating systems')
    expect(within(tlbRow).getByRole('progressbar', { name: 'Mastery: TLB' })).toHaveAttribute('aria-valuenow', '80')
    expect(within(tlbRow).getByText('Due')).toBeInTheDocument()
    expect(within(tlbRow).getByText('Course')).toBeInTheDocument()
    const noCourseCell = (row: HTMLElement) => within(row).getByText('Course').closest('td')
    expect(noCourseCell(screen.getByText('Page table').closest('tr') as HTMLElement)).toHaveTextContent('—')
    expect(noCourseCell(screen.getByText('Cache').closest('tr') as HTMLElement)).toHaveTextContent('—')
    expect(screen.getByText('3 knowledge points')).toHaveAttribute('aria-live', 'polite')

    expect(screen.getByRole('heading', { name: 'Knowledge points' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review due cards' })).toHaveAttribute('href', '/review')
    expect(screen.getByRole('button', { name: 'Add knowledge point' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Trash' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(await screen.findByRole('menuitem', { name: 'Import CSV' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Export all' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'All mistakes' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Import CSV' }))
    expect(await screen.findByRole('dialog', { name: 'Import cards' })).toBeInTheDocument()
  })

  it('shows an empty state with import, review history and trash', async () => {
    api.listKnowledgePoints.mockResolvedValue(page([]))
    api.getReviewStats.mockResolvedValue({ total_reviews: 1 })
    renderKnowledgePage()

    expect(await screen.findByRole('heading', { name: 'No knowledge points yet' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import CSV' })).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Review history' })).toHaveAttribute('href', '/review')
    expect(screen.getByRole('button', { name: 'Trash' })).toBeInTheDocument()
    expect(screen.queryByText('3 knowledge points')).not.toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('reports a stats failure and keeps review history reachable', async () => {
    const failure = new Error('Stats unavailable')
    api.listKnowledgePoints.mockResolvedValue(page([]))
    api.getReviewStats.mockRejectedValue(failure)
    renderKnowledgePage()

    expect(await screen.findByRole('link', { name: 'Review history' })).toBeInTheDocument()
    expect(captureError).toHaveBeenCalledWith(failure, 'review-stats')
  })

  it('opens Trash and refreshes the list after restoring any kind', async () => {
    await renderPage([TLB])
    api.listTrash.mockResolvedValue([
      { kind: 'note', id: 'n1', name: 'Note A', deleted_at: '2026-12-29T09:00:00+00:00', expires_at: '2027-01-05T09:00:00+00:00', days_left: 5 },
    ])
    api.restoreTrashItem.mockResolvedValue({ success: true })

    await userEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const dialog = await screen.findByRole('dialog', { name: 'Trash' })
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Restore: Note A' }))

    expect(api.restoreTrashItem).toHaveBeenCalledWith('note', 'n1')
    await waitFor(() => expect(api.listKnowledgePoints.mock.calls.length).toBeGreaterThan(1))
  })

  it('filters by course, search and kind, then clears every filter', async () => {
    await renderPage()
    const select = screen.getByRole('combobox', { name: 'Course' })
    expect(within(select).getByRole('option', { name: 'All courses' })).toBeInTheDocument()
    expect(within(select).getByRole('option', { name: 'No course' })).toBeInTheDocument()
    await userEvent.selectOptions(select, 'c1')
    await waitFor(() => expect(lastQuery()).toMatchObject({ courseId: 'c1', offset: 0 }))
    await userEvent.click(screen.getByRole('button', { name: 'Memory' }))
    await waitFor(() => expect(lastQuery()).toMatchObject({ courseId: 'c1', kind: 'memory' }))
    await userEvent.type(screen.getByRole('textbox', { name: 'Search term or definition' }), 'tl')
    await waitFor(() => expect(lastQuery()).toMatchObject({ courseId: 'c1', kind: 'memory', q: 'tl' }))

    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByRole('textbox', { name: 'Search term or definition' })).toHaveValue('')
    expect(select).toHaveValue('all')
    expect(screen.getByRole('button', { name: 'Memory', pressed: false })).toBeInTheDocument()
    await waitFor(() => expect(lastQuery()).toMatchObject({ offset: 0 }))
    expect(lastQuery().courseId).toBeUndefined()
    expect(lastQuery().kind).toBeUndefined()
    expect(lastQuery().q).toBeUndefined()
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument()
  })

  it('keeps the current course selectable when courses fail to load', async () => {
    api.listCourses.mockRejectedValueOnce(new Error('offline'))
    api.listKnowledgePoints.mockResolvedValue(page([TLB]))
    renderKnowledgePage('/knowledge?course=c1')

    expect(await screen.findByText('TLB')).toBeInTheDocument()
    const select = screen.getByRole('combobox', { name: 'Course' })
    expect(select).toHaveValue('c1')
    expect(within(select).getAllByRole('option')).toHaveLength(1)
    expect(within(select).getByRole('option', { name: 'c1' })).toBeInTheDocument()
    expect(lastQuery()).toMatchObject({ courseId: 'c1' })
  })

  it('shows the no-match message and clears filters back to the list', async () => {
    await renderPage()
    api.listKnowledgePoints.mockResolvedValueOnce(page([]))
    await userEvent.click(screen.getByRole('button', { name: 'Memory' }))

    expect(await screen.findByText('No knowledge points match these filters.')).toBeInTheDocument()
    expect(screen.getByText('0 knowledge points')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(await screen.findByText('TLB')).toBeInTheDocument()
  })

  testChineseErrors('loading knowledge points', async (message, expected) => {
    api.listKnowledgePoints.mockRejectedValueOnce(new Error(message))
    renderKnowledgePage()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('offers only a retry when the unfiltered first load fails', async () => {
    api.listKnowledgePoints.mockRejectedValueOnce(new ApiError('Server error', 500, 'Internal Server Error'))
    renderKnowledgePage()

    expect(await screen.findByRole('alert')).toHaveTextContent('Server error')
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Course' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(api.getReviewStats).not.toHaveBeenCalled()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    api.listKnowledgePoints.mockResolvedValue(page([TLB]))
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('TLB')).toBeInTheDocument()
  })

  it('lets the reader edit a rejected query after zero matches', async () => {
    await renderPage()
    const search = screen.getByRole('textbox', { name: 'Search term or definition' })
    api.listKnowledgePoints.mockResolvedValueOnce(page([]))
    fireEvent.change(search, { target: { value: 'missing' } })
    await screen.findByText('No knowledge points match these filters.')

    const tooLong = 'x'.repeat(257)
    api.listKnowledgePoints.mockRejectedValueOnce(new ApiError('Query too long', 422, 'Unprocessable Entity'))
    fireEvent.change(search, { target: { value: tooLong } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Query too long')
    expect(screen.getByRole('textbox')).toHaveValue(tooLong)
    expect(screen.getByRole('group', { name: 'Kind' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Mastery' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByText('No knowledge points match these filters.')).not.toBeInTheDocument()
    expect(screen.queryByText('0 knowledge points')).not.toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'TLB' } })

    expect(await screen.findByText('TLB')).toBeInTheDocument()
    expect(lastQuery()).toMatchObject({ q: 'TLB' })
    expect(search).toHaveValue('TLB')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.getReviewStats).not.toHaveBeenCalled()
  })

  it('clears a deleted course filter when the filtered first load fails', async () => {
    sessionStorage.clear()
    api.listKnowledgePoints
      .mockRejectedValueOnce(new ApiError('Course not found', 404, 'Not Found'))
      .mockResolvedValue(page([TLB]))
    renderKnowledgePage('/knowledge?course=gone')

    expect(await screen.findByRole('alert')).toHaveTextContent('Course not found')
    const select = screen.getByRole('combobox', { name: 'Course' })
    expect(await within(select).findByRole('option', { name: 'Deleted course' })).toBeInTheDocument()
    expect(select).toHaveValue('gone')
    expect(within(select).queryByRole('option', { name: 'gone' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add knowledge point' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review due cards' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(await screen.findByText('TLB')).toBeInTheDocument()
    expect(lastQuery().courseId).toBeUndefined()
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/knowledge$/)
    expect(sessionStorage.getItem('knowledge-view')).toBe('')
  })
})

describe('KnowledgePage selection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.getReviewStats.mockResolvedValue({ total_reviews: 0 })
    api.getKnowledgePoint.mockResolvedValue({ ...TLB, definition: 'Caches translations', version: 'v1', answers: [] })
    api.listCourses.mockResolvedValue([{ id: 'c1', name: 'Operating systems' }])
    api.listTrash.mockResolvedValue([])
    api.listKnowledgeAnswers.mockResolvedValue({ items: [], total: 0 })
  })

  it('selects ranges with Shift+click and Shift+Space and marks the header indeterminate', async () => {
    await renderPage()
    const header = screen.getByLabelText('Select all on this page') as HTMLInputElement
    const tlb = screen.getByLabelText('Select: TLB')
    const pageTable = screen.getByLabelText('Select: Page table')
    const cache = screen.getByLabelText('Select: Cache')

    fireEvent.click(tlb)
    expect(header.indeterminate).toBe(true)
    expect(screen.getByText('1 selected')).toBeInTheDocument()

    fireEvent.click(cache, { shiftKey: true })
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    expect(header.checked).toBe(true)
    expect(header.indeterminate).toBe(false)

    await userEvent.click(screen.getByRole('button', { name: 'Done selecting' }))
    expect(screen.queryByText('3 selected')).not.toBeInTheDocument()

    const user = userEvent.setup()
    act(() => pageTable.focus())
    await user.keyboard(' ')
    act(() => cache.focus())
    await user.keyboard('{Shift>} {/Shift}')
    expect(pageTable).toBeChecked()
    expect(cache).toBeChecked()
    expect(tlb).not.toBeChecked()
    expect(screen.getByText('2 selected')).toBeInTheDocument()

    fireEvent.click(tlb)
    fireEvent.click(pageTable, { shiftKey: true })
    expect(tlb).not.toBeChecked()
    expect(pageTable).not.toBeChecked()
    expect(cache).toBeChecked()
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })

  it('keeps selection across pages and sorting and shows how many are off page', async () => {
    api.listKnowledgePoints.mockResolvedValue(page([TLB], 60))
    renderKnowledgePage()
    await screen.findByText('TLB')
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    api.listKnowledgePoints.mockResolvedValueOnce(page([PAGE_TABLE], 60))
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }))

    expect(await screen.findByText('Page table')).toBeInTheDocument()
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.getByText('1 on other pages')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Select all 60 results' })).toBeInTheDocument()

    api.listKnowledgePoints.mockResolvedValueOnce(page([PAGE_TABLE], 60))
    await userEvent.click(screen.getByRole('button', { name: 'Mastery' }))
    await waitFor(() => expect(lastQuery()).toMatchObject({ sort: 'mastery' }))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.getByText('1 on other pages')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Done selecting' }))
    expect(screen.queryByText('1 selected')).not.toBeInTheDocument()
  })

  it('keeps the whole selection when a filter hides some rows', async () => {
    await renderPage()
    await userEvent.click(screen.getByLabelText('Select all on this page'))
    api.listKnowledgePoints.mockResolvedValueOnce(page([TLB], 3))
    await userEvent.click(screen.getByRole('button', { name: 'Memory' }))
    await waitFor(() => expect(lastQuery()).toMatchObject({ kind: 'memory' }))

    expect(screen.queryByText('Page table')).not.toBeInTheDocument()
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    expect(screen.getByText('2 on other pages')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete selected' })).toBeInTheDocument()
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('loads every result page for Select all and stops at the 2000 cap', async () => {
    const offsets: number[] = []
    api.listKnowledgePoints.mockImplementation(async (query: { limit: number; offset: number }) => {
      if (query.limit !== 100) return page([TLB], 2050)
      offsets.push(query.offset)
      const length = Math.min(100, 2050 - query.offset)
      return {
        items: Array.from({ length }, (_, index) => item(`g${query.offset + index}`, `G${query.offset + index}`)),
        total: 2050,
        limit: 100,
        offset: query.offset,
      }
    })
    renderKnowledgePage()
    await screen.findByText('TLB')
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    await userEvent.click(screen.getByRole('button', { name: 'Select all 2050 results' }))

    expect(await screen.findByText('2001 selected')).toBeInTheDocument()
    expect(screen.getByText('2000 on other pages')).toBeInTheDocument()
    expect(offsets).toEqual(Array.from({ length: 20 }, (_, index) => index * 100))
  })

  it('disables Select all while loading and stops when the view changes', async () => {
    let release!: (result: KnowledgePointPage) => void
    const pending = new Promise<KnowledgePointPage>((resolve) => { release = resolve })
    api.listKnowledgePoints.mockImplementation((query: { limit: number }) =>
      query.limit === 100 ? pending : Promise.resolve(page([TLB], 300)),
    )
    renderKnowledgePage()
    await screen.findByText('TLB')
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    const selectAll = screen.getByRole('button', { name: 'Select all 300 results' })
    await userEvent.click(selectAll)

    await waitFor(() => expect(selectAll).toBeDisabled())
    await userEvent.click(screen.getByRole('button', { name: 'Memory' }))
    await waitFor(() => expect(lastQuery()).toMatchObject({ kind: 'memory' }))
    release({ items: Array.from({ length: 100 }, (_, index) => item(`x${index}`, `X${index}`)), total: 300, limit: 100, offset: 0 })

    expect(await screen.findByRole('alert')).toHaveTextContent('Stopped')
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(api.listKnowledgePoints.mock.calls.filter(([query]) => query.limit === 100)).toHaveLength(1)
  })

  it('explains a failed Select all and keeps the current selection', async () => {
    api.listKnowledgePoints.mockResolvedValue(page([TLB], 30))
    renderKnowledgePage()
    await screen.findByText('TLB')
    await userEvent.click(screen.getByLabelText('Select: TLB'))
    api.listKnowledgePoints.mockRejectedValueOnce(new Error('Select failed'))
    await userEvent.click(screen.getByRole('button', { name: 'Select all 30 results' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Select failed')
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })
})
