import { BrowserRouter as Router, Navigate, Routes, Route, useLocation } from 'react-router-dom'
import { Suspense, useCallback, useEffect, useState, type ReactElement } from 'react'
import * as Sentry from '@sentry/react'
import type posthogJs from 'posthog-js'
import { PostHogProvider, usePostHog } from 'posthog-js/react'
import { AppBar } from './components/AppBar'
import { AppErrorFallback } from './components/AppErrorFallback'
import { cn } from './lib/utils'
import { loginUrl } from './lib/loginRedirect'
import { initPostHog, isShareTelemetryRoute } from './lib/posthog'
import { redactShareTokensInUrl } from './lib/telemetryPrivacy'
import { NotificationContainer, NotificationProvider } from './components/NotificationSystem'
import { EndpointConfigProvider } from './contexts/EndpointConfigContext'
import { ModelCatalogProvider } from './contexts/ModelCatalogContext'
import { ModelDefaultsProvider } from './contexts/ModelDefaultsContext'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { CacheProvider } from './contexts/CacheContext'
import { TokenProvider } from './contexts/TokenContext'
import { DisplayNameDialog } from './components/DisplayNameDialog'
import { DeletionBanner } from './components/DeletionBanner'
import { AgentProposalsBanner } from './components/AgentProposals/AgentProposalsBanner'
import { WorkspaceExitProvider } from './contexts/WorkspaceExitContext'
import { useIsMobile } from './hooks/useIsMobile'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PurposeSnapshot } from './platform/purposes'
import { CORE_PURPOSES } from './platform/purposes'
import { PurposeCatalogProvider } from './platform/PurposeCatalogProvider'
import { CommandCatalogProvider } from './platform/CommandCatalogProvider'
import { SettingsCatalogProvider } from './platform/SettingsCatalogProvider'
import { CORE_SETTINGS_ITEMS, CORE_SETTINGS_SECTIONS, type SettingsCatalogSnapshot } from './platform/settingsCatalog'
import { CORE_ROUTES, hosted } from './platform/routes'
import type { RouteCatalogSnapshot, RouteContribution, RouteRenderContext } from './platform/routeCatalog'
import { CORE_COMMANDS, type CommandCatalogSnapshot } from './platform/commands'

function SkipLecLoader({ className = 'min-h-screen' }: { className?: string }) {
  return (
    <div className={cn(className, 'bg-background flex items-center justify-center')}>
      <svg viewBox="0 0 28 28" className="size-9 animate-sl-bounce" fill="none" xmlns="http://www.w3.org/2000/svg">
        <rect width="28" height="28" rx="6" fill="currentColor" />
        <text
          x="14"
          y="19.5"
          style={{ fontFamily: 'var(--font-brand)' }}
          fontSize="15"
          fontWeight="500"
          fill="oklch(var(--background))"
          textAnchor="middle"
        >
          sl
        </text>
      </svg>
    </div>
  )
}

function PostHogRouteGate({
  client,
  onReady,
}: {
  client: typeof posthogJs | null
  onReady: (client: typeof posthogJs) => void
}) {
  const location = useLocation()
  useEffect(() => {
    if (client || isShareTelemetryRoute(location.pathname, location.search)) return
    const initialized = initPostHog()
    if (initialized) onReady(initialized)
  }, [client, location.pathname, location.search, onReady])
  return null
}

function PostHogPageview() {
  const location = useLocation()
  const posthog = usePostHog()
  useEffect(() => {
    posthog?.capture('$pageview', { $current_url: redactShareTokensInUrl(window.location.href) })
  }, [location.pathname, posthog])
  return null
}

function RedirectToLogin() {
  const { pathname, search, hash } = useLocation()
  return <Navigate to={loginUrl(pathname + search + hash)} replace />
}

function RequireAuth({ children }: { children: React.ReactElement }) {
  const { user, isLoading, needsSetup } = useAuth()
  if (isLoading) return <SkipLecLoader />
  // When needsSetup is true, show loader — DisplayNameDialog (rendered at App level) handles setup
  if (needsSetup) return <SkipLecLoader />
  // user is set for both Clerk users and pre-Clerk users with valid old cookie
  if (!user) return <RedirectToLogin />
  return children
}

function RequireAdmin({ children }: { children: React.ReactElement }) {
  const { user, isLoading, isAdmin, needsSetup } = useAuth()
  if (isLoading) return <SkipLecLoader />
  // The login page also returns here while needsSetup is true; waiting for DisplayNameDialog keeps the two from redirecting to each other
  if (needsSetup) return <SkipLecLoader />
  if (!user) return <RedirectToLogin />
  if (!isAdmin) return <Navigate to="/" replace />
  return children
}

function AppLayout({ children }: { children: React.ReactNode }) {
  const { user, logout } = useAuth()
  const location = useLocation()
  const mobile = useIsMobile()
  const routeOwnsScrolling = location.pathname === '/html-notes' || location.pathname === '/paper-reader'

  return (
    <WorkspaceExitProvider>
      <div className="flex h-screen w-full flex-col overflow-hidden bg-background text-foreground font-sans">
        {!mobile && <AppBar user={user} onLogout={logout} />}
        <DeletionBanner />
        <AgentProposalsBanner />
        <main className={`min-h-0 min-w-0 flex-1 ${routeOwnsScrolling ? 'overflow-hidden' : 'overflow-auto'}`}>
          <Suspense fallback={<SkipLecLoader className="h-full" />}>{children}</Suspense>
        </main>
        {mobile && <AppBar user={user} onLogout={logout} />}
        {hosted && <hosted.Prompt />}
      </div>
    </WorkspaceExitProvider>
  )
}

interface AppProps extends RouteRenderContext {
  posthog?: typeof posthogJs | null
  usePurposes?: SnapshotSelectorHook<PurposeSnapshot>
  useCommands?: SnapshotSelectorHook<CommandCatalogSnapshot>
  useRoutes?: SnapshotSelectorHook<RouteCatalogSnapshot>
  useSettingsSections?: SnapshotSelectorHook<SettingsCatalogSnapshot>
}

const FALLBACK_PURPOSES: PurposeSnapshot = { items: CORE_PURPOSES }
const FALLBACK_COMMANDS: CommandCatalogSnapshot = { items: CORE_COMMANDS }
const FALLBACK_ROUTES: RouteCatalogSnapshot = { items: CORE_ROUTES }
const FALLBACK_SETTINGS_SECTIONS: SettingsCatalogSnapshot = { sections: CORE_SETTINGS_SECTIONS, items: CORE_SETTINGS_ITEMS }
function useFallbackPurposes<S>(selector: (snapshot: PurposeSnapshot) => S): S {
  return selector(FALLBACK_PURPOSES)
}
function useFallbackCommands<S>(selector: (snapshot: CommandCatalogSnapshot) => S): S {
  return selector(FALLBACK_COMMANDS)
}
function useFallbackRoutes<S>(selector: (snapshot: RouteCatalogSnapshot) => S): S {
  return selector(FALLBACK_ROUTES)
}
function useFallbackSettingsSections<S>(selector: (snapshot: SettingsCatalogSnapshot) => S): S {
  return selector(FALLBACK_SETTINGS_SECTIONS)
}

function routeElement(route: RouteContribution, context: RouteRenderContext) {
  const page = route.render(context) as ReactElement
  // The document itself never scrolls (index.css), so pages without AppLayout get their own scroll area.
  // The key gives each route a fresh one, so every page starts at its own top.
  const content =
    route.layout === 'none' ? (
      <div key={route.id} className="h-full overflow-y-auto scroll-smooth motion-reduce:scroll-auto">
        {page}
      </div>
    ) : (
      <AppLayout>{page}</AppLayout>
    )
  if (route.guard === 'admin') return <RequireAdmin>{content}</RequireAdmin>
  if (route.guard === 'auth') return <RequireAuth>{content}</RequireAuth>
  return content
}

export function App({
  posthog,
  renderSlot,
  useWorkbenchPanels,
  usePaperPanels,
  usePurposes,
  useCommands,
  useRoutes,
  useSettingsSections,
}: AppProps) {
  const routeContext = { renderSlot, useWorkbenchPanels, usePaperPanels }
  const [posthogClient, setPosthogClient] = useState<typeof posthogJs | null>(posthog ?? null)
  const handlePostHogReady = useCallback((client: typeof posthogJs) => setPosthogClient(client), [])
  const purposes = (usePurposes ?? useFallbackPurposes)((snapshot) => snapshot)
  const commands = (useCommands ?? useFallbackCommands)((snapshot) => snapshot)
  const routes = (useRoutes ?? useFallbackRoutes)((snapshot) => snapshot)
  const settingsSections = (useSettingsSections ?? useFallbackSettingsSections)((snapshot) => snapshot)
  const content = (
    <NotificationProvider>
      <AuthProvider>
        <DisplayNameDialog />
        <TokenProvider>
          <CacheProvider>
            <EndpointConfigProvider>
              <ModelCatalogProvider>
                <ModelDefaultsProvider>
                  <PurposeCatalogProvider snapshot={purposes}>
                  <CommandCatalogProvider snapshot={commands}>
                  <SettingsCatalogProvider snapshot={settingsSections}>
                  <Router>
                    <PostHogRouteGate client={posthogClient} onReady={handlePostHogReady} />
                    <PostHogPageview />
                    <Sentry.ErrorBoundary fallback={<AppErrorFallback />}>
                      <Suspense fallback={<SkipLecLoader />}>
                        <Routes>
                          {routes.items.map((route) => (
                            <Route key={route.id} path={route.path} element={routeElement(route, routeContext)} />
                          ))}
                        </Routes>
                      </Suspense>
                    </Sentry.ErrorBoundary>
                  </Router>
                  </SettingsCatalogProvider>
                  </CommandCatalogProvider>
                  </PurposeCatalogProvider>
                </ModelDefaultsProvider>
              </ModelCatalogProvider>
            </EndpointConfigProvider>
          </CacheProvider>
        </TokenProvider>
      </AuthProvider>
      <NotificationContainer />
    </NotificationProvider>
  )

  if (posthogClient) {
    return <PostHogProvider client={posthogClient}>{content}</PostHogProvider>
  }

  return content
}
