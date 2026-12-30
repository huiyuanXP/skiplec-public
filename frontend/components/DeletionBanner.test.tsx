import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError } from '../services/api/client'
import { DeletionBanner } from './DeletionBanner'

const mocks = vi.hoisted(() => ({
  cancelAccountDeletion: vi.fn(),
  setDeletionPurgeAfter: vi.fn(),
  user: {
    username: 'alice',
    role: 'user',
    email: 'alice@example.com',
    displayName: 'Alice',
    deletionPurgeAfter: '2026-12-24T10:00:00Z' as string | null,
  } as { username: string; role: string; email: string; displayName: string; deletionPurgeAfter: string | null } | null,
}))

vi.mock('../services/api', () => ({
  apiService: {
    cancelAccountDeletion: (...args: unknown[]) => mocks.cancelAccountDeletion(...args),
  },
}))

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: mocks.user,
    setDeletionPurgeAfter: mocks.setDeletionPurgeAfter,
  }),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.user = {
    username: 'alice',
    role: 'user',
    email: 'alice@example.com',
    displayName: 'Alice',
    deletionPurgeAfter: '2026-12-24T10:00:00Z',
  }
  mocks.cancelAccountDeletion.mockResolvedValue({ scheduled: false })
})

describe('DeletionBanner', () => {
  it('shows the deletion date globally and cancels the pending deletion', async () => {
    const user = userEvent.setup()
    render(<DeletionBanner />)

    const banner = screen.getByRole('region', { name: 'Account deletion scheduled' })
    expect(banner).toHaveTextContent(/2026/)
    const cancel = screen.getByRole('button', { name: 'Cancel deletion' })
    expect(cancel).toBeEnabled()
    await user.tab()
    expect(cancel).toHaveFocus()

    await user.click(cancel)

    await waitFor(() => expect(mocks.cancelAccountDeletion).toHaveBeenCalledTimes(1))
    expect(mocks.setDeletionPurgeAfter).toHaveBeenCalledWith(null)
  })

  it('asks the user to sign in again when the session ended', async () => {
    mocks.cancelAccountDeletion.mockRejectedValueOnce(new ApiError('Invalid token', 401, 'Unauthorized'))
    const user = userEvent.setup()
    render(<DeletionBanner />)

    await user.click(screen.getByRole('button', { name: 'Cancel deletion' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session ended. Sign in again to cancel the deletion.',
    )
    expect(mocks.setDeletionPurgeAfter).not.toHaveBeenCalled()
  })

  it('shows fixed copy when cancelling fails', async () => {
    mocks.cancelAccountDeletion.mockRejectedValueOnce(new Error('Network detail'))
    const user = userEvent.setup()
    render(<DeletionBanner />)

    await user.click(screen.getByRole('button', { name: 'Cancel deletion' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not cancel the deletion.')
    expect(alert).not.toHaveTextContent('Network detail')
  })

  it('stays hidden when no deletion is scheduled or the user is signed out', () => {
    mocks.user!.deletionPurgeAfter = null
    const { container, rerender } = render(<DeletionBanner />)
    expect(container).toBeEmptyDOMElement()

    mocks.user!.deletionPurgeAfter = '2026-12-24T10:00:00Z'
    mocks.user = null
    rerender(<DeletionBanner />)
    expect(container).toBeEmptyDOMElement()
  })
})
