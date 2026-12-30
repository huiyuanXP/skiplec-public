import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BrowserRouter, MemoryRouter } from 'react-router-dom'
import { Login } from './Login'

let lastSignInProps: Record<string, unknown> | null = null
let lastSignUpProps: Record<string, unknown> | null = null

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      resolvedLanguage: 'en',
      language: 'en',
      changeLanguage: vi.fn(),
    },
  }),
}))

// Mock lucide-react icons
vi.mock('lucide-react', () => ({
  ArrowLeft: () => <span data-testid="arrow-left-icon" />,
}))

// Mock Clerk SignIn and SignUp components and useAuth
vi.mock('@clerk/clerk-react', () => ({
  SignIn: (props: Record<string, unknown>) => (
    ((lastSignInProps = props),
    (
      <div data-testid="clerk-sign-in" data-redirect={props.fallbackRedirectUrl}>
        Clerk SignIn
      </div>
    ))
  ),
  SignUp: (props: Record<string, unknown>) => (
    ((lastSignUpProps = props),
    (
      <div data-testid="clerk-sign-up" data-redirect={props.fallbackRedirectUrl}>
        Clerk SignUp
      </div>
    ))
  ),
  useAuth: () => ({
    isSignedIn: false,
    isLoaded: true,
  }),
}))

// Mock navigate
const mockNavigate = vi.fn()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

// Mock AuthContext
const mockAuthValues = {
  user: null as { username: string; role: string } | null,
  isLoading: false,
  needsSetup: false,
}
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => mockAuthValues,
}))

// Mock SkipLecLogo
vi.mock('../../components/SkipLecLogo', () => ({
  SkipLecLogo: () => <span data-testid="skip-lec-logo">skip lec</span>,
}))

// Mock ThemeLangControls
vi.mock('./ThemeLangControls', () => ({
  ThemeLangControls: () => <div data-testid="theme-lang-controls" />,
}))

describe('Login', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    lastSignInProps = null
    lastSignUpProps = null
    localStorage.clear()
    mockAuthValues.user = null
    mockAuthValues.isLoading = false
    mockAuthValues.needsSetup = false
  })

  const renderLogin = () =>
    render(
      <BrowserRouter>
        <Login />
      </BrowserRouter>,
    )

  const renderLoginAt = (url: string) =>
    render(
      <MemoryRouter initialEntries={[url]}>
        <Login />
      </MemoryRouter>,
    )

  it('keeps the page heading for screen readers only', () => {
    renderLogin()
    expect(screen.getByRole('heading', { level: 1, name: 'login_welcome_back' })).toHaveClass('sr-only')
  })

  it('renders Clerk SignIn with signUpUrl', () => {
    renderLogin()
    expect(screen.getByTestId('clerk-sign-in')).toBeInTheDocument()
    expect(lastSignInProps?.signUpUrl).toBe('/login?mode=signup')
  })

  it('renders Clerk SignUp when initialMode is signup', () => {
    render(
      <BrowserRouter>
        <Login initialMode="signup" />
      </BrowserRouter>,
    )
    expect(screen.getByTestId('clerk-sign-up')).toBeInTheDocument()
    expect(screen.getByText('login_create_account')).toBeInTheDocument()
    expect(lastSignUpProps?.signInUrl).toBe('/login')
  })

  it('switches from the dedicated sign-up route back to sign-in', async () => {
    const { userEvent } = await import('@testing-library/user-event')
    const user = userEvent.setup()
    render(
      <MemoryRouter initialEntries={['/sign-up']}>
        <Login initialMode="signup" />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole('button', { name: 'Sign in' }))

    expect(mockNavigate).toHaveBeenCalledWith('/login', { replace: true })
  })

  it('allows switching between sign in and sign up via mode tabs', async () => {
    const { userEvent } = await import('@testing-library/user-event')
    const user = userEvent.setup()
    renderLogin()

    expect(screen.getByTestId('clerk-sign-in')).toBeInTheDocument()
    expect(screen.queryByTestId('clerk-sign-up')).not.toBeInTheDocument()

    // Click Sign up tab
    const signUpTab = screen.getByRole('button', { name: 'Sign up' })
    await user.click(signUpTab)

    expect(screen.getByTestId('clerk-sign-up')).toBeInTheDocument()
    expect(screen.queryByTestId('clerk-sign-in')).not.toBeInTheDocument()

    // Click Sign in tab
    const signInTab = screen.getByRole('button', { name: 'Sign in' })
    await user.click(signInTab)

    expect(screen.getByTestId('clerk-sign-in')).toBeInTheDocument()
    expect(screen.queryByTestId('clerk-sign-up')).not.toBeInTheDocument()
  })

  it('keeps Clerk SignIn in dark theme when stored theme is dark', () => {
    localStorage.setItem('theme', 'dark')

    renderLogin()

    const clerkWrapper = screen.getByTestId('clerk-sign-in').parentElement
    expect(clerkWrapper).toHaveAttribute('data-theme', 'dark')
    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(lastSignInProps).not.toBeNull()
    expect((lastSignInProps?.appearance as { variables: { colorBackground: string } }).variables.colorBackground)
      .toBe('#23201c')
  })

  it('renders back to home link', () => {
    renderLogin()
    expect(screen.getByText('Back to home')).toBeInTheDocument()
  })

  it('redirects when user is already authenticated', () => {
    mockAuthValues.user = { username: 'alice', role: 'user' }
    renderLogin()
    expect(mockNavigate).toHaveBeenCalledWith('/html-notes', { replace: true })
  })

  it('redirects when needsSetup is true', () => {
    mockAuthValues.needsSetup = true
    renderLogin()
    expect(mockNavigate).toHaveBeenCalledWith('/html-notes', { replace: true })
  })

  describe('with a redirect parameter', () => {
    const target = '/html-notes?note=n1&panel=chat#sec-2'
    const encodedTarget = encodeURIComponent(target)

    it.each([
      ['the user is already authenticated', { user: { username: 'alice', role: 'user' } }],
      ['needsSetup is true', { needsSetup: true }],
    ])('returns to the original address when %s', (_case, auth) => {
      Object.assign(mockAuthValues, auth)
      renderLoginAt(`/login?redirect=${encodedTarget}`)
      expect(mockNavigate).toHaveBeenCalledWith(target, { replace: true })
    })

    it('hands the original address to Clerk SignIn for both flows', () => {
      renderLoginAt(`/login?redirect=${encodedTarget}`)
      expect(lastSignInProps).toMatchObject({
        fallbackRedirectUrl: target,
        signUpFallbackRedirectUrl: target,
        signUpUrl: `/login?mode=signup&redirect=${encodedTarget}`,
      })
      expect(mockNavigate).not.toHaveBeenCalled()
    })

    it('hands the original address to Clerk SignUp for both flows', () => {
      renderLoginAt(`/login?mode=signup&redirect=${encodedTarget}`)
      expect(lastSignUpProps).toMatchObject({
        fallbackRedirectUrl: target,
        signInFallbackRedirectUrl: target,
        signInUrl: `/login?redirect=${encodedTarget}`,
      })
      expect(mockNavigate).not.toHaveBeenCalled()
    })

    it.each(['https://evil.com', '//evil.com', '/\\evil.com'])('opens the default page for external address %s', (url) => {
      const loginAddress = `/login?redirect=${encodeURIComponent(url)}`
      const { unmount } = renderLoginAt(loginAddress)
      expect(lastSignInProps).toMatchObject({
        fallbackRedirectUrl: '/html-notes',
        signUpFallbackRedirectUrl: '/html-notes',
        signUpUrl: '/login?mode=signup',
      })
      unmount()

      mockAuthValues.user = { username: 'alice', role: 'user' }
      renderLoginAt(loginAddress)
      expect(mockNavigate).toHaveBeenCalledTimes(1)
      expect(mockNavigate).toHaveBeenCalledWith('/html-notes', { replace: true })
    })
  })
})
