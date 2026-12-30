import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { useEndpointConfig } from '../../contexts/EndpointConfigContext'
import { useOptionalModelDefaults } from '../../contexts/ModelDefaultsContext'
import { useProfiles } from '../../contexts/ProfilesContext'
import { agentProviderId, isAgentSource, invalidatedDefaultNotice } from '../../lib/endpointState'
import { cn } from '@/lib/utils'
import { controlButton, controlField, rowList } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { usePurposeSnapshot } from '../../platform/purposeContext'

export function DefaultModelsSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const { endpoints } = useEndpointConfig()
  const modelDefaults = useOptionalModelDefaults()
  const { profiles, providers, loading: profilesLoading, error: profilesError, refresh } = useProfiles()
  const providerList = providers ?? []
  const defaultPurposes = usePurposeSnapshot()
    .items.filter((purpose) => purpose.defaultable)
    .sort((a, b) => a.order - b.order)
  const defaults = modelDefaults?.defaults ?? null
  const piProfiles = profiles
    .filter((profile) => profile.provider_id === 'pi')
    .sort((left, right) => left.name.localeCompare(right.name) || left.profile_id.localeCompare(right.profile_id))
  const endpointName = (endpointId: string): string =>
    endpoints.find((item) => item.endpoint_id === endpointId)?.display_name ?? (endpointId || t('No endpoint'))
  const providerName = (providerId: string): string =>
    providerList.find((provider) => provider.provider_id === providerId)?.label ?? providerId
  const sourceName = (sourceId: string): string =>
    isAgentSource(sourceId) ? providerName(agentProviderId(sourceId)) : endpointName(sourceId)
  const profileOptionLabel = (name: string, providerId: string, endpointId: string, model: string): string => {
    if (isAgentSource(endpointId)) return `${name} · ${sourceName(endpointId)} / ${model}`
    if (providerId && providerId !== 'pi') return `${name} · ${providerName(providerId)} / ${model}`
    return `${name} · ${endpointName(endpointId)} / ${model}`
  }

  const settingsBusy = Boolean(
    !modelDefaults || modelDefaults.loading || modelDefaults.savingPurpose || profilesLoading,
  )

  const defaultsLoadFailed = Boolean(modelDefaults?.error) && !defaults

  if (!active) return null

  function retryLoad(): void {
    if (defaultsLoadFailed) void modelDefaults?.refreshDefaults()
    if (profilesError) void refresh()
  }

  return (
    <PageSection
      title={t('Default models')}
      note={t(
        'Switching a model inside a feature lasts for that visit. To keep one, choose it here or pick "Set as default" in its model menu.',
      )}
    >
      {(modelDefaults?.error || profilesError) && <SectionNotice kind="failed" />}
      {(modelDefaults?.error || profilesError) && (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          {explainError(modelDefaults?.error || profilesError, t)}
          {(defaultsLoadFailed || profilesError) && (
            <button type="button" onClick={retryLoad} disabled={settingsBusy} className={controlButton}>
              {t('Retry')}
            </button>
          )}
        </div>
      )}
      {modelDefaults?.loading && !defaults && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
      <div className={rowList}>
        {defaultPurposes.map(({ id, labelKey, descriptionKey }) => {
          const purpose = id
          const entry = defaults?.[purpose]
          const invalidated = entry?.invalidated ?? null
          const saving = modelDefaults?.savingPurpose === purpose
          // An unavailable saved profile stays selected, so the user can switch it back to automatic.
          const selectedValue = entry?.profile_id ?? invalidated?.profile_id ?? ''
          // An invalidated profile no longer in the pi list (for example one edited to another Provider) stays selectable.
          const orphanedInvalidated =
            invalidated && !piProfiles.some((profile) => profile.profile_id === invalidated.profile_id)
              ? invalidated
              : null
          const savedProfile =
            entry?.source === 'saved' && entry.profile_id
              ? profiles.find((profile) => profile.profile_id === entry.profile_id)
              : undefined
          // The saved Profile in effect always stays selected, including one served by an external Agent Provider.
          const savedExternal =
            entry?.source === 'saved' &&
            entry.profile_id &&
            !piProfiles.some((profile) => profile.profile_id === entry.profile_id)
              ? {
                  profile_id: entry.profile_id,
                  label: profileOptionLabel(
                    entry.profile_name ?? savedProfile?.name ?? entry.profile_id,
                    savedProfile?.provider_id ??
                      (isAgentSource(entry.endpoint_id) ? agentProviderId(entry.endpoint_id) : ''),
                    savedProfile?.endpoint_id || entry.endpoint_id,
                    entry.model,
                  ),
                }
              : null
          // The automatic model is known only while no saved profile is in effect.
          const automaticLabel = entry?.source === 'fallback' && entry.model
            ? t('Automatic (currently {{model}})', {
                model: `${endpointName(entry.endpoint_id)} / ${entry.model}`,
              })
            : t('Automatic')
          const selectId = `purpose-default-${purpose}`
          return (
            <div
              key={purpose}
              className="grid gap-tight py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,20rem)] sm:items-center sm:gap-block"
            >
              <div className="min-w-0">
                <label htmlFor={selectId} className="text-sm font-medium text-foreground">
                  {t(labelKey)}
                </label>
                {descriptionKey && <p className="mt-1 text-sm text-muted-foreground">{t(descriptionKey)}</p>}
                {invalidated && (
                  <p
                    role="status"
                    data-testid={`default-invalidated-${purpose}`}
                    className="mt-1 break-words text-sm text-muted-foreground"
                  >
                    {invalidatedDefaultNotice(entry, t, sourceName(invalidated.endpoint_id))}
                  </p>
                )}
              </div>
              <div className="min-w-0">
                <select
                  id={selectId}
                  value={selectedValue}
                  disabled={settingsBusy || !defaults}
                  onChange={(event) => {
                    void modelDefaults?.saveProfileDefault(purpose, event.target.value || null)
                  }}
                  className={cn(controlField, 'h-9')}
                >
                  {defaults ? (
                    <>
                      <option value="">{automaticLabel}</option>
                      {orphanedInvalidated && (
                        <option value={orphanedInvalidated.profile_id}>
                          {orphanedInvalidated.endpoint_id &&
                          (isAgentSource(orphanedInvalidated.endpoint_id) ||
                            orphanedInvalidated.reason !== 'provider_unsupported')
                            ? `${orphanedInvalidated.profile_name} · ${sourceName(orphanedInvalidated.endpoint_id)} / ${orphanedInvalidated.model}`
                            : `${orphanedInvalidated.profile_name} · ${orphanedInvalidated.model}`}
                        </option>
                      )}
                      {savedExternal && (
                        <option value={savedExternal.profile_id}>{savedExternal.label}</option>
                      )}
                      {piProfiles.map((profile) => (
                        <option key={profile.profile_id} value={profile.profile_id}>
                          {profileOptionLabel(profile.name, profile.provider_id, profile.endpoint_id, profile.model)}
                        </option>
                      ))}
                    </>
                  ) : (
                    <option value="">
                      {modelDefaults?.loading ? t('Loading...') : t('Could not load')}
                    </option>
                  )}
                </select>
                {saving && (
                  <p role="status" className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    {t('Saving...')}
                  </p>
                )}
              </div>
            </div>
          )
        })}
      </div>
      {!profilesLoading && !profilesError && piProfiles.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('No pi profiles yet. Create one under Profiles.')}</p>
      )}
    </PageSection>
  )
}
