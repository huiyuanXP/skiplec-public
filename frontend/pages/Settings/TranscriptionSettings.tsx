import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { IS_LOCAL_AUTH_MODE } from '../../contexts/AuthContext'
import { useEndpointConfig } from '../../contexts/EndpointConfigContext'
import { isEndpointEnabled } from '../../lib/endpointState'
import { explainError } from '@/lib/providerErrors'
import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type {
  EndpointConfig,
  TranscriptionIssue,
  TranscriptionSettings,
  TranscriptionSettingsResponse,
  TranscriptionSettingsUpdateRequest,
  TranscriptionTimestamps,
} from '../../services/api'
import { cn } from '@/lib/utils'
import { controlButton, controlField, controlQuietButton, focusRing } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { settingsSectionUrl } from './settingsRouting'
import {
  isLoopbackHost,
  isPrivateAddress,
  modelAfterEndpointChange,
  transcriptionModelSuggestions,
} from './transcriptionModels'

const inputClass = cn(controlField, 'h-9')

interface TranscriptionDraft {
  endpointId: string
  model: string
  language: string
  chunkSeconds: string
  parallel: string
}

interface FormState {
  draft: TranscriptionDraft
  conflict: { mine: TranscriptionDraft; base: TranscriptionDraft } | 'reload-failed' | null
}

type RequestFields = Omit<TranscriptionSettingsUpdateRequest, 'base_updated_at'>

type Outcome =
  | {
      kind: 'test'
      success: true
      key: string
      text: string
      latencyMs: number | null
      timestamps: TranscriptionTimestamps | null
    }
  | { kind: 'test'; success: false; key: string; cause: unknown; saved: boolean; baseUrl: string }
  | { kind: 'save-failed'; cause: unknown }

function emptyDraft(): TranscriptionDraft {
  return { endpointId: '', model: '', language: '', chunkSeconds: '', parallel: '' }
}

function draftFromSettings(settings: TranscriptionSettings | null): TranscriptionDraft {
  if (!settings) return emptyDraft()
  return {
    endpointId: settings.endpoint_id,
    model: settings.model,
    language: settings.language,
    chunkSeconds: settings.chunk_seconds == null ? '' : String(settings.chunk_seconds),
    parallel: settings.parallel == null ? '' : String(settings.parallel),
  }
}

function optionalNumber(raw: string): number | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

function requestFromDraft(draft: TranscriptionDraft): RequestFields {
  return {
    endpoint_id: draft.endpointId,
    model: draft.model.trim(),
    language: draft.language.trim(),
    chunk_seconds: optionalNumber(draft.chunkSeconds),
    parallel: optionalNumber(draft.parallel),
  }
}

function sameRequest(a: RequestFields, b: RequestFields): boolean {
  return (
    a.endpoint_id === b.endpoint_id &&
    a.model === b.model &&
    a.language === b.language &&
    a.chunk_seconds === b.chunk_seconds &&
    a.parallel === b.parallel
  )
}

function selectionKey(endpointId: string, model: string, language: string): string {
  return JSON.stringify([endpointId, model.trim(), language.trim()])
}

function mergeSavedDraft(
  mine: TranscriptionDraft,
  base: TranscriptionDraft,
  latest: TranscriptionDraft,
): TranscriptionDraft {
  const selectionChanged = mine.endpointId !== base.endpointId || mine.model !== base.model
  return {
    endpointId: selectionChanged ? mine.endpointId : latest.endpointId,
    model: selectionChanged ? mine.model : latest.model,
    language: mine.language !== base.language ? mine.language : latest.language,
    chunkSeconds: mine.chunkSeconds !== base.chunkSeconds ? mine.chunkSeconds : latest.chunkSeconds,
    parallel: mine.parallel !== base.parallel ? mine.parallel : latest.parallel,
  }
}

function Field({
  label,
  hint,
  children,
}: {
  label: string
  hint?: ReactNode
  children: ReactNode
}): JSX.Element {
  return (
    <div className="grid min-w-0 content-start gap-1.5 text-sm">
      <label className="grid min-w-0 gap-1.5">
        <span className="text-muted-foreground">{label}</span>
        {children}
      </label>
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
  )
}

export function TranscriptionSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const hostedEdition = !IS_LOCAL_AUTH_MODE
  const { endpoints } = useEndpointConfig()
  const modelListId = useId()
  const [server, setServer] = useState<TranscriptionSettingsResponse | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [{ draft, conflict }, setForm] = useState<FormState>(() => ({
    draft: emptyDraft(),
    conflict: null,
  }))
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const baseDraftRef = useRef<TranscriptionDraft>(emptyDraft())

  const mergeResponse = useCallback(
    (response: TranscriptionSettingsResponse, submitted?: TranscriptionDraft) => {
      const base = submitted ?? baseDraftRef.current
      const latest = draftFromSettings(response.settings)
      if (response.settings) baseDraftRef.current = latest
      setServer(response)
      setForm((current) => {
        const conflict = submitted || current.conflict === 'reload-failed' ? null : current.conflict
        if (!response.settings) return { ...current, conflict }
        const merged = mergeSavedDraft(current.draft, base, latest)
        // The merge result depends on which side wins only when both changed the same field.
        const theirs = mergeSavedDraft(latest, base, current.draft)
        if (!submitted && !sameRequest(requestFromDraft(merged), requestFromDraft(theirs))) {
          return { draft: latest, conflict: { mine: current.draft, base } }
        }
        return { draft: merged, conflict }
      })
    },
    [],
  )

  useEffect(() => {
    if (hostedEdition || !active) return
    let cancelled = false
    setIsLoading(true)
    setLoadFailed(false)
    void apiService
      .getTranscriptionSettings()
      .then((response) => {
        if (cancelled) return
        mergeResponse(response)
        setLoaded(true)
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [hostedEdition, active, loadAttempt, mergeResponse])

  useEffect(() => {
    if (!loaded || loadFailed || draft.endpointId) return
    const candidates = endpoints.filter(isEndpointEnabled)
    if (candidates.length === 0) return
    const first =
      candidates.find((endpoint) => endpoint.api_key_configured || isPrivateAddress(endpoint.base_url)) ??
      candidates[0]
    const model = transcriptionModelSuggestions(first)[0] ?? ''
    // Automatic choices are the starting point, so only the user's own edits count as changes.
    baseDraftRef.current = { ...baseDraftRef.current, endpointId: first.endpoint_id, model }
    setForm((current) => {
      if (current.draft.endpointId) return current
      return {
        ...current,
        draft: {
          ...current.draft,
          endpointId: first.endpoint_id,
          model: current.draft.model || model,
        },
      }
    })
  }, [loaded, loadFailed, draft.endpointId, endpoints])

  if (!active || hostedEdition) return null

  const saved = server?.settings ?? null
  const draftRequest = requestFromDraft(draft)
  const dirty = !saved || !sameRequest(draftRequest, saved)
  const reappliedDraft =
    conflict && conflict !== 'reload-failed' && (!saved || !sameRequest(requestFromDraft(conflict.mine), saved))
      ? mergeSavedDraft(conflict.mine, conflict.base, draft)
      : null
  const currentKey = selectionKey(draft.endpointId, draft.model, draft.language)
  const savedSelectionMatches = Boolean(
    saved && saved.endpoint_id === draft.endpointId && saved.model === draft.model.trim(),
  )

  const endpointById = (id: string): EndpointConfig | null =>
    endpoints.find((endpoint) => endpoint.endpoint_id === id) ?? null
  const selectedEndpoint = endpointById(draft.endpointId)
  const suggestions = transcriptionModelSuggestions(selectedEndpoint)

  const connectionOptions: { endpointId: string; label: string }[] = []
  const listed = new Set<string>()
  for (const endpoint of endpoints) {
    if (!isEndpointEnabled(endpoint)) continue
    listed.add(endpoint.endpoint_id)
    connectionOptions.push({ endpointId: endpoint.endpoint_id, label: endpoint.display_name })
  }
  for (const endpointId of [saved?.endpoint_id, draft.endpointId]) {
    if (!endpointId || listed.has(endpointId)) continue
    listed.add(endpointId)
    const endpoint = endpointById(endpointId)
    connectionOptions.push({
      endpointId,
      label: t('{{name}} ({{status}})', {
        name: endpoint?.display_name ?? endpointId,
        status: endpoint ? t('Disabled') : t('Removed'),
      }),
    })
  }

  const usableConnections = endpoints.filter(
    (endpoint) =>
      isEndpointEnabled(endpoint) && (endpoint.api_key_configured || isPrivateAddress(endpoint.base_url)),
  )
  const noUsableConnection = loaded && !loadFailed && usableConnections.length === 0
  // Before the first save this form is the setup, so an issue is shown only for the saved selection.
  const visibleIssue: TranscriptionIssue | null = savedSelectionMatches ? (server?.issue ?? null) : null
  const missingKeyHint = Boolean(
    selectedEndpoint &&
      !selectedEndpoint.api_key_configured &&
      !isPrivateAddress(selectedEndpoint.base_url) &&
      !visibleIssue &&
      !noUsableConnection,
  )
  const visibleOutcome =
    outcome && (outcome.kind === 'save-failed' || outcome.key === currentKey) ? outcome : null
  const failed =
    loadFailed ||
    conflict !== null ||
    visibleIssue !== null ||
    visibleOutcome?.kind === 'save-failed' ||
    (visibleOutcome?.kind === 'test' && !visibleOutcome.success)

  const segmentTimestamps =
    visibleOutcome?.kind === 'test' && visibleOutcome.success && visibleOutcome.timestamps === 'segment'
  const savedTimestampsCaveat = Boolean(
    saved && saved.timestamps === 'text' && savedSelectionMatches,
  )
  const textTimestamps =
    visibleOutcome?.kind === 'test' && visibleOutcome.success
      ? visibleOutcome.timestamps === 'text'
      : visibleOutcome === null && savedTimestampsCaveat
  const caveatSeconds = saved?.chunk_seconds ?? 60
  const canSubmit = Boolean(draftRequest.endpoint_id && draftRequest.model)

  function handleEndpointChange(nextId: string): void {
    const previous = selectedEndpoint
    const next = endpointById(nextId)
    const nextSuggestions = transcriptionModelSuggestions(next)
    updateDraft({
      endpointId: nextId,
      model: modelAfterEndpointChange(
        transcriptionModelSuggestions(previous),
        nextSuggestions,
        draft.model,
      ),
    })
  }

  function updateDraft(patch: Partial<TranscriptionDraft>): void {
    setOutcome(null)
    setForm((current) => ({ ...current, draft: { ...current.draft, ...patch } }))
  }

  async function reloadConflict(base: TranscriptionDraft): Promise<void> {
    try {
      const response = await apiService.getTranscriptionSettings()
      const latest = draftFromSettings(response.settings)
      baseDraftRef.current = latest
      setServer(response)
      setForm(({ draft: mine }) => ({ draft: latest, conflict: { mine, base } }))
    } catch {
      setForm((current) => ({ ...current, conflict: 'reload-failed' }))
    }
  }

  async function handleSubmit(): Promise<void> {
    if (submittingRef.current || !canSubmit) return
    const request = draftRequest
    const submittedKey = currentKey
    const baseUrl = selectedEndpoint?.base_url ?? ''
    const needsSave = dirty
    submittingRef.current = true
    setSubmitting(true)
    setOutcome(null)
    try {
      if (needsSave) {
        const base = baseDraftRef.current
        let savedResponse: TranscriptionSettingsResponse
        try {
          savedResponse = await apiService.saveTranscriptionSettings({
            ...request,
            base_updated_at: server?.settings?.updated_at ?? null,
          })
        } catch (cause) {
          if (cause instanceof ApiError && cause.statusCode === 409) {
            await reloadConflict(base)
          } else {
            setOutcome({ kind: 'save-failed', cause })
          }
          return
        }
        mergeResponse(savedResponse, draft)
      }
      try {
        const response = await apiService.testTranscription({
          endpoint_id: request.endpoint_id,
          model: request.model,
          language: request.language,
        })
        if (response.success) {
          setOutcome({
            kind: 'test',
            success: true,
            key: submittedKey,
            text: response.text,
            latencyMs: response.latency_ms,
            timestamps: response.timestamps,
          })
          try {
            mergeResponse(await apiService.getTranscriptionSettings())
          } catch {
            // A successful test keeps its result when the settings refresh fails.
          }
        } else {
          setOutcome({
            kind: 'test',
            success: false,
            key: submittedKey,
            cause: response.message,
            saved: needsSave,
            baseUrl,
          })
        }
      } catch (cause) {
        setOutcome({
          kind: 'test',
          success: false,
          key: submittedKey,
          cause,
          saved: needsSave,
          baseUrl,
        })
      }
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const loopbackHint =
    visibleOutcome?.kind === 'test' &&
    !visibleOutcome.success &&
    isLoopbackHost(visibleOutcome.baseUrl)

  return (
    <PageSection
      title={t('Transcription')}
      note={t('Turns lecture recordings into text. The audio is sent to the connection you choose here.')}
    >
      {saved && dirty && <SectionNotice kind="unsaved" />}
      {failed && <SectionNotice kind="failed" />}
      {isLoading && !loaded ? (
        <p className="text-sm text-muted-foreground">{t('Loading...')}</p>
      ) : loadFailed ? (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          {t('Failed to load transcription settings.')}
          <button
            type="button"
            onClick={() => setLoadAttempt((value) => value + 1)}
            className={controlButton}
          >
            {t('Retry')}
          </button>
        </div>
      ) : (
        <>
          {conflict && (
            <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
              <span>
                {conflict === 'reload-failed'
                  ? t('These settings were changed in another tab. The latest version could not be loaded. Try again.')
                  : t('These settings were changed in another tab. The latest version is shown.')}
              </span>
              {reappliedDraft && (
                <button
                  type="button"
                  onClick={() => {
                    setOutcome(null)
                    setForm({ draft: reappliedDraft, conflict: null })
                  }}
                  className={controlButton}
                >
                  {t('Reapply my changes')}
                </button>
              )}
            </div>
          )}
          {visibleIssue && (
            <p role="alert" className="text-sm text-destructive">
              {explainError(visibleIssue.message, t)}
            </p>
          )}
          {noUsableConnection && (
            <div className="flex flex-wrap items-center gap-row text-sm text-muted-foreground">
              <span>{t('Add an API key to a connection to start transcribing.')}</span>
              <Link
                to={settingsSectionUrl('models', 'endpoints')}
                className={cn(controlButton, 'h-9')}
              >
                {t('Open connection settings')}
              </Link>
            </div>
          )}
          <div className="grid min-w-0 gap-row sm:grid-cols-2">
            <div className="grid min-w-0 content-start gap-1.5">
              <div className="flex min-w-0 items-end gap-2">
                <label className="grid min-w-0 flex-1 gap-1.5 text-sm">
                  <span className="text-muted-foreground">{t('Connection')}</span>
                  <select
                    value={draft.endpointId}
                    onChange={(event) => handleEndpointChange(event.target.value)}
                    className={inputClass}
                  >
                    {connectionOptions.length === 0 && (
                      <option value="">{t('No connection')}</option>
                    )}
                    {connectionOptions.map((option) => (
                      <option key={option.endpointId} value={option.endpointId}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
                {!noUsableConnection && (
                  <Link
                    to={settingsSectionUrl('models', 'endpoints')}
                    className={cn(controlQuietButton, 'h-9')}
                  >
                    {t('Add connection')}
                  </Link>
                )}
              </div>
              {missingKeyHint && (
                <p className="text-sm text-destructive">{t('This connection has no API key.')}</p>
              )}
            </div>
            <Field label={t('Model')}>
              <input
                type="text"
                list={modelListId}
                value={draft.model}
                onChange={(event) => updateDraft({ model: event.target.value })}
                className={inputClass}
              />
              <datalist id={modelListId}>
                {suggestions.map((model) => (
                  <option key={model} value={model} />
                ))}
              </datalist>
            </Field>
          </div>

          <div className="flex flex-wrap items-center gap-row">
            <button
              type="button"
              onClick={() => void handleSubmit()}
              disabled={submitting || !canSubmit}
              className={cn(controlButton, 'h-9')}
            >
              {submitting && <Loader2 className="animate-spin" aria-hidden="true" />}
              {dirty ? t('Save and test') : t('Test')}
            </button>
            <span className="text-sm text-muted-foreground">
              {t('Sends an 11-second sample and may cost a fraction of a cent.')}
            </span>
          </div>

          {visibleOutcome?.kind === 'test' && visibleOutcome.success && (
            <div className="grid gap-tight">
              <p role="status" className="text-sm text-muted-foreground">
                {visibleOutcome.latencyMs == null
                  ? t('Heard: “{{text}}”', { text: visibleOutcome.text })
                  : t('Heard: “{{text}}” · {{ms}} ms', {
                      text: visibleOutcome.text,
                      ms: visibleOutcome.latencyMs,
                    })}
              </p>
              {segmentTimestamps && (
                <p className="text-sm text-muted-foreground">
                  {t('Timestamps are included, so notes can jump to the matching sentence.')}
                </p>
              )}
            </div>
          )}
          {textTimestamps && (
            <p className="text-sm text-muted-foreground">
              {t(
                'This service returns text only, so jumps land within about {{seconds}} seconds. For more precise jumps, choose a model that supports timestamps, such as whisper.',
                { seconds: caveatSeconds },
              )}
            </p>
          )}
          {visibleOutcome?.kind === 'test' && !visibleOutcome.success && (
            <div role="alert" className="grid gap-tight text-sm text-destructive">
              {visibleOutcome.saved && (
                <span>{t('Settings saved, but the test did not pass.')}</span>
              )}
              <span>
                {explainError(visibleOutcome.cause, t) || t('Transcription test failed.')}
              </span>
              {loopbackHint && (
                <span>
                  {t(
                    'Skiplec runs in Docker. Use host.docker.internal instead of localhost to reach a service on this computer.',
                  )}
                </span>
              )}
            </div>
          )}
          {visibleOutcome?.kind === 'save-failed' && (
            <p role="alert" className="text-sm text-destructive">
              {explainError(visibleOutcome.cause, t) || t('Failed to save transcription settings.')}
            </p>
          )}

          <details className="min-w-0">
            <summary
              className={cn(
                'w-fit cursor-pointer rounded-md text-sm text-muted-foreground underline-offset-4 hover:text-foreground',
                focusRing,
              )}
            >
              {t('Advanced')}
            </summary>
            <div className="grid min-w-0 gap-row pt-row sm:grid-cols-3">
              <Field
                label={t('Language')}
                hint={t('Leave empty to detect the language automatically, or enter a code such as en or zh.')}
              >
                <input
                  type="text"
                  value={draft.language}
                  onChange={(event) => updateDraft({ language: event.target.value })}
                  placeholder={t('Auto-detect')}
                  className={inputClass}
                />
              </Field>
              <Field
                label={t('Chunk length (seconds)')}
                hint={t("Files over the service's size limit are split further automatically.")}
              >
                <input
                  type="number"
                  min={10}
                  max={1800}
                  step={1}
                  value={draft.chunkSeconds}
                  onChange={(event) => updateDraft({ chunkSeconds: event.target.value })}
                  placeholder="60"
                  className={inputClass}
                />
              </Field>
              <Field label={t('Parallel chunks')}>
                <input
                  type="number"
                  min={1}
                  max={8}
                  step={1}
                  value={draft.parallel}
                  onChange={(event) => updateDraft({ parallel: event.target.value })}
                  placeholder={t('Automatic')}
                  className={inputClass}
                />
              </Field>
            </div>
          </details>
        </>
      )}
    </PageSection>
  )
}
