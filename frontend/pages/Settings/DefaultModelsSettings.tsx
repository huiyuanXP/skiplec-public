import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { ThinkingSelector } from '../../components/ThinkingSelector'
import { UserModelSelector } from '../../components/UserModelSelector'
import { useOptionalModelCatalog } from '../../contexts/ModelCatalogContext'
import { useOptionalModelDefaults } from '../../contexts/ModelDefaultsContext'
import {
  agentProviderId,
  invalidatedDefaultNotice,
  isAgentSource,
  retainedInvalidatedDefault,
} from '../../lib/endpointState'
import { findModel, findSource, modelBlock } from '../../lib/modelCatalog'
import type { ModelDefaultEntry, ModelPurpose } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlButton, controlQuietButton, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { usePurposeSnapshot } from '../../platform/purposeContext'

/** Thinking effort applies only to Chat and Vibe Study; every other purpose keeps its fixed effort. */
const THINKING_PURPOSES = new Set(['chat', 'vibe_study'])

/** `ensure_profile` derives auto-created Profile names from the source label, model and thinking effort. */
function isAutomaticProfileName(entry: ModelDefaultEntry, sourceLabel: string): boolean {
  const name = entry.profile_name ?? ''
  if (!name) return true
  const effort = entry.thinking ? ` · ${entry.thinking}` : ''
  const withEffort = `${entry.model}${effort}`
  const candidates = [entry.model, withEffort]
  if (isAgentSource(entry.endpoint_id)) {
    const providerId = agentProviderId(entry.endpoint_id)
    candidates.push(`${sourceLabel} · ${withEffort}`)
    if (providerId !== sourceLabel) candidates.push(`${providerId} · ${withEffort}`)
  }
  return candidates.some((candidate) => name === candidate.slice(0, 120))
}

export function DefaultModelsSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const catalog = useOptionalModelCatalog()
  const modelDefaults = useOptionalModelDefaults()
  const defaultPurposes = usePurposeSnapshot()
    .items.filter((purpose) => purpose.defaultable)
    .sort((a, b) => a.order - b.order)
  const defaults = modelDefaults?.defaults ?? null
  const sources = catalog?.sources ?? []
  const catalogReady = catalog?.status === 'ready'

  const sourceName = (source: string): string => {
    const label = findSource(sources, source)?.label
    if (label) return label
    return isAgentSource(source) ? agentProviderId(source) : source
  }

  const settingsBusy = Boolean(!modelDefaults || modelDefaults.loading || modelDefaults.savingPurpose)

  const defaultsLoadFailed = Boolean(modelDefaults?.error) && !defaults

  if (!active) return null

  function retryLoad(): void {
    if (defaultsLoadFailed) void modelDefaults?.refreshDefaults()
  }

  function saveModelDefault(purpose: ModelPurpose, provider: string, model: string, thinking: string): void {
    void modelDefaults?.saveDefault(purpose, provider, model, thinking)
  }

  return (
    <PageSection
      title={t('Default models')}
      note={t(
        'Switching a model inside a feature lasts for that visit. To keep one, choose it here or pick "Set as default" in its model menu.',
      )}
    >
      {modelDefaults?.error && <SectionNotice kind="failed" />}
      {modelDefaults?.error && (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          {explainError(modelDefaults?.error, t)}
          {defaultsLoadFailed && (
            <button type="button" onClick={retryLoad} disabled={settingsBusy} className={controlButton}>
              {t('Retry')}
            </button>
          )}
        </div>
      )}
      {modelDefaults?.loading && !defaults && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
      <div className={rowList}>
        {defaultPurposes.map(({ id, labelKey, descriptionKey }) => {
          const purpose = id as ModelPurpose
          const entry = defaults?.[purpose]
          const invalidated = entry?.invalidated ?? null
          const retained = entry ? retainedInvalidatedDefault(entry) : null
          const saving = modelDefaults?.savingPurpose === purpose
          const selectedModel = retained ? retained.model : entry?.model ?? ''
          const selectedProvider = retained ? retained.endpoint_id : entry?.endpoint_id ?? ''
          const selectedThinking = retained ? '' : entry?.thinking ?? ''
          const selectionBlock =
            catalogReady && selectedModel
              ? modelBlock(sources, purpose, selectedProvider, selectedModel)
              : null
          const supportsThinking = THINKING_PURPOSES.has(purpose)
          const labelId = `purpose-default-label-${purpose}`
          const descriptionId = descriptionKey ? `purpose-default-description-${purpose}` : undefined
          return (
            <div
              key={purpose}
              role="group"
              aria-labelledby={labelId}
              className="grid gap-tight py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] sm:items-start sm:gap-block"
            >
              <div className="min-w-0">
                <span id={labelId} className="text-sm font-medium text-foreground">
                  {t(labelKey)}
                </span>
                {descriptionKey && (
                  <p id={descriptionId} className="mt-1 text-sm text-muted-foreground">
                    {t(descriptionKey)}
                  </p>
                )}
                {invalidated && (
                  <p
                    role="status"
                    data-testid={`default-invalidated-${purpose}`}
                    className="mt-1 break-words text-sm text-muted-foreground"
                  >
                    {invalidatedDefaultNotice(entry, t, sourceName(invalidated.endpoint_id), {
                      purpose,
                      sources,
                      catalogReady,
                    })}
                  </p>
                )}
              </div>
              <div className="grid min-w-0 gap-1.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <UserModelSelector
                      id={`purpose-default-${purpose}`}
                      purpose={purpose}
                      selectedModel={selectedModel}
                      selectedProvider={selectedProvider}
                      selectedThinking={selectedThinking}
                      showSetDefault={false}
                      disabled={settingsBusy || !defaults}
                      onModelSelect={(model, provider) => {
                        const modelEntry = findModel(sources, provider, model)
                        const nextThinking =
                          supportsThinking &&
                          selectedThinking &&
                          modelEntry?.thinking_options.some((option) => option.id === selectedThinking)
                            ? selectedThinking
                            : ''
                        saveModelDefault(purpose, provider, model, nextThinking)
                      }}
                    />
                  </div>
                  {supportsThinking && catalog && (
                    <ThinkingSelector
                      model={selectedModel}
                      provider={selectedProvider}
                      value={selectedThinking}
                      onChange={(thinking) => {
                        if (!selectedModel || !selectedProvider) return
                        saveModelDefault(purpose, selectedProvider, selectedModel, thinking)
                      }}
                      disabled={
                        settingsBusy ||
                        !defaults ||
                        !selectedModel ||
                        !selectedProvider ||
                        Boolean(retained) ||
                        Boolean(selectionBlock)
                      }
                    />
                  )}
                </div>
                {entry?.source === 'saved' &&
                  entry.profile_name &&
                  !isAutomaticProfileName(entry, sourceName(entry.endpoint_id)) && (
                    <p className="text-sm text-muted-foreground">
                      {t('From profile "{{name}}"', { name: entry.profile_name })}
                    </p>
                  )}
                {saving ? (
                  <p role="status" className="flex items-center gap-1 text-sm text-muted-foreground">
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    {t('Saving...')}
                  </p>
                ) : invalidated || entry?.source === 'saved' ? (
                  <button
                    type="button"
                    onClick={() => void modelDefaults?.saveProfileDefault(purpose, null)}
                    disabled={settingsBusy}
                    className={cn(controlQuietButton, 'justify-self-start')}
                  >
                    {t('Use automatic choice')}
                  </button>
                ) : entry?.source === 'fallback' ? (
                  <p className="text-sm text-muted-foreground">{t('Automatic')}</p>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    </PageSection>
  )
}
