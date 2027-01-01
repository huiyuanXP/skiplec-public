import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { AuthProvider, useAuth } from './AuthContext'
import { DisplayNameDialog } from '../components/DisplayNameDialog'
import { Login } from '../pages/Login/Login'
import { ApiError } from '../services/api/client'
import { accountSession, onSignOut } from '../lib/accountSession'

const mocks = vi.hoisted(() => ({
  signedIn: false,
  session: null as null | { id: string; getToken: () => Promise<string> },
  clerkSync: vi.fn(),
  clerkSetup: vi.fn(),
  me: vi.fn(),
  logout: vi.fn(),
  setAuthToken: vi.fn(),
  signOut: vi.fn(),
  warmDatabase: vi.fn(),
  setToolbarPreferencesUser: vi.fn(),
}))

vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => ({ isLoaded: true, isSignedIn: mocks.signedIn }),
  useSession: () => ({ session: mocks.session }),
  useClerk: () => ({ signOut: mocks.signOut }),
  SignIn: () => <div>Clerk sign-in</div>,
  SignUp: () => <div>Clerk sign-up</div>,
}))
vi.mock('../services/api', () => ({
  apiService: { clerkSync: mocks.clerkSync, clerkSetup: mocks.clerkSetup, me: mocks.me, logout: mocks.logout, warmDatabase: mocks.warmDatabase },
  setAuthToken: mocks.setAuthToken,
}))
vi.mock('../services/cacheService', () => ({ clearCache: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../hooks/useToolbarPreferences', () => ({ setToolbarPreferencesUser: mocks.setToolbarPreferencesUser }))
vi.mock('../lib/analytics', () => ({ identifyUser: vi.fn(), resetUser: vi.fn(), trackUserRegistered: vi.fn() }))
vi.mock('../lib/errors', () => ({ captureError: vi.fn() }))
vi.mock('../lib/sentry', () => ({ setSentryUser: vi.fn(), clearSentryUser: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', changeLanguage: vi.fn() } }),
}))

function Status() {
  const auth = useAuth()
  const location = useLocation()
  return <><output aria-label="Auth state">{JSON.stringify({ path: location.pathname, loading: auth.isLoading, username: auth.user?.username })}</output><button onClick={() => auth.logout?.()}>Log out</button></>
}

function Harness() {
  return (
    <AuthProvider>
      <DisplayNameDialog />
      <MemoryRouter initialEntries={['/login']}>
        <Status />
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/html-notes" element={<div>Study workspace</div>} />
        </Routes>
      </MemoryRouter>
    </AuthProvider>
  )
}

describe('Clerk first-login handoff', () => {
  let restoreVisibility = () => {}

  function setVisibility(value: DocumentVisibilityState) {
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(value)
    restoreVisibility = () => spy.mockRestore()
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    localStorage.setItem('auth_version', '3')
    mocks.signedIn = false
    mocks.session = null
    mocks.logout.mockResolvedValue({ success: true })
    mocks.signOut.mockResolvedValue(undefined)
    mocks.warmDatabase.mockResolvedValue({ status: 'warming' })
    mocks.clerkSync.mockResolvedValue({ needs_setup: true, access_token: '' })
  })

  afterEach(() => {
    vi.useRealTimers()
    restoreVisibility()
    restoreVisibility = () => {}
  })

  function startRetrySession() {
    vi.useFakeTimers()
    mocks.signedIn = true
    mocks.session = { id: 'session-retry', getToken: vi.fn().mockResolvedValue('clerk-retry') }
    mocks.clerkSync.mockResolvedValue({ needs_setup: false, access_token: 'app-retry' })
    mocks.me.mockResolvedValue({ username: 'recovered', role: 'user', email: null, display_name: 'Recovered' })
  }

  async function openWorkspace() {
    startRetrySession()
    setVisibility('visible')
    const view = render(<Harness />)
    await act(async () => {})
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('recovered')
    return view
  }

  it('prewarms when a signed-in workspace regains focus after idle', async () => {
    await openWorkspace()
    await act(async () => { await vi.advanceTimersByTimeAsync(15 * 60 * 1000) })
    expect(mocks.warmDatabase).not.toHaveBeenCalled()
    await act(async () => { fireEvent.focus(window) })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('recovered')
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(mocks.me).toHaveBeenCalledTimes(1)
  })

  it('coalesces rapid focus events without periodic keepalive or mouse triggers', async () => {
    await openWorkspace()
    await act(async () => {
      fireEvent.focus(window)
      fireEvent.focus(window)
      fireEvent.mouseMove(document)
      fireEvent.pointerMove(document)
      await vi.advanceTimersByTimeAsync(29999)
      fireEvent.focus(window)
    })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.focus(window) })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60 * 1000) })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(2)
  })

  it('does not prewarm a hidden tab or react to visibility changes alone', async () => {
    await openWorkspace()
    setVisibility('hidden')
    await act(async () => { fireEvent.focus(window) })
    expect(mocks.warmDatabase).not.toHaveBeenCalled()
    setVisibility('visible')
    await act(async () => { fireEvent(document, new Event('visibilitychange')) })
    expect(mocks.warmDatabase).not.toHaveBeenCalled()
    await act(async () => { fireEvent.focus(window) })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(1)
  })

  it('updates the account owners on sign-in, account switch, and logout', async () => {
    startRetrySession()
    const view = render(<Harness />)
    await act(async () => {})
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('recovered')
    expect(mocks.setToolbarPreferencesUser).toHaveBeenLastCalledWith('recovered')
    expect(accountSession.getSnapshot()).toBe('recovered')

    mocks.session = { id: 'session-other', getToken: vi.fn().mockResolvedValue('clerk-other') }
    mocks.me.mockResolvedValue({ username: 'other', role: 'user', email: null, display_name: 'Other' })
    view.rerender(<Harness />)
    await act(async () => {})
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('other')
    expect(mocks.setToolbarPreferencesUser).toHaveBeenLastCalledWith('other')
    expect(accountSession.getSnapshot()).toBe('other')

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log out' })) })
    expect(mocks.setToolbarPreferencesUser).toHaveBeenLastCalledWith(null)
    expect(accountSession.getSnapshot()).toBeNull()
  })

  it('tells plugins to stop before clearing the auth token on logout', async () => {
    startRetrySession()
    render(<Harness />)
    await act(async () => {})
    const tokenSeen: Array<string | null | undefined> = []
    const stop = onSignOut(() => tokenSeen.push(mocks.setAuthToken.mock.calls.at(-1)?.[0]))
    try {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log out' })) })
      expect(tokenSeen).toHaveLength(1)
      expect(tokenSeen[0]).not.toBeNull()
      expect(mocks.setAuthToken).toHaveBeenLastCalledWith(null)
    } finally {
      stop()
    }
  })

  it('clears the toolbar preference owner when a switched session cannot authenticate', async () => {
    mocks.signedIn = true
    mocks.session = { id: 'session-existing', getToken: vi.fn().mockResolvedValue('clerk-existing') }
    mocks.clerkSync.mockResolvedValueOnce({ needs_setup: false, access_token: 'app-existing' })
    mocks.me.mockResolvedValue({ username: 'existing', role: 'user', email: null, display_name: 'Existing' })
    const view = render(<Harness />)
    await waitFor(() => expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('existing'))
    expect(mocks.setToolbarPreferencesUser).toHaveBeenLastCalledWith('existing')

    mocks.session = { id: 'session-expired', getToken: vi.fn().mockResolvedValue('clerk-expired') }
    mocks.clerkSync.mockRejectedValueOnce(new ApiError('Unauthorized', 401, 'Unauthorized'))
    view.rerender(<Harness />)
    await act(async () => {})
    await waitFor(() => expect(mocks.setToolbarPreferencesUser).toHaveBeenLastCalledWith(null))
    expect(screen.getByRole('status', { name: 'Auth state' })).not.toHaveTextContent('existing')
  })

  it('stops focus prewarming on logout and unmount', async () => {
    const view = await openWorkspace()
    await act(async () => { fireEvent.focus(window) })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log out' })) })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000)
      fireEvent.focus(window)
    })
    view.unmount()
    fireEvent.focus(window)
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(1)
  })

  it('keeps the workspace usable when prewarming fails and allows a later focus retry', async () => {
    await openWorkspace()
    mocks.warmDatabase.mockRejectedValueOnce(new ApiError('Database unavailable', 503, 'Service Unavailable'))
    await act(async () => { fireEvent.focus(window) })
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('recovered')
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('"loading":false')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000)
      fireEvent.focus(window)
    })
    expect(mocks.warmDatabase).toHaveBeenCalledTimes(2)
    expect(mocks.me).toHaveBeenCalledTimes(1)
  })

  it('does not prewarm on focus without an authenticated application account', async () => {
    render(<Harness />)
    await act(async () => { fireEvent.focus(window) })
    expect(mocks.warmDatabase).not.toHaveBeenCalled()
  })

  it.each(['sync', 'me'])('shows the unavailable fallback when %s fails with 503', async (stage) => {
    startRetrySession()
    const failure = new ApiError('Database resuming', 503, 'Service Unavailable')
    if (stage === 'sync') mocks.clerkSync.mockRejectedValueOnce(failure)
    else mocks.me.mockRejectedValueOnce(failure)
    render(<Harness />)
    await act(async () => {})
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(screen.getByText('You are signed in, but the server is temporarily unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('"loading":false')
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(mocks.setAuthToken).toHaveBeenLastCalledWith(null)
  })

  it('shows the fallback after a single persistent 503 without retrying in the context', async () => {
    startRetrySession()
    mocks.clerkSync.mockRejectedValue(new ApiError('Database resuming', 503, 'Service Unavailable'))
    render(<Harness />)
    await act(async () => {})
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(screen.getByText('You are signed in, but the server is temporarily unavailable.')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(mocks.setAuthToken).toHaveBeenLastCalledWith(null)
  })

  it('re-fetches the Clerk token each time the sync request calls its token function', async () => {
    startRetrySession()
    const getToken = vi.fn().mockResolvedValueOnce('clerk-first').mockResolvedValueOnce('clerk-second')
    mocks.session = { id: 'session-token', getToken }
    mocks.clerkSync.mockImplementationOnce(async (fetchToken: () => Promise<string>) => {
      await expect(fetchToken()).resolves.toBe('clerk-first')
      await expect(fetchToken()).resolves.toBe('clerk-second')
      return { needs_setup: false, access_token: 'app-token' }
    })
    render(<Harness />)
    await act(async () => {})
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(getToken).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('recovered')
  })

  it('keeps loading while clerkSync is pending', async () => {
    startRetrySession()
    let resolveSync!: (result: { needs_setup: boolean; access_token: string }) => void
    mocks.clerkSync.mockReturnValueOnce(new Promise((resolve) => { resolveSync = resolve }))
    render(<Harness />)
    await act(async () => {})
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('"loading":true')
    await act(async () => resolveSync({ needs_setup: false, access_token: 'app-token' }))
    await act(async () => {})
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('recovered')
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('"loading":false')
  })

  it('does not retry unauthorized synchronization', async () => {
    startRetrySession()
    mocks.clerkSync.mockRejectedValue(new ApiError('Unauthorized', 401, 'Unauthorized'))
    render(<Harness />)
    await act(async () => {})
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('"loading":false')
  })

  it('aborts a pending sync on logout before Clerk updates', async () => {
    startRetrySession()
    let syncSignal: AbortSignal | undefined
    let resolveSync!: (result: { needs_setup: boolean; access_token: string }) => void
    mocks.clerkSync.mockImplementationOnce((_getToken: () => Promise<string>, signal?: AbortSignal) => {
      syncSignal = signal
      return new Promise((resolve) => { resolveSync = resolve })
    })
    render(<Harness />)
    await act(async () => {})
    expect(syncSignal?.aborted).toBe(false)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log out' })) })
    expect(syncSignal?.aborted).toBe(true)
    await act(async () => resolveSync({ needs_setup: false, access_token: 'stale-token' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(mocks.signOut).toHaveBeenCalledTimes(1)
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    expect(mocks.me).not.toHaveBeenCalled()
    expect(screen.getByRole('status', { name: 'Auth state' })).not.toHaveTextContent('recovered')
  })

  it('aborts the old session sync on account switch and shows the new account', async () => {
    startRetrySession()
    let oldSignal: AbortSignal | undefined
    let resolveOld!: (result: { needs_setup: boolean; access_token: string }) => void
    mocks.clerkSync.mockImplementationOnce((_getToken: () => Promise<string>, signal?: AbortSignal) => {
      oldSignal = signal
      return new Promise((resolve) => { resolveOld = resolve })
    })
    const view = render(<Harness />)
    await act(async () => {})
    expect(oldSignal?.aborted).toBe(false)
    mocks.session = { id: 'session-other', getToken: vi.fn().mockResolvedValue('clerk-other') }
    mocks.clerkSync.mockResolvedValueOnce({ needs_setup: false, access_token: 'app-other' })
    mocks.me.mockResolvedValue({ username: 'other', role: 'user', email: null, display_name: 'Other' })
    view.rerender(<Harness />)
    await act(async () => {})
    expect(oldSignal?.aborted).toBe(true)
    expect(mocks.clerkSync).toHaveBeenCalledTimes(2)
    const [newToken] = mocks.clerkSync.mock.calls[1]
    await expect(newToken()).resolves.toBe('clerk-other')
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('other')
    await act(async () => resolveOld({ needs_setup: false, access_token: 'stale-token' }))
    await act(async () => {})
    expect(mocks.me).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('other')
  })

  it('aborts a pending sync on unmount', async () => {
    startRetrySession()
    let syncSignal: AbortSignal | undefined
    let resolveSync!: (result: { needs_setup: boolean; access_token: string }) => void
    mocks.clerkSync.mockImplementationOnce((_getToken: () => Promise<string>, signal?: AbortSignal) => {
      syncSignal = signal
      return new Promise((resolve) => { resolveSync = resolve })
    })
    const view = render(<Harness />)
    await act(async () => {})
    expect(syncSignal?.aborted).toBe(false)
    view.unmount()
    expect(syncSignal?.aborted).toBe(true)
    await act(async () => resolveSync({ needs_setup: true, access_token: '' }))
    expect(screen.queryByText('Choose your display name')).not.toBeInTheDocument()
  })

  it('ignores an in-flight sync result when logout has started but Clerk still reports sign-in', async () => {
    startRetrySession()
    let syncSignal: AbortSignal | undefined
    let resolveSync!: (result: { needs_setup: boolean; access_token: string }) => void
    mocks.clerkSync.mockImplementationOnce((_getToken: () => Promise<string>, signal?: AbortSignal) => {
      syncSignal = signal
      return new Promise((resolve) => { resolveSync = resolve })
    })
    render(<Harness />)
    await act(async () => {})
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log out' })) })
    expect(syncSignal?.aborted).toBe(true)
    await act(async () => resolveSync({ needs_setup: false, access_token: 'stale-token' }))
    expect(mocks.me).not.toHaveBeenCalled()
    expect(mocks.setAuthToken).toHaveBeenLastCalledWith(null)
    expect(screen.getByRole('status', { name: 'Auth state' })).not.toHaveTextContent('recovered')
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('"loading":false')
  })

  it('opens nickname setup and leaves login when the session arrives after sign-in', async () => {
    const view = render(<Harness />)
    mocks.signedIn = true
    view.rerender(<Harness />)
    await act(async () => {})

    expect(mocks.clerkSync).not.toHaveBeenCalled()
    expect(screen.queryByText('Clerk sign-in')).not.toBeInTheDocument()
    expect(screen.queryByText('You are signed in, but the server is temporarily unavailable.')).not.toBeInTheDocument()
    mocks.session = { id: 'session-new', getToken: vi.fn().mockResolvedValue('clerk-new') }
    view.rerender(<Harness />)

    expect(await screen.findByText('Choose your display name')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('/html-notes'))
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
    const [getClerkToken] = mocks.clerkSync.mock.calls[0]
    await expect(getClerkToken()).resolves.toBe('clerk-new')
    expect(mocks.me).not.toHaveBeenCalled()
  })

  it('syncs a different active session even when the prior account was already synced', async () => {
    mocks.signedIn = true
    mocks.session = { id: 'session-existing', getToken: vi.fn().mockResolvedValue('clerk-existing') }
    mocks.clerkSync.mockResolvedValueOnce({ needs_setup: false, access_token: 'app-existing' })
    mocks.me.mockResolvedValue({ username: 'existing', role: 'user', email: null, display_name: 'Existing' })
    const view = render(<Harness />)
    await waitFor(() => expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('existing'))

    mocks.session = { id: 'session-new', getToken: vi.fn().mockResolvedValue('clerk-new') }
    view.rerender(<Harness />)

    expect(await screen.findByText('Choose your display name')).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Auth state' })).not.toHaveTextContent('existing')
    const lastCall = mocks.clerkSync.mock.calls.at(-1)
    if (!lastCall) throw new Error('clerkSync was not called')
    await expect(lastCall[0]()).resolves.toBe('clerk-new')
    expect(mocks.setAuthToken).toHaveBeenLastCalledWith(null)
  })

  it('does not repeat sync when Clerk replaces the object for the same session', async () => {
    mocks.signedIn = true
    mocks.session = { id: 'session-new', getToken: vi.fn().mockResolvedValue('clerk-new') }
    const view = render(<Harness />)
    await screen.findByText('Choose your display name')

    mocks.session = { id: 'session-new', getToken: vi.fn().mockResolvedValue('clerk-refreshed') }
    view.rerender(<Harness />)
    await act(async () => {})
    expect(mocks.clerkSync).toHaveBeenCalledTimes(1)
  })

  it('finishes nickname setup without reloading or bypassing the terms checkbox', async () => {
    const user = userEvent.setup()
    mocks.signedIn = true
    mocks.session = { id: 'session-new', getToken: vi.fn().mockResolvedValue('clerk-new') }
    mocks.clerkSetup.mockResolvedValue({ access_token: 'app-new' })
    mocks.me.mockResolvedValue({ username: 'new-user', role: 'user', email: null, display_name: 'Alice' })
    render(<Harness />)
    await screen.findByText('Choose your display name')
    await user.type(screen.getByPlaceholderText('Alice'), 'Alice')
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
    await user.click(screen.getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.queryByText('Choose your display name')).not.toBeInTheDocument())
    expect(mocks.clerkSetup).toHaveBeenCalledTimes(1)
    const [getClerkToken, displayName] = mocks.clerkSetup.mock.calls[0]
    expect(displayName).toBe('Alice')
    await expect(getClerkToken()).resolves.toBe('clerk-new')
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('new-user')
    expect(screen.getByRole('status', { name: 'Auth state' })).toHaveTextContent('/html-notes')
  })

  it('ignores a pending sync result after sign-out', async () => {
    let resolveSync!: (result: { needs_setup: boolean; access_token: string }) => void
    mocks.clerkSync.mockReturnValueOnce(new Promise((resolve) => { resolveSync = resolve }))
    mocks.signedIn = true
    mocks.session = { id: 'session-new', getToken: vi.fn().mockResolvedValue('clerk-new') }
    const view = render(<Harness />)
    await waitFor(() => expect(mocks.clerkSync).toHaveBeenCalledTimes(1))
    mocks.signedIn = false
    mocks.session = null
    view.rerender(<Harness />)
    await act(async () => resolveSync({ needs_setup: true, access_token: '' }))
    expect(screen.queryByText('Choose your display name')).not.toBeInTheDocument()
    expect(screen.getByText('Clerk sign-in')).toBeInTheDocument()
  })
})
