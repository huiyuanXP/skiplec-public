import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { captureError } from '../lib/errors'
import { onModelConfigChange } from '../lib/modelConfigSync'
import { apiService } from '../services/api'
import type { ModelCatalogSource } from '../services/api'
import { useAuth } from './AuthContext'

export type ModelCatalogStatus = 'loading' | 'ready' | 'failed'

export interface ModelCatalogContextType {
  sources: ModelCatalogSource[]
  status: ModelCatalogStatus
  error: string | null
  refresh: () => Promise<void>
}

const ModelCatalogContext = createContext<ModelCatalogContextType | undefined>(undefined)

/** Context value, or undefined outside ModelCatalogProvider (standalone component tests). */
export function useOptionalModelCatalog(): ModelCatalogContextType | undefined {
  return useContext(ModelCatalogContext)
}

export function useModelCatalog(): ModelCatalogContextType {
  const context = useContext(ModelCatalogContext)
  if (!context) {
    throw new Error('useModelCatalog must be used within a ModelCatalogProvider')
  }
  return context
}

const FOCUS_REFRESH_INTERVAL_MS = 10_000

/** Loads the server's model catalog for the signed-in account and keeps it current across settings changes. */
export function ModelCatalogProvider({ children }: { children: ReactNode }): JSX.Element {
  const { user, isLoading: authIsLoading } = useAuth()
  return (
    <AccountCatalog key={user?.username} signedIn={Boolean(user)} authIsLoading={authIsLoading}>
      {children}
    </AccountCatalog>
  )
}

function AccountCatalog({
  children,
  signedIn,
  authIsLoading,
}: {
  children: ReactNode
  signedIn: boolean
  authIsLoading: boolean
}): JSX.Element {
  const [sources, setSources] = useState<ModelCatalogSource[]>([])
  const [status, setStatus] = useState<ModelCatalogStatus>('loading')
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef(0)
  const lastReadRef = useRef(0)

  const refresh = useCallback(async (): Promise<void> => {
    const request = ++requestRef.current
    lastReadRef.current = Date.now()
    try {
      const response = await apiService.getModelCatalog()
      if (request !== requestRef.current) return
      setSources(response.sources)
      setStatus('ready')
      setError(null)
    } catch (loadError: unknown) {
      if (request !== requestRef.current) return
      setError(captureError(loadError, 'model-catalog-load'))
      // An existing catalog stays on screen while a failed refresh only reports the error.
      setStatus((current) => (current === 'ready' ? 'ready' : 'failed'))
    }
  }, [])

  useEffect(() => {
    if (authIsLoading) return
    if (!signedIn) {
      requestRef.current += 1
      setSources([])
      setStatus('ready')
      setError(null)
      return
    }
    void refresh()
    return () => {
      requestRef.current += 1
    }
  }, [authIsLoading, signedIn, refresh])

  useEffect(() => {
    if (authIsLoading || !signedIn) return
    return onModelConfigChange(() => {
      void refresh()
    })
  }, [authIsLoading, signedIn, refresh])

  useEffect(() => {
    if (authIsLoading || !signedIn) return
    const onFocus = () => {
      if (Date.now() - lastReadRef.current > FOCUS_REFRESH_INTERVAL_MS) void refresh()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [authIsLoading, signedIn, refresh])

  const value = useMemo<ModelCatalogContextType>(
    () => ({ sources, status, error, refresh }),
    [error, refresh, sources, status],
  )

  return <ModelCatalogContext.Provider value={value}>{children}</ModelCatalogContext.Provider>
}
