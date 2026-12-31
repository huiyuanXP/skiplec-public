import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { KeyRound, Loader2, Plus, Save, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { TrashDialog } from '../../components/TrashDialog'
import { EndpointActionDialog } from './EndpointActionDialog'
import { useEndpointConfig } from '../../contexts/EndpointConfigContext'
import { isEndpointEnabled } from '../../lib/endpointState'
import type { Model, EndpointConfig } from '../../services/api'
import { cn } from '@/lib/utils'
import {
  controlButton,
  controlChip,
  controlField,
  controlPrimaryButton,
  controlQuietButton,
  focusRing,
} from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { Tooltip } from '@/components/ui/Tooltip'
import { EndpointList } from './EndpointList'
import { EndpointModelsPanel } from './EndpointModelsPanel'
import {
  ENDPOINT_PRESETS,
  emptyForm,
  formFromPreset,
  formFromEndpoint,
  endpointFormChanged,
  maskedKey,
  needsKeyDecision,
  toRequest,
  validateForm,
  type EndpointFormState,
  type EndpointPreset,
} from './endpointForm'

const inputClass = cn(controlField, 'h-9')
const NO_MODELS: Model[] = []
const readOnlyClass = 'bg-foreground/[0.04]'

type Status = {
  type: 'success' | 'error'
  message: string
  latencyMs?: number | null
  /** Set for connection test results, which show beside the test button of that endpoint. */
  testedId?: string
}

function StatusLine({ status }: { status: Status }): JSX.Element {
  const { t } = useTranslation()
  return (
    <p
      role={status.type === 'error' ? 'alert' : 'status'}
      className={cn('min-w-0 break-words text-sm', status.type === 'error' ? 'text-destructive' : 'text-muted-foreground')}
    >
      {explainError(status.message, t)}
      {typeof status.latencyMs === 'number' && ` · ${status.latencyMs} ms`}
    </p>
  )
}

function errorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : error
  return typeof message === 'string' && message ? message : fallback
}

export function EndpointSettings({ hostedAdmin = false, active = true }: { hostedAdmin?: boolean; active?: boolean }): JSX.Element | null {
  const { t } = useTranslation()
  const {
    endpoints,
    configStatus,
    endpointId,
    activeEndpoint,
    setEndpoint,
    saveEndpoint,
    testEndpoint,
    loadEndpointModels,
    setEndpointEnabled,
    reorderEndpoints,
    endpointStatus,
    isLoading,
    modelsError,
    refreshEndpoints,
  } = useEndpointConfig()
  const hasUserSelectedEndpointRef = useRef(false)
  const templateRef = useRef<HTMLSelectElement>(null)
  const nameErrorId = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const missingKeyId = useId()
  const modelsRequestIdRef = useRef(0)
  const [selectedEndpointId, setSelectedEndpointId] = useState(endpointId)
  // Only the stored configuration is editable: saving the fallback would overwrite it.
  const configReady = configStatus === 'ready'
  const listedEndpoint = endpoints.find((item) => item.endpoint_id === selectedEndpointId) ?? null
  const selectedEndpoint = configReady ? listedEndpoint : null
  const selectionRemoved = selectedEndpointId !== '' && listedEndpoint === null
  const hasSelectedEndpoint = selectedEndpoint !== null
  const [form, setForm] = useState<EndpointFormState>(() =>
    selectedEndpoint ? formFromEndpoint(selectedEndpoint) : emptyForm,
  )
  const [catalog, setCatalog] = useState(() => ({
    endpointId: selectedEndpointId,
    models: NO_MODELS,
  }))
  // A list belongs to the endpoint it came from and never shows under another one.
  const liveModels = catalog.endpointId === selectedEndpointId ? catalog.models : NO_MODELS
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsLoadError, setModelsLoadError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [testingEndpointId, setTestingEndpointId] = useState<string | null>(null)
  const [probeModel, setProbeModel] = useState('')
  const [pending, setPending] = useState<{ endpoint: EndpointConfig; action: 'delete' | 'disable' } | null>(null)
  const [trashOpen, setTrashOpen] = useState(false)
  const [isTogglingEnabled, setIsTogglingEnabled] = useState(false)
  const [status, setStatus] = useState<Status | null>(null)
  // A fresh object per request: focus moves after the form it targets has rendered.
  const [focusRequest, setFocusRequest] = useState<{ target: 'title' | 'template' } | null>(null)

  const isCreating = selectedEndpoint === null
  // Until the stored configuration has been read, the panel shows loading or the failure with a retry,
  // never a submittable form. The hosted administrator also needs the served built-in row.
  const showLoading = configStatus === 'loading'
  const unavailable = configStatus === 'failed' || (hostedAdmin && configReady && selectedEndpoint === null)
  const selectedEnabled = selectedEndpoint ? isEndpointEnabled(selectedEndpoint) : true
  const fixedIdentity = hostedAdmin || Boolean(selectedEndpoint?.is_system)
  const keyDecision = needsKeyDecision(form, selectedEndpoint)
  const duplicateName = !fixedIdentity && endpoints.some(
    (item) => item.endpoint_id !== form.endpoint_id && item.display_name.trim() === form.display_name.trim(),
  )
  const blocked = keyDecision || duplicateName || !form.endpoint_id

  const refreshLiveModels = useCallback(
    async (endpointId: string, hasKey: boolean): Promise<Model[]> => {
      const requestId = ++modelsRequestIdRef.current
      setModelsLoading(true)
      setModelsLoadError(null)
      try {
        const models = await loadEndpointModels(endpointId)
        // An endpoint without a saved key returns an empty catalog by design; the panel asks for the key instead.
        if (models.length === 0 && hasKey) throw new Error('No models returned by the endpoint.')
        if (requestId === modelsRequestIdRef.current) setCatalog({ endpointId, models })
        return models
      } catch (error) {
        if (requestId === modelsRequestIdRef.current) {
          setCatalog({ endpointId, models: NO_MODELS })
          setModelsLoadError(errorMessage(error, 'Failed to load endpoint models.'))
        }
        return []
      } finally {
        if (requestId === modelsRequestIdRef.current) setModelsLoading(false)
      }
    },
    [loadEndpointModels],
  )

  // Follows the server default when the configuration changes, until the user picks an endpoint that still
  // exists. A layout effect, so a frame with the previous selection is never painted.
  useLayoutEffect(() => {
    if (!configReady || !activeEndpoint) return
    if (selectionRemoved) hasUserSelectedEndpointRef.current = false
    if (hasUserSelectedEndpointRef.current) return
    setSelectedEndpointId(activeEndpoint.endpoint_id)
    setForm(formFromEndpoint(activeEndpoint))
  }, [activeEndpoint, configReady, selectionRemoved])

  useEffect(() => {
    if (!selectedEndpointId || !hasSelectedEndpoint) {
      modelsRequestIdRef.current += 1
      setCatalog({ endpointId: '', models: NO_MODELS })
      setModelsLoading(false)
      return
    }
    void refreshLiveModels(selectedEndpointId, Boolean(selectedEndpoint?.api_key_configured))
    // Only fields that change what the catalog request returns; toggling `enabled` must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshLiveModels, selectedEndpointId, selectedEndpoint?.base_url, selectedEndpoint?.models_url, selectedEndpoint?.api_key_configured, hasSelectedEndpoint])

  useEffect(() => {
    if (!focusRequest) return
    const target = focusRequest.target === 'template' ? templateRef : titleRef
    target.current?.focus()
  }, [focusRequest])

  if (!active) return null

  function selectEndpoint(nextEndpoint: EndpointConfig): void {
    if (nextEndpoint.endpoint_id !== selectedEndpointId) {
      modelsRequestIdRef.current += 1
      setCatalog({ endpointId: '', models: NO_MODELS })
      setModelsLoadError(null)
    }
    hasUserSelectedEndpointRef.current = true
    setSelectedEndpointId(nextEndpoint.endpoint_id)
    setForm(formFromEndpoint(nextEndpoint))
    setProbeModel('')
    setStatus(null)
    setFocusRequest({ target: 'title' })
  }

  function startEndpoint(preset: EndpointPreset | null): void {
    modelsRequestIdRef.current += 1
    hasUserSelectedEndpointRef.current = true
    setSelectedEndpointId('')
    setCatalog({ endpointId: '', models: NO_MODELS })
    setModelsLoadError(null)
    setProbeModel('')
    setForm(formFromPreset(preset, endpoints.map((item) => item.endpoint_id)))
    setStatus(null)
  }

  async function persistEndpoint(activateAfterSave: boolean): Promise<EndpointConfig | null> {
    if (blocked || isSaving) return null
    setIsSaving(true)
    setStatus(null)
    try {
      const problem = validateForm(form, hostedAdmin)
      if (problem) throw new Error(t(problem))
      const saved = await saveEndpoint(toRequest(form, activateAfterSave))
      if (saved.is_active) hasUserSelectedEndpointRef.current = false
      setSelectedEndpointId(saved.endpoint_id)
      setForm(formFromEndpoint(saved))
      setStatus({
        type: 'success',
        message: activateAfterSave ? t('Endpoint and default model activated.') : t('Endpoint saved.'),
      })
      return saved
    } catch (error) {
      setStatus({ type: 'error', message: errorMessage(error, t('Failed to save endpoint.')) })
      return null
    } finally {
      setIsSaving(false)
    }
  }

  async function handleSaveEndpointAndRetry(): Promise<void> {
    const saved = await persistEndpoint(Boolean(selectedEndpoint?.is_active))
    if (saved) await refreshLiveModels(saved.endpoint_id, saved.api_key_configured)
  }

  async function handleActivate(endpointId: string): Promise<void> {
    setStatus(null)
    const targetEndpoint = endpoints.find((item) => item.endpoint_id === endpointId)
    if (!targetEndpoint || targetEndpoint.model_ids.length === 0) {
      setStatus({ type: 'error', message: t('Select and save at least one model before activating this endpoint.') })
      return
    }
    if (!isEndpointEnabled(targetEndpoint)) {
      setStatus({ type: 'error', message: t('Enable this endpoint before making it the default.') })
      return
    }
    try {
      await setEndpoint(endpointId)
      setStatus({ type: 'success', message: t('Active endpoint updated.') })
    } catch (error) {
      setStatus({ type: 'error', message: errorMessage(error, t('Failed to activate endpoint.')) })
    }
  }

  async function handleToggleEnabled(target: EndpointConfig): Promise<void> {
    setStatus(null)
    const enable = !isEndpointEnabled(target)
    if (!enable && target.is_active) {
      setPending({ endpoint: target, action: 'disable' })
      return
    }
    setIsTogglingEnabled(true)
    try {
      await setEndpointEnabled(target.endpoint_id, enable)
      setStatus({
        type: 'success',
        message: enable ? t('Endpoint enabled in the model pickers.') : t('Endpoint hidden from the model pickers.'),
      })
    } catch (error) {
      setStatus({ type: 'error', message: errorMessage(error, t('Failed to update the endpoint.')) })
    } finally {
      setIsTogglingEnabled(false)
    }
  }

  async function handleReorder(endpointIds: string[]): Promise<void> {
    setStatus(null)
    try {
      await reorderEndpoints(endpointIds)
      setStatus({ type: 'success', message: t('Endpoint order saved.') })
    } catch (error) {
      setStatus({ type: 'error', message: errorMessage(error, t('Failed to save the endpoint order.')) })
    }
  }

  async function handleTest(endpointId: string): Promise<void> {
    setTestingEndpointId(endpointId)
    setStatus(null)
    try {
      const result = await testEndpoint(endpointId, probeModel || undefined)
      setStatus({
        type: result.success ? 'success' : 'error',
        message: result.message,
        latencyMs: result.latency_ms,
        testedId: endpointId,
      })
    } catch (error) {
      setStatus({ type: 'error', message: errorMessage(error, t('Connection test failed.')), testedId: endpointId })
    } finally {
      setTestingEndpointId(null)
    }
  }

  function addEndpoint(): void {
    startEndpoint(null)
    setFocusRequest({ target: 'template' })
  }

  const isTesting = testingEndpointId !== null && testingEndpointId === selectedEndpointId
  const storedTest = endpointStatus?.[selectedEndpointId]
  const testResult: Status | null = isTesting
    ? null
    : status?.testedId === selectedEndpointId
      ? status
      : storedTest
        ? {
            type: storedTest.state === 'ok' ? 'success' : 'error',
            message: storedTest.message,
            latencyMs: storedTest.latencyMs,
          }
        : null
  const keepStoredKey = selectedEndpoint?.api_key_configured && !form.clearApiKey && !keyDecision
  const unsaved = configReady && endpointFormChanged(form, selectedEndpoint ? formFromEndpoint(selectedEndpoint) : emptyForm)
  const missingKey = !selectedEndpoint?.api_key_configured && !form.api_key.trim()
  const keyPlaceholder = !keepStoredKey
    ? t('Paste API key')
    : selectedEndpoint.api_key_hint
      ? t('Saved {{key}}; leave blank to keep it', { key: maskedKey(selectedEndpoint.api_key_hint) })
      : t('Leave blank to keep existing key')
  const showRestored = () => setStatus({ type: 'success', message: t('Endpoint restored.') })

  return (
    <>
      <PageSection
        title={t('Endpoint')}
        note={
          hostedAdmin
            ? t('The built-in endpoint serves every user; its key and address stay on the backend.')
            : t('API keys stay on your own backend.')
        }
        actions={
          !hostedAdmin && configReady ? (
            <>
              <Tooltip>
                <button type="button" onClick={() => setTrashOpen(true)} className={controlQuietButton}>
                  <Trash2 aria-hidden="true" /> {t('Trash')}
                </button>
              </Tooltip>
              {endpoints.length > 0 && (
                <Tooltip>
                  <button type="button" onClick={addEndpoint} aria-label={t('New endpoint')} className={controlButton}>
                    <Plus aria-hidden="true" /> {t('New')}
                  </button>
                </Tooltip>
              )}
            </>
          ) : undefined
        }
      >
        {unsaved && <SectionNotice kind="unsaved" />}
        {(unavailable || status?.type === 'error' || modelsLoadError) && <SectionNotice kind="failed" />}
        {showLoading ? (
          <p role="status" className="text-sm text-muted-foreground">{t('Loading endpoints')}</p>
        ) : unavailable ? (
          <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
            {explainError(modelsError, t) || t('Failed to load endpoint configuration.')}
            <button type="button" onClick={() => void refreshEndpoints()} disabled={isLoading} className={controlButton}>
              {t('Retry')}
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-block lg:grid-cols-[15rem_minmax(0,1fr)]">
            <EndpointList
              endpoints={endpoints}
              selectedEndpointId={selectedEndpointId}
              status={endpointStatus ?? {}}
              onSelect={selectEndpoint}
              onAdd={hostedAdmin ? undefined : addEndpoint}
              onReorder={(ids) => void handleReorder(ids)}
            />

            <div className="flex min-w-0 flex-col gap-block">
              <div className="flex flex-wrap items-start justify-between gap-row">
                <div className="grid min-w-0 grid-cols-1 gap-tight">
                  <h3
                    ref={titleRef}
                    tabIndex={-1}
                    className={cn('break-words rounded-sm text-base font-medium text-foreground', focusRing)}
                  >
                    {selectedEndpoint ? selectedEndpoint.display_name : t('New endpoint')}
                  </h3>
                  {selectedEndpoint && (
                    <p className="break-all text-sm text-muted-foreground">
                      {t('Endpoint ID')}: <code>{selectedEndpoint.endpoint_id}</code>
                    </p>
                  )}
                </div>
                {selectedEndpoint && !hostedAdmin && (
                  <label className="ml-auto inline-flex cursor-pointer items-center gap-2 text-sm text-foreground">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={t('Show in model pickers')}
                      checked={selectedEnabled}
                      disabled={isTogglingEnabled}
                      onChange={() => void handleToggleEnabled(selectedEndpoint)}
                      className="size-4 accent-foreground"
                    />
                    {t('Show in model pickers')}
                  </label>
                )}
              </div>

              {isCreating && !hostedAdmin && (
                <label className="grid gap-tight text-sm text-muted-foreground">
                  {t('Start from a template')}
                  <select
                    ref={templateRef}
                    aria-label={t('Endpoint templates')}
                    value={form.presetId ?? ''}
                    onChange={(event) => startEndpoint(ENDPOINT_PRESETS.find((item) => item.id === event.target.value) ?? null)}
                    className={inputClass}
                  >
                    <option value="">{t('Custom')}</option>
                    {ENDPOINT_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
                  </select>
                </label>
              )}

              <div className="grid grid-cols-1 items-start gap-row md:grid-cols-2">
                <div className="grid gap-tight">
                  <label className="grid gap-1.5 text-sm">
                    <span className="text-muted-foreground">{t('Display name')}</span>
                    <input
                      value={form.display_name}
                      readOnly={fixedIdentity}
                      maxLength={128}
                      aria-invalid={duplicateName}
                      aria-describedby={duplicateName ? nameErrorId : undefined}
                      onChange={(event) => setForm((current) => ({ ...current, display_name: event.target.value }))}
                      className={cn(inputClass, fixedIdentity && readOnlyClass)}
                    />
                  </label>
                  {duplicateName && (
                    <p id={nameErrorId} role="alert" className="text-sm text-destructive">
                      {t('This endpoint name is taken. Choose another name.')}
                    </p>
                  )}
                </div>
                {fixedIdentity ? (
                  <div className="grid gap-1.5 text-sm">
                    <span className="text-muted-foreground">{t('Driver')}</span>
                    <div className={cn(inputClass, 'flex items-center', readOnlyClass)}>{t('OpenAI-compatible')}</div>
                  </div>
                ) : (
                  <fieldset className="min-w-0 text-sm">
                    <legend className="mb-1.5 text-muted-foreground">{t('Driver')}</legend>
                    <div className="flex flex-wrap gap-1">
                      {(['openai_chat', 'openai_responses'] as const).map((driver) => (
                        <button
                          key={driver}
                          type="button"
                          aria-pressed={form.driver === driver}
                          onClick={() => setForm((current) => ({ ...current, driver }))}
                          className={cn(controlChip, 'h-9 aria-pressed:bg-foreground/15 aria-pressed:ring-foreground/50')}
                        >
                          {driver === 'openai_chat' ? t('OpenAI-compatible') : t('Responses API')}
                        </button>
                      ))}
                    </div>
                  </fieldset>
                )}
                <label className="grid gap-1.5 text-sm md:col-span-2">
                  <span className="text-muted-foreground">{t('Base URL')}</span>
                  <input
                    value={form.base_url}
                    onChange={(event) => setForm((current) => ({ ...current, base_url: event.target.value }))}
                    placeholder={form.presetId === 'newapi' ? t('Enter your own service URL') : 'https://api.example.com/v1'}
                    className={inputClass}
                  />
                </label>
              </div>

              <div className="grid gap-tight text-sm">
                <label className="grid gap-1.5">
                  <span className="text-muted-foreground">{t('API Key')}</span>
                  <div className="relative">
                    <KeyRound className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                    <input
                      value={form.api_key}
                      onChange={(event) => setForm((current) => ({ ...current, api_key: event.target.value, clearApiKey: false }))}
                      placeholder={keyPlaceholder}
                      type="password"
                      autoComplete="off"
                      aria-invalid={keyDecision}
                      aria-describedby={missingKey || keyDecision ? missingKeyId : undefined}
                      className={cn(inputClass, 'pl-9')}
                    />
                  </div>
                </label>
                {keyDecision && (
                  <p id={missingKeyId} role="alert" className="text-destructive">
                    {t('The base URL origin changed. Enter a new key or clear the stored key.')}
                  </p>
                )}
                {missingKey && (
                  <p id={missingKeyId} className="text-muted-foreground">
                    {t('Model calls fail without a key; for a local server without authentication, enter any value.')}
                  </p>
                )}
                {selectedEndpoint?.api_key_configured && (
                  <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-foreground">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={t('Clear stored key')}
                      checked={form.clearApiKey}
                      onChange={(event) => setForm((current) => ({ ...current, clearApiKey: event.target.checked, api_key: '' }))}
                      className="size-4 accent-foreground"
                    />
                    {t('Clear stored key')}
                  </label>
                )}
              </div>

              {hostedAdmin && (
                <label className="grid max-w-xs gap-1.5 text-sm">
                  <span className="text-muted-foreground">{t('Max output tokens')}</span>
                  <input
                    type="number"
                    min={1}
                    max={1000000}
                    step={1}
                    aria-label={t('Max output tokens')}
                    value={form.max_output_tokens}
                    onChange={(event) => setForm((current) => ({ ...current, max_output_tokens: event.target.value }))}
                    className={inputClass}
                  />
                  <span className="text-muted-foreground">{t('Caps max_tokens on hosted model calls.')}</span>
                </label>
              )}

              <EndpointModelsPanel
                key={form.endpoint_id}
                form={form}
                onFormChange={(update) => setForm(update)}
                liveModels={liveModels}
                modelsLoading={modelsLoading}
                modelsLoadError={modelsLoadError}
                needsKey={selectedEndpoint !== null && !selectedEndpoint.api_key_configured}
                canRefresh={Boolean(selectedEndpoint)}
                isSaving={isSaving}
                saveBlocked={blocked}
                onRefresh={() => void refreshLiveModels(form.endpoint_id, Boolean(selectedEndpoint?.api_key_configured))}
                onSaveEndpointAndRetry={() => void handleSaveEndpointAndRetry()}
              />

              <div className="grid grid-cols-1 gap-row">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void persistEndpoint(false)}
                    disabled={isSaving || blocked}
                    className={controlPrimaryButton}
                  >
                    <Save aria-hidden="true" /> {t('Save')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void persistEndpoint(true)}
                    disabled={isSaving || blocked || form.model_ids.length === 0 || !selectedEnabled}
                    className={controlButton}
                  >
                    {t('Save and set as default')}
                  </button>
                  {selectedEndpoint && !selectedEndpoint.is_active && (
                    <button
                      type="button"
                      onClick={() => void handleActivate(selectedEndpoint.endpoint_id)}
                      disabled={selectedEndpoint.model_ids.length === 0}
                      className={controlQuietButton}
                    >
                      {t('Set as default')}
                    </button>
                  )}
                  {selectedEndpoint && !fixedIdentity && (
                    <button
                      type="button"
                      onClick={() => {
                        setStatus(null)
                        setPending({ endpoint: selectedEndpoint, action: 'delete' })
                      }}
                      aria-label={t('Delete endpoint')}
                      className={cn(controlQuietButton, 'ml-auto text-destructive hover:text-destructive')}
                    >
                      <Trash2 aria-hidden="true" /> {t('Delete')}
                    </button>
                  )}
                </div>
                {isSaving && <p role="status">{t('Saving...')}</p>}
                {status && !status.testedId && <StatusLine status={status} />}
              </div>

              {selectedEndpoint && (
                <div className="flex flex-wrap items-center gap-2">
                  {selectedEndpoint.model_ids.length > 0 && (
                    <select
                      aria-label={t('Probe model')}
                      value={probeModel}
                      onChange={(event) => setProbeModel(event.target.value)}
                      className={cn(inputClass, 'w-auto max-w-56')}
                    >
                      <option value="">{t('Connection only')}</option>
                      {selectedEndpoint.model_ids.map((modelId) => (
                        <option key={modelId} value={modelId}>
                          {modelId}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleTest(selectedEndpoint.endpoint_id)}
                    disabled={testingEndpointId === selectedEndpoint.endpoint_id}
                    aria-busy={testingEndpointId === selectedEndpoint.endpoint_id ? 'true' : undefined}
                    className={controlButton}
                  >
                    {testingEndpointId === selectedEndpoint.endpoint_id ? (
                      <span role="status" className="inline-flex items-center gap-1.5">
                        <Loader2 className="animate-spin" aria-hidden="true" />
                        {t('Testing connection')}
                      </span>
                    ) : (
                      t('Test connection')
                    )}
                  </button>
                  <p className="text-sm text-muted-foreground">
                    {probeModel
                      ? t('Sends the selected model one request and may incur charges.')
                      : t('Checks only the connection and model catalog, free of charge.')}
                  </p>
                  {testResult && <StatusLine status={testResult} />}
                </div>
              )}
            </div>
          </div>
        )}
      </PageSection>

      {pending && (
        <EndpointActionDialog
          {...pending}
          onClose={() => setPending(null)}
          onRestored={showRestored}
          onSuccess={() => {
            setPending(null)
            setStatus({
              type: 'success',
              message: pending.action === 'delete' ? t('Endpoint deleted.') : t('Endpoint hidden from the model pickers.'),
            })
            setFocusRequest({ target: 'title' })
          }}
        />
      )}
      {trashOpen && (
        <TrashDialog
          onClose={() => setTrashOpen(false)}
          onRestored={(kind) => {
            if (kind === 'endpoint') showRestored()
          }}
        />
      )}
    </>
  )
}
