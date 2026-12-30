import { authErrorCases, createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProfileCard } from './ProfileCard'

const mockUpdateDisplayName = vi.fn()
let mockUser: { username: string; displayName: string | null } | null

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
})

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: mockUser, updateDisplayName: mockUpdateDisplayName }),
}))

describe('ProfileCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUser = { username: 'local_user', displayName: 'Local User' }
    mockUpdateDisplayName.mockResolvedValue(undefined)
  })

  it.each(authErrorCases)('localizes display name errors and preserves unknown details (%s)', async (message, expected) => {
    await i18n.changeLanguage('zh')
    const user = userEvent.setup()
    mockUpdateDisplayName.mockRejectedValueOnce(new Error(message))
    render(<ProfileCard />)

    await user.type(screen.getByLabelText('显示名称'), ' A')
    await user.click(screen.getByRole('button', { name: '保存显示名' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  it('shows the username as plain text and the display name as the only field', () => {
    render(<ProfileCard />)

    expect(screen.getByRole('region', { name: 'Profile' })).toBeInTheDocument()
    expect(screen.getByRole('term')).toHaveTextContent('Username')
    expect(screen.getByRole('definition')).toHaveTextContent('local_user')
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
    expect(screen.getByLabelText('Display name')).toHaveValue('Local User')
    expect(screen.getByRole('button', { name: 'Save display name' })).toBeDisabled()
  })

  it('saves a trimmed display name through updateDisplayName', async () => {
    const user = userEvent.setup()
    render(<ProfileCard />)

    const field = screen.getByLabelText('Display name')
    await user.clear(field)
    await user.type(field, '  Morgan  ')
    await user.click(screen.getByRole('button', { name: 'Save display name' }))

    await waitFor(() => expect(mockUpdateDisplayName).toHaveBeenCalledWith('Morgan'))
    expect(await screen.findByRole('status')).toHaveTextContent('Display name updated.')
  })

  it('refuses an empty display name without calling the API', async () => {
    const user = userEvent.setup()
    render(<ProfileCard />)

    await user.clear(screen.getByLabelText('Display name'))
    await user.type(screen.getByLabelText('Display name'), '   ')

    expect(screen.getByText('Display name cannot be empty.')).toBeInTheDocument()
    expect(screen.getByLabelText('Display name')).toHaveAttribute('aria-invalid', 'true')
    await user.click(screen.getByRole('button', { name: 'Save display name' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Display name cannot be empty.')
    expect(mockUpdateDisplayName).not.toHaveBeenCalled()
  })

  it('refuses a display name over 64 characters', async () => {
    const user = userEvent.setup()
    render(<ProfileCard />)

    await user.clear(screen.getByLabelText('Display name'))
    await user.click(screen.getByLabelText('Display name'))
    await user.paste('x'.repeat(65))
    await user.click(screen.getByRole('button', { name: 'Save display name' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Display name is limited to 64 characters.')
    expect(mockUpdateDisplayName).not.toHaveBeenCalled()
  })

  it('shows the server error when saving fails and keeps the draft', async () => {
    mockUpdateDisplayName.mockRejectedValue(new Error('Display name must be 1-64 characters'))
    const user = userEvent.setup()
    render(<ProfileCard />)

    const field = screen.getByLabelText('Display name')
    await user.clear(field)
    await user.type(field, 'New name')
    await user.click(screen.getByRole('button', { name: 'Save display name' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Display name must be 1-64 characters')
    expect(field).toHaveValue('New name')
    expect(screen.getByRole('button', { name: 'Save display name' })).toBeEnabled()
  })

  it('shows a name loaded after the first render', () => {
    mockUser = { username: 'local_user', displayName: null }
    const { rerender } = render(<ProfileCard />)
    expect(screen.getByLabelText('Display name')).toHaveValue('')

    mockUser = { username: 'local_user', displayName: 'Saved name' }
    rerender(<ProfileCard />)

    expect(screen.getByLabelText('Display name')).toHaveValue('Saved name')
  })

  it('renders nothing without a signed-in user', () => {
    mockUser = null
    const { container } = render(<ProfileCard />)

    expect(container).toBeEmptyDOMElement()
  })
})
