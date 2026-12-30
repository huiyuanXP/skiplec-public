import { useTranslation } from 'react-i18next'
import { explainFailure } from '../lib/providerErrors'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, ReactNode } from 'react'
import {
  apiService,
  Model,
  EndpointConfig,
  EndpointConfigUpsertRequest,
  EndpointConnectionResponse,
} from '../services/api'
import { captureError } from '../lib/errors'
import { isEndpointEnabled, type EndpointTestStatus } from '../lib/endpointState'
import { useAuth } from './AuthContext'

export type EndpointId = string

/** Whether the configuration stored on the server has been read; `endpoints` is server data only when `ready`. */
export type EndpointConfigStatus = 'loading' | 'ready' | 'failed'

interface EndpointConfigCompat {
  apiKey: string
  baseUrl: string
  selectedModels: string[]
}

interface EndpointConfigContextType {
  endpointId: EndpointId
  setEndpoint: (endpointId: EndpointId) => Promise<void>
  config: EndpointConfigCompat
  endpoints: EndpointConfig[]
  configStatus: EndpointConfigStatus
  activeEndpoint: EndpointConfig | null
  availableModels: Model[]
  /** Selected models of every endpoint with an API key (active endpoint first), each tagged with its endpoint. */
  chatModels: Model[]
  modelsError: string | null
  isLoading: boolean
  loadEndpointModels: (endpointId: string) => Promise<Model[]>
  refreshEndpoints: () => Promise<void>
  saveEndpoint: (request: EndpointConfigUpsertRequest) => Promise<EndpointConfig>
  deleteEndpoint: (endpointId: string, successor?: string) => Promise<void>
  /** Check an endpoint; with a model id, also send that model a one-token probe. The result is kept for the session. */
  testEndpoint: (endpointId: string, model?: string) => Promise<EndpointConnectionResponse>
  endpointStatus: Record<string, EndpointTestStatus>
  setEndpointEnabled: (endpointId: string, enabled: boolean, successor?: string) => Promise<EndpointConfig>
  /** Persist the endpoint list order (optimistic; the list reloads when the request fails). */
  reorderEndpoints: (endpointIds: string[]) => Promise<void>
}

const EndpointConfigContext = createContext<EndpointConfigContextType | undefined>(undefined)

/** Context value, or undefined outside EndpointConfigProvider (components rendered standalone, e.g. in tests). */
export function useOptionalEndpointConfig(): EndpointConfigContextType | undefined {
  return useContext(EndpointConfigContext)
}

export function useEndpointConfig(): EndpointConfigContextType {
  const context = useContext(EndpointConfigContext)
  if (!context) {
    throw new Error('useEndpointConfig must be used within an EndpointConfigProvider')
  }
  return context
}

interface EndpointConfigProviderProps {
  children: ReactNode
}

/** A discovered model list, tagged with the endpoint it came from so it never stands in for another one. */
interface EndpointCatalog {
  endpointId: string
  models: Model[]
}

const NO_CATALOG: EndpointCatalog = { endpointId: '', models: [] }

function modelListFromEndpoint(endpoint: EndpointConfig | null, endpointModels: Model[]): Model[] {
  if (endpointModels.length > 0) return endpointModels
  if (!endpoint) return []
  const ids = endpoint.model_ids.length > 0 ? endpoint.model_ids : endpoint.default_model ? [endpoint.default_model] : []
  return ids.map((id) => ({ id, name: id }))
}

/**
 * Models offered in Chat and generation pickers: every enabled endpoint whose API key is configured contributes its
 * selected model ids, so several endpoints are usable at once. The active endpoint comes first and wins
 * duplicate ids; each entry carries the endpoint that serves it.
 */
export function buildChatModels(
  endpoints: EndpointConfig[],
  activeEndpoint: EndpointConfig | null,
  activeModels: Model[],
): Model[] {
  const ordered = activeEndpoint
    ? [activeEndpoint, ...endpoints.filter((item) => item.endpoint_id !== activeEndpoint.endpoint_id)]
    : endpoints
  const seen = new Set<string>()
  const models: Model[] = []
  for (const item of ordered) {
    if (!isEndpointEnabled(item)) continue
    const isActive = item.endpoint_id === activeEndpoint?.endpoint_id
    if (!isActive && !item.api_key_configured) continue
    for (const id of item.model_ids) {
      if (seen.has(id)) continue
      seen.add(id)
      const name = isActive ? (activeModels.find((model) => model.id === id)?.name ?? id) : id
      models.push({ id, name, endpoint_id: item.endpoint_id })
    }
  }
  return models
}

export function EndpointConfigProvider({ children }: EndpointConfigProviderProps): JSX.Element {
  const { t } = useTranslation()
  const { user, isLoading: authIsLoading } = useAuth()
  const [endpoints, setEndpoints] = useState<EndpointConfig[]>([])
  const [catalog, setCatalog] = useState<EndpointCatalog>(NO_CATALOG)
  // Ticket of the latest active-endpoint catalog request; a slower, older answer is dropped.
  const catalogRequestRef = useRef(0)
  const [modelsError, setModelsError] = useState<string | { cause: unknown } | null>(null)
  const [endpointId, setEndpointId] = useState<EndpointId>('')
  const [isLoading, setIsLoading] = useState(true)
  const [configStatus, setConfigStatus] = useState<EndpointConfigStatus>('loading')
  const [endpointStatus, setEndpointStatus] = useState<Record<string, EndpointTestStatus>>({})

  const activeEndpoint = useMemo(
    () => endpoints.find((item) => item.endpoint_id === endpointId) ?? endpoints.find((item) => item.is_active) ?? null,
    [endpointId, endpoints],
  )

  const loadEndpointModels = useCallback(async (endpointId: string): Promise<Model[]> => {
    const response = await apiService.getEndpointModels(endpointId)
    return response.models
  }, [])

  const resolveModels = useCallback(async (targetEndpoint: EndpointConfig): Promise<{ models: Model[]; error: string | null }> => {
    try {
      return { models: await loadEndpointModels(targetEndpoint.endpoint_id), error: null }
    } catch (error: unknown) {
      captureError(error, 'endpoint-models-load')
      const fallbackList = modelListFromEndpoint(targetEndpoint, [])
      return {
        models: fallbackList,
        error: fallbackList.length > 0 ? null : (error instanceof Error ? error.message : 'Failed to load endpoint models.'),
      }
    }
  }, [loadEndpointModels])

  const listRequestRef = useRef(0)
  const readEndpoints = useCallback(async (): Promise<EndpointConfig[] | null> => {
    const read = ++listRequestRef.current
    setConfigStatus((status) => status === 'failed' ? 'loading' : status)
    setModelsError(null)
    setIsLoading(true)
    try {
      const response = await apiService.getEndpointConfigs()
      if (read !== listRequestRef.current) return null
      const active = response.endpoints.find((item) => item.endpoint_id === response.active_endpoint_id)
      const request = ++catalogRequestRef.current
      // One batch, ahead of the catalog request: the configuration is usable while the vendor is slow.
      setEndpoints(response.endpoints)
      setEndpointId(active?.endpoint_id ?? '')
      setConfigStatus('ready')
      if (!active) return response.endpoints
      const modelState = await resolveModels(active)
      if (request === catalogRequestRef.current) {
        setCatalog({ endpointId: active.endpoint_id, models: modelState.models })
        setModelsError(modelState.error)
      }
      return response.endpoints
    } catch (error: unknown) {
      if (read !== listRequestRef.current) return null
      captureError(error, 'endpoint-config-load')
      catalogRequestRef.current += 1
      setEndpoints([])
      setEndpointId('')
      setCatalog(NO_CATALOG)
      setModelsError({ cause: error })
      setConfigStatus('failed')
      return null
    } finally {
      if (read === listRequestRef.current) setIsLoading(false)
    }
  }, [resolveModels])

  const refreshEndpoints = useCallback(async () => {
    await readEndpoints()
  }, [readEndpoints])

  // A changed display name or deletion date keeps the account, and a reload would reset an Endpoint being edited.
  const username = user?.username
  useEffect(() => {
    if (authIsLoading) return
    if (!username) {
      listRequestRef.current += 1
      catalogRequestRef.current += 1
      setEndpoints([])
      setCatalog(NO_CATALOG)
      setModelsError(null)
      setConfigStatus('loading')
      setEndpointId('')
      setIsLoading(false)
      return
    }
    void refreshEndpoints()
  }, [authIsLoading, refreshEndpoints, username])

  const forgetEndpointStatus = useCallback((endpointId: string) => {
    setEndpointStatus((current) => {
      const { [endpointId]: _removed, ...rest } = current
      return rest
    })
  }, [])

  const setEndpoint = useCallback(
    async (newEndpoint: EndpointId) => {
      const activated = await apiService.activateEndpointConfig(newEndpoint)
      const request = ++catalogRequestRef.current
      const modelState = await resolveModels(activated)
      setEndpoints((current) =>
        current.map((item) => ({ ...item, is_active: item.endpoint_id === activated.endpoint_id })),
      )
      setEndpointId(activated.endpoint_id)
      if (request !== catalogRequestRef.current) return
      setCatalog({ endpointId: activated.endpoint_id, models: modelState.models })
      setModelsError(modelState.error)
    },
    [resolveModels],
  )

  const saveEndpoint = useCallback(
    async (request: EndpointConfigUpsertRequest) => {
      const saved = await apiService.saveEndpointConfig(request)
      // The last test result describes the previous configuration.
      forgetEndpointStatus(saved.endpoint_id)
      const catalogRequest = saved.is_active ? ++catalogRequestRef.current : null
      const modelState = saved.is_active ? await resolveModels(saved) : null
      setEndpoints((current) => {
        const exists = current.some((item) => item.endpoint_id === saved.endpoint_id)
        const next = exists
          ? current.map((item) => (item.endpoint_id === saved.endpoint_id ? saved : item))
          : [...current, saved]
        return saved.is_active ? next.map((item) => ({ ...item, is_active: item.endpoint_id === saved.endpoint_id })) : next
      })
      if (saved.is_active) {
        setEndpointId(saved.endpoint_id)
        if (catalogRequest === catalogRequestRef.current) {
          setCatalog({ endpointId: saved.endpoint_id, models: modelState?.models ?? [] })
          setModelsError(modelState?.error ?? null)
        }
      }
      return saved
    },
    [forgetEndpointStatus, resolveModels],
  )

  const deleteEndpoint = useCallback(
    async (endpointId: string, successor?: string) => {
      try {
        await apiService.deleteEndpointConfig(endpointId, successor)
      } catch (error) {
        // A dropped response can follow a committed deletion. Only a successful read can confirm it.
        const remaining = await readEndpoints()
        if (!remaining || remaining.some((item) => item.endpoint_id === endpointId)) throw error
        forgetEndpointStatus(endpointId)
        return
      }
      forgetEndpointStatus(endpointId)
      await readEndpoints()
    },
    [forgetEndpointStatus, readEndpoints],
  )

  const testEndpoint = useCallback(async (endpointId: string, model?: string) => {
    try {
      const result = await apiService.testEndpointConnection(endpointId, model)
      setEndpointStatus((current) => ({
        ...current,
        [endpointId]: { state: result.success ? 'ok' : 'error', latencyMs: result.latency_ms ?? null, message: result.message },
      }))
      return result
    } catch (error: unknown) {
      setEndpointStatus((current) => ({
        ...current,
        [endpointId]: { state: 'error', latencyMs: null, message: error instanceof Error ? error.message : 'Connection test failed.' },
      }))
      throw error
    }
  }, [])

  const setEndpointEnabled = useCallback(
    async (id: string, enabled: boolean, successor?: string) => {
      const updated = await apiService.setEndpointEnabled(id, enabled, successor)
      if (successor || updated.is_active !== (id === endpointId)) {
        await refreshEndpoints()
      } else {
        setEndpoints((current) => current.map((item) => (item.endpoint_id === id ? updated : item)))
      }
      return updated
    },
    [endpointId, refreshEndpoints],
  )

  const reorderEndpoints = useCallback(
    async (endpointIds: string[]) => {
      setEndpoints((current) => {
        const byId = new Map(current.map((item) => [item.endpoint_id, item]))
        const ordered = endpointIds.flatMap((id) => byId.get(id) ?? [])
        return [...ordered, ...current.filter((item) => !endpointIds.includes(item.endpoint_id))]
      })
      try {
        await apiService.reorderEndpointConfigs(endpointIds)
      } catch (error: unknown) {
        await refreshEndpoints()
        throw error
      }
    },
    [refreshEndpoints],
  )

  const config = useMemo<EndpointConfigCompat>(
    () => ({
      apiKey: '',
      baseUrl: activeEndpoint?.base_url ?? '',
      selectedModels: activeEndpoint?.model_ids ?? [],
    }),
    [activeEndpoint],
  )

  const availableModels = useMemo(
    () => modelListFromEndpoint(activeEndpoint, catalog.endpointId === activeEndpoint?.endpoint_id ? catalog.models : []),
    [activeEndpoint, catalog],
  )
  const chatModels = useMemo(
    () => buildChatModels(endpoints, activeEndpoint, availableModels),
    [endpoints, activeEndpoint, availableModels],
  )

  return (
    <EndpointConfigContext.Provider
      value={{
        endpointId,
        setEndpoint,
        config,
        endpoints,
        configStatus,
        activeEndpoint,
        availableModels,
        chatModels,
        modelsError: modelsError && typeof modelsError === 'object'
          ? explainFailure('Failed to load endpoint configuration.', modelsError.cause, t)
          : modelsError,
        isLoading,
        loadEndpointModels,
        refreshEndpoints,
        saveEndpoint,
        deleteEndpoint,
        testEndpoint,
        endpointStatus,
        setEndpointEnabled,
        reorderEndpoints,
      }}
    >
      {children}
    </EndpointConfigContext.Provider>
  )
}
