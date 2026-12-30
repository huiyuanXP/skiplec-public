import { testChineseErrors } from '@/test/localeI18n'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { SharedNotePage } from './SharedNotePage'
import { ApiError } from '../../services/api/client'

const { mockGetSharedNote, mockImportSharedNote, mockNavigate, mockCaptureError, mockAuth } = vi.hoisted(() => ({
  mockGetSharedNote: vi.fn(),
  mockImportSharedNote: vi.fn(),
  mockNavigate: vi.fn(),
  mockCaptureError: vi.fn(),
  mockAuth: {
    user: { username: 'viewer', role: 'user' } as { username: string; role: string } | null,
    isLoading: false,
  },
}))

vi.mock('react-i18next', () => import('@/test/localeI18n'))

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockAuth,
}))

vi.mock('../../services/api', () => ({
  apiService: {
    getSharedNote: mockGetSharedNote,
    importSharedNote: mockImportSharedNote,
  },
}))

vi.mock('../../components/SkipLecLogo', () => ({
  SkipLecLogo: () => <span>skip lec</span>,
}))

vi.mock('../../components/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <div>{content.startsWith('# ') ? <h1>{content.slice(2)}</h1> : content}</div>
  ),
}))

vi.mock('../../lib/errors', () => ({
  captureError: mockCaptureError,
}))

const PENDING_IMPORT_KEY = 'skiplec.pending-share-import'

function renderSharedNote(path = '/shared/share-1') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/shared/:shareId" element={<SharedNotePage />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('SharedNotePage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    mockAuth.user = { username: 'viewer', role: 'user' }
    mockAuth.isLoading = false
    mockGetSharedNote.mockResolvedValue({
      share_id: 'share-1',
      title: 'Shared calculus',
      note_type: 'markdown',
      content: '# Limits',
      expires_at: null,
      owner_display_name: 'Owner',
    })
    mockImportSharedNote.mockResolvedValue({
      success: true,
      imported_task_id: 'imported-task-42',
      folder_name: 'Shared Notes',
    })
  })

  it('hands the imported task id to the notes workspace after saving', async () => {
    const user = userEvent.setup()
    renderSharedNote()

    await screen.findByText('Shared calculus')
    await user.click(screen.getAllByRole('button', { name: 'Save to my notes' })[0])

    await waitFor(() => {
      expect(mockImportSharedNote).toHaveBeenCalledWith('share-1')
      expect(mockNavigate).toHaveBeenCalledWith('/html-notes?importedTaskId=imported-task-42', { replace: true })
    })
  })

  it('stores a pending import without putting the share token in the login redirect', async () => {
    mockAuth.user = null
    const user = userEvent.setup()
    renderSharedNote('/shared/share-1')

    await user.click(screen.getAllByRole('button', { name: 'Log in to save' })[0])

    await waitFor(() => expect(mockNavigate).toHaveBeenCalled())
    const redirect = mockNavigate.mock.calls[0][0] as string
    expect(redirect).toBe('/login?redirect=%2Fshared%2Fimport')
    expect(redirect).not.toContain('share-1')
    expect(sessionStorage.getItem(PENDING_IMPORT_KEY)).toBe('share-1')
  })

  it('imports the pending share after login and clears session storage', async () => {
    sessionStorage.setItem(PENDING_IMPORT_KEY, 'share-1')

    renderSharedNote('/shared/import')

    await waitFor(() => {
      expect(mockImportSharedNote).toHaveBeenCalledWith('share-1')
      expect(mockNavigate).toHaveBeenCalledWith('/html-notes?importedTaskId=imported-task-42', { replace: true })
    })
    expect(sessionStorage.getItem(PENDING_IMPORT_KEY)).toBeNull()
  })

  it('auto-imports once after login and hands off the imported task id', async () => {
    renderSharedNote('/shared/share-1?import=1')

    await waitFor(() => {
      expect(mockImportSharedNote).toHaveBeenCalledTimes(1)
      expect(mockImportSharedNote).toHaveBeenCalledWith('share-1')
      expect(mockNavigate).toHaveBeenCalledWith('/html-notes?importedTaskId=imported-task-42', { replace: true })
    })
  })

  it('shows an auto-import failure without retrying the import', async () => {
    mockImportSharedNote.mockRejectedValue(new Error('network failed'))

    renderSharedNote('/shared/share-1?import=1')

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to save note. network failed')
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Save to my notes' })[0]).toBeEnabled())
    expect(mockImportSharedNote).toHaveBeenCalledTimes(1)
    expect(mockNavigate).not.toHaveBeenCalledWith(expect.stringContaining('/html-notes'), expect.anything())
  })

  testChineseErrors('shows the database load failure beside retry', async (message, expected) => {
    mockGetSharedNote.mockRejectedValueOnce(new ApiError(message, 503, 'Service Unavailable', 'Database is resuming'))
    renderSharedNote()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
  })

  testChineseErrors('shows the reason a shared note could not be saved', async (message, expected) => {
    mockImportSharedNote.mockRejectedValueOnce(new Error(message))
    renderSharedNote('/shared/share-1?import=1')
    const alert = await screen.findByRole('alert')
    expect(alert).toBeVisible()
    expect(alert).toHaveTextContent('保存笔记失败。' + expected)
  })

  it('keeps the page open with a retry when the database is still resuming', async () => {
    const user = userEvent.setup()
    mockGetSharedNote
      .mockRejectedValueOnce(new ApiError('Database is resuming', 503, 'Service Unavailable', 'Database is resuming'))
      .mockResolvedValueOnce({
        share_id: 'share-1',
        title: 'Shared calculus',
        note_type: 'markdown',
        content: '# Limits',
        expires_at: null,
        owner_display_name: 'Owner',
      })

    renderSharedNote()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Database is resuming')
    expect(screen.queryByText('Loading')).not.toBeInTheDocument()
    expect(mockNavigate).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Shared calculus')).toBeInTheDocument()
    expect(mockGetSharedNote).toHaveBeenCalledTimes(2)
    expect(mockNavigate).not.toHaveBeenCalled()
  })

  it.each([
    [500, new ApiError('Storage exploded', 500, 'Internal Server Error'), 'Storage exploded'],
    ['offline', new Error('network failed'), 'network failed'],
  ])('shows the reason and loads the note on retry after a %s failure', async (_case, failure, reason) => {
    const user = userEvent.setup()
    mockGetSharedNote.mockRejectedValueOnce(failure)

    renderSharedNote()

    expect(await screen.findByRole('alert')).toHaveTextContent(reason)
    expect(screen.queryByRole('heading', { name: 'This shared link cannot be opened' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Shared calculus')).toBeInTheDocument()
  })

  it.each([404, 410])('explains a dead link in place and offers the way home on %s', async (status) => {
    mockGetSharedNote.mockRejectedValue(new ApiError('Not found', status, 'Gone'))
    // Fake timers let the test run past any delayed redirect without waiting for it.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      renderSharedNote()

      expect(await screen.findByRole('heading', { name: 'This shared link cannot be opened' })).toBeInTheDocument()
      expect(screen.getByText(/may have expired or been revoked/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'Go to the home page' })).toHaveAttribute('href', '/')
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(mockNavigate).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['repeats the share title', '# Shared  calculus', 'Shared  calculus'],
    ['differs from the share title', '# Limits', 'Shared calculus'],
  ])('shows one title heading when the first body heading %s', async (_case, content, pageHeading) => {
    mockGetSharedNote.mockResolvedValue({
      share_id: 'share-1',
      title: 'Shared calculus',
      note_type: 'markdown',
      content,
      expires_at: '2027-01-26T12:00:00Z',
      owner_display_name: 'Owner',
    })

    renderSharedNote()

    expect(await screen.findByText(/Shared by Owner · Available until/)).toBeInTheDocument()
    const headings = screen.getAllByRole('heading', { level: 1 })
    expect(headings[0].textContent).toBe(pageHeading)
    expect(headings).toHaveLength(content === '# Limits' ? 2 : 1)
  })

  it('aborts the request on unmount without navigating or reporting', async () => {
    let capturedSignal: AbortSignal | undefined
    mockGetSharedNote.mockImplementation((_shareId: string, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    })

    const { unmount } = renderSharedNote()

    await waitFor(() => expect(mockGetSharedNote).toHaveBeenCalled())
    unmount()

    expect(capturedSignal?.aborted).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(mockCaptureError).not.toHaveBeenCalled()
  })
})
