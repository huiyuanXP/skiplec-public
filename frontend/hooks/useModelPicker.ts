import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { useEndpointConfig, type EndpointConfigStatus } from '../contexts/EndpointConfigContext'
import { useOptionalModelDefaults } from '../contexts/ModelDefaultsContext'
import { apiService, type ModelPurpose } from '../services/api'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { useOptionalProfiles } from '../contexts/ProfilesContext'
import {
  agentProviderId,
  endpointIssue,
  hasAvailableModel,
  invalidatedDefaultNotice,
  isAgentSource,
  retainedInvalidatedDefault,
} from '../lib/endpointState'
import { captureError } from '../lib/errors'
import { usePurposeSnapshot } from '../platform/purposeContext'

type AvailableModelsResponse = Awaited<ReturnType<typeof apiService.getAvailableModels>>

export type SelectorPurpose = ModelPurpose | 'slide_parsing' | 'lecture_parsing'

function modelsForPurpose(
  response: AvailableModelsResponse,
  source: 'chat' | 'note_generation' | 'slide_parsing' | 'lecture_parsing',
): { id: string; name: string }[] {
  if (source === 'note_generation') return response.note_generation ?? []
  if (source === 'slide_parsing') return response.slide_parsing ?? []
  if (source === 'lecture_parsing') return response.lecture_parsing ?? []
  return []
}

const AVAILABLE_MODELS_TTL_MS = 30_000
const availableModelsCache = new Map<string, { at: number; promise: Promise<AvailableModelsResponse> }>()

/**
 * One shared /config/available-models request per active endpoint and set of enabled models (30 s). Panels can mount dozens of
 * selectors at once (one per failed page); without sharing, their parallel requests exhaust browser sockets.
 */
function loadAvailableModels(activeEndpointId: string | undefined, modelIds: string): Promise<AvailableModelsResponse> {
  const key = `${activeEndpointId ?? ''}\n${modelIds}`
  const cached = availableModelsCache.get(key)
  if (cached && Date.now() - cached.at < AVAILABLE_MODELS_TTL_MS) return cached.promise
  const promise = apiService.getAvailableModels()
  availableModelsCache.set(key, { at: Date.now(), promise })
  promise.catch(() => {
    if (availableModelsCache.get(key)?.promise === promise) availableModelsCache.delete(key)
  })
  return promise
}

/** Clear the shared available-models cache (tests). */
export function __resetAvailableModelsCache(): void {
  availableModelsCache.clear()
}

export interface ModelPickerOption {
  id: string
  name: string
  endpointId: string | undefined
  endpointName: string | undefined
  isDefault: boolean
  isSelected: boolean
}

export interface UseModelPickerOptions {
  purpose: SelectorPurpose
  selectedModel: string
  selectedProvider?: string
  onModelSelect: (modelId: string, provider: string) => void
  /** Called for automatic fallback corrections; keeps a saved default untouched. */
  onModelSelectAuto?: (modelId: string, provider: string) => void
  /** Keep the parent-restored model and endpoint pair as-is instead of auto-reselecting a fallback. */
  keepSelection?: boolean
  /** Render the visual shell for width measurement without loading purpose models or auto-correcting. */
  measureOnly?: boolean
  /** Hide the "Set as default" action where choosing a model already saves the default. */
  showSetDefault?: boolean
}

export interface ModelPicker {
  models: readonly ModelPickerOption[]
  endpointFor: (modelId: string) => string | undefined
  configStatus: EndpointConfigStatus
  loading: boolean
  loadProblem: string | null
  purposeModelsLoaded: boolean
  pending: boolean
  /** Localized label for the current selection, including loading and failure reasons. */
  label: string
  /** Model name when it is known and usable; marked as user content. */
  modelName: string | undefined
  /** Endpoint name shown beside or in place of the model. */
  endpointLabel: string
  /** Endpoint name before the "No endpoint" fallback. */
  currentEndpointName: string | undefined
  panelLabel: string
  purposeLabel: string
  /** Raw reason key the selected model cannot be used (endpoint issue or missing model); null when usable. */
  unavailable: string | null
  /** Localized reason the selected model cannot be used, with "Choose another model." */
  unavailableNotice: string | null
  /** Localized notice for a saved default that no longer resolves. */
  defaultInvalidatedNotice: string | null
  /** Localized reason the list is empty: loading, failure or no models. */
  emptyLabel: () => string
  isSavedDefault: boolean
  canSetDefault: boolean
  saving: boolean
  saveError: string | null
  setDefault: () => Promise<boolean>
  canRetry: boolean
  retry: () => void
}

/**
 * Model list, default bookkeeping and automatic fallback for every model picker. Reading the selected model and
 * replacing it when it leaves the available list both live here, so callers keep one selection policy even when
 * their picker UI is closed.
 */
export function useModelPicker({
  purpose,
  selectedModel,
  selectedProvider,
  onModelSelect,
  onModelSelectAuto,
  keepSelection = false,
  measureOnly = false,
  showSetDefault = true,
}: UseModelPickerOptions): ModelPicker {
  const { t } = useTranslation()
  const modelDefaults = useOptionalModelDefaults()
  const providerCatalog = useOptionalProfiles()?.providers ?? []
  const config = useEndpointConfig()
  const {
    activeEndpoint,
    endpoints,
    chatModels,
    configStatus,
    isLoading: loading,
    modelsError: error,
    refreshEndpoints,
  } = config
  const endpointList = endpoints ?? []
  const issue = endpointIssue(config, selectedProvider)
  const chatModelList = chatModels ?? []
  const activeEndpointId = activeEndpoint?.endpoint_id
  const purposeContribution = usePurposeSnapshot().items.find((entry) => entry.id === purpose)
  const modelSource = purposeContribution?.modelSource ?? 'chat'
  const defaultable = purposeContribution?.defaultable ?? false
  const usesDefaultModel = defaultable && modelSource !== 'slide_parsing' && modelSource !== 'lecture_parsing'
  const usesChatModels = modelSource === 'chat'
  const [purposeModels, setPurposeModels] = useState<{ id: string; name: string }[] | null>(null)
  const [purposeError, setPurposeError] = useState<{ cause: unknown } | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  const [savingLocal, setSavingLocal] = useState(false)
  const enabledModelIds = chatModelList.map((model) => model.id).join('\n')
  const purposeModelsLoaded = usesChatModels || purposeModels !== null
  const defaultsUnavailable = usesDefaultModel && modelDefaults?.defaults === null
  const defaultEntry = usesDefaultModel ? modelDefaults?.defaults?.[purpose] : undefined
  const invalidDefault = retainedInvalidatedDefault(defaultEntry)
  const resolvedDefault = invalidDefault ?? defaultEntry
  const defaultSource = resolvedDefault?.endpoint_id
  const defaultSelected = Boolean(
    resolvedDefault?.model &&
      selectedModel === resolvedDefault.model &&
      (!selectedProvider || selectedProvider === defaultSource),
  )
  let rawModels = usesChatModels ? chatModelList : (purposeModels ?? [])
  if (!usesChatModels && defaultEntry?.model && !rawModels.some((model) => model.id === defaultEntry.model)) {
    const defaultModel = chatModelList.find((model) => model.id === defaultEntry.model)
    if (defaultModel) rawModels = [...rawModels, defaultModel]
  }
  const endpointFor = (modelId: string): string | undefined =>
    chatModelList.find((model) => model.id === modelId)?.endpoint_id ?? activeEndpointId
  const currentEndpoint = selectedProvider || (defaultSelected ? defaultSource : endpointFor(selectedModel))
  const selectedAgent = isAgentSource(currentEndpoint)
  const selectedModelData = selectedAgent ? undefined : rawModels.find((model) => model.id === selectedModel)
  const sourceName = (source: string | undefined): string | undefined => {
    if (!source) return undefined
    if (!isAgentSource(source)) return endpointList.find((item) => item.endpoint_id === source)?.display_name ?? source
    const providerId = agentProviderId(source)
    const profileName = source === defaultSource ? resolvedDefault?.profile_name : undefined
    return providerCatalog.find((provider) => provider.provider_id === providerId)?.label ?? profileName ?? providerId
  }
  const fallbackModelId = defaultEntry?.model || rawModels[0]?.id
  const fallbackEndpointId = defaultEntry?.model
    ? defaultEntry.endpoint_id
    : fallbackModelId && endpointFor(fallbackModelId)
  const onModelSelectAutoRef = useRef(onModelSelectAuto ?? onModelSelect)
  onModelSelectAutoRef.current = onModelSelectAuto ?? onModelSelect

  useEffect(() => {
    if (measureOnly) return
    if (usesChatModels || configStatus === 'loading' || configStatus === 'failed') {
      setPurposeModels(null)
      setPurposeError(null)
      return
    }

    let cancelled = false
    setPurposeModels(null)
    setPurposeError(null)

    void loadAvailableModels(activeEndpointId, enabledModelIds)
      .then((response) => {
        if (!cancelled) {
          const list = modelsForPurpose(response, modelSource)
          const allowedIds = new Set(enabledModelIds.split('\n'))
          const matched = list.filter((model) => allowedIds.has(model.id))
          setPurposeModels(matched)
        }
      })
      .catch((requestError: unknown) => {
        captureError(requestError, 'user-model-selector-purpose-load')
        if (!cancelled) {
          setPurposeModels([])
          setPurposeError({ cause: requestError })
        }
      })

    return () => {
      cancelled = true
    }
  }, [activeEndpointId, configStatus, enabledModelIds, measureOnly, purpose, usesChatModels, modelSource])

  useEffect(() => {
    if (keepSelection || issue || invalidDefault || selectedAgent || isAgentSource(defaultSource)) return
    if (measureOnly || configStatus !== 'ready') return
    if (!purposeModelsLoaded || defaultsUnavailable || defaultSelected || selectedModelData) return
    if (fallbackModelId && fallbackEndpointId) {
      onModelSelectAutoRef.current(fallbackModelId, fallbackEndpointId)
    }
  }, [
    configStatus, defaultSelected, defaultSource, defaultsUnavailable, fallbackEndpointId, fallbackModelId,
    invalidDefault, issue, keepSelection, measureOnly, purposeModelsLoaded, selectedAgent, selectedModel, selectedModelData,
  ])

  const isSavedDefault = Boolean(
    defaultEntry &&
      defaultEntry.source === 'saved' &&
      defaultEntry.endpoint_id === currentEndpoint &&
      defaultEntry.model === selectedModel,
  )
  const canSetDefault = Boolean(
    !issue &&
      showSetDefault &&
      modelDefaults &&
      usesDefaultModel &&
      selectedModel &&
      selectedModelData &&
      currentEndpoint &&
      !isSavedDefault,
  )
  const saving = savingLocal || modelDefaults?.savingPurpose === purpose
  const saveError = saveFailed ? explainError(modelDefaults?.error || t('Save failed'), t) : null

  async function setDefault(): Promise<boolean> {
    if (!modelDefaults || !usesDefaultModel || !selectedModel || !currentEndpoint) return false
    setSaveFailed(false)
    setSavingLocal(true)
    let saved = false
    try {
      saved = await modelDefaults.saveDefault(purpose, currentEndpoint, selectedModel)
    } catch {
      saved = false
    } finally {
      setSavingLocal(false)
    }
    if (!saved) setSaveFailed(true)
    return saved
  }

  const loadProblem = error
    ? explainError(error, t)
    : purposeError && explainFailure('Failed to load models for this task.', purposeError.cause, t)
  const missingChatModel = Boolean(
    purpose === 'chat' && keepSelection && selectedModel && !selectedProvider && !selectedAgent && !selectedModelData,
  )
  const unavailable = issue || (missingChatModel ? 'Model unavailable' : null)
  const modelName = unavailable
    ? undefined
    : selectedModelData?.name || (keepSelection || defaultSelected || selectedAgent ? selectedModel : undefined)
  const label =
    (unavailable && t(unavailable)) ||
    modelName ||
    (!selectedModel && defaultsUnavailable
      ? (modelDefaults.loading ? t('Loading...') : t('Select Model'))
      : loadProblem || (loading || !purposeModelsLoaded ? t('Loading...') : t('Select Model')))
  const currentEndpointName = missingChatModel ? selectedModel : sourceName(currentEndpoint)
  const endpointLabel = currentEndpointName ?? t('No endpoint')
  const panelLabel = `${label} · ${endpointLabel}`
  const purposeLabel = t(purposeContribution?.labelKey ?? purpose)
  const unavailableNotice =
    unavailable && !invalidDefault
      ? `${t(unavailable)} · ${selectedProvider ? `${endpointLabel} / ` : ''}${selectedModel}. ${t('Choose another model.')}`
      : null
  const defaultInvalidatedNotice = invalidatedDefaultNotice(
    defaultEntry,
    t,
    sourceName(defaultEntry?.invalidated?.endpoint_id),
  )
  const emptyLabel = (): string =>
    loading || !purposeModelsLoaded
      ? t('Loading...')
      : loadProblem ||
        t(
          IS_LOCAL_AUTH_MODE && !hasAvailableModel(endpointList, modelDefaults?.defaults)
            ? 'No model is set up yet. Add an API key and choose models in Settings → Models.'
            : 'No models available',
        )
  const pending = Boolean(loading) || !purposeModelsLoaded
  const canRetry = Boolean(error && !loading && refreshEndpoints)
  const retry = (): void => {
    if (refreshEndpoints) void refreshEndpoints()
  }
  const models: ModelPickerOption[] = rawModels.map((model) => {
    const modelEndpoint = endpointFor(model.id)
    return {
      id: model.id,
      name: model.name,
      endpointId: modelEndpoint,
      endpointName: sourceName(modelEndpoint),
      isSelected: !unavailable && selectedModel === model.id && currentEndpoint === modelEndpoint,
      isDefault:
        defaultEntry?.source === 'saved' &&
        defaultEntry.model === model.id &&
        defaultEntry.endpoint_id === modelEndpoint,
    }
  })

  return {
    models,
    endpointFor,
    configStatus,
    loading: Boolean(loading),
    loadProblem,
    purposeModelsLoaded,
    pending,
    label,
    modelName,
    endpointLabel,
    currentEndpointName,
    panelLabel,
    purposeLabel,
    unavailable,
    unavailableNotice,
    defaultInvalidatedNotice,
    emptyLabel,
    isSavedDefault,
    canSetDefault,
    saving,
    saveError,
    setDefault,
    canRetry,
    retry,
  }
}
