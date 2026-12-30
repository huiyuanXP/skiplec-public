import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_FILTERS, PAGE_SIZE, useKnowledgePoints } from './useKnowledgePoints'
import { KNOWLEDGE_VIEW_STORAGE_KEY, useRememberedView } from './useRememberedView'

const { listKnowledgePoints } = vi.hoisted(() => ({ listKnowledgePoints: vi.fn() }))

vi.mock('../../services/api', () => ({ apiService: { listKnowledgePoints } }))

function KnowledgeProbe() {
  useRememberedView()
  const location = useLocation()
  const navigationType = useNavigationType()
  const navigate = useNavigate()
  const points = useKnowledgePoints()
  return (
    <div>
      <output data-testid="search">{location.search}</output>
      <output data-testid="navtype">{navigationType}</output>
      <button type="button" onClick={() => points.updateFilters(DEFAULT_FILTERS)}>
        Clear filters
      </button>
      <button type="button" onClick={() => navigate('/other')}>
        Leave
      </button>
      <button type="button" onClick={() => navigate(-1)}>
        Back
      </button>
    </div>
  )
}

function App({ initialEntries }: { initialEntries: string[] }) {
  return (
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/other" element={<Link to="/knowledge">Open knowledge</Link>} />
        <Route path="/other-linked" element={<Link to="/knowledge?q=linked&kind=memory">Open linked knowledge</Link>} />
        <Route path="/knowledge" element={<KnowledgeProbe />} />
      </Routes>
    </MemoryRouter>
  )
}

function searchText(): string {
  return screen.getByTestId('search').textContent ?? ''
}

function stored(): string | null {
  return sessionStorage.getItem(KNOWLEDGE_VIEW_STORAGE_KEY)
}

describe('useRememberedView', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    listKnowledgePoints.mockResolvedValue({ items: [], total: 0, limit: PAGE_SIZE, offset: 0 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('records the current conditions without the open point', () => {
    render(<App initialEntries={['/knowledge?q=page&kind=memory&course=c1&sort=mastery&page=2&point=p1']} />)

    expect(searchText()).toBe('?q=page&kind=memory&course=c1&sort=mastery&page=2&point=p1')
    expect(stored()).toBe('q=page&kind=memory&course=c1&sort=mastery&page=2')
    expect(screen.getByTestId('navtype')).toHaveTextContent('POP')
  })

  it('restores the remembered conditions in place when a push opens the bare page', async () => {
    sessionStorage.setItem(KNOWLEDGE_VIEW_STORAGE_KEY, 'q=page&kind=memory&page=2')
    listKnowledgePoints.mockResolvedValue({ items: [], total: 200, limit: PAGE_SIZE, offset: 0 })
    render(<App initialEntries={['/other']} />)

    await userEvent.click(screen.getByRole('link', { name: 'Open knowledge' }))

    await waitFor(() => expect(searchText()).toBe('?q=page&kind=memory&page=2'))
    expect(screen.getByTestId('navtype')).toHaveTextContent('REPLACE')
    expect(stored()).toBe('q=page&kind=memory&page=2')

    // The restore replaced the pushed entry, so back returns straight to the page that opened it.
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('link', { name: 'Open knowledge' })).toBeInTheDocument()
  })

  it('does not restore on a pop navigation to the bare page', () => {
    sessionStorage.setItem(KNOWLEDGE_VIEW_STORAGE_KEY, 'q=page&kind=memory')

    render(<App initialEntries={['/knowledge']} />)

    expect(searchText()).toBe('')
    expect(stored()).toBe('')
  })

  it('follows the address on a pop navigation that carries parameters', () => {
    sessionStorage.setItem(KNOWLEDGE_VIEW_STORAGE_KEY, 'q=old')

    render(<App initialEntries={['/knowledge?q=page&point=p1']} />)

    expect(searchText()).toBe('?q=page&point=p1')
    expect(stored()).toBe('q=page')
  })

  it('lets the address win when a push navigation carries parameters', async () => {
    sessionStorage.setItem(KNOWLEDGE_VIEW_STORAGE_KEY, 'q=old')
    render(<App initialEntries={['/other-linked']} />)

    await userEvent.click(screen.getByRole('link', { name: 'Open linked knowledge' }))

    expect(searchText()).toBe('?q=linked&kind=memory')
    expect(screen.getByTestId('navtype')).toHaveTextContent('PUSH')
    expect(stored()).toBe('q=linked&kind=memory')
  })

  it('records a cleared view as empty and does not restore it', async () => {
    render(<App initialEntries={['/knowledge?q=page']} />)
    await waitFor(() => expect(stored()).toBe('q=page'))

    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    await waitFor(() => expect(searchText()).toBe(''))
    expect(screen.getByTestId('navtype')).toHaveTextContent('PUSH')
    expect(stored()).toBe('')
    expect(searchText()).toBe('')

    // Reopening the bare page after the clear keeps it empty.
    await userEvent.click(screen.getByRole('button', { name: 'Leave' }))
    await userEvent.click(await screen.findByRole('link', { name: 'Open knowledge' }))
    expect(searchText()).toBe('')
    expect(stored()).toBe('')
  })

  it('skips unreadable storage silently', async () => {
    sessionStorage.setItem(KNOWLEDGE_VIEW_STORAGE_KEY, 'q=page')
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    render(<App initialEntries={['/other']} />)

    await userEvent.click(screen.getByRole('link', { name: 'Open knowledge' }))

    expect(searchText()).toBe('')
  })

  it('skips unwritable storage silently', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })

    render(<App initialEntries={['/knowledge?q=page']} />)

    expect(searchText()).toBe('?q=page')
  })
})
