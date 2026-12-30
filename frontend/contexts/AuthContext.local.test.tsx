import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  updateDisplayName: vi.fn(),
  setToolbarPreferencesUser: vi.fn(),
  mobile: false,
}))

vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => {
    throw new Error('Clerk auth hook should not run in local mode')
  },
  useSession: () => {
    throw new Error('Clerk session hook should not run in local mode')
  },
  useClerk: () => {
    throw new Error('Clerk hook should not run in local mode')
  },
}))
vi.mock('../services/api', () => ({
  apiService: { me: mocks.me, updateDisplayName: mocks.updateDisplayName },
  setAuthToken: vi.fn(),
}))
vi.mock('../services/cacheService', () => ({ clearCache: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../hooks/useToolbarPreferences', () => ({ setToolbarPreferencesUser: mocks.setToolbarPreferencesUser }))
vi.mock('../lib/analytics', () => ({ identifyUser: vi.fn(), resetUser: vi.fn(), trackUserRegistered: vi.fn() }))
vi.mock('../lib/errors', () => ({ captureError: vi.fn() }))
vi.mock('../lib/sentry', () => ({ setSentryUser: vi.fn(), clearSentryUser: vi.fn() }))
vi.mock('./TokenContext', () => ({
  useToken: () => ({ balance: 1000, loading: false, error: null, refreshBalance: () => undefined }),
}))
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => mocks.mobile }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params[name] ?? '')) : key,
    i18n: { language: 'en', resolvedLanguage: 'en', changeLanguage: vi.fn() },
  }),
}))

async function renderProbe() {
  const { AuthProvider, useAuth } = await import('./AuthContext')
  function Probe(): JSX.Element {
    const { user, updateDisplayName, logout } = useAuth()
    return (
      <>
        <output aria-label="username">{user?.username ?? 'none'}</output>
        <output aria-label="name">{user?.displayName ?? 'none'}</output>
        <output aria-label="email">{user?.email ?? 'none'}</output>
        <output aria-label="logout">{logout === null ? 'null' : 'function'}</output>
        <button type="button" onClick={() => void updateDisplayName('Morgan').catch(() => undefined)}>
          Rename
        </button>
      </>
    )
  }
  render(
    <AuthProvider>
      <Probe />
    </AuthProvider>,
  )
}

async function renderLocalBar() {
  const [{ AuthProvider, useAuth }, { AppBar }, { MemoryRouter }] = await Promise.all([
    import('./AuthContext'),
    import('../components/AppBar'),
    import('react-router-dom'),
  ])
  function LocalBar(): JSX.Element {
    const { user, logout } = useAuth()
    return (
      <MemoryRouter>
        <AppBar user={user} onLogout={logout} />
      </MemoryRouter>
    )
  }
  render(
    <AuthProvider>
      <LocalBar />
    </AuthProvider>,
  )
}

describe('AuthProvider in local auth mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    vi.stubEnv('VITE_DEVELOPER_MODE', '')
    vi.stubEnv('VITE_DEV_AUTH_TOKEN', '')
    mocks.mobile = false
    mocks.me.mockResolvedValue({ username: 'local_user', role: 'admin', email: null, display_name: 'Saved name' })
    mocks.updateDisplayName.mockResolvedValue({ success: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('loads the saved display name from the local account', async () => {
    await renderProbe()

    expect(screen.getByLabelText('name')).toHaveTextContent('Local User')
    await waitFor(() => expect(screen.getByLabelText('name')).toHaveTextContent('Saved name'))
  })

  it('loads the saved email from the local account', async () => {
    mocks.me.mockResolvedValue({
      username: 'local_user',
      role: 'admin',
      email: 'alice@example.com',
      display_name: 'Saved name',
    })
    await renderProbe()

    expect(screen.getByLabelText('email')).toHaveTextContent('none')
    await waitFor(() => expect(screen.getByLabelText('email')).toHaveTextContent('alice@example.com'))
  })

  it('binds toolbar preferences to the configured local account username', async () => {
    mocks.me.mockResolvedValue({
      username: 'alice',
      role: 'admin',
      email: null,
      display_name: 'Saved name',
    })
    await renderProbe()

    await waitFor(() => expect(mocks.setToolbarPreferencesUser).toHaveBeenLastCalledWith('alice'))
  })

  it('adopts the configured local account username from the backend', async () => {
    mocks.me.mockResolvedValue({
      username: 'alice',
      role: 'admin',
      email: null,
      display_name: 'Saved name',
    })
    await renderProbe()

    await waitFor(() => expect(screen.getByLabelText('username')).toHaveTextContent('alice'))
  })

  it('keeps the default name when the account cannot be read', async () => {
    mocks.me.mockRejectedValue(new Error('offline'))
    await renderProbe()

    await waitFor(() => expect(mocks.me).toHaveBeenCalled())
    expect(screen.getByLabelText('name')).toHaveTextContent('Local User')
  })

  it('persists a new display name through the API before updating the UI', async () => {
    const user = userEvent.setup()
    await renderProbe()

    await user.click(screen.getByRole('button', { name: 'Rename' }))

    await waitFor(() => expect(screen.getByLabelText('name')).toHaveTextContent('Morgan'))
    expect(mocks.updateDisplayName).toHaveBeenCalledWith('Morgan')
  })

  it('leaves the displayed name unchanged when the API rejects the update', async () => {
    mocks.updateDisplayName.mockRejectedValue(new Error('Display name must be 1-64 characters'))
    const user = userEvent.setup()
    await renderProbe()
    await waitFor(() => expect(screen.getByLabelText('name')).toHaveTextContent('Saved name'))

    await user.click(screen.getByRole('button', { name: 'Rename' }))

    await waitFor(() => expect(mocks.updateDisplayName).toHaveBeenCalled())
    expect(screen.getByLabelText('name')).toHaveTextContent('Saved name')
  })

  it('offers no logout in local auth mode', async () => {
    await renderProbe()

    expect(screen.getByLabelText('logout')).toHaveTextContent('null')
  })

  it('keeps the developer session signed in without a logout action', async () => {
    vi.stubEnv('VITE_AUTH_MODE', '')
    vi.stubEnv('VITE_DEVELOPER_MODE', 'true')
    vi.stubEnv('VITE_DEV_AUTH_TOKEN', 'dev-token')
    await renderProbe()

    expect(screen.getByLabelText('username')).not.toHaveTextContent('none')
    expect(screen.getByLabelText('logout')).toHaveTextContent('null')
  })

  it.each([
    { layout: 'desktop', mobile: false },
    { layout: 'mobile', mobile: true },
  ])('hides logout in the real $layout app bar in local mode', async ({ mobile }) => {
    mocks.mobile = mobile
    const user = userEvent.setup()
    await renderLocalBar()

    const account = await screen.findByRole('button', { name: 'Account Saved name' })
    await user.click(account)
    expect(screen.getByTestId('account-menu')).toBeInTheDocument()
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()
  })
})
