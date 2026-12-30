import { useState } from 'react'
import { Loader2, Plus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { useProfiles } from '../../contexts/ProfilesContext'
import type { AgentProvider, AgentProviderModel, AgentProviderUpdateRequest } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlBandButton, controlButton, controlField, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { Tooltip } from '@/components/ui/Tooltip'

const MAX_MODEL_ID_LENGTH = 256
/** A model list longer than this scrolls in place. */
const SCROLLING_MODEL_COUNT = 12
const inputClass = cn(controlField, 'h-9')

const BUILTIN_PROVIDER_DESCRIPTION_KEYS: Record<string, string> = {
  pi: 'Built-in Skiplec agent',
  claude: 'Claude Code on the host Skiplec daemon',
  codex: 'Codex on the host Skiplec daemon',
  antigravity: 'Antigravity on the host Skiplec daemon',
}
const ACP_DESCRIPTION_KEY = 'ACP agent on the host Skiplec daemon'

const UNAVAILABLE_REASON_KEYS: Record<string, string> = {
  provider_unavailable: 'The Skiplec daemon is not running. Start it on the host (in the Skiplec folder): npm run -s skiplec -- daemon start',
  timeout: 'The Skiplec daemon timed out. Check that it is running on the host and start it (in the Skiplec folder): npm run -s skiplec -- daemon start',
  unauthorized:
    'The Skiplec daemon is not configured or rejected its credential. Start it on the host (in the Skiplec folder): npm run -s skiplec -- daemon start',
  protocol_version_mismatch:
    'The Skiplec daemon and backend versions do not match. Update both, then restart the daemon (in the Skiplec folder): npm run -s skiplec -- daemon stop && npm run -s skiplec -- daemon start',
  provider_catalog_missing:
    'The Skiplec daemon is older than this app. Update it on the host, then restart it (in the Skiplec folder): npm run -s skiplec -- daemon stop && npm run -s skiplec -- daemon start',
  invalid_catalog:
    'The Skiplec daemon returned an invalid Provider catalog. Fix its configuration, then restart it (in the Skiplec folder): npm run -s skiplec -- daemon stop && npm run -s skiplec -- daemon start',
  not_reported:
    'The Skiplec daemon did not report this Provider. Check its configuration, then restart it (in the Skiplec folder): npm run -s skiplec -- daemon stop && npm run -s skiplec -- daemon start',
}

function providerDescription(provider: AgentProvider, t: (key: string) => string): string {
  const builtinKey = BUILTIN_PROVIDER_DESCRIPTION_KEYS[provider.provider_id]
  if (builtinKey) return t(builtinKey)
  return provider.description || t(ACP_DESCRIPTION_KEY)
}

function providerUnavailableReason(provider: AgentProvider, t: (key: string) => string): string {
  const key = UNAVAILABLE_REASON_KEYS[provider.unavailable_code]
  if (key) return t(key)
  return explainError(provider.unavailable_reason, t)
}

function hiddenModelIds(provider: AgentProvider): string[] {
  return provider.models.filter((model) => model.hidden).map((model) => model.id)
}

function additionalModelIds(provider: AgentProvider): string[] {
  return provider.models.filter((model) => model.added).map((model) => model.id)
}

function ProviderRow({
  provider,
  saving,
  onUpdate,
}: {
  provider: AgentProvider
  saving: boolean
  onUpdate: (providerId: string, update: AgentProviderUpdateRequest) => Promise<boolean>
}): JSX.Element {
  const { t } = useTranslation()
  const [modelId, setModelId] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const isPi = provider.provider_id === 'pi' || provider.extends === 'pi'
  const description = providerDescription(provider, t)
  const unavailableReason = providerUnavailableReason(provider, t)

  function handleAddModel(): void {
    const id = modelId.trim()
    if (!id) {
      setAddError(t('Enter a model id.'))
      return
    }
    if (id.length > MAX_MODEL_ID_LENGTH) {
      setAddError(t('Model ids are limited to 256 characters.'))
      return
    }
    if (provider.models.some((model) => model.id === id)) {
      setAddError(t('That model is already in the list.'))
      return
    }
    setAddError(null)
    void onUpdate(provider.provider_id, {
      additional_models: [...additionalModelIds(provider), id],
    }).then((saved) => {
      if (saved) setModelId('')
    })
  }

  function toggleModel(model: AgentProviderModel, visible: boolean): void {
    const current = hiddenModelIds(provider)
    const next = visible
      ? current.filter((id) => id !== model.id)
      : current.includes(model.id)
        ? current
        : [...current, model.id]
    void onUpdate(provider.provider_id, { hidden_models: next })
  }

  return (
    <div className="grid gap-row py-3">
      {modelId && <SectionNotice kind="unsaved" />}
      {addError && <SectionNotice kind="failed" />}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">{provider.label}</h3>
            {!provider.available && (
              <span className="rounded-sm bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
                {t('Unavailable')}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
          {!provider.available && unavailableReason && (
            <p className="mt-1 break-words text-sm text-destructive">{unavailableReason}</p>
          )}
        </div>
        {!isPi && (
          <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              role="switch"
              aria-label={t('Enable {{name}}', { name: provider.label })}
              checked={provider.enabled}
              disabled={saving}
              onChange={(event) =>
                void onUpdate(provider.provider_id, { enabled: event.target.checked })
              }
              className="size-4 accent-foreground"
            />
            {t('Enabled')}
          </label>
        )}
      </div>

      {isPi ? (
        <p className="text-sm text-muted-foreground">{t('Uses the models listed above.')}</p>
      ) : (
        <div className="grid gap-3">
          {provider.models.length > 0 ? (
            <ul
              className={cn(
                'grid gap-1.5 sm:grid-cols-2',
                // The padding keeps focus rings inside the scroll area.
                provider.models.length > SCROLLING_MODEL_COUNT && '-mx-1 max-h-64 overflow-y-auto p-1',
              )}
            >
              {provider.models.map((model) => {
                const inputId = `provider-model-${provider.provider_id}-${model.id}`
                return (
                  <li key={model.id} className="flex items-center gap-2 text-sm">
                    <input
                      id={inputId}
                      type="checkbox"
                      checked={!model.hidden}
                      // While the daemon is offline the list omits its models, so saving would drop their hidden state.
                      disabled={saving || !provider.available}
                      onChange={(event) => toggleModel(model, event.target.checked)}
                      className="size-4 accent-foreground"
                    />
                    <label htmlFor={inputId} className={cn('cursor-pointer', model.hidden && 'text-muted-foreground')}>
                      {model.label}
                      {model.label !== model.id && (
                        <span aria-hidden="true" className="ml-1.5 text-xs text-muted-foreground">
                          {model.id}
                        </span>
                      )}
                    </label>
                    {model.added && (
                      <Tooltip>
                        <button
                          type="button"
                          aria-label={t('Remove model {{model}}', { model: model.id })}
                          disabled={saving}
                          onClick={() =>
                            void onUpdate(provider.provider_id, {
                              additional_models: additionalModelIds(provider).filter((id) => id !== model.id),
                            })
                          }
                          className={cn(controlBandButton, 'size-6')}
                        >
                          <X className="size-3.5" aria-hidden="true" />
                        </button>
                      </Tooltip>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t('No models in the catalog yet.')}</p>
          )}

          <div className="flex max-w-md gap-2">
            <input
              aria-label={`${t('Add model id')} · ${provider.label}`}
              value={modelId}
              disabled={saving}
              aria-invalid={addError ? true : undefined}
              onChange={(event) => {
                setModelId(event.target.value)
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
            <button
              type="button"
              onClick={handleAddModel}
              disabled={saving}
              className={cn(controlButton, 'h-9')}
            >
              {saving ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <Plus aria-hidden="true" />
              )}
              {t('Add model')}
            </button>
          </div>
          {addError && (
            <p role="alert" className="text-xs text-destructive">
              {addError}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

export function AgentProvidersSettings(): JSX.Element {
  const { t } = useTranslation()
  const { providers, loading, error, refresh, updateProvider } = useProfiles()
  const [savingProviderId, setSavingProviderId] = useState<string | null>(null)
  const [updateError, setUpdateError] = useState<{ cause: unknown } | null>(null)

  async function handleUpdate(providerId: string, update: AgentProviderUpdateRequest): Promise<boolean> {
    setSavingProviderId(providerId)
    setUpdateError(null)
    try {
      await updateProvider(providerId, update)
      return true
    } catch (cause) {
      setUpdateError({ cause })
      return false
    } finally {
      setSavingProviderId(null)
    }
  }

  return (
    <PageSection
      title={t('Agent Providers')}
      note={t('Choose which agents and models Skiplec can use.')}
    >
      {(error || updateError) && <SectionNotice kind="failed" />}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          {explainFailure('Could not load Agent Providers.', error, t)}
          <button type="button" onClick={() => void refresh()} className={controlButton}>
            {t('Retry')}
          </button>
        </div>
      )}
      {updateError && (
        <p role="alert" className="text-sm text-destructive">
          {explainError(updateError.cause, t) || t('Failed to update Agent Provider.')}
        </p>
      )}
      {loading && !error && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
      {providers.length > 0 && (
        <div className={rowList}>
          {providers.map((provider) => (
            <ProviderRow
              key={provider.provider_id}
              provider={provider}
              saving={savingProviderId === provider.provider_id}
              onUpdate={handleUpdate}
            />
          ))}
        </div>
      )}
    </PageSection>
  )
}
