import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { endpointSignature } from '../lib/endpointState'
import { captureError } from '../lib/errors'
import { apiService } from '../services/api'
import type { ModelDefaultEntry, ModelDefaultUpdateRequest, ModelPurpose } from '../services/api'
import { useAuth } from './AuthContext'
import { useEndpointConfig } from './EndpointConfigContext'

export interface ModelDefaultsContextType {
  defaults: Record<string, ModelDefaultEntry> | null
  loading: boolean
  error: string | null
  savingPurpose: ModelPurpose | null
  refreshDefaults: () => Promise<void>
  saveDefault: (purpose: ModelPurpose, endpointId: string, model: string) => Promise<boolean>
  saveProfileDefault: (purpose: ModelPurpose, profileId: string | null) => Promise<boolean>
}

const ModelDefaultsContext = createContext<ModelDefaultsContextType | undefined>(undefined)

/** Context value, or undefined outside ModelDefaultsProvider (standalone component tests). */
export function useOptionalModelDefaults(): ModelDefaultsContextType | undefined {
  return useContext(ModelDefaultsContext)
}

export function useModelDefaults(): ModelDefaultsContextType {
  const context = useContext(ModelDefaultsContext)
  if (!context) {
    throw new Error('useModelDefaults must be used within a ModelDefaultsProvider')
  }
  return context
}

/** Loads the user's saved default models and reloads them when endpoint availability changes. */
export function ModelDefaultsProvider({ children }: { children: ReactNode }): JSX.Element {
  const { user, isLoading: authIsLoading } = useAuth()
  // Reset pending writes and temporary selections along with the account's defaults.
  return (
    <AccountDefaults key={user?.username} signedIn={Boolean(user)} authIsLoading={authIsLoading}>
      {children}
    </AccountDefaults>
  )
}

function AccountDefaults({
  children,
  signedIn,
  authIsLoading,
}: {
  children: ReactNode
  signedIn: boolean
  authIsLoading: boolean
}): JSX.Element {
  const { endpoints, configStatus } = useEndpointConfig()
  const signature = useMemo(() => endpointSignature(endpoints), [endpoints])
  const [defaults, setDefaults] = useState<Record<string, ModelDefaultEntry> | null>(null)
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<{ source: 'load' | 'save'; message: string } | null>(null)
  const error = failure?.message ?? null
  const [savingPurpose, setSavingPurpose] = useState<ModelPurpose | null>(null)
  const requestRef = useRef(0)

  const refreshDefaults = useCallback(async (): Promise<void> => {
    const request = ++requestRef.current
    setDefaults(null)
    setFailure((previous) => previous?.source === 'load' ? previous : null)
    setLoading(true)
    try {
      const response = await apiService.getModelDefaults()
      if (request !== requestRef.current) return
      setDefaults(response.defaults)
      setFailure(null)
    } catch (loadError: unknown) {
      if (request !== requestRef.current) return
      setFailure({ source: 'load', message: captureError(loadError, 'model-defaults-load') })
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (authIsLoading) return
    if (!signedIn) {
      setLoading(false)
      return
    }
    if (configStatus === 'loading') return
    void refreshDefaults()
    return () => {
      requestRef.current += 1
    }
  }, [authIsLoading, signedIn, configStatus, refreshDefaults, signature])

  const saveModelDefault = useCallback(
    async (purpose: ModelPurpose, request: ModelDefaultUpdateRequest): Promise<boolean> => {
      setSavingPurpose(purpose)
      try {
        const response = await apiService.saveModelDefault(purpose, request)
        // The save response resolves every purpose and supersedes any pending read.
        requestRef.current += 1
        setLoading(false)
        setDefaults(response.defaults)
        setFailure(null)
        return true
      } catch (saveError: unknown) {
        setFailure({ source: 'save', message: captureError(saveError, 'model-defaults-save') })
        return false
      } finally {
        setSavingPurpose(null)
      }
    },
    [],
  )

  const saveDefault = useCallback(
    (purpose: ModelPurpose, endpointId: string, model: string): Promise<boolean> =>
      saveModelDefault(purpose, { endpoint_id: endpointId, model }),
    [saveModelDefault],
  )

  const saveProfileDefault = useCallback(
    (purpose: ModelPurpose, profileId: string | null): Promise<boolean> =>
      saveModelDefault(purpose, { profile_id: profileId }),
    [saveModelDefault],
  )

  const value = useMemo<ModelDefaultsContextType>(
    () => ({
      defaults,
      loading,
      error,
      savingPurpose,
      refreshDefaults,
      saveDefault,
      saveProfileDefault,
    }),
    [defaults, error, loading, refreshDefaults, saveDefault, saveProfileDefault, savingPurpose],
  )

  return <ModelDefaultsContext.Provider value={value}>{children}</ModelDefaultsContext.Provider>
}
