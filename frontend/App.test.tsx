import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import type posthogJs from 'posthog-js'
import { App } from './App'
import { CORE_ROUTES } from './platform/routes'
import userEvent from '@testing-library/user-event'
import { useTaskNotifications } from './components/NotificationSystem'

vi.hoisted(() => vi.stubEnv('VITE_AUTH_MODE', 'local'))

const mockInitPostHog = vi.hoisted(() => vi.fn(() => null))

vi.mock('./lib/posthog', async () => {
  const actual = await vi.importActual<typeof import('./lib/posthog')>('./lib/posthog')
  return { ...actual, initPostHog: mockInitPostHog }
})

// Mock Sentry
vi.mock('@sentry/react', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="sentry-error-boundary">{children}</div>
  ),
}))

// Mock PostHog
const mockPostHog = {
  capture: vi.fn(),
  init: vi.fn(),
}

vi.mock('posthog-js/react', () => ({
  PostHogProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="posthog-provider">{children}</div>
  ),
  usePostHog: () => mockPostHog,
}))

// Components read the real location unless a test sets one here
const mockUseLocation = vi.fn<[], { pathname: string } | undefined>()
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom')
  return {
    ...actual,
    useLocation: () => mockUseLocation() ?? actual.useLocation(),
  }
})

// Mock AuthContext
type MockAuthUser = {
  username: string
  role: 'user' | 'admin'
  email: string | null
  displayName: string | null
}

type MockAuthContext = {
  user: MockAuthUser | null
  isLoading: boolean
  isAdmin: boolean
  needsSetup: boolean
  login: ReturnType<typeof vi.fn>
  logout: ReturnType<typeof vi.fn>
  register: ReturnType<typeof vi.fn>
  guestLogin: ReturnType<typeof vi.fn>
  options: {
    allow_user_registration: boolean
    allow_guest_login: boolean
  }
}

const mockAuthContext: MockAuthContext = {
  user: null,
  isLoading: false,
  isAdmin: false,
  needsSetup: false,
  login: vi.fn(),
  logout: vi.fn(),
  register: vi.fn(),
  guestLogin: vi.fn(),
  options: {
    allow_user_registration: true,
    allow_guest_login: true,
  },
}

vi.mock('./contexts/AuthContext', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="auth-provider">{children}</div>,
  useAuth: () => mockAuthContext,
}))

// Mock TokenContext
vi.mock('./contexts/TokenContext', () => ({
  TokenProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="token-provider">{children}</div>,
  useToken: () => ({
    balance: 1000,
    loading: false,
    error: null,
    refreshBalance: vi.fn(),
  }),
}))

// Mock CacheContext
vi.mock('./contexts/CacheContext', () => ({
  CacheProvider: ({ children }: { children: React.ReactNode }) => <div data-testid="cache-provider">{children}</div>,
  useCache: () => ({
    notesList: null,
    fetchNotesList: vi.fn(),
    addNoteToCache: vi.fn(),
    removeNoteFromCache: vi.fn(),
    updateNoteInCache: vi.fn(),
    fetchMarkdownContent: vi.fn(),
    clearMarkdownCache: vi.fn(),
    fetchAllPagesJson: vi.fn(),
    isLoadingNotes: false,
    isCacheReady: true,
  }),
}))

// Mock ModelDefaultsContext
vi.mock('./contexts/ModelDefaultsContext', () => ({
  ModelDefaultsProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="model-defaults-provider">{children}</div>
  ),
}))

// Mock ModelCatalogContext
vi.mock('./contexts/ModelCatalogContext', () => ({
  ModelCatalogProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="model-catalog-provider">{children}</div>
  ),
}))

// Mock EndpointConfigContext
vi.mock('./contexts/EndpointConfigContext', () => ({
  EndpointConfigProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="endpoint-config-provider">{children}</div>
  ),
  useEndpointConfig: () => ({
    endpointId: 'openai',
  }),
}))

// Mock AppBar
vi.mock('./components/AppBar', () => ({
  AppBar: () => (
    <nav aria-label="Workspace" data-testid="app-bar">
      AppBar
    </nav>
  ),
}))

vi.mock('./pages/Login', () => {
  return { Login: () => <div data-testid="login">Login</div> }
})

vi.mock('./pages/ApiConfig', () => {
  return { ApiConfig: () => <div data-testid="api-config">ApiConfig</div> }
})

const restore = vi.fn()

vi.mock('./pages/HtmlNotes', () => {
  function HtmlNotes() {
    const { notifySuccess } = useTaskNotifications()
    return (
      <div data-testid="html-notes">
        <button onClick={() => notifySuccess('Moved to Trash', 'Folder', true, { label: 'Undo', onClick: restore })}>
          Delete folder
        </button>
      </div>
    )
  }
  return { HtmlNotes }
})

vi.mock('./pages/PaperReader', () => {
  return { PaperReader: () => <div data-testid="paper-reader">PaperReader</div> }
})

vi.mock('./pages/Settings/SettingsPage', () => {
  return { SettingsPage: () => <div data-testid="settings-page">SettingsPage</div> }
})

vi.mock('./pages/Knowledge', () => {
  return { KnowledgePage: () => <div data-testid="knowledge-page">KnowledgePage</div> }
})

vi.mock('./pages/ResourceManagement', () => {
  return { ResourceManagement: () => <div data-testid="resource-management">ResourceManagement</div> }
})

vi.mock('./pages/LocalUsagePage', () => ({
  LocalUsagePage: () => <div data-testid="local-usage" />,
}))

vi.mock('./pages/Admin/AdminDashboard', () => {
  return { AdminDashboard: () => <div data-testid="admin-dashboard">AdminDashboard</div> }
})

describe('App', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockInitPostHog.mockReturnValue(null)
    mockUseLocation.mockReturnValue(undefined)
    window.history.pushState({}, '', '/')
    mockAuthContext.user = null
    mockAuthContext.isLoading = false
    mockAuthContext.isAdmin = false
    mockAuthContext.needsSetup = false
  })

  it('should render all providers in correct order', () => {
    render(<App />)
    expect(screen.getByTestId('auth-provider')).toBeInTheDocument()
    expect(screen.getByTestId('token-provider')).toBeInTheDocument()
    expect(screen.getByTestId('cache-provider')).toBeInTheDocument()
    expect(screen.getByTestId('endpoint-config-provider')).toBeInTheDocument()
    expect(screen.getByTestId('model-catalog-provider')).toBeInTheDocument()
    expect(screen.getByTestId('model-defaults-provider')).toBeInTheDocument()
    expect(screen.getByTestId('endpoint-config-provider')).toContainElement(
      screen.getByTestId('model-catalog-provider'),
    )
    expect(screen.getByTestId('model-catalog-provider')).toContainElement(
      screen.getByTestId('model-defaults-provider'),
    )
  })

  it('should render Sentry error boundary', () => {
    render(<App />)
    expect(screen.getByTestId('sentry-error-boundary')).toBeInTheDocument()
  })

  it('should wrap content with PostHogProvider when posthog client is provided', () => {
    const mockPostHogClient = {} as typeof posthogJs
    render(<App posthog={mockPostHogClient} />)
    expect(screen.getByTestId('posthog-provider')).toBeInTheDocument()
  })

  it('defers PostHog initialization until the shared note route is left', async () => {
    const mockPostHogClient = { capture: vi.fn(), init: vi.fn() } as unknown as typeof posthogJs
    mockInitPostHog.mockReturnValue(mockPostHogClient)
    mockUseLocation.mockReturnValue({ pathname: '/shared/x' })

    const { rerender } = render(<App posthog={null} />)
    expect(mockInitPostHog).not.toHaveBeenCalled()
    expect(screen.queryByTestId('posthog-provider')).not.toBeInTheDocument()

    mockUseLocation.mockReturnValue({ pathname: '/html-notes' })
    rerender(<App posthog={null} />)

    await waitFor(() => expect(mockInitPostHog).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('posthog-provider')).toBeInTheDocument()
  })

  it('opens notes at the root in local mode', async () => {
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }
    render(<App />)
    expect(await screen.findByTestId('html-notes')).toBeInTheDocument()
    expect(window.location.pathname).toBe('/html-notes')
  })

  it('leaves the terms route unregistered in local mode', () => {
    expect(CORE_ROUTES.map((route) => route.path)).not.toContain('/terms')
  })

  it('opens usage at /tokens in local mode', async () => {
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }
    window.history.pushState({}, '', '/tokens')
    render(<App />)
    expect(await screen.findByTestId('local-usage')).toBeInTheDocument()
  })

  it('keeps the app chrome visible while a lazy route loads', async () => {
    window.history.pushState({}, '', '/setting')
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }

    render(<App />)

    expect(screen.getByTestId('app-bar')).toBeInTheDocument()
    expect(await screen.findByTestId('settings-page')).toBeInTheDocument()
  })

  it('lets the reader undo a deletion from the live application shell', async () => {
    window.history.pushState({}, '', '/html-notes')
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }
    const user = userEvent.setup()
    render(<App />)
    await user.click(await screen.findByRole('button', { name: 'Delete folder' }))
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    expect(restore).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('should render the paper reader on /paper-reader for authenticated users', async () => {
    window.history.pushState({}, '', '/paper-reader')
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }

    render(<App />)

    expect(await screen.findByTestId('paper-reader')).toBeInTheDocument()
    expect(screen.getByTestId('app-bar')).toBeInTheDocument()
  })

  it('should render settings on /setting for authenticated users', async () => {
    window.history.pushState({}, '', '/setting')
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }

    render(<App />)

    expect(await screen.findByTestId('settings-page')).toBeInTheDocument()
    expect(screen.getByTestId('app-bar')).toBeInTheDocument()
  })

  it('sends /shares to the shares group in settings', async () => {
    window.history.pushState({}, '', '/shares')
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }

    render(<App />)

    expect(await screen.findByTestId('settings-page')).toBeInTheDocument()
    expect(window.location.pathname + window.location.search).toBe('/setting?section=shares')
  })

  it.each([
    '/shares',
    '/setting?section=shares',
    '/html-notes?note=a%26b&panel=chat#sec-2',
    '/admin?tab=users#top',
  ])('sends signed-out visitors of %s to log in and keeps the address', async (address) => {
    window.history.pushState({}, '', address)

    render(<App />)

    expect(await screen.findByTestId('login')).toBeInTheDocument()
    expect(window.location.pathname).toBe('/login')
    expect(new URLSearchParams(window.location.search).get('redirect')).toBe(address)
  })

  it('holds /admin while the display name is being set up', async () => {
    window.history.pushState({}, '', '/admin')
    mockAuthContext.needsSetup = true

    render(<App />)
    // Lazy pages mount after a tick, so give a wrong redirect time to show up
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))

    expect(window.location.pathname).toBe('/admin')
    expect(screen.queryByTestId('login')).not.toBeInTheDocument()
    expect(screen.queryByTestId('admin-dashboard')).not.toBeInTheDocument()
  })

  it('should render the knowledge points page on /knowledge for authenticated users', async () => {
    window.history.pushState({}, '', '/knowledge')
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }

    render(<App />)

    expect(await screen.findByTestId('knowledge-page')).toBeInTheDocument()
    expect(screen.getByTestId('app-bar')).toBeInTheDocument()
  })

  it('keeps the app bar on /admin for admins', async () => {
    window.history.pushState({}, '', '/admin')
    mockAuthContext.user = { username: 'testuser', role: 'admin', email: null, displayName: 'Test User' }
    mockAuthContext.isAdmin = true

    render(<App />)

    expect(await screen.findByTestId('admin-dashboard')).toBeInTheDocument()
    expect(screen.getByTestId('app-bar')).toBeInTheDocument()
  })

  it('should send signed-out visitors of /knowledge to the login page', async () => {
    window.history.pushState({}, '', '/knowledge')
    mockAuthContext.user = null

    render(<App />)

    await waitFor(() => expect(window.location.pathname).toBe('/login'))
    expect(screen.queryByTestId('knowledge-page')).not.toBeInTheDocument()
  })

  it('keeps one app bar above main outside the notes workspace', async () => {
    window.history.pushState({}, '', '/html-notes')
    mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }
    render(<App />)
    const page = await screen.findByTestId('html-notes')
    const bar = screen.getByTestId('app-bar')
    const main = screen.getByRole('main')
    expect(screen.getAllByRole('navigation', { name: 'Workspace' })).toHaveLength(1)
    expect(page).not.toContainElement(bar)
    expect(main.parentElement).toBe(bar.parentElement)
    expect(bar.parentElement?.className).toContain('flex-col')
    expect(bar.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('places the app bar below main on mobile', async () => {
    const originalInnerWidth = window.innerWidth
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 })
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    try {
      window.history.pushState({}, '', '/setting')
      mockAuthContext.user = { username: 'testuser', role: 'user', email: null, displayName: 'Test User' }
      render(<App />)
      await screen.findByTestId('settings-page')
      const bar = screen.getByTestId('app-bar')
      const main = screen.getByRole('main')
      expect(main.parentElement).toBe(bar.parentElement)
      expect(bar.parentElement?.className).toContain('flex-col')
      expect(main.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: originalInnerWidth })
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: originalMatchMedia })
    }
  })
})
