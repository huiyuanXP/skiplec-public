import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppBar } from './AppBar'
import { NotificationContainer, NotificationProvider, useTaskNotifications } from './NotificationSystem'
import { WorkspaceExitProvider, useRegisterWorkspaceExit } from '../contexts/WorkspaceExitContext'

const mockNavigate = vi.fn()
let mockPathname = '/'
vi.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => ({ pathname: mockPathname }),
}))

const mockChangeLanguage = vi.fn()
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? key.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params[name] ?? '')) : key,
    i18n: {
      language: 'en',
      resolvedLanguage: 'en',
      changeLanguage: mockChangeLanguage,
    },
  }),
}))

const mockUseToken = vi.fn()
vi.mock('../contexts/TokenContext', () => ({
  useToken: () => mockUseToken(),
}))

let mockSelfHosted = false
vi.mock('../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return mockSelfHosted
  },
}))

let mockMobile = false
vi.mock('../hooks/useIsMobile', () => ({
  useIsMobile: () => mockMobile,
}))

describe('AppBar', () => {
  const mockUser = { username: 'testuser', role: 'admin' as const, displayName: 'Test User' as string | null }
  const mockOnLogout = vi.fn()
  const mockRefreshBalance = vi.fn()
  const defaultTokenContext = {
    balance: 1000,
    loading: false,
    error: null,
    refreshBalance: mockRefreshBalance,
  }
  const fullLabels = ['Courses', 'Knowledge', 'HTML Notes', 'Paper Reader', 'Setting']
  const shortLabels = ['Courses', 'Topics', 'Notes', 'Papers', 'Setting']
  const destinations = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-app-tab]'))

  const renderBar = (user: typeof mockUser | null = mockUser, onLogout: (() => void) | null = mockOnLogout) =>
    render(<AppBar user={user} onLogout={onLogout} />)

  beforeEach(() => {
    vi.clearAllMocks()
    mockPathname = '/'
    mockMobile = false
    mockSelfHosted = false
    mockUseToken.mockReturnValue(defaultTokenContext)
    window.localStorage.clear()
    document.documentElement.classList.remove('dark')
  })

  it.each(['/html-notes', '/paper-reader', '/resource-management', '/setting'])(
    'shows the same destinations, order, icons and short labels on %s',
    (pathname) => {
      mockPathname = pathname
      renderBar()
      const buttons = destinations()
      expect(buttons.map((button) => button.textContent)).toEqual(shortLabels)
      expect(buttons.map((button) => button.getAttribute('data-tooltip-hint'))).toEqual(
        fullLabels.map((label, index) => (label === shortLabels[index] ? null : label)),
      )
      shortLabels.forEach((label) => expect(screen.getByRole('button', { name: label })).toBeInTheDocument())
      expect(buttons.every((button) => button.hasAttribute('data-tooltip'))).toBe(true)
      expect(buttons.every((button) => button.querySelector('svg'))).toBe(true)
    },
  )

  it('renders a compact top header bar with navigation left and preferences right', () => {
    mockPathname = '/html-notes'
    renderBar()

    const bar = screen.getByTestId('app-bar')
    expect(bar.tagName).toBe('HEADER')
    expect(bar).toHaveClass('h-10', 'border-b')
    expect(bar.className).not.toContain('w-16')
    expect(bar.className).not.toContain('h-full')
    expect(bar.className).not.toContain('border-r')

    const nav = screen.getByRole('navigation', { name: 'Workspace' })
    expect(within(nav).getAllByRole('button').map((button) => button.textContent)).toEqual(shortLabels.slice(0, 4))

    const headerTokens = document.querySelector<HTMLElement>('[data-onboarding="header-tokens"]')
    expect(headerTokens).not.toBeNull()
    if (!headerTokens) throw new Error('Expected the right header container')
    expect(within(headerTokens).getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Setting',
      'Light',
      '\u4E2D\u6587',
      '1,000',
      'Account',
    ])
  })

  it('keeps the left navigation to start destinations and settings with the right preferences', async () => {
    mockPathname = '/setting'
    const user = userEvent.setup()
    renderBar()

    const nav = screen.getByRole('navigation', { name: 'Workspace' })
    expect(within(nav).getAllByRole('button').map((button) => button.textContent)).toEqual(shortLabels.slice(0, 4))
    const setting = screen.getByRole('button', { name: 'Setting' })
    expect(nav).not.toContainElement(setting)
    expect(setting.parentElement).toBe(document.querySelector('[data-onboarding="header-tokens"]'))
    expect(setting.parentElement).toBe(screen.getByRole('button', { name: 'Light' }).parentElement)
    expect(
      setting.compareDocumentPosition(screen.getByRole('button', { name: 'Light' })) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(setting).toHaveAttribute('aria-current', 'page')

    await user.click(setting)
    expect(mockNavigate).toHaveBeenCalledWith('/setting')
  })

  it('highlights the destination for nested and related routes', () => {
    mockPathname = '/courses/c1/lessons/t1'
    const { rerender } = renderBar()
    expect(screen.getByRole('button', { name: 'Courses' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: 'Notes' })).not.toHaveAttribute('aria-current')

    mockPathname = '/resource-management'
    rerender(<AppBar user={mockUser} onLogout={mockOnLogout} />)
    expect(screen.getByRole('button', { name: 'Courses' })).toHaveAttribute('aria-current', 'page')

    mockPathname = '/review'
    rerender(<AppBar user={mockUser} onLogout={mockOnLogout} />)
    expect(screen.getByRole('button', { name: 'Topics' })).toHaveAttribute('aria-current', 'page')

    mockPathname = '/'
    rerender(<AppBar user={mockUser} onLogout={mockOnLogout} />)
    expect(screen.getByRole('button', { name: 'Notes' })).toHaveAttribute('aria-current', 'page')
  })

  it('navigates when a destination is clicked', async () => {
    mockPathname = '/html-notes'
    const user = userEvent.setup()
    renderBar()
    await user.click(screen.getByRole('button', { name: 'Topics' }))
    expect(mockNavigate).toHaveBeenCalledWith('/knowledge')
  })

  it('navigates between Notes and Papers from the desktop bar', async () => {
    mockPathname = '/html-notes'
    const user = userEvent.setup()
    const { rerender } = renderBar()
    await user.click(screen.getByRole('button', { name: 'Papers' }))
    expect(mockNavigate).toHaveBeenLastCalledWith('/paper-reader')

    mockPathname = '/paper-reader'
    rerender(<AppBar user={mockUser} onLogout={mockOnLogout} />)
    await user.click(screen.getByRole('button', { name: 'Notes' }))
    expect(mockNavigate).toHaveBeenLastCalledWith('/html-notes')
  })

  it('sends navigation and logout through the registered workspace exit handler', async () => {
    mockPathname = '/html-notes'
    const user = userEvent.setup()
    let pending: (() => void) | null = null
    const guard = vi.fn((action: () => void) => {
      pending = action
    })
    function RegisterExit() {
      useRegisterWorkspaceExit(guard)
      return null
    }
    render(
      <WorkspaceExitProvider>
        <RegisterExit />
        <AppBar user={mockUser} onLogout={mockOnLogout} />
      </WorkspaceExitProvider>,
    )

    await user.click(screen.getByRole('button', { name: 'Courses' }))
    expect(guard).toHaveBeenCalledTimes(1)
    expect(mockNavigate).not.toHaveBeenCalled()
    pending?.()
    expect(mockNavigate).toHaveBeenCalledWith('/courses')

    mockNavigate.mockClear()
    guard.mockClear()
    await user.click(screen.getByRole('button', { name: 'Setting' }))
    expect(mockNavigate).not.toHaveBeenCalled()
    pending?.()
    expect(mockNavigate).toHaveBeenCalledWith('/setting')
    guard.mockClear()
    await user.click(screen.getByRole('button', { name: 'Courses' }))

    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    await user.click(screen.getByText('Logout'))
    expect(guard).toHaveBeenCalledTimes(2)
    expect(mockOnLogout).not.toHaveBeenCalled()
    pending?.()
    expect(mockOnLogout).toHaveBeenCalledTimes(1)
  })

  it('is reachable with Tab and horizontal arrow keys and marks focus visibly', async () => {
    mockPathname = '/'
    const user = userEvent.setup()
    renderBar()
    const buttons = within(screen.getByRole('navigation', { name: 'Workspace' })).getAllByRole('button')

    await user.tab()
    expect(buttons[0]).toHaveFocus()
    // The scrolling navigation clips an outer ring, so the focus ring sits inside the button.
    expect(buttons[0]).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-inset')
    await user.tab()
    expect(buttons[1]).toHaveFocus()

    buttons[0].focus()
    await user.keyboard('{ArrowRight}')
    expect(buttons[1]).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(buttons[2]).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(buttons[1]).toHaveFocus()
    await user.keyboard('{End}')
    expect(buttons[3]).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Setting' })).toHaveFocus()
    buttons[3].focus()
    await user.keyboard('{Home}')
    expect(buttons[0]).toHaveFocus()
  })

  it('keeps theme, language and balance in the right bar area', async () => {
    mockPathname = '/setting'
    const user = userEvent.setup()
    renderBar()

    expect(screen.getByText('Light')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Light' }))
    expect(document.documentElement).toHaveClass('dark')
    expect(window.localStorage.getItem('theme')).toBe('dark')
    expect(screen.getByText('Dark')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Dark' }))
    expect(document.documentElement).not.toHaveClass('dark')
    expect(window.localStorage.getItem('theme')).toBe('light')

    expect(screen.getByText('\u4E2D\u6587')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '\u4E2D\u6587' }))
    expect(mockChangeLanguage).toHaveBeenCalledWith('zh')

    const balance = screen.getByRole('button', { name: '1,000 Purchase tokens' })
    expect(balance).toHaveTextContent('1,000')
    await user.click(balance)
    expect(mockNavigate).toHaveBeenCalledWith('/tokens', { state: { from: '/setting' } })
  })

  it('keeps a large balance short in the bar and puts the full value in the tooltip', () => {
    mockPathname = '/setting'
    mockUseToken.mockReturnValue({ ...defaultTokenContext, balance: 1_250_000 })
    renderBar()

    const balance = screen.getByRole('button', { name: '1.3M Purchase tokens' })
    expect(balance).toHaveTextContent('1.3M')
    expect(balance).toHaveAttribute('data-tooltip-hint', '1,250,000')
  })

  it('warns at a low balance and hides account controls for signed-out users', () => {
    mockPathname = '/tokens'
    mockUseToken.mockReturnValue({ ...defaultTokenContext, balance: 40 })
    const { rerender } = renderBar()
    expect(screen.getByRole('button', { name: '40 token_low_balance_header' })).toHaveTextContent('40')
    expect(screen.queryByRole('button', { name: /Purchase tokens/ })).not.toBeInTheDocument()

    mockUseToken.mockReturnValue({ ...defaultTokenContext, balance: null })
    rerender(<AppBar user={null} onLogout={mockOnLogout} />)
    expect(screen.queryByRole('button', { name: /token_low_balance_header/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Purchase tokens/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Account / })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Notes' })).toBeInTheDocument()
  })

  it.each([
    { layout: 'desktop', mobile: false },
    { layout: 'mobile', mobile: true },
  ])('hides logout in the $layout account menu when logout is unavailable', async ({ mobile }) => {
    mockMobile = mobile
    const user = userEvent.setup()
    renderBar(mockUser, null)

    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    const menu = screen.getByTestId('account-menu')
    expect(within(menu).getByText('Test User')).toBeInTheDocument()
    expect(within(menu).getByText('testuser')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh balance' })).toBeInTheDocument()
    expect(menu.querySelectorAll('.border-t')).toHaveLength(1)
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()
    if (mobile) {
      expect(screen.getByRole('button', { name: 'Light' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '\u4E2D\u6587' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '1,000 Purchase tokens' })).toBeInTheDocument()
    }
  })

  it.each([
    { layout: 'desktop', mobile: false },
    { layout: 'mobile', mobile: true },
  ])('shows logout in the $layout account menu when logout is available', async ({ mobile }) => {
    mockMobile = mobile
    const user = userEvent.setup()
    renderBar(mockUser, mockOnLogout)

    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    expect(within(screen.getByTestId('account-menu')).getByText('Logout')).toBeInTheDocument()
  })

  it.each([
    { layout: 'desktop', mobile: false },
    { layout: 'mobile', mobile: true },
  ])('keeps the $layout account menu above notifications', async ({ mobile }) => {
    mockMobile = mobile
    const user = userEvent.setup()
    function ErrorNotifier() {
      const { notifyError } = useTaskNotifications()
      return (
        <button type="button" onClick={() => notifyError('Upload failed', 'Try again')}>
          Notify error
        </button>
      )
    }
    render(
      <NotificationProvider>
        <ErrorNotifier />
        <AppBar user={mockUser} onLogout={mockOnLogout} />
        <NotificationContainer />
      </NotificationProvider>,
    )

    const zIndex = (element: Element) => {
      const match = element.className.match(/(?:^|\s)z-(?:\[(\d+)\]|(\d+))(?:\s|$)/)
      if (!match) throw new Error(`Missing z-index utility on ${element.className}`)
      return Number(match[1] ?? match[2])
    }

    await user.click(screen.getByRole('button', { name: 'Notify error' }))
    await user.click(screen.getByRole('button', { name: 'Account Test User' }))

    const menu = screen.getByTestId('account-menu')
    const notification = document.querySelector('[aria-live="polite"]')
    if (!notification) throw new Error('Expected the notification container')
    expect(menu.parentElement).toBe(document.body)
    expect(notification.parentElement).toBe(document.body)
    expect(zIndex(menu)).toBeGreaterThan(zIndex(notification))

    await user.keyboard('{Escape}')
    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()
    expect(screen.getByText('Upload failed')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText('Upload failed')).not.toBeInTheDocument()
  })

  it('opens the account menu with refresh and logout, and closes it with Escape', async () => {
    mockPathname = '/knowledge'
    const user = userEvent.setup()
    renderBar()

    const account = screen.getByRole('button', { name: 'Account Test User' })
    await user.click(account)
    expect(screen.getByText('testuser')).toBeInTheDocument()
    expect(screen.getByText('Logout')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Refresh balance' }))
    await waitFor(() => expect(mockRefreshBalance).toHaveBeenCalledTimes(1))

    await user.keyboard('{Escape}')
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()
    expect(account).toHaveFocus()
  })

  it('marks the account menu Escape as handled so enclosing drawers stay open', async () => {
    const user = userEvent.setup()
    renderBar()
    const keydown = vi.fn()
    document.addEventListener('keydown', keydown)
    try {
      await user.click(screen.getByRole('button', { name: 'Account Test User' }))
      await user.keyboard('{Escape}')
    } finally {
      document.removeEventListener('keydown', keydown)
    }
    expect(keydown).toHaveBeenCalledTimes(1)
    expect(keydown.mock.calls[0][0].defaultPrevented).toBe(true)
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()
  })

  it.each([
    { layout: 'desktop', mobile: false },
    { layout: 'mobile', mobile: true },
  ])('moves Tab focus from the account button through the $layout menu and back out', async ({ mobile }) => {
    mockMobile = mobile
    const user = userEvent.setup()
    renderBar()
    const account = screen.getByRole('button', { name: 'Account Test User' })
    await user.click(account)

    await user.tab()
    const menu = screen.getByTestId('account-menu')
    const buttons = within(menu).getAllByRole('button')
    expect(buttons[0]).toHaveFocus()

    await user.keyboard('{Shift>}{Tab}{/Shift}')
    expect(account).toHaveFocus()

    await user.tab()
    expect(buttons[0]).toHaveFocus()

    const last = buttons[buttons.length - 1]
    last.focus()
    await user.tab()
    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()
    expect(last).not.toHaveFocus()
  })

  it('scrolls the desktop navigation in its own region and renders the account menu outside it', async () => {
    const user = userEvent.setup()
    renderBar()
    const nav = screen.getByRole('navigation', { name: 'Workspace' })
    expect(nav).toHaveClass('min-w-0', 'flex-1', 'overflow-x-auto', '[scrollbar-width:none]')

    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    const menu = screen.getByTestId('account-menu')
    expect(nav).not.toContainElement(menu)
    expect(menu.parentElement).toBe(document.body)
    expect(menu).toHaveClass('fixed')
  })

  it('keeps the account menu open when focus leaves for a non-focusable part of it', async () => {
    const user = userEvent.setup()
    render(
      <>
        <AppBar user={mockUser} onLogout={mockOnLogout} />
        <button type="button">Outside</button>
      </>,
    )
    const account = screen.getByRole('button', { name: 'Account Test User' })
    await user.click(account)
    expect(screen.getByTestId('account-menu')).toBeInTheDocument()

    await user.click(screen.getByText('Test User'))
    expect(screen.getByText('Logout')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Outside' }))
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()
  })

  it('closes the account menu on an outside click and logs out from it', async () => {
    const user = userEvent.setup()
    renderBar()

    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    const overlay = document.querySelector('.fixed.inset-0.z-40')
    expect(overlay).not.toBeNull()
    if (!overlay) throw new Error('Expected the account menu backdrop')
    fireEvent.click(overlay)
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    await user.click(screen.getByText('Logout'))
    expect(mockOnLogout).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()
  })

  it('keeps a disabled refresh while the balance reloads', async () => {
    const user = userEvent.setup()
    mockRefreshBalance.mockImplementation(() => new Promise(() => undefined))
    renderBar()
    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    const refresh = screen.getByRole('button', { name: 'Refresh balance' })
    await user.click(refresh)
    expect(refresh).toBeDisabled()
  })

  const unbilled = { balance: null, loading: false, error: null, refreshBalance: mockRefreshBalance }
  const openAccount = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    return screen.getByTestId('account-menu')
  }

  it.each([
    { layout: 'desktop', mobile: false },
    { layout: 'mobile', mobile: true },
  ])('offers usage without any balance in the self-hosted $layout bar', async ({ mobile }) => {
    mockSelfHosted = true
    mockMobile = mobile
    mockPathname = '/knowledge'
    mockUseToken.mockReturnValue(unbilled)
    const user = userEvent.setup()
    renderBar()
    const menu = await openAccount(user)

    expect(document.querySelector('[data-app-balance]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Refresh balance' })).not.toBeInTheDocument()
    await user.click(within(menu).getByRole('button', { name: 'Usage' }))
    expect(mockNavigate).toHaveBeenCalledWith('/tokens', { state: { from: '/knowledge' } })
    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Account Test User' })).toHaveFocus()
  })

  it('keeps the hosted desktop balance in the bar and also lists usage in the account menu', async () => {
    mockPathname = '/setting'
    const user = userEvent.setup()
    renderBar()
    const menu = await openAccount(user)

    expect(screen.getByRole('button', { name: '1,000 Purchase tokens' })).toBeInTheDocument()
    expect(menu.querySelector('[data-app-balance]')).toBeNull()
    expect(within(menu).getByRole('button', { name: 'Refresh balance' })).toBeInTheDocument()
    await user.click(within(menu).getByRole('button', { name: 'Usage' }))
    expect(mockNavigate).toHaveBeenCalledWith('/tokens', { state: { from: '/setting' } })
  })

  it('lists a single usage page entry in the hosted mobile menu', async () => {
    mockMobile = true
    const user = userEvent.setup()
    const { rerender } = renderBar()
    const menu = await openAccount(user)

    expect(within(menu).getByRole('button', { name: '1,000 Purchase tokens' })).toBeInTheDocument()
    expect(within(menu).queryByRole('button', { name: 'Usage' })).not.toBeInTheDocument()

    mockUseToken.mockReturnValue({ ...defaultTokenContext, balance: null })
    rerender(<AppBar user={mockUser} onLogout={mockOnLogout} />)
    expect(within(menu).getByRole('button', { name: 'Usage' })).toBeInTheDocument()
    expect(menu.querySelector('[data-app-balance]')).toBeNull()
    expect(within(menu).getByRole('button', { name: 'Refresh balance' })).toBeInTheDocument()
  })

  it('warns about a low balance in the hosted mobile menu', async () => {
    mockMobile = true
    mockUseToken.mockReturnValue({ ...defaultTokenContext, balance: 40 })
    const user = userEvent.setup()
    renderBar()
    const menu = await openAccount(user)

    const balance = within(menu).getByRole('button', { name: '40 token_low_balance_header' })
    expect(balance.querySelectorAll('svg')).toHaveLength(2)
  })

  it.each([
    { layout: 'desktop', mobile: false },
    { layout: 'mobile', mobile: true },
  ])('reaches usage with Tab in the $layout menu and returns focus on Escape', async ({ mobile }) => {
    mockSelfHosted = true
    mockMobile = mobile
    mockUseToken.mockReturnValue(unbilled)
    const user = userEvent.setup()
    renderBar()
    const menu = await openAccount(user)
    const usage = within(menu).getByRole('button', { name: 'Usage' })
    const buttons = within(menu).getAllByRole('button')

    for (let step = 0; step <= buttons.indexOf(usage); step += 1) await user.tab()
    expect(usage).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByTestId('account-menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Account Test User' })).toHaveFocus()
  })

  it('names the username copy button and copies the username', async () => {
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    renderBar()
    await openAccount(user)

    const copy = screen.getByRole('button', { name: 'Copy username testuser' })
    expect(copy).toHaveClass('focus-visible:ring-2')
    await user.click(copy)
    expect(writeText).toHaveBeenCalledWith('testuser')
  })

  it('renders the same destinations in a bottom bar on mobile and moves preferences into the menu', async () => {
    mockMobile = true
    mockPathname = '/html-notes'
    const user = userEvent.setup()
    renderBar()

    expect(screen.getByTestId('app-bar').className).toContain('border-t')
    const nav = screen.getByRole('navigation', { name: 'Workspace' })
    expect(nav).not.toHaveAttribute('aria-orientation')
    const buttons = within(nav).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual(shortLabels)
    shortLabels.forEach((label) => expect(screen.getByRole('button', { name: label })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Notes' })).toHaveAttribute('aria-current', 'page')
    await user.click(screen.getByRole('button', { name: 'Setting' }))
    expect(mockNavigate).toHaveBeenCalledWith('/setting')

    expect(screen.queryByRole('button', { name: 'Light' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '\u4E2D\u6587' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    const menu = screen.getByTestId('account-menu')
    expect(menu.parentElement).toBe(document.body)
    expect(menu).toHaveClass('fixed')
    expect(screen.getByRole('button', { name: 'Light' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '\u4E2D\u6587' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '1,000 Purchase tokens' })).toHaveTextContent('1,000')
    expect(screen.getByText('Logout')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '1,000 Purchase tokens' }))
    expect(mockNavigate).toHaveBeenCalledWith('/tokens', { state: { from: '/html-notes' } })
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Account Test User' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByText('Logout')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Account Test User' })).toHaveFocus()
  })

  it('moves through the mobile bottom bar with the horizontal arrow keys', async () => {
    mockMobile = true
    const user = userEvent.setup()
    renderBar()
    const buttons = within(screen.getByRole('navigation', { name: 'Workspace' })).getAllByRole('button')
    buttons[0].focus()
    await user.keyboard('{ArrowRight}')
    expect(buttons[1]).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(buttons[0]).toHaveFocus()
    await user.keyboard('{End}')
    expect(buttons[4]).toHaveFocus()
    expect(buttons[4]).toHaveTextContent('Setting')
  })
})
