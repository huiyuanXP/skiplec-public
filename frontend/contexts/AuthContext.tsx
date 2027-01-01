import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAuth as useClerkAuth, useSession as useClerkSession, useClerk } from '@clerk/clerk-react'
import { apiService, setAuthToken } from '../services/api'
import { ApiError } from '../services/api/client'
import { clearCache } from '../services/cacheService'
import { identifyUser, resetUser, trackUserRegistered } from '../lib/analytics'
import { captureError } from '../lib/errors'
import { setSentryUser, clearSentryUser } from '../lib/sentry'
import { useDatabaseWarmup } from '../hooks/useDatabaseWarmup'
import { setToolbarPreferencesUser } from '../hooks/useToolbarPreferences'
import { announceSignOut, setAccountSession } from '../lib/accountSession'

/**
 * Bump this when a deployment invalidates existing auth tokens
 * (e.g. DB schema changes that break JWT sub lookups).
 * On mismatch, localStorage token is cleared, forcing a fresh Clerk re-authentication.
 *
 * v3: Removed legacy login system — clear any stale old cookies.
 */
const AUTH_VERSION = 3
const AUTH_VERSION_KEY = 'auth_version'
const AUTH_COOKIE_NAME = 'swllm_access_token'
export const IS_LOCAL_AUTH_MODE = import.meta.env.VITE_AUTH_MODE === 'local'
const IS_DEVELOPER_MODE = import.meta.env.VITE_DEVELOPER_MODE === 'true'
const DEV_AUTH_TOKEN = import.meta.env.VITE_DEV_AUTH_TOKEN as string | undefined
const DEV_USERNAME = (import.meta.env.VITE_DEV_USERNAME as string | undefined) || (IS_LOCAL_AUTH_MODE ? 'local_user' : 'demo')

/** User information stored in auth context */
interface AuthUser {
  username: string
  role: 'user' | 'admin'
  email: string | null
  displayName: string | null
  deletionPurgeAfter: string | null
}

/** Auth context value interface */
interface AuthContextValue {
  /** Current authenticated user, or null if not logged in */
  user: AuthUser | null
  /** True while initial auth check is in progress */
  isLoading: boolean
  /** True if current user is an admin */
  isAdmin: boolean
  /** True when display name dialog should show (first Clerk login) */
  needsSetup: boolean
  /** Submit display name during first-login setup */
  submitDisplayName: (name: string) => Promise<void>
  /** Update display name later (username stays the same) */
  updateDisplayName: (name: string) => Promise<void>
  /** Log out and clear session; null for auto-login sessions that cannot log out */
  logout: (() => void) | null
  /** Keep the global deletion banner in sync after scheduling or cancelling deletion. */
  setDeletionPurgeAfter: (value: string | null) => void
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined)

/** Tells the state that lives outside this tree which account it belongs to. */
function useAccountOwner(username: string | null): void {
  useLayoutEffect(() => {
    setToolbarPreferencesUser(username)
    setAccountSession(username)
  }, [username])
}

/**
 * Hook to access auth context. Must be used within AuthProvider.
 * @throws Error if used outside of AuthProvider
 */
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) {
    throw new Error('useAuth must be used within AuthProvider')
  }
  return ctx
}

interface AuthProviderProps {
  children: React.ReactNode
}

/**
 * Provider component for authentication context.
 * Integrates Clerk for identity + backend sync for local JWT.
 */
export function AuthProvider({ children }: AuthProviderProps): JSX.Element {
  if (IS_DEVELOPER_MODE || IS_LOCAL_AUTH_MODE) {
    return <DeveloperAuthProvider>{children}</DeveloperAuthProvider>
  }

  return <ClerkAuthProvider>{children}</ClerkAuthProvider>
}

function DeveloperAuthProvider({ children }: AuthProviderProps): JSX.Element {
  const shouldCreateLocalUser = IS_LOCAL_AUTH_MODE || Boolean(DEV_AUTH_TOKEN)

  if (DEV_AUTH_TOKEN) {
    setAuthToken(DEV_AUTH_TOKEN)
    try {
      localStorage.setItem(AUTH_VERSION_KEY, String(AUTH_VERSION))
      localStorage.setItem('onboarding_completed', 'true')
      document.cookie = `${AUTH_COOKIE_NAME}=${encodeURIComponent(DEV_AUTH_TOKEN)}; Path=/; Max-Age=2592000; SameSite=Lax`
    } catch {
      // Storage/cookie access can fail in restricted browser contexts.
    }
  }

  const [user, setUser] = useState<AuthUser | null>(() => {
    if (!shouldCreateLocalUser) return null
    return {
      username: DEV_USERNAME,
      role: 'admin',
      email: null,
      displayName: IS_LOCAL_AUTH_MODE ? 'Local User' : 'Local Demo',
      deletionPurgeAfter: null,
    }
  })
  useAccountOwner(user?.username ?? null)

  useEffect(() => {
    setAuthToken(DEV_AUTH_TOKEN || null)
    if (!shouldCreateLocalUser) return

    try {
      localStorage.setItem(AUTH_VERSION_KEY, String(AUTH_VERSION))
      localStorage.setItem('onboarding_completed', 'true')
      if (DEV_AUTH_TOKEN) {
        document.cookie = `${AUTH_COOKIE_NAME}=${encodeURIComponent(DEV_AUTH_TOKEN)}; Path=/; Max-Age=2592000; SameSite=Lax`
      }
    } catch {
      // localStorage unavailable — the in-memory API token is still enough for this session.
    }

    identifyUser(DEV_USERNAME, { role: 'admin', mode: IS_LOCAL_AUTH_MODE ? 'local' : 'developer' })
    setSentryUser(DEV_USERNAME, null)

    return () => {
      setAuthToken(null)
      document.cookie = `${AUTH_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`
      resetUser()
      clearSentryUser()
    }
  }, [shouldCreateLocalUser])

  const submitDisplayName = useCallback(async (name: string): Promise<void> => {
    setUser((prev) => (prev ? { ...prev, displayName: name } : prev))
  }, [])

  // Local mode reads the account's display name and email so they survive reloads.
  useEffect(() => {
    if (!IS_LOCAL_AUTH_MODE) return
    let cancelled = false
    apiService
      .me()
      .then((me) => {
        if (cancelled) return
        setUser((prev) =>
          prev
            ? {
                ...prev,
                username: me.username || prev.username,
                displayName: me.display_name ?? prev.displayName,
                email: me.email ?? prev.email,
                deletionPurgeAfter: me.deletion_purge_after ?? null,
              }
            : prev,
        )
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const updateDisplayName = useCallback(async (name: string): Promise<void> => {
    if (IS_LOCAL_AUTH_MODE) await apiService.updateDisplayName(name)
    setUser((prev) => (prev ? { ...prev, displayName: name } : prev))
  }, [])

  const setDeletionPurgeAfter = useCallback((value: string | null): void => {
    setUser((prev) => (prev ? { ...prev, deletionPurgeAfter: value } : prev))
  }, [])

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading: false,
      isAdmin: user?.role === 'admin',
      needsSetup: false,
      submitDisplayName,
      updateDisplayName,
      logout: null,
      setDeletionPurgeAfter,
    }),
    [user, submitDisplayName, updateDisplayName, setDeletionPurgeAfter],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

function ClerkAuthProvider({ children }: AuthProviderProps): JSX.Element {
  const { isSignedIn, isLoaded: clerkLoaded } = useClerkAuth()
  const { session } = useClerkSession()
  const sessionId = session?.id
  const clerk = useClerk()

  // One-time auth migration: clear stale tokens when AUTH_VERSION changes.
  // Runs synchronously on first render, before any auth effects.
  const migrationDone = useRef(false)
  if (!migrationDone.current) {
    migrationDone.current = true
    try {
      const stored = localStorage.getItem(AUTH_VERSION_KEY)
      if (stored !== String(AUTH_VERSION)) {
        setAuthToken(null)
        localStorage.setItem(AUTH_VERSION_KEY, String(AUTH_VERSION))
        // Delete httpOnly cookie via backend (fire-and-forget)
        apiService.logout().catch(() => undefined)
      }
    } catch {
      // localStorage unavailable — skip migration check
    }
  }

  const [user, setUser] = useState<AuthUser | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [needsSetup, setNeedsSetup] = useState(false)
  useAccountOwner(user?.username ?? null)
  useDatabaseWarmup(Boolean(user))
  // Use ref for session to avoid effect re-runs when Clerk refreshes the session object
  const sessionRef = useRef(session)
  sessionRef.current = session

  // Ref to signal that logout is in progress — prevents sync effect from re-authenticating
  // during the window before clerk.signOut() completes
  const loggingOutRef = useRef(false)
  const syncAbortRef = useRef<AbortController | null>(null)

  // Sync with backend when Clerk sign-in is detected
  useEffect(() => {
    if (!clerkLoaded) return

    // Logout in progress — don't re-authenticate
    if (loggingOutRef.current) return

    if (!isSignedIn) {
      // Not signed in — clear state
      setUser(null)
      setAuthToken(null)
      setNeedsSetup(false)
      setIsLoading(false)
      return
    }

    // Clerk can report sign-in before useSession has hydrated. Wait for its ID;
    // syncing by ID also handles account switches without repeating token refreshes.
    setIsLoading(true)
    setUser(null)
    setAuthToken(null)
    setNeedsSetup(false)
    if (!sessionId) return

    const controller = new AbortController()
    const { signal } = controller
    syncAbortRef.current = controller
    const isInactive = () => signal.aborted || sessionRef.current?.id !== sessionId
    const getClerkToken = async (): Promise<string> => {
      const token = await sessionRef.current?.getToken()
      if (!token) throw new ApiError('Not signed in', 401, 'Unauthorized')
      return token
    }

    async function syncWithBackend(): Promise<void> {
      try {
        if (isInactive()) return

        const syncResult = await apiService.clerkSync(getClerkToken, signal)
        if (isInactive()) return

        if (syncResult.needs_setup) {
          // No JWT issued yet — user must complete setup first
          setNeedsSetup(true)
          setIsLoading(false)
          return
        }

        setAuthToken(syncResult.access_token)

        // Fetch full user info
        const me = await apiService.me()
        if (isInactive()) return

        const authUser: AuthUser = {
          username: me.username,
          role: me.role,
          email: me.email,
          displayName: me.display_name,
          deletionPurgeAfter: me.deletion_purge_after ?? null,
        }
        setUser(authUser)
        setNeedsSetup(false)
        identifyUser(me.username, { role: me.role })
        setSentryUser(me.username, me.email)
      } catch (err) {
        if (isInactive()) return
        setAuthToken(null)
        // 401 = stale Clerk token, 404 = backend deploying / endpoint not ready
        const isExpectedStatus = err instanceof ApiError && [401, 404, 502, 503, 504].includes(err.statusCode)
        if (!isExpectedStatus) {
          captureError(err, 'auth-clerk-sync')
        }
        setUser(null)
      } finally {
        if (!isInactive()) setIsLoading(false)
      }
    }

    syncWithBackend()
    return () => {
      controller.abort()
      if (syncAbortRef.current === controller) syncAbortRef.current = null
    }
  }, [clerkLoaded, isSignedIn, sessionId])

  const submitDisplayName = useCallback(async (name: string): Promise<void> => {
    const currentSession = sessionRef.current
    if (!currentSession) throw new Error('No active session')

    const getClerkToken = async (): Promise<string> => {
      const clerkToken = await currentSession.getToken()
      if (!clerkToken) throw new Error('Failed to get Clerk token')
      return clerkToken
    }

    const result = await apiService.clerkSetup(getClerkToken, name)
    setAuthToken(result.access_token)

    const me = await apiService.me()
    setUser({
      username: me.username,
      role: me.role,
      email: me.email,
      displayName: me.display_name,
      deletionPurgeAfter: me.deletion_purge_after ?? null,
    })
    setNeedsSetup(false)
    identifyUser(me.username, { role: me.role })
    setSentryUser(me.username, me.email)
    trackUserRegistered()
  }, [])

  const updateDisplayName = useCallback(async (name: string): Promise<void> => {
    await apiService.updateDisplayName(name)
    setUser((prev) => (prev ? { ...prev, displayName: name } : prev))
  }, [])

  const setDeletionPurgeAfter = useCallback((value: string | null): void => {
    setUser((prev) => (prev ? { ...prev, deletionPurgeAfter: value } : prev))
  }, [])

  const logout = useCallback((): void => {
    // Prevent sync effect from re-authenticating during the async signOut window
    loggingOutRef.current = true
    syncAbortRef.current?.abort()
    syncAbortRef.current = null

    // Clear local state immediately for instant UI feedback
    announceSignOut()
    resetUser()
    clearSentryUser()
    setAuthToken(null)
    setUser(null)
    setNeedsSetup(false)
    setIsLoading(false)

    // Async cleanup — once Clerk signOut completes, allow sync effect to run again
    // (it will see isSignedIn=false and clear state)
    apiService.logout().catch(() => undefined) // Best-effort: cookie deletion is non-critical
    clearCache().catch(() => undefined) // Best-effort: cache cleanup is non-critical
    clerk.signOut().finally(() => {
      loggingOutRef.current = false
    })
  }, [clerk])

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isLoading,
      isAdmin: user?.role === 'admin',
      needsSetup,
      submitDisplayName,
      updateDisplayName,
      logout,
      setDeletionPurgeAfter,
    }),
    [
      user,
      isLoading,
      needsSetup,
      submitDisplayName,
      updateDisplayName,
      logout,
      setDeletionPurgeAfter,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
