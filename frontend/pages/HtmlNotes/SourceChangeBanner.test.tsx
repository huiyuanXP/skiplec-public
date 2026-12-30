import { testChineseErrors } from '@/test/localeI18n'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../services/api'
import { SourceChangeBanner } from './SourceChangeBanner'

vi.mock('react-i18next', () => import('@/test/localeI18n'))

const { api, captureError } = vi.hoisted(() => ({
  api: {
    getSourceChange: vi.fn(),
    dismissSourceChange: vi.fn(),
  },
  captureError: vi.fn((error: unknown) => (error instanceof Error ? error.message : String(error))),
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({ captureError }))

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location">{location.pathname + location.search}</div>
}

function BannerHarness({ taskId }: { taskId: string | null }) {
  return (
    <MemoryRouter initialEntries={['/html-notes']}>
      <SourceChangeBanner taskId={taskId} />
      <Routes>
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>
  )
}

function renderBanner(taskId: string | null) {
  return render(<BannerHarness taskId={taskId} />)
}

function RoutedBannerHarness() {
  return (
    <MemoryRouter initialEntries={['/html-notes']}>
      <Routes>
        <Route path="/html-notes" element={<SourceChangeBanner taskId="task 1" />} />
        <Route
          path="/notes/:taskFolder/regenerate"
          element={<Link to="/html-notes">Back to note</Link>}
        />
      </Routes>
    </MemoryRouter>
  )
}

describe('SourceChangeBanner', () => {
  beforeEach(() => vi.clearAllMocks())

  it('shows the prompt for the selected note and links to regeneration with the changed kinds', async () => {
    api.getSourceChange.mockResolvedValue({
      changed: true,
      kinds: ['slides', 'media'],
      changed_at: '2026-12-18T00:00:00Z',
    })
    renderBanner('task 1')

    expect(await screen.findByText('Source materials changed. Regenerate the note?')).toBeInTheDocument()
    expect(api.getSourceChange).toHaveBeenCalledWith('task 1')

    await userEvent.click(screen.getByRole('button', { name: 'Regenerate' }))

    const [path, query = ''] = (screen.getByTestId('location').textContent ?? '').split('?')
    expect(decodeURIComponent(path)).toBe('/notes/task 1/regenerate')
    expect(query).toBe('changed=slides,media')
  })

  it('stays hidden when the note has no source-change state or no finished note exists', async () => {
    api.getSourceChange.mockResolvedValueOnce({ changed: false, kinds: [], changed_at: null })
    renderBanner('note-1')
    await waitFor(() => expect(api.getSourceChange).toHaveBeenCalledWith('note-1'))
    expect(screen.queryByText('Source materials changed. Regenerate the note?')).not.toBeInTheDocument()

    api.getSourceChange.mockRejectedValueOnce(new ApiError('Note not found', 404, 'Not Found'))
    renderBanner('missing')
    await waitFor(() => expect(api.getSourceChange).toHaveBeenCalledWith('missing'))
    expect(screen.queryByText('Source materials changed. Regenerate the note?')).not.toBeInTheDocument()
    expect(captureError).not.toHaveBeenCalled()
  })

  it('dismisses through the API and keeps the banner with the error when dismissal fails', async () => {
    api.getSourceChange.mockResolvedValue({
      changed: true,
      kinds: ['slides'],
      changed_at: '2026-12-18T00:00:00Z',
    })
    api.dismissSourceChange.mockRejectedValueOnce(new ApiError('Could not dismiss', 503, 'Unavailable'))
    renderBanner('task 1')

    const dismiss = await screen.findByRole('button', { name: "Don't regenerate" })
    await userEvent.click(dismiss)
    expect(api.dismissSourceChange).toHaveBeenCalledWith('task 1')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not dismiss')
    expect(screen.getByText('Source materials changed. Regenerate the note?')).toBeInTheDocument()

    api.dismissSourceChange.mockResolvedValueOnce({ changed: false, kinds: [], changed_at: null })
    await userEvent.click(dismiss)
    await waitFor(() =>
      expect(screen.queryByText('Source materials changed. Regenerate the note?')).not.toBeInTheDocument(),
    )
  })

  testChineseErrors('shows a source change dismissal failure', async (message, expected) => {
    api.getSourceChange.mockResolvedValueOnce({ changed: true, kinds: ['slides'] })
    api.dismissSourceChange.mockRejectedValueOnce(new ApiError(message, 503, 'Unavailable'))
    renderBanner('task 1')
    await userEvent.click(await screen.findByRole('button', { name: '不重新生成' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('reports a network failure when dismissal cannot reach the server', async () => {
    api.getSourceChange.mockResolvedValue({
      changed: true,
      kinds: ['slides'],
      changed_at: '2026-12-18T00:00:00Z',
    })
    api.dismissSourceChange.mockRejectedValueOnce(new ApiError('Network error', 0, ''))
    renderBanner('task 1')

    await userEvent.click(await screen.findByRole('button', { name: "Don't regenerate" }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Network error')
    expect(captureError).toHaveBeenCalledWith(expect.any(ApiError), 'source-change-dismiss')
  })

  it('ignores a late response after switching to another note', async () => {
    let resolveOld: ((value: unknown) => void) | null = null
    api.getSourceChange.mockImplementation((taskId: string) =>
      taskId === 'old'
        ? new Promise((resolve) => {
            resolveOld = resolve
          })
        : Promise.resolve({ changed: false, kinds: [], changed_at: null }),
    )
    const { rerender } = renderBanner('old')
    rerender(<BannerHarness taskId="current" />)
    await waitFor(() => expect(api.getSourceChange).toHaveBeenCalledWith('current'))
    resolveOld?.({ changed: true, kinds: ['slides'], changed_at: '2026-12-18T00:00:00Z' })

    await waitFor(() =>
      expect(screen.queryByText('Source materials changed. Regenerate the note?')).not.toBeInTheDocument(),
    )
  })

  it('refreshes the prompt when returning to the note after regeneration starts', async () => {
    api.getSourceChange
      .mockResolvedValueOnce({ changed: true, kinds: ['slides'], changed_at: '2026-12-18T00:00:00Z' })
      .mockResolvedValue({ changed: false, kinds: [], changed_at: null })
    render(<RoutedBannerHarness />)

    await userEvent.click(await screen.findByRole('button', { name: 'Regenerate' }))
    await userEvent.click(await screen.findByRole('link', { name: 'Back to note' }))

    await waitFor(() => expect(api.getSourceChange).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Source materials changed. Regenerate the note?')).not.toBeInTheDocument()
  })
})
