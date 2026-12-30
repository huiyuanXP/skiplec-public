import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { KnowledgePointListItem, KnowledgePointPage } from '../../services/api/knowledgeApi'
import {
  DEFAULT_FILTERS,
  PAGE_SIZE,
  readView,
  useKnowledgePoints,
  writeView,
  type PointView,
} from './useKnowledgePoints'

const { listKnowledgePoints } = vi.hoisted(() => ({ listKnowledgePoints: vi.fn() }))

vi.mock('../../services/api', () => ({ apiService: { listKnowledgePoints } }))

function item(id: string, term: string): KnowledgePointListItem {
  return { id, term } as KnowledgePointListItem
}

function pageOf(items: KnowledgePointListItem[], total = items.length): KnowledgePointPage {
  return { items, total, limit: PAGE_SIZE, offset: 0 }
}

let hook: ReturnType<typeof useKnowledgePoints>
let navigate: ReturnType<typeof useNavigate>

function Harness() {
  const location = useLocation()
  const navigationType = useNavigationType()
  const go = useNavigate()
  const list = useKnowledgePoints()
  hook = list
  navigate = go
  return (
    <div>
      <output data-testid="search">{location.search}</output>
      <output data-testid="navtype">{navigationType}</output>
      <output data-testid="items">{list.items.map((point) => point.term).join(',')}</output>
      <input
        aria-label="search"
        value={list.filters.q}
        onChange={(event) => list.updateFilters({ q: event.target.value })}
      />
      <button type="button" onClick={() => list.updateFilters({ kind: 'memory' })}>
        Filter kind
      </button>
      <button type="button" onClick={() => list.updateFilters({ band: 'mastered' })}>
        Filter band
      </button>
      <button type="button" onClick={() => list.updateFilters({ due: true })}>
        Filter due
      </button>
      <button type="button" onClick={() => list.updateFilters({ course: 'none' })}>
        Filter course
      </button>
      <button type="button" onClick={() => list.updateFilters(DEFAULT_FILTERS)}>
        Clear filters
      </button>
      <button type="button" onClick={() => list.sortBy('mastery')}>
        Sort mastery
      </button>
      <button type="button" onClick={() => list.sortBy('term')}>
        Sort term
      </button>
      <button type="button" onClick={() => list.setPage(2)}>
        Page 3
      </button>
      <button type="button" onClick={() => list.reload()}>
        Reload
      </button>
      <button type="button" onClick={() => go(-1)}>
        Back
      </button>
    </div>
  )
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Harness />
    </MemoryRouter>,
  )
}

function searchText(): string {
  return screen.getByTestId('search').textContent ?? ''
}

function params(): URLSearchParams {
  return new URLSearchParams(searchText())
}

function lastQuery(): Record<string, unknown> {
  return listKnowledgePoints.mock.calls.at(-1)?.[0] ?? {}
}

describe('readView and writeView', () => {
  it('returns the defaults from an empty address', () => {
    expect(readView(new URLSearchParams())).toEqual({
      filters: DEFAULT_FILTERS,
      sorting: { key: 'term', descending: false },
      page: 0,
    })
  })

  it('reads every parameter, with page counted from one in the address', () => {
    const view = readView(
      new URLSearchParams('q=page&kind=concept&mastery=learning&due=1&course=none&sort=next_review&desc=1&page=3'),
    )
    expect(view).toEqual({
      filters: { q: 'page', kind: 'concept', band: 'learning', due: true, course: 'none' },
      sorting: { key: 'next_review', descending: true },
      page: 2,
    })
  })

  it.each(['0', '-2', '1', 'abc', '2.5'])('treats page=%s as the first page', (value) => {
    expect(readView(new URLSearchParams(`page=${value}`)).page).toBe(0)
  })

  it('falls back to the defaults for invalid values', () => {
    const view = readView(
      new URLSearchParams('kind=weird&mastery=weird&due=0&course=all&sort=weird&desc=0&page=abc'),
    )
    expect(view).toEqual({
      filters: DEFAULT_FILTERS,
      sorting: { key: 'term', descending: false },
      page: 0,
    })
  })

  it('writes the non-default values in canonical order and keeps other parameters', () => {
    const view: PointView = {
      filters: { q: 'page', kind: 'memory', band: 'new', due: true, course: 'c1' },
      sorting: { key: 'mastery', descending: true },
      page: 2,
    }
    const written = writeView(new URLSearchParams('point=p1&unused=1'), view)
    expect(written.toString()).toBe('point=p1&unused=1&q=page&kind=memory&mastery=new&due=1&course=c1&sort=mastery&desc=1&page=3')
  })

  it('removes the default values and the page when writing', () => {
    const written = writeView(new URLSearchParams('q=x&kind=memory&page=2&point=p1'), {
      filters: DEFAULT_FILTERS,
      sorting: { key: 'term', descending: false },
      page: 0,
    })
    expect(written.toString()).toBe('point=p1')
  })
})

describe('useKnowledgePoints', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listKnowledgePoints.mockResolvedValue(pageOf([]))
  })

  it('requests the page, filters and order named by the address', () => {
    listKnowledgePoints.mockResolvedValue(pageOf([], 200))
    renderAt(
      '/knowledge?q=page&kind=memory&mastery=learning&due=1&course=none&sort=next_review&desc=1&page=3&point=p1',
    )

    expect(listKnowledgePoints).toHaveBeenCalledTimes(1)
    expect(listKnowledgePoints.mock.calls[0][0]).toEqual({
      q: 'page',
      kind: 'memory',
      minMastery: 1,
      maxMastery: 99,
      due: true,
      courseId: 'none',
      sort: 'next_review',
      descending: true,
      limit: PAGE_SIZE,
      offset: 2 * PAGE_SIZE,
    })
    expect(hook.filters).toEqual({ q: 'page', kind: 'memory', band: 'learning', due: true, course: 'none' })
    expect(hook.sorting).toEqual({ key: 'next_review', descending: true })
    expect(hook.page).toBe(2)
  })

  it('passes the course id and the no-course marker through to the query', () => {
    renderAt('/knowledge?course=c1')
    expect(lastQuery()).toMatchObject({ courseId: 'c1' })
  })

  it('uses the defaults for invalid address values', () => {
    renderAt('/knowledge?kind=weird&mastery=weird&due=0&sort=weird&desc=0&page=abc&course=all')

    expect(hook.filters).toEqual(DEFAULT_FILTERS)
    expect(hook.sorting).toEqual({ key: 'term', descending: false })
    expect(hook.page).toBe(0)
    expect(lastQuery()).toMatchObject({ sort: 'term', limit: PAGE_SIZE, offset: 0 })
    expect(lastQuery().kind).toBeUndefined()
    expect(lastQuery().due).toBeUndefined()
    expect(lastQuery().courseId).toBeUndefined()
    expect(lastQuery().descending).toBeUndefined()
  })

  it('writes a filter, order or page change into the address with push and drops the page', async () => {
    listKnowledgePoints.mockResolvedValue(pageOf([], 200))
    renderAt('/knowledge?point=p1&q=table&page=3')

    await userEvent.click(screen.getByRole('button', { name: 'Filter kind' }))

    expect(params().get('point')).toBe('p1')
    expect(params().get('q')).toBe('table')
    expect(params().get('kind')).toBe('memory')
    expect(params().get('page')).toBeNull()
    expect(screen.getByTestId('navtype')).toHaveTextContent('PUSH')
    await waitFor(() => expect(lastQuery()).toMatchObject({ kind: 'memory', offset: 0, q: 'table' }))

    await userEvent.click(screen.getByRole('button', { name: 'Sort mastery' }))
    expect(params().get('sort')).toBe('mastery')
    expect(params().get('desc')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Sort mastery' }))
    expect(params().get('desc')).toBe('1')

    await userEvent.click(screen.getByRole('button', { name: 'Page 3' }))
    expect(params().get('page')).toBe('3')
    await waitFor(() => expect(lastQuery()).toMatchObject({ sort: 'mastery', descending: true, offset: 2 * PAGE_SIZE }))

    await userEvent.click(screen.getByRole('button', { name: 'Sort term' }))
    expect(params().get('sort')).toBeNull()
    expect(params().get('desc')).toBeNull()
    expect(params().get('page')).toBeNull()
    await waitFor(() => expect(lastQuery()).toMatchObject({ sort: 'term', offset: 0 }))
  })

  it('writes each filter kind, mastery band, due flag and course into the address', async () => {
    renderAt('/knowledge')

    await userEvent.click(screen.getByRole('button', { name: 'Filter band' }))
    expect(params().get('mastery')).toBe('mastered')
    expect(screen.getByTestId('navtype')).toHaveTextContent('PUSH')

    await userEvent.click(screen.getByRole('button', { name: 'Filter due' }))
    expect(params().get('due')).toBe('1')

    await userEvent.click(screen.getByRole('button', { name: 'Filter course' }))
    expect(params().get('course')).toBe('none')
    await waitFor(() => expect(lastQuery()).toMatchObject({ courseId: 'none' }))

    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(searchText()).toBe('')
  })

  it('restores the earlier filters from the address on the back button', async () => {
    renderAt('/knowledge')

    await userEvent.click(screen.getByRole('button', { name: 'Filter kind' }))
    await userEvent.click(screen.getByRole('button', { name: 'Filter band' }))
    expect(params().get('kind')).toBe('memory')
    expect(params().get('mastery')).toBe('mastered')

    await userEvent.click(screen.getByRole('button', { name: 'Back' }))

    expect(params().get('kind')).toBe('memory')
    expect(params().get('mastery')).toBeNull()
    expect(screen.getByTestId('navtype')).toHaveTextContent('POP')
    await waitFor(() => expect(lastQuery()).toMatchObject({ kind: 'memory', offset: 0 }))
    expect(lastQuery().minMastery).toBeUndefined()
  })

  it('keeps the table when only the open point changes', async () => {
    renderAt('/knowledge?q=page')
    expect(listKnowledgePoints).toHaveBeenCalledTimes(1)

    act(() => navigate('/knowledge?q=page&point=p1'))

    expect(listKnowledgePoints).toHaveBeenCalledTimes(1)
  })

  it('shows typed text at once and writes it with replace once typing pauses', async () => {
    renderAt('/knowledge')
    listKnowledgePoints.mockClear()
    const input = screen.getByLabelText('search')

    fireEvent.change(input, { target: { value: 'a' } })
    fireEvent.change(input, { target: { value: 'ab' } })
    fireEvent.change(input, { target: { value: 'abc' } })

    expect(input).toHaveValue('abc')
    expect(searchText()).toBe('')
    expect(listKnowledgePoints).not.toHaveBeenCalled()

    await waitFor(() => expect(searchText()).toBe('?q=abc'))
    expect(screen.getByTestId('navtype')).toHaveTextContent('REPLACE')
    await waitFor(() => expect(listKnowledgePoints).toHaveBeenCalledTimes(1))
    expect(listKnowledgePoints.mock.calls[0][0]).toMatchObject({ q: 'abc', offset: 0 })

    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(listKnowledgePoints).toHaveBeenCalledTimes(1)
  })

  it('writes a cleared search box at once with replace', async () => {
    renderAt('/knowledge?q=abc')
    listKnowledgePoints.mockClear()

    fireEvent.change(screen.getByLabelText('search'), { target: { value: '' } })

    expect(searchText()).toBe('')
    expect(screen.getByTestId('navtype')).toHaveTextContent('REPLACE')
    await waitFor(() => expect(listKnowledgePoints).toHaveBeenCalledTimes(1))
    expect(listKnowledgePoints.mock.calls[0][0].q).toBeUndefined()
  })

  it('follows an external address change in the search box', () => {
    renderAt('/knowledge?q=one')
    expect(screen.getByLabelText('search')).toHaveValue('one')

    act(() => navigate('/knowledge?q=two'))

    expect(screen.getByLabelText('search')).toHaveValue('two')
  })

  it('keeps typed text that is not written yet when the address changes', async () => {
    renderAt('/knowledge?q=one')
    const input = screen.getByLabelText('search')

    fireEvent.change(input, { target: { value: 'typing' } })
    act(() => navigate('/knowledge?q=external'))

    expect(input).toHaveValue('typing')
    await waitFor(() => expect(searchText()).toBe('?q=typing'))
  })

  it('drops an earlier response that arrives after a later one', async () => {
    let resolveFirst!: (value: KnowledgePointPage) => void
    let resolveSecond!: (value: KnowledgePointPage) => void
    listKnowledgePoints
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)))
    renderAt('/knowledge')

    await userEvent.click(screen.getByRole('button', { name: 'Filter kind' }))
    expect(listKnowledgePoints).toHaveBeenCalledTimes(2)

    await act(async () => resolveSecond(pageOf([item('p2', 'Second')])))
    expect(screen.getByTestId('items')).toHaveTextContent('Second')

    await act(async () => resolveFirst(pageOf([item('p1', 'First')])))
    expect(screen.getByTestId('items')).toHaveTextContent('Second')
    expect(screen.getByTestId('items')).not.toHaveTextContent('First')
  })

  it('steps back with replace to the last page with rows when the current page is empty', async () => {
    listKnowledgePoints
      .mockResolvedValueOnce(pageOf([], 26))
      .mockResolvedValue(pageOf([item('p1', 'One')], 26))
    renderAt('/knowledge?page=5')

    await waitFor(() => expect(searchText()).toBe('?page=2'))
    expect(screen.getByTestId('navtype')).toHaveTextContent('REPLACE')
    await waitFor(() => expect(listKnowledgePoints).toHaveBeenCalledTimes(2))
    expect(listKnowledgePoints.mock.calls[1][0]).toMatchObject({ offset: PAGE_SIZE })
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('One'))
  })

  it('drops the page parameter when no rows match at all', async () => {
    listKnowledgePoints.mockResolvedValue(pageOf([], 0))
    renderAt('/knowledge?page=4')

    await waitFor(() => expect(searchText()).toBe(''))
    expect(screen.getByTestId('navtype')).toHaveTextContent('REPLACE')
    await waitFor(() => expect(listKnowledgePoints.mock.calls.at(-1)?.[0]).toMatchObject({ offset: 0 }))
  })

  it('loads the same page again on reload', async () => {
    renderAt('/knowledge?q=page&kind=memory')
    expect(listKnowledgePoints).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))

    expect(listKnowledgePoints).toHaveBeenCalledTimes(2)
    expect(listKnowledgePoints.mock.calls[1][0]).toEqual(listKnowledgePoints.mock.calls[0][0])
  })

  it('keeps the filter state when the first filtered load fails and clears it to reload', async () => {
    listKnowledgePoints
      .mockRejectedValueOnce(new Error('Course not found'))
      .mockResolvedValueOnce(pageOf([item('p1', 'TLB')]))
    renderAt('/knowledge?course=gone')

    await waitFor(() => expect(hook.filtered).toBe(true))
    expect(hook.error).toBe('Course not found')
    expect(hook.items).toEqual([])

    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    expect(searchText()).toBe('')
    await waitFor(() => expect(screen.getByTestId('items')).toHaveTextContent('TLB'))
    expect(lastQuery().courseId).toBeUndefined()
    expect(hook.filtered).toBe(false)
  })

  it('leaves an unfiltered first load failure without filter state', async () => {
    listKnowledgePoints.mockRejectedValueOnce(new Error('Server error'))
    renderAt('/knowledge')

    await waitFor(() => expect(hook.error).toBe('Server error'))
    expect(hook.filtered).toBe(false)
    expect(hook.items).toEqual([])
    expect(hook.total).toBe(0)
  })
})
