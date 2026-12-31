import { useMemo, useState } from 'react'
import { Loader2, Plus, RefreshCw, Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import type { Model } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlBandButton, controlButton, controlField, controlQuietButton, rowList } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { MAX_ENDPOINT_MODELS, addModelId, withModelIds, type AddModelError, type EndpointFormState } from './endpointForm'

interface EndpointModelsPanelProps {
  form: EndpointFormState
  onFormChange: (update: (current: EndpointFormState) => EndpointFormState) => void
  liveModels: Model[]
  modelsLoading: boolean
  modelsLoadError: string | null
  needsKey?: boolean
  canRefresh: boolean
  isSaving: boolean
  saveBlocked?: boolean
  onRefresh: () => void
  onSaveEndpointAndRetry: () => void
}

const inputClass = cn(controlField, 'h-9')

/** A catalog longer than this gets a search box. */
const SEARCHABLE_MODEL_COUNT = 8

const addModelErrors: Record<AddModelError, string> = {
  empty: 'Enter a model id.',
  'too-long': 'Model ids are limited to 256 characters.',
  duplicate: 'That model is already in the list.',
  limit: `An endpoint keeps at most ${MAX_ENDPOINT_MODELS} models.`,
}

export function EndpointModelsPanel({
  form,
  onFormChange,
  liveModels,
  modelsLoading,
  modelsLoadError,
  needsKey = false,
  canRefresh,
  isSaving,
  saveBlocked,
  onRefresh,
  onSaveEndpointAndRetry,
}: EndpointModelsPanelProps): JSX.Element {
  const { t } = useTranslation()
  const [modelSearch, setModelSearch] = useState('')
  const [newModelId, setNewModelId] = useState('')
  const [addError, setAddError] = useState<AddModelError | null>(null)

  const searchable = liveModels.length > SEARCHABLE_MODEL_COUNT
  const awaitingKey = needsKey && !modelsLoadError
  const loadFailed = canRefresh && !modelsLoading && liveModels.length === 0 && !awaitingKey

  const filteredModels = useMemo(() => {
    const query = searchable ? modelSearch.trim().toLowerCase() : ''
    if (!query) return liveModels
    return liveModels.filter(
      (model) => model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query),
    )
  }, [liveModels, modelSearch, searchable])

  // Selected ids the endpoint catalog does not list: typed by hand, or kept while the catalog is unreachable.
  const customModelIds = useMemo(() => {
    if (modelsLoading && liveModels.length === 0) return []
    const catalogIds = new Set(liveModels.map((model) => model.id))
    return form.model_ids.filter((id) => !catalogIds.has(id))
  }, [form.model_ids, liveModels, modelsLoading])

  function handleAddModel(): void {
    const result = addModelId(form.model_ids, newModelId)
    setAddError(result.error)
    if (result.error) return
    onFormChange((current) => withModelIds(current, result.modelIds))
    setNewModelId('')
  }

  return (
    <div className="flex flex-col gap-row">
      {newModelId && <SectionNotice kind="unsaved" />}
      {addError && <SectionNotice kind="failed" />}
      <div className="grid gap-tight">
        <div className="flex flex-wrap items-center justify-between gap-row">
          <div className="flex flex-wrap items-baseline gap-2">
            <h4 className="text-sm font-medium text-foreground">{t('Available models')}</h4>
            <span className="text-sm text-muted-foreground">
              {t('{{count}} selected', { count: form.model_ids.length })}
            </span>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={!canRefresh || modelsLoading}
            className={loadFailed ? controlButton : controlQuietButton}
          >
            <RefreshCw className={modelsLoading ? 'animate-spin' : undefined} aria-hidden="true" />{' '}
            {loadFailed ? t('Retry') : t('Refresh list')}
          </button>
        </div>
        <p className="text-sm text-muted-foreground">
          {t('Checked models appear in Chat, generation and translation.')}
        </p>
      </div>

      {liveModels.length > 0 && (
        <>
          {searchable && (
            <label className="relative block">
              <span className="sr-only">{t('Search models')}</span>
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <input
                aria-label={t('Search models')}
                value={modelSearch}
                onChange={(event) => setModelSearch(event.target.value)}
                placeholder={t('Search all models')}
                className={cn(inputClass, 'pl-9')}
              />
            </label>
          )}
          <div className={cn(rowList, 'max-h-64 overflow-y-auto px-1')}>
            {filteredModels.map((model) => (
              <label key={model.id} className="flex cursor-pointer items-center gap-3 py-3 text-sm">
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-foreground"
                  aria-label={model.name}
                  value={model.id}
                  checked={form.model_ids.includes(model.id)}
                  onChange={(event) =>
                    onFormChange((current) =>
                      withModelIds(
                        current,
                        event.target.checked
                          ? [...current.model_ids, model.id]
                          : current.model_ids.filter((id) => id !== model.id),
                      ),
                    )
                  }
                />
                <span className="min-w-0">
                  <span className="block break-words text-foreground">{model.name}</span>
                  {model.name !== model.id && (
                    <span className="block truncate text-xs text-muted-foreground">{model.id}</span>
                  )}
                </span>
              </label>
            ))}
            {filteredModels.length === 0 && (
              <p className="py-3 text-sm text-muted-foreground">{t('No models match your search.')}</p>
            )}
          </div>
        </>
      )}

      {modelsLoading && liveModels.length === 0 && (
        <p role="status" className="text-sm text-muted-foreground">{t('Loading models…')}</p>
      )}

      {!modelsLoading && liveModels.length === 0 && (
        <div className="grid grid-cols-1 gap-row">
          {loadFailed ? (
            <p role="alert" className="break-words text-sm text-destructive">
              {explainError(modelsLoadError, t) || t('No models returned by the endpoint.')}
            </p>
          ) : awaitingKey ? (
            <p className="text-sm text-muted-foreground">
              {t('Paste your API key above and save it. The model list then loads automatically.')}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t('Save the endpoint to load its model list, or add model ids by hand.')}
            </p>
          )}
          <label className="grid gap-1.5 text-sm">
            <span className="text-muted-foreground">{t('Custom models endpoint')}</span>
            <input
              aria-label={t('Custom models endpoint')}
              value={form.models_url}
              onChange={(event) => onFormChange((current) => ({ ...current, models_url: event.target.value }))}
              placeholder="https://api.example.com/v1/models"
              className={inputClass}
            />
          </label>
          <button
            type="button"
            onClick={onSaveEndpointAndRetry}
            disabled={isSaving || saveBlocked}
            className={cn(controlButton, 'w-fit')}
          >
            {isSaving && <Loader2 className="animate-spin" aria-hidden="true" />} {t('Save endpoint and retry')}
          </button>
        </div>
      )}

      <div role="group" aria-label={t('Custom models')} className="mt-row grid grid-cols-1 gap-tight">
        <span className="text-sm text-muted-foreground">{t('Custom models')}</span>
        {customModelIds.length > 0 && (
          <ul className="flex flex-wrap gap-2">
            {customModelIds.map((id) => (
              <li
                key={id}
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-foreground/[0.06] py-1 pl-2.5 pr-1 text-sm text-foreground"
              >
                <span className="max-w-64 truncate" title={id}>{id}</span>
                <Tooltip>
                  <button
                    type="button"
                    aria-label={t('Remove {{model}}', { model: id })}
                    onClick={() =>
                      onFormChange((current) =>
                        withModelIds(
                          current,
                          current.model_ids.filter((modelId) => modelId !== id),
                        ),
                      )
                    }
                    className={cn(controlBandButton, 'size-6')}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </Tooltip>
              </li>
            ))}
          </ul>
        )}
        <div className="flex gap-2">
          <input
            aria-label={t('Add model id')}
            value={newModelId}
            aria-invalid={addError ? true : undefined}
            onChange={(event) => {
              setNewModelId(event.target.value)
              setAddError(null)
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              handleAddModel()
            }}
            placeholder={t('Add a model id by hand, e.g. llama3.2')}
            className={inputClass}
          />
          <button type="button" onClick={handleAddModel} className={cn(controlButton, 'h-9')}>
            <Plus aria-hidden="true" /> {t('Add model')}
          </button>
        </div>
        {addError && (
          <p role="alert" className="break-words text-sm text-destructive">
            {t(addModelErrors[addError])}
          </p>
        )}
      </div>
    </div>
  )
}
