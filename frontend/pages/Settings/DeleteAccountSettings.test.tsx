import { authErrorCases, createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../services/api/client'
import { DeleteAccountSettings } from './DeleteAccountSettings'

const mocks = vi.hoisted(() => ({
  logout: vi.fn() as (() => void) | null,
  getAccountDeletion: vi.fn(),
  requestAccountDeletion: vi.fn(),
  cancelAccountDeletion: vi.fn(),
  setDeletionPurgeAfter: vi.fn(),
  user: {
    username: 'alice',
    role: 'user',
    email: 'alice@example.com' as string | null,
    displayName: 'Alice',
    deletionPurgeAfter: null as string | null,
  },
}))

vi.mock('../../services/api', () => ({
  apiService: {
    getAccountDeletion: (...args: unknown[]) => mocks.getAccountDeletion(...args),
    requestAccountDeletion: (...args: unknown[]) => mocks.requestAccountDeletion(...args),
    cancelAccountDeletion: (...args: unknown[]) => mocks.cancelAccountDeletion(...args),
  },
}))

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: mocks.user,
    logout: mocks.logout,
    setDeletionPurgeAfter: mocks.setDeletionPurgeAfter,
  }),
}))

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
})

const unscheduled = { scheduled: false, requested_at: null, purge_after: null, days_left: null }
const scheduled = {
  scheduled: true,
  requested_at: '2026-12-17T10:00:00Z',
  purge_after: '2026-12-24T10:00:00Z',
  days_left: 7,
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.logout = vi.fn()
  mocks.user.email = 'alice@example.com'
  mocks.user.username = 'alice'
  mocks.user.deletionPurgeAfter = null
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
  mocks.getAccountDeletion.mockResolvedValue(unscheduled)
})

describe('DeleteAccountSettings', () => {
  it.each(authErrorCases)('localizes account status errors and preserves unknown details (%s)', async (message, expected) => {
    await i18n.changeLanguage('zh')
    mocks.getAccountDeletion.mockRejectedValueOnce(new Error(message))
    render(<DeleteAccountSettings />)

    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('requires the exact confirmation before deleting and logs out on success', async () => {
    mocks.requestAccountDeletion.mockResolvedValue({
      scheduled: true,
      requested_at: '2026-12-17T10:00:00Z',
      purge_after: '2026-12-24T10:00:00Z',
    })
    const user = userEvent.setup()
    render(<DeleteAccountSettings />)

    await user.click(await screen.findByRole('button', { name: 'Delete account…' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete account?' })
    expect(within(dialog).getByText(/^Signing out takes effect immediately/)).toBeInTheDocument()
    const input = within(dialog).getByLabelText(/Type your email address alice@example.com to confirm/)
    expect(input).toHaveFocus()

    await user.type(input, 'alice@example.com'.slice(0, -1))
    const confirm = within(dialog).getByRole('button', { name: 'Permanently delete account' })
    expect(confirm).toBeDisabled()
    await user.click(confirm)
    expect(mocks.requestAccountDeletion).not.toHaveBeenCalled()

    await user.clear(input)
    await user.type(input, '  ALICE@EXAMPLE.COM  ')
    expect(confirm).toBeEnabled()
    await user.click(confirm)

    await waitFor(() => expect(mocks.requestAccountDeletion).toHaveBeenCalledWith('ALICE@EXAMPLE.COM'))
    expect(mocks.logout).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(
      screen.getByText(
        'Your account is scheduled for deletion. Sign in again before the purge date and cancel the deletion to keep your account.',
      ),
    ).toBeInTheDocument()
  })

  it('keeps the local account signed in after scheduling deletion so it can be cancelled', async () => {
    mocks.logout = null
    mocks.requestAccountDeletion.mockResolvedValue({
      scheduled: true,
      requested_at: '2026-12-17T10:00:00Z',
      purge_after: '2026-12-24T10:00:00Z',
    })
    mocks.cancelAccountDeletion.mockResolvedValue({ scheduled: false })
    const user = userEvent.setup()
    render(<DeleteAccountSettings />)

    await user.click(await screen.findByRole('button', { name: 'Delete account…' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete account?' })
    expect(within(dialog).getByText('Public share links stop working right away.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(/sign in again|signing out/i)
    await user.type(within(dialog).getByLabelText(/Type your email address/), 'alice@example.com')
    await user.click(within(dialog).getByRole('button', { name: 'Permanently delete account' }))

    await waitFor(() => expect(mocks.requestAccountDeletion).toHaveBeenCalled())
    expect(
      screen.queryByText(
        'Your account is scheduled for deletion. Sign in again before the purge date and cancel the deletion to keep your account.',
      ),
    ).not.toBeInTheDocument()
    const cancel = await screen.findByRole('button', { name: 'Cancel deletion' })
    expect(cancel).toBeEnabled()
    expect(screen.getByText('Cancel the deletion during the grace period to keep your account.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent(/sign in again|signing out/i)
    await user.click(cancel)

    await waitFor(() => expect(mocks.cancelAccountDeletion).toHaveBeenCalled())
    expect(await screen.findByRole('button', { name: 'Delete account…' })).toBeInTheDocument()
    expect(screen.queryByText(/Sign in again before the purge date/)).not.toBeInTheDocument()
  })

  it('asks for the username when the account has no email', async () => {
    mocks.user.email = null
    const user = userEvent.setup()
    render(<DeleteAccountSettings />)

    await user.click(await screen.findByRole('button', { name: 'Delete account…' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete account?' })
    const input = within(dialog).getByLabelText(/Type your username alice to confirm/)
    await user.type(input, 'alice')

    expect(within(dialog).getByRole('button', { name: 'Permanently delete account' })).toBeEnabled()
  })

  it('closes the delete dialog on Escape while idle', async () => {
    const user = userEvent.setup()
    render(<DeleteAccountSettings />)

    await user.click(await screen.findByRole('button', { name: 'Delete account…' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete account?' })
    fireEvent(dialog, new Event('cancel', { cancelable: true }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows the server detail when the deletion request is rejected', async () => {
    mocks.requestAccountDeletion.mockRejectedValue(
      new ApiError('Confirmation does not match the account email', 400, 'Bad Request'),
    )
    const user = userEvent.setup()
    render(<DeleteAccountSettings />)

    await user.click(await screen.findByRole('button', { name: 'Delete account…' }))
    const dialog = screen.getByRole('dialog', { name: 'Delete account?' })
    await user.type(within(dialog).getByLabelText(/Type your email address/), 'alice@example.com')
    await user.click(within(dialog).getByRole('button', { name: 'Permanently delete account' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Confirmation does not match the account email',
    )
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Delete account?' })).toBeInTheDocument()
  })

  it('shows a scheduled deletion and cancels it', async () => {
    mocks.getAccountDeletion.mockResolvedValue(scheduled)
    mocks.cancelAccountDeletion.mockResolvedValue({ scheduled: false })
    const user = userEvent.setup()
    render(<DeleteAccountSettings />)

    await waitFor(() => expect(mocks.getAccountDeletion).toHaveBeenCalled())
    expect(await screen.findByText(/Account deletion is scheduled for/)).toBeInTheDocument()
    expect(screen.getByText(/7 days remain/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel deletion' }))

    await waitFor(() => expect(mocks.cancelAccountDeletion).toHaveBeenCalled())
    expect(await screen.findByRole('button', { name: 'Delete account…' })).toBeInTheDocument()
    expect(screen.getByText('Account deletion cancelled. Your account stays active.')).toBeInTheDocument()
  })

  it('asks the user to sign in again when cancelling needs a fresh session and reports load failures', async () => {
    mocks.getAccountDeletion
      .mockRejectedValueOnce(new ApiError('Service unavailable', 503, 'Service Unavailable'))
      .mockResolvedValueOnce(scheduled)
    mocks.cancelAccountDeletion.mockRejectedValue(new ApiError('Invalid token', 401, 'Unauthorized'))
    const user = userEvent.setup()
    render(<DeleteAccountSettings />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Service unavailable')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel deletion' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session ended. Sign in again to cancel the deletion.',
    )
    expect(screen.getByRole('button', { name: 'Cancel deletion' })).toBeInTheDocument()

    await act(async () => {
      await i18n.changeLanguage('zh')
    })
    expect(screen.getByRole('alert')).toHaveTextContent('你的会话已结束，请重新登录后取消删除。')
  })
})
