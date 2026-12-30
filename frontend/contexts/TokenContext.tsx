import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { getBalance } from '../services/tokenService'
import { IS_LOCAL_AUTH_MODE, useAuth } from './AuthContext'
import { captureError } from '../lib/errors'

/** Token context value interface */
interface TokenContextValue {
  /** Current token balance, or null if not loaded */
  balance: number | null
  /** True while balance is being fetched */
  loading: boolean
  /** Error message if fetch failed, or null */
  error: string | null
  /** Refresh the token balance from the API */
  refreshBalance: () => Promise<void>
}

const TokenContext = createContext<TokenContextValue | undefined>(undefined)

/**
 * Hook to access token context. Must be used within TokenProvider.
 * @throws Error if used outside of TokenProvider
 */
export function useToken(): TokenContextValue {
  const ctx = useContext(TokenContext)
  if (!ctx) {
    throw new Error('useToken must be used within TokenProvider')
  }
  return ctx
}

interface TokenProviderProps {
  children: React.ReactNode
}

/** The self-hosted edition never bills, so a null balance keeps every consumer from showing or checking it. */
const UNBILLED: TokenContextValue = {
  balance: null,
  loading: false,
  error: null,
  refreshBalance: () => Promise.resolve(),
}

/**
 * Provider component for token balance context.
 * The hosted edition fetches and refreshes the balance.
 */
export function TokenProvider({ children }: TokenProviderProps): JSX.Element {
  if (IS_LOCAL_AUTH_MODE) return <TokenContext.Provider value={UNBILLED}>{children}</TokenContext.Provider>
  return <BilledTokenProvider>{children}</BilledTokenProvider>
}

function BilledTokenProvider({ children }: TokenProviderProps): JSX.Element {
  const { user } = useAuth()
  const [balance, setBalance] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const fetchBalance = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const response = await getBalance()
      setBalance(response.balance)
    } catch (err) {
      setError(captureError(err, 'token-fetch-balance'))
    } finally {
      setLoading(false)
    }
  }, [])

  // Re-fetch balance whenever the authenticated user changes (login/logout)
  useEffect(() => {
    if (user) {
      fetchBalance()
    } else {
      setBalance(null)
    }
  }, [user, fetchBalance])

  const value = useMemo<TokenContextValue>(
    () => ({
      balance,
      loading,
      error,
      refreshBalance: fetchBalance,
    }),
    [balance, loading, error, fetchBalance],
  )

  return <TokenContext.Provider value={value}>{children}</TokenContext.Provider>
}
