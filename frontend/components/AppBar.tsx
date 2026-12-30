import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  ChartColumn,
  Check,
  CircleUserRound,
  Coins,
  Copy,
  Languages,
  Loader2,
  Moon,
  RefreshCw,
  Sun,
  TriangleAlert,
} from 'lucide-react'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { useToken } from '../contexts/TokenContext'
import { useIsMobile } from '../hooks/useIsMobile'
import { useFloatingPanel } from '../hooks/useFloatingPanel'
import { LOW_TOKEN_BALANCE, isLowTokenBalance } from '../lib/tokenUsage'
import { cn } from '@/lib/utils'
import { controlIconButton, focusRing } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useCommandEntries } from '../platform/commandContext'
import { commandForPath, navigationCommands, type CommandEntry } from '../platform/commands'

interface AppBarProps {
  user: { username: string; role: 'user' | 'admin'; displayName: string | null } | null
  onLogout: (() => void) | null
}

/** Destination or preference in the desktop bar: icon beside a short label, current-page indicator along the bottom edge. */
const barItem = cn(
  'relative flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs font-medium transition-colors',
  'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
  'aria-[current=page]:bg-foreground/[0.08] aria-[current=page]:text-foreground',
  'before:absolute before:bottom-0 before:left-1/2 before:h-0.5 before:w-5 before:-translate-x-1/2 before:rounded-full before:bg-foreground before:opacity-0 aria-[current=page]:before:opacity-100',
  focusRing,
  // The scrolling navigation clips anything drawn outside its buttons.
  'focus-visible:ring-inset',
)

/** Destination in the mobile bottom bar: same icon and short label, current-page indicator at the top edge. */
const tabItem = cn(
  'relative flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-0.5 py-1.5 text-[10px] font-medium leading-tight transition-colors',
  'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
  'aria-[current=page]:bg-foreground/[0.08] aria-[current=page]:text-foreground',
  'before:absolute before:left-1/2 before:top-0 before:h-0.5 before:w-5 before:-translate-x-1/2 before:rounded-b before:bg-foreground before:opacity-0 aria-[current=page]:before:opacity-100',
  focusRing,
)

const menuItem =
  'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground/80 transition-colors hover:bg-foreground/[0.06] hover:text-foreground ' +
  focusRing

/** A bar label stays readable in the compact header; the full balance is in the hint. */
function compactBalance(balance: number): string {
  const amount = Math.floor(balance)
  if (amount >= 1_000_000) return `${Number((amount / 1_000_000).toFixed(1))}M`
  if (amount >= 10_000) return `${Math.round(amount / 1_000)}K`
  return amount.toLocaleString()
}

export function AppBar({ user, onLogout }: AppBarProps): JSX.Element {
  const mobile = useIsMobile()
  const accountButton = useRef<HTMLButtonElement>(null)
  const accountMenu = useRef<HTMLDivElement>(null)
  const accountAreaRef = useRef<HTMLDivElement>(null)
  const { t, i18n } = useTranslation()
  const { navigate, leave } = useWorkspaceNavigation()
  const location = useLocation()
  const commandEntries = useCommandEntries()
  // The desktop bar keeps 'end' destinations with the preferences on the right; the mobile bar is one row.
  const startCommands = navigationCommands(commandEntries, 'start')
  const endCommands = navigationCommands(commandEntries, 'end')
  const commands = mobile ? [...startCommands, ...endCommands] : startCommands
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false)
  const { balance: tokenBalance, refreshBalance, loading: balanceLoading } = useToken()
  const [isRefreshing, setIsRefreshing] = useState(false)
  const [copied, setCopied] = useState(false)
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light'
    const stored = localStorage.getItem('theme')
    if (stored === 'dark' || stored === 'light') return stored
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  })

  useEffect(() => {
    const root = document.documentElement
    if (theme === 'dark') {
      root.classList.add('dark')
    } else {
      root.classList.remove('dark')
    }
    localStorage.setItem('theme', theme)
  }, [theme])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [copied])

  useEffect(() => {
    setIsUserMenuOpen(false)
  }, [location.pathname])

  useEffect(() => {
    if (!isUserMenuOpen) return
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (accountAreaRef.current?.contains(target) || accountMenu.current?.contains(target)) return
      setIsUserMenuOpen(false)
    }
    document.addEventListener('focusin', handleFocusIn)
    return () => document.removeEventListener('focusin', handleFocusIn)
  }, [isUserMenuOpen])

  useFloatingPanel({ triggerRef: accountButton, panelRef: accountMenu, isOpen: isUserMenuOpen, openUpward: mobile })

  const currentTabId = commandForPath(commandEntries, location.pathname)?.id
  const currentLang = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase()
  const isEnglish = currentLang === 'en' || currentLang.startsWith('en-')
  const accountName = user?.displayName || user?.username
  const iconClass = mobile ? 'size-5 shrink-0' : 'size-4 shrink-0'
  const themeLabel = theme === 'dark' ? t('Dark') : t('Light')

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))
  }

  const handleLanguageChange = (lang: string) => {
    i18n.changeLanguage(lang)
  }

  const handleRefreshBalance = async () => {
    setIsRefreshing(true)
    await refreshBalance()
    setIsRefreshing(false)
  }

  const handleCopyUsername = () => {
    if (!user) return
    navigator.clipboard.writeText(user.username).catch(() => undefined)
    setCopied(true)
  }

  const openTokens = () => {
    navigate('/tokens', { state: { from: location.pathname } })
  }

  const openTokensFromMenu = () => {
    accountButton.current?.focus()
    setIsUserMenuOpen(false)
    openTokens()
  }

  const handleNavKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const current = (event.target as HTMLElement).closest('[data-app-tab]')?.getAttribute('data-app-tab')
    const position = commands.findIndex((command) => command.id === current)
    if (position < 0) return
    const target =
      event.key === 'ArrowLeft'
        ? Math.max(position - 1, 0)
        : event.key === 'ArrowRight'
          ? Math.min(position + 1, commands.length - 1)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? commands.length - 1
              : null
    if (target === null) return
    event.preventDefault()
    event.currentTarget.querySelector<HTMLElement>(`[data-app-tab="${commands[target].id}"]`)?.focus()
  }

  const renderDestination = ({ icon: Icon, id, path, labelKey, shortLabelKey }: CommandEntry): JSX.Element => {
    const fullName = t(labelKey)
    const visibleName = t(shortLabelKey ?? labelKey)
    return (
      <Tooltip key={id} hint={fullName !== visibleName ? fullName : undefined}>
        <button
          type="button"
          data-app-tab={id}
          onClick={() => navigate(path)}
          aria-current={currentTabId === id ? 'page' : undefined}
          className={mobile ? tabItem : barItem}
        >
          <Icon aria-hidden="true" className={iconClass} />
          <span className={mobile ? 'w-full truncate text-center' : 'truncate'}>{visibleName}</span>
        </button>
      </Tooltip>
    )
  }

  const renderNav = (): JSX.Element => (
    <nav
      aria-label={t('Workspace')}
      onKeyDown={handleNavKeyDown}
      // On mobile each destination and the account entry take an equal share of the bar.
      style={mobile ? { flexGrow: commands.length } : undefined}
      className={cn(
        mobile
          ? 'flex min-w-0 basis-0 items-stretch justify-around'
          : 'flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]',
      )}
    >
      {commands.map(renderDestination)}
    </nav>
  )

  const preferenceClass = (variant: 'bar' | 'menu'): string => (variant === 'menu' ? menuItem : barItem)
  const preferenceIconClass = 'size-4 shrink-0'
  const preferenceLabelClass = (variant: 'bar' | 'menu'): string => (variant === 'menu' ? 'min-w-0 truncate' : 'truncate')

  const renderThemeButton = (variant: 'bar' | 'menu'): ReactNode => (
    <Tooltip key="theme" hint={t('Toggle theme')}>
      <button
        type="button"
        onClick={toggleTheme}
        aria-pressed={theme === 'dark'}
        className={preferenceClass(variant)}
      >
        {theme === 'dark' ? (
          <Moon aria-hidden="true" className={preferenceIconClass} />
        ) : (
          <Sun aria-hidden="true" className={preferenceIconClass} />
        )}
        <span className={preferenceLabelClass(variant)}>{themeLabel}</span>
      </button>
    </Tooltip>
  )

  const renderLanguageButton = (variant: 'bar' | 'menu'): ReactNode => (
    <Tooltip key="language" hint={t('Language')}>
      <button
        type="button"
        onClick={() => handleLanguageChange(isEnglish ? 'zh' : 'en')}
        className={preferenceClass(variant)}
      >
        <Languages aria-hidden="true" className={preferenceIconClass} />
        <span className={preferenceLabelClass(variant)}>{isEnglish ? '\u4E2D\u6587' : 'EN'}</span>
      </button>
    </Tooltip>
  )

  const renderBalanceButton = (variant: 'bar' | 'menu'): ReactNode => {
    if (!user || tokenBalance === null) return null
    const lowBalance = isLowTokenBalance(tokenBalance)
    const label = lowBalance ? t('token_low_balance_header', { threshold: LOW_TOKEN_BALANCE }) : t('Purchase tokens')
    const menu = variant === 'menu'
    const fullBalance = Math.floor(tokenBalance).toLocaleString()
    const visibleAmount = menu ? fullBalance : compactBalance(tokenBalance)
    return (
      <Tooltip key="balance" hint={menu ? undefined : fullBalance}>
        <button
          type="button"
          data-app-balance
          onClick={menu ? openTokensFromMenu : openTokens}
          aria-label={`${visibleAmount} ${label}`}
          className={preferenceClass(variant)}
        >
          <Coins aria-hidden="true" className={cn(preferenceIconClass, lowBalance && 'text-destructive')} />
          <span
            className={cn(
              preferenceLabelClass(variant),
              'flex items-center gap-1',
              menu ? 'truncate' : 'justify-center',
              lowBalance && 'text-destructive',
            )}
          >
            <span className="truncate">{visibleAmount}</span>
            {lowBalance && <TriangleAlert aria-hidden="true" className="size-3 shrink-0" />}
          </span>
        </button>
      </Tooltip>
    )
  }

  const renderUsageItem = (): ReactNode => (
    <Tooltip>
      <button type="button" onClick={openTokensFromMenu} className={menuItem}>
        <ChartColumn aria-hidden="true" className={preferenceIconClass} />
        <span className={preferenceLabelClass('menu')}>{t('Usage')}</span>
      </button>
    </Tooltip>
  )

  const renderRefreshBalance = (): ReactNode => (
    <Tooltip key="refresh-balance">
      <button
        type="button"
        onClick={handleRefreshBalance}
        disabled={isRefreshing || balanceLoading}
        className={controlIconButton}
        aria-label={t('Refresh balance')}
      >
        {isRefreshing ? (
          <Loader2 aria-hidden="true" className="animate-spin" />
        ) : (
          <RefreshCw aria-hidden="true" />
        )}
      </button>
    </Tooltip>
  )

  const renderAccountTrigger = (): ReactNode => (
    <Tooltip>
      <button
        type="button"
        ref={accountButton}
        onClick={() => setIsUserMenuOpen((open) => !open)}
        aria-expanded={isUserMenuOpen}
        aria-label={accountName ? `${t('Account')} ${accountName}` : t('Account')}
        className={mobile ? tabItem : barItem}
      >
        <CircleUserRound aria-hidden="true" className={iconClass} />
        <span className={mobile ? 'w-full truncate text-center' : 'truncate'}>{t('Account')}</span>
      </button>
    </Tooltip>
  )

  const renderAccountMenu = (): ReactNode => {
    if (!user || !isUserMenuOpen) return null
    return (
      <>
        <div role="presentation" className="fixed inset-0 z-40" onClick={() => setIsUserMenuOpen(false)} />
        {typeof document !== 'undefined' &&
          createPortal(
            // #root is its own stacking context; mounting the menu on body with notifications lets 65 sit above their 60.
            <div
              ref={accountMenu}
              data-testid="account-menu"
              className="fixed z-[65] max-h-[80dvh] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-lg bg-popover text-popover-foreground shadow-lg ring-1 ring-border"
            >
          <div className="flex items-start justify-between gap-2 px-3 py-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="truncate text-sm font-medium">{accountName}</div>
              <Tooltip>
                <button
                  type="button"
                  className={cn(
                    'flex w-full items-center gap-1.5 rounded-md text-xs text-muted-foreground hover:text-foreground',
                    focusRing,
                  )}
                  aria-label={t('Copy username {{username}}', { username: user.username })}
                  onClick={handleCopyUsername}
                >
                  <span className="truncate">{user.username}</span>
                  {copied ? (
                    <Check className="size-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <Copy className="size-3 shrink-0" aria-hidden="true" />
                  )}
                </button>
              </Tooltip>
            </div>
            {!IS_LOCAL_AUTH_MODE && renderRefreshBalance()}
          </div>
          <div className="space-y-0.5 border-t border-border p-1">
            {mobile && renderThemeButton('menu')}
            {mobile && renderLanguageButton('menu')}
            {/* The mobile balance already opens the usage page. */}
            {mobile && tokenBalance !== null ? renderBalanceButton('menu') : renderUsageItem()}
          </div>
          {onLogout && (
            <div className="border-t border-border p-1">
              <button
                type="button"
                className={menuItem}
                onClick={() => {
                  setIsUserMenuOpen(false)
                  leave(onLogout)
                }}
              >
                {t('Logout')}
              </button>
            </div>
          )}
            </div>,
            document.body,
          )}
      </>
    )
  }

  const accountArea = user ? (
    <div
      ref={accountAreaRef}
      className={cn('relative', mobile ? 'flex flex-1' : undefined)}
      onKeyDown={(event) => {
        if (event.key === 'Tab' && isUserMenuOpen) {
          const buttons = accountMenu.current
            ? Array.from(accountMenu.current.querySelectorAll<HTMLButtonElement>('button:not([disabled])'))
            : []
          const first = buttons[0]
          const last = buttons[buttons.length - 1]
          const target = event.target as HTMLElement
          if (!event.shiftKey && target === accountButton.current && first) {
            event.preventDefault()
            first.focus()
            return
          }
          if (event.shiftKey && target === first && accountButton.current) {
            event.preventDefault()
            accountButton.current.focus()
            return
          }
          if (!event.shiftKey && target === last) {
            // Move focus to the trigger and close before Tab continues, so the browser skips the removed menu instead of wrapping into it.
            accountButton.current?.focus()
            setIsUserMenuOpen(false)
            return
          }
        }
        if (event.key !== 'Escape' || !isUserMenuOpen) return
        event.preventDefault()
        setIsUserMenuOpen(false)
        accountButton.current?.focus()
      }}
    >
      {renderAccountTrigger()}
      {renderAccountMenu()}
    </div>
  ) : null

  if (mobile) {
    return (
      <div
        data-testid="app-bar"
        className="flex shrink-0 items-stretch border-t border-border bg-card pb-[env(safe-area-inset-bottom,0px)]"
      >
        {renderNav()}
        {accountArea}
      </div>
    )
  }

  return (
    <header
      data-testid="app-bar"
      className="flex h-10 w-full shrink-0 items-center gap-2 border-b border-border bg-card px-2"
    >
      {renderNav()}
      <div data-onboarding="header-tokens" className="flex shrink-0 items-center gap-0.5">
        {endCommands.map(renderDestination)}
        {renderThemeButton('bar')}
        {renderLanguageButton('bar')}
        {renderBalanceButton('bar')}
        {accountArea}
      </div>
    </header>
  )
}
