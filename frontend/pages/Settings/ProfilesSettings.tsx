import { useEffect, useState } from 'react'
import { Check, Loader2, Pencil, Plus, Save, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { IS_LOCAL_AUTH_MODE } from '../../contexts/AuthContext'
import { useModelCatalog } from '../../contexts/ModelCatalogContext'
import { useOptionalModelDefaults } from '../../contexts/ModelDefaultsContext'
import { useProfiles } from '../../contexts/ProfilesContext'
import { agentSource } from '../../lib/endpointState'
import {
  blockNotice,
  explainBlock,
  findModel,
  findSource,
  modelBlock,
  selectableSources,
} from '../../lib/modelCatalog'
import type { AgentProviderOption, ModelCatalogBlock, Profile, ProfileInput } from '../../services/api'
import { ApiError } from '../../services/api/client'
import { cn } from '@/lib/utils'
import {
  controlBandButton,
  controlButton,
  controlField,
  controlQuietButton,
  rowList,
} from '@/components/ui/controls'
import { MENU_ITEM_CLASS, MenuButton } from '@/components/ui/Menu'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { Tooltip } from '@/components/ui/Tooltip'
import { usePurposeSnapshot } from '../../platform/purposeContext'

const inputClass = cn(controlField, 'h-9')
const rowActionClass = cn(controlBandButton, 'text-muted-foreground focus-visible:text-foreground')

interface ProfileFormState {
  name: string
  provider_id: string
  endpoint_id: string
  model: string
  mode: string
  thinking: string
  system_prompt: string
}

function emptyForm(providerId: string): ProfileFormState {
  return {
    name: '',
    provider_id: providerId,
    endpoint_id: '',
    model: '',
    mode: '',
    thinking: '',
    system_prompt: '',
  }
}

function formFromProfile(profile: Profile): ProfileFormState {
  return {
    name: profile.name,
    provider_id: profile.provider_id,
    endpoint_id: profile.endpoint_id,
    model: profile.model,
    mode: profile.mode,
    thinking: profile.thinking,
    system_prompt: profile.system_prompt,
  }
}

function toProfileInput(form: ProfileFormState): ProfileInput {
  return {
    name: form.name.trim(),
    provider_id: form.provider_id,
    endpoint_id: form.endpoint_id,
    model: form.model,
    mode: form.mode,
    thinking: form.thinking,
    system_prompt: form.system_prompt,
  }
}

function formProblem(form: ProfileFormState, isPi: boolean): string | null {
  if (!form.name.trim()) return 'Name is required.'
  if (!form.provider_id) return 'Choose a Provider.'
  if (isPi && !form.endpoint_id) return 'Choose an Endpoint.'
  if (!form.model) return 'Choose a model.'
  return null
}

export function ProfilesSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const { providers, profiles, loading, error, refresh, saveProfile, deleteProfile } = useProfiles()
  const modelDefaults = useOptionalModelDefaults()
  const catalog = useModelCatalog()
  const purposes = usePurposeSnapshot()
    .items.filter((purpose) => purpose.defaultable)
    .sort((left, right) => left.order - right.order)

  const [editingProfileId, setEditingProfileId] = useState<string | null>(null)
  const [initialForm, setInitialForm] = useState<ProfileFormState | null>(null)
  const [form, setForm] = useState<ProfileFormState>(() => emptyForm(''))
  const [formError, setFormError] = useState<{ cause: unknown } | null>(null)
  const [status, setStatus] = useState<
    { type: 'success'; text: string } | { type: 'error'; cause: unknown; fallback: string } | null
  >(null)
  const [isSaving, setIsSaving] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<Profile | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [awaitingDefaultError, setAwaitingDefaultError] = useState(false)

  useEffect(() => {
    if (!awaitingDefaultError) return
    setAwaitingDefaultError(false)
    setStatus({
      type: 'error',
      cause: modelDefaults?.error ?? t('Failed to save profile.'),
      fallback: 'Failed to save profile.',
    })
  }, [awaitingDefaultError, modelDefaults?.error, t])

  if (!active) return null

  const providerLabel = (providerId: string): string =>
    providers.find((provider) => provider.provider_id === providerId)?.label ?? providerId
  const selectedProvider = providers.find((provider) => provider.provider_id === form.provider_id)
  const isPiProvider = (providerId: string): boolean => {
    const provider = providers.find((item) => item.provider_id === providerId)
    return provider ? provider.extends === 'pi' : providerId === 'pi'
  }
  const isPi = isPiProvider(form.provider_id)
  const catalogReady = catalog.status === 'ready'
  const sources = catalog.sources
  const formSource = isPi ? form.endpoint_id : form.provider_id ? agentSource(form.provider_id) : ''
  const sourceLabel = (sourceId: string): string =>
    findSource(sources, sourceId)?.label ?? sourceId
  const explainIssues = IS_LOCAL_AUTH_MODE && catalogReady
  const formBlock =
    explainIssues && formSource && (form.model || !findSource(sources, formSource)?.usable)
      ? modelBlock(sources, '', formSource, form.model)
      : null
  const savedValueNote = formBlock ? ` · ${explainBlock(formBlock, t)}` : ''
  const blocksSave = Boolean(formBlock && formBlock.code !== 'endpoint_key_missing')
  const endpointSources = sources.filter((source) => source.kind === 'endpoint')
  const endpointChoices = selectableSources(endpointSources)
  const savedEndpointSelectable =
    !form.endpoint_id || endpointChoices.some((source) => source.source === form.endpoint_id)
  const visibleModels = formSource ? findSource(sources, formSource)?.models ?? [] : []
  const formModelSelectable = !form.model || visibleModels.some((model) => model.id === form.model)
  const modeOptions = selectedProvider?.modes ?? []
  const thinkingOptions: AgentProviderOption[] =
    formSource && form.model ? findModel(sources, formSource, form.model)?.thinking_options ?? [] : []

  const formOpen = initialForm !== null
  const unsaved = formOpen && (Object.keys(initialForm) as (keyof ProfileFormState)[])
    .some((key) => form[key] !== initialForm[key])

  function openForm(profile?: Profile): void {
    const initial = profile ? formFromProfile(profile) : emptyForm(providers[0]?.provider_id ?? '')
    setEditingProfileId(profile?.profile_id ?? null)
    setInitialForm(initial)
    setForm(initial)
    setFormError(null)
    setStatus(null)
  }

  function closeForm(): void {
    setInitialForm(null)
    setEditingProfileId(null)
    setFormError(null)
  }

  function updateProviderField(providerId: string): void {
    setForm((current) => ({
      ...current,
      provider_id: providerId,
      endpoint_id: '',
      model: '',
      mode: '',
      thinking: '',
    }))
    setFormError(null)
  }

  function updateEndpointField(endpointId: string): void {
    setForm((current) => {
      const modelStillAvailable = Boolean(current.model && findModel(sources, endpointId, current.model))
      return {
        ...current,
        endpoint_id: endpointId,
        model: modelStillAvailable ? current.model : '',
        thinking: modelStillAvailable ? current.thinking : '',
      }
    })
  }

  function updateModelField(modelId: string): void {
    setForm((current) => {
      const source = isPiProvider(current.provider_id)
        ? current.endpoint_id
        : agentSource(current.provider_id)
      const nextThinkingOptions = findModel(sources, source, modelId)?.thinking_options ?? []
      return {
        ...current,
        model: modelId,
        thinking: nextThinkingOptions.some((option) => option.id === current.thinking)
          ? current.thinking
          : '',
      }
    })
  }

  async function handleSave(): Promise<void> {
    const problem = formProblem(form, isPi)
    if (problem) {
      setFormError({ cause: t(problem) })
      return
    }
    setIsSaving(true)
    setFormError(null)
    setStatus(null)
    try {
      await saveProfile(editingProfileId, toProfileInput(form))
      closeForm()
      setStatus({ type: 'success', text: t('Profile saved.') })
    } catch (saveError: unknown) {
      if (editingProfileId && saveError instanceof ApiError && saveError.statusCode === 404) {
        closeForm()
        setStatus({ type: 'error', cause: saveError, fallback: 'Failed to save profile.' })
      } else {
        setFormError({ cause: saveError })
      }
    } finally {
      setIsSaving(false)
    }
  }

  function purposesUsing(profileId: string): string[] {
    const defaults = modelDefaults?.defaults
    if (!defaults) return []
    return purposes
      .filter((purpose) => {
        const entry = defaults[purpose.id]
        return Boolean(
          entry && (entry.profile_id === profileId || entry.invalidated?.profile_id === profileId),
        )
      })
      .map((purpose) => t(purpose.labelKey))
  }

  async function handleSetDefault(purposeId: string, profileId: string): Promise<void> {
    setStatus(null)
    setAwaitingDefaultError(false)
    const saved = await modelDefaults?.saveProfileDefault(purposeId, profileId)
    if (saved === false) setAwaitingDefaultError(true)
  }

  async function handleDelete(): Promise<void> {
    if (!pendingDelete) return
    const deletedProfileId = pendingDelete.profile_id
    setIsDeleting(true)
    setStatus(null)
    try {
      await deleteProfile(deletedProfileId)
      if (editingProfileId === deletedProfileId) closeForm()
      setStatus({ type: 'success', text: t('Profile deleted.') })
    } catch (deleteError: unknown) {
      setStatus({ type: 'error', cause: deleteError, fallback: 'Failed to delete profile.' })
    } finally {
      setIsDeleting(false)
      setPendingDelete(null)
    }
  }

  const defaultsKnown = modelDefaults?.defaults != null
  const savingDefault = modelDefaults?.savingPurpose != null
  const deletePurposes = pendingDelete && defaultsKnown ? purposesUsing(pendingDelete.profile_id) : []
  const deleteDescription = !defaultsKnown
    ? t('Deleting this profile returns any purpose that uses it to automatic selection.')
    : deletePurposes.length > 0
      ? t('This profile is used by {{purposes}}. Deleting it returns those purposes to automatic selection.', {
          purposes: deletePurposes.join(', '),
        })
      : t('No purpose uses this profile.')

  return (
    <>
      <PageSection
        title={t('Profiles')}
        note={t('Save a Provider, model and prompt under one name to reuse them.')}
        actions={
          <button type="button" onClick={() => openForm()} disabled={loading || Boolean(error)} className={controlButton}>
            <Plus aria-hidden="true" />
            {t('New profile')}
          </button>
        }
      >
        {unsaved && <SectionNotice kind="unsaved" />}
        {(error || status?.type === 'error' || formError) && <SectionNotice kind="failed" />}
        {error && (
          <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
            {explainFailure('Could not load profiles.', error, t)}
            <button type="button" onClick={() => void refresh()} className={controlButton}>
              {t('Retry')}
            </button>
          </div>
        )}
        {status?.type === 'error' && (
          <p role="alert" className="text-sm text-destructive">
            {explainError(status.cause, t) || t(status.fallback)}
          </p>
        )}
        {status?.type === 'success' && (
          <p role="status" className="text-sm text-muted-foreground">
            {status.text}
          </p>
        )}
        {loading && !error && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}

        {!loading && !error && profiles.length === 0 && !formOpen && (
          <p className="text-sm text-muted-foreground">{t('No profiles yet.')}</p>
        )}

        {profiles.length > 0 && (
          <ul className={rowList}>
            {profiles.map((profile) => {
              const provider = providers.find((item) => item.provider_id === profile.provider_id)
              const profileIsPi = provider ? provider.extends === 'pi' : profile.provider_id === 'pi'
              const profileSource = profileIsPi ? profile.endpoint_id : agentSource(profile.provider_id)
              const profileBlock: ModelCatalogBlock | null =
                explainIssues && profileSource && profile.model
                  ? modelBlock(sources, '', profileSource, profile.model)
                  : null
              const details = [
                profileIsPi ? sourceLabel(profile.endpoint_id || '') : null,
                profile.mode,
                profile.thinking,
              ].filter(Boolean)
              return (
                <li key={profile.profile_id} className="flex items-center justify-between gap-row py-3">
                  <div className="min-w-0">
                    <h3 className="break-words text-sm font-medium text-foreground">{profile.name}</h3>
                    <p className="mt-1 break-words text-sm text-muted-foreground">
                      {[providerLabel(profile.provider_id), profile.model, ...details].filter(Boolean).join(' · ')}
                    </p>
                    {profileBlock && (
                      <p role="status" className="mt-1 break-words text-sm text-destructive">
                        {blockNotice(profileBlock, t)}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <MenuButton
                      label={t('Set as default')}
                      menuLabel={t('Set as default')}
                      hint={profile.name}
                      align="end"
                      disabled={!modelDefaults || savingDefault}
                      className={controlQuietButton}
                      rootClassName="relative shrink-0"
                      menu={(close) => (
                        <>
                          {purposes.map((purpose) => {
                            const block = catalogReady
                              ? modelBlock(sources, purpose.id, profileSource, profile.model)
                              : null
                            const reason = block ? explainBlock(block, t) : null
                            const current = modelDefaults?.defaults?.[purpose.id]
                            const isCurrent =
                              current?.source === 'saved' && current.profile_id === profile.profile_id
                            return (
                              <button
                                key={purpose.id}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isCurrent}
                                aria-label={t(purpose.labelKey)}
                                aria-description={reason ?? undefined}
                                tabIndex={-1}
                                disabled={Boolean(block)}
                                className={cn(MENU_ITEM_CLASS, 'items-start disabled:opacity-100')}
                                onClick={() => {
                                  close()
                                  void handleSetDefault(purpose.id, profile.profile_id)
                                }}
                              >
                                <span
                                  className="flex size-4 shrink-0 items-center justify-center pt-0.5"
                                  aria-hidden="true"
                                >
                                  {isCurrent && <Check className="size-3.5" />}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className={cn('block break-words', block && 'text-muted-foreground')}>
                                    {t(purpose.labelKey)}
                                  </span>
                                  {reason && (
                                    <span className="mt-0.5 block break-words text-xs text-muted-foreground">
                                      {reason}
                                    </span>
                                  )}
                                </span>
                              </button>
                            )
                          })}
                        </>
                      )}
                    >
                      {t('Set as default')}
                    </MenuButton>
                    <Tooltip>
                      <button
                        type="button"
                        aria-label={t('Edit profile {{name}}', { name: profile.name })}
                        onClick={() => openForm(profile)}
                        className={rowActionClass}
                      >
                        <Pencil aria-hidden="true" />
                      </button>
                    </Tooltip>
                    <Tooltip>
                      <button
                        type="button"
                        aria-label={t('Delete profile {{name}}', { name: profile.name })}
                        onClick={() => setPendingDelete(profile)}
                        className={cn(rowActionClass, 'hover:text-destructive focus-visible:text-destructive')}
                      >
                        <Trash2 aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                </li>
              )
            })}
          </ul>
        )}

        {formOpen && (
          <form
            aria-label={editingProfileId ? t('Edit profile') : t('New profile')}
            className={cn('grid gap-row', profiles.length > 0 && 'border-t border-border pt-block')}
            onSubmit={(event) => {
              event.preventDefault()
              void handleSave()
            }}
          >
            <div className="grid gap-3 md:grid-cols-2">
              <div className="grid gap-1.5 text-sm">
                <label htmlFor="profile-form-name" className="text-muted-foreground">
                  {t('Name')}
                </label>
                <input
                  id="profile-form-name"
                  value={form.name}
                  onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                  className={inputClass}
                />
              </div>
              <div className="grid gap-1.5 text-sm">
                <label htmlFor="profile-form-provider" className="text-muted-foreground">
                  {t('Provider')}
                </label>
                <select
                  id="profile-form-provider"
                  value={form.provider_id}
                  onChange={(event) => updateProviderField(event.target.value)}
                  className={inputClass}
                >
                  <option value="">{t('Select a Provider')}</option>
                  {providers.map((provider) => {
                    const statuses: string[] = []
                    if (!provider.enabled) statuses.push(t('Disabled'))
                    if (!provider.available) statuses.push(t('Unavailable'))
                    return (
                      <option
                        key={provider.provider_id}
                        value={provider.provider_id}
                        disabled={statuses.length > 0}
                      >
                        {statuses.length > 0 ? `${provider.label} (${statuses.join(' · ')})` : provider.label}
                      </option>
                    )
                  })}
                </select>
              </div>
              {isPi && (
                <div className="grid gap-1.5 text-sm">
                  <label htmlFor="profile-form-endpoint" className="text-muted-foreground">
                    {t('Endpoint')}
                  </label>
                  <select
                    id="profile-form-endpoint"
                    value={form.endpoint_id}
                    onChange={(event) => updateEndpointField(event.target.value)}
                    className={inputClass}
                  >
                    <option value="">{t('Select an Endpoint')}</option>
                    {form.endpoint_id && !savedEndpointSelectable && (
                      <option disabled value={form.endpoint_id}>
                        {sourceLabel(form.endpoint_id)}
                        {savedValueNote}
                      </option>
                    )}
                    {endpointChoices.map((source) => (
                      <option key={source.source} value={source.source}>
                        {source.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className="grid gap-1.5 text-sm">
                <label htmlFor="profile-form-model" className="text-muted-foreground">
                  {t('Model')}
                </label>
                <select
                  id="profile-form-model"
                  value={form.model}
                  onChange={(event) => updateModelField(event.target.value)}
                  className={inputClass}
                >
                  <option value="">{t('Select a model')}</option>
                  {form.model && !formModelSelectable && (
                    <option disabled value={form.model}>
                      {form.model}
                      {savedValueNote}
                    </option>
                  )}
                  {visibleModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label}
                    </option>
                  ))}
                </select>
                {formBlock && <p role="alert">{blockNotice(formBlock, t)}</p>}
              </div>
              {modeOptions.length > 0 && (
                <div className="grid gap-1.5 text-sm">
                  <label htmlFor="profile-form-mode" className="text-muted-foreground">
                    {t('Mode')}
                  </label>
                  <select
                    id="profile-form-mode"
                    value={form.mode}
                    onChange={(event) => setForm((current) => ({ ...current, mode: event.target.value }))}
                    className={inputClass}
                  >
                    <option value="">{t('Default')}</option>
                    {modeOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {thinkingOptions.length > 0 && (
                <div className="grid gap-1.5 text-sm">
                  <label htmlFor="profile-form-thinking" className="text-muted-foreground">
                    {t('Thinking')}
                  </label>
                  <select
                    id="profile-form-thinking"
                    value={form.thinking}
                    onChange={(event) => setForm((current) => ({ ...current, thinking: event.target.value }))}
                    className={inputClass}
                  >
                    <option value="">{t('Default')}</option>
                    {thinkingOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
            <div className="grid gap-1.5 text-sm">
              <label htmlFor="profile-form-system-prompt" className="text-muted-foreground">
                {t('System prompt')}
              </label>
              <textarea
                id="profile-form-system-prompt"
                value={form.system_prompt}
                onChange={(event) =>
                  setForm((current) => ({ ...current, system_prompt: event.target.value }))
                }
                aria-describedby="profile-form-session-fields"
                className={cn(controlField, 'min-h-24 py-2')}
              />
              <p id="profile-form-session-fields" className="text-muted-foreground">
                {t('Mode and System prompt apply in Chat and Vibe Study. Thinking sets the default thinking effort.')}
              </p>
            </div>
            {formError && (
              <p role="alert" className="text-sm text-destructive">
                {explainError(formError.cause, t) || t('Failed to save profile.')}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <button type="submit" disabled={isSaving || blocksSave} className={controlButton}>
                {isSaving ? (
                  <Loader2 className="animate-spin" aria-hidden="true" />
                ) : (
                  <Save aria-hidden="true" />
                )}
                {t('Save profile')}
              </button>
              <button type="button" onClick={closeForm} disabled={isSaving} className={controlQuietButton}>
                {t('Cancel')}
              </button>
            </div>
          </form>
        )}
      </PageSection>

      <DeleteConfirmDialog
        isOpen={pendingDelete !== null}
        noteTitle={pendingDelete?.name ?? ''}
        dialogTitle="Delete profile"
        recovery="permanent"
        description={deleteDescription}
        isDeleting={isDeleting}
        onConfirm={() => void handleDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </>
  )
}
