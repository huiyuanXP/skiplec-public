import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useOptionalModelCatalog } from '../contexts/ModelCatalogContext'
import { useOptionalModelDefaults } from '../contexts/ModelDefaultsContext'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { invalidatedDefaultNotice, retainedInvalidatedDefault } from '../lib/endpointState'
import {
  explainBlock,
  findModel,
  findSource,
  hasUsableModel,
  modelBlock,
  searchSources,
  selectableSources,
} from '../lib/modelCatalog'
import { explainError } from '../lib/providerErrors'
import type { ModelPurpose } from '../services/api'
import { usePurposeSnapshot } from '../platform/purposeContext'

export type SelectorPurpose = ModelPurpose | 'slide_parsing' | 'lecture_parsing'

export interface UseModelPickerOptions {
  purpose: SelectorPurpose
  selectedModel: string
  selectedProvider?: string
  selectedThinking?: string
  /** Hide the "Set as default" action where choosing a model already saves the default. */
  showSetDefault?: boolean
}

export interface ModelPickerOption {
  key: string
  id: string
  label: string
  source: string
  isDefault: boolean
  isSelected: boolean
  /** Localized reason this model cannot serve the purpose; null when it can. */
  reason: string | null
}

export interface ModelPickerGroup {
  source: string
  label: string
  isDefaultEndpoint: boolean
  /** Endpoint models bill through the API key; external Agent models use the Provider login. */
  billing: 'api' | 'login' | null
  /** Localized reason the whole group is unusable, or every model shares the same reason. */
  reason: string | null
  /** The Agent itself is unreachable, so reading the catalog again can bring it back. */
  retryable: boolean
  models: ModelPickerOption[]
}

export interface ModelPicker {
  groups: ModelPickerGroup[]
  query: string
  setQuery: (query: string) => void
  status: 'loading' | 'ready' | 'failed'
  loadProblem: string | null
  retry: () => void
  /** Button text: the model name, why the selection is unavailable, or "Select Model". */
  label: string
  modelName: string | undefined
  /** Source label, empty while the source is unknown. */
  sourceLabel: string
  panelLabel: string
  purposeLabel: string
  /** Localized phrase why the selected model is unavailable; null when usable. */
  unavailable: string | null
  /** Full sentence naming the source, model and "Choose another model". */
  unavailableNotice: string | null
  defaultInvalidatedNotice: string | null
  emptyLabel: () => string
  canSetDefault: boolean
  saving: boolean
  saveError: string | null
  setDefault: () => Promise<boolean>
}

/**
 * Model choices from the server model catalog: every source is listed, equal model ids on different
 * sources stay separate, and an unusable selection keeps its value with a localized reason.
 */
export function useModelPicker({
  purpose,
  selectedModel,
  selectedProvider = '',
  selectedThinking = '',
  showSetDefault = true,
}: UseModelPickerOptions): ModelPicker {
  const { t } = useTranslation()
  const catalog = useOptionalModelCatalog()
  const modelDefaults = useOptionalModelDefaults()
  const purposeContribution = usePurposeSnapshot().items.find((entry) => entry.id === purpose)
  const defaultable = purposeContribution?.defaultable ?? false
  const [query, setQuery] = useState('')
  const [savingLocal, setSavingLocal] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)

  const sources = catalog?.sources ?? []
  const status: ModelPicker['status'] = catalog?.status ?? 'loading'
  const loadProblem = status === 'failed'
    ? explainError(catalog?.error || t('Failed to load models'), t)
    : null
  const retry = (): void => {
    if (catalog) void catalog.refresh()
  }

  const defaultEntry = defaultable ? modelDefaults?.defaults?.[purpose] : undefined
  const invalidatedRetained = defaultEntry ? retainedInvalidatedDefault(defaultEntry) : null
  const invalidatedSource = defaultEntry?.invalidated?.endpoint_id
  const invalidatedSourceLabel = invalidatedSource
    ? findSource(sources, invalidatedSource)?.label ?? invalidatedSource
    : undefined
  const defaultInvalidatedNotice = invalidatedDefaultNotice(defaultEntry, t, invalidatedSourceLabel, {
    purpose,
    sources,
    catalogReady: status === 'ready',
  })

  const savedDefaultMatches = Boolean(
    defaultEntry?.source === 'saved' &&
      defaultEntry.endpoint_id === selectedProvider &&
      defaultEntry.model === selectedModel &&
      (defaultEntry.thinking ?? '') === selectedThinking,
  )

  const groups = searchSources(selectableSources(sources), query).map((entry): ModelPickerGroup => {
    const sourceReason = entry.usable
      ? null
      : explainBlock({ code: entry.code, reason: entry.reason }, t)
    const models = entry.models.map((model): ModelPickerOption => {
      const block = modelBlock(sources, purpose, entry.source, model.id)
      return {
        key: `${entry.source}\n${model.id}`,
        id: model.id,
        label: model.label,
        source: entry.source,
        isDefault:
          defaultEntry?.source === 'saved' &&
          defaultEntry.endpoint_id === entry.source &&
          defaultEntry.model === model.id,
        isSelected: Boolean(selectedModel && selectedProvider === entry.source && selectedModel === model.id),
        reason: block ? explainBlock(block, t) : null,
      }
    })
    const firstReason = models.length > 0 ? models[0].reason : t('No models chosen from this source yet.')
    const sharedReason =
      firstReason !== null && models.every((model) => model.reason === firstReason) ? firstReason : null
    const billing: ModelPickerGroup['billing'] = IS_LOCAL_AUTH_MODE
      ? entry.kind === 'endpoint'
        ? 'api'
        : 'login'
      : null
    return {
      source: entry.source,
      label: entry.label,
      isDefaultEndpoint: entry.is_default,
      billing,
      reason: sourceReason ?? sharedReason,
      retryable: entry.kind === 'agent' && !entry.usable,
      models,
    }
  })

  const selectionBlock =
    status === 'ready' && selectedModel ? modelBlock(sources, purpose, selectedProvider, selectedModel) : null
  const unavailable = selectionBlock ? explainBlock(selectionBlock, t) : null
  const sourceLabel = selectedProvider ? findSource(sources, selectedProvider)?.label ?? '' : ''
  const modelName =
    unavailable || !selectedModel
      ? undefined
      : status === 'ready'
        ? findModel(sources, selectedProvider, selectedModel)?.label ?? selectedModel
        : selectedModel
  const label = unavailable ?? modelName ?? t('Select Model')
  const panelLabel = sourceLabel ? `${label} · ${sourceLabel}` : label
  const noticeSource = sourceLabel || selectedProvider
  const retainedIsSelected = Boolean(
    invalidatedRetained &&
      invalidatedRetained.endpoint_id === selectedProvider &&
      invalidatedRetained.model === selectedModel,
  )
  const unavailableNotice =
    unavailable && !retainedIsSelected
      ? `${unavailable} · ${noticeSource ? `${noticeSource} / ` : ''}${selectedModel}. ${t('Choose another model.')}`
      : null
  const purposeLabel = t(purposeContribution?.labelKey ?? purpose)

  const emptyLabel = (): string => {
    if (status === 'loading') return t('Loading...')
    if (loadProblem) return loadProblem
    if (IS_LOCAL_AUTH_MODE && !hasUsableModel(sources)) {
      return t('No model is set up yet. Add an API key and choose models in Settings → Models.')
    }
    return t('No models available')
  }

  const canSetDefault = Boolean(
    showSetDefault &&
      defaultable &&
      modelDefaults &&
      status === 'ready' &&
      selectedModel &&
      selectedProvider &&
      !selectionBlock &&
      !savedDefaultMatches,
  )
  const saving = savingLocal || modelDefaults?.savingPurpose === purpose
  const saveError = saveFailed ? modelDefaults?.error || t('Save failed') : null

  async function setDefault(): Promise<boolean> {
    if (!modelDefaults || !defaultable || !selectedModel || !selectedProvider) return false
    setSaveFailed(false)
    setSavingLocal(true)
    let saved = false
    try {
      saved = await modelDefaults.saveDefault(purpose, selectedProvider, selectedModel, selectedThinking)
    } catch {
      saved = false
    } finally {
      setSavingLocal(false)
    }
    if (!saved) setSaveFailed(true)
    return saved
  }

  return {
    groups,
    query,
    setQuery,
    status,
    loadProblem,
    retry,
    label,
    modelName,
    sourceLabel,
    panelLabel,
    purposeLabel,
    unavailable,
    unavailableNotice,
    defaultInvalidatedNotice,
    emptyLabel,
    canSetDefault,
    saving,
    saveError,
    setDefault,
  }
}
