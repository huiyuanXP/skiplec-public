import { useEffect, useId, useRef, useState, type ChangeEvent, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { Check, ChevronDown, ChevronRight, Copy } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlButton, controlIconButton, controlQuietButton, controlSwitch } from '@/components/ui/controls'
import { useTaskNotifications } from '@/components/NotificationSystem'
import { contentLabel } from '@/lib/contentLabel'
import { captureError } from '@/lib/errors'
import { explainError, explainFailure, formatProviderError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { refreshPlugins, setPluginEnabled } from '../../platform/optionalPlugins'
import { apiService } from '@/services/api'
import type { PluginView } from '@/services/api/pluginsApi'
import { pluginDescription, pluginName } from './pluginText'
import { PluginRowDetails } from './PluginRowDetails'

function eventMessage(plugin: PluginView, t: TFunction): string {
  const reason = formatProviderError(plugin.last_event_error ?? '', t)
  return reason
    ? t('{{count}} changes could not reach it: {{reason}}', { count: plugin.failed_events, reason })
    : t('{{count}} changes could not reach it', { count: plugin.failed_events })
}

interface PluginRowProps {
  plugin: PluginView
  clientError?: string
  language: string
  onOpenDocuments: () => void
}

/** One installed plugin: switch, status, documents entry and readable details. */
export function PluginRow({ plugin, clientError, language, onOpenDocuments }: PluginRowProps): JSX.Element {
  const { t } = useTranslation()
  const { notifySuccess, notifyError } = useTaskNotifications()
  const [expanded, setExpanded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null)
  const [saveError, setSaveError] = useState<{ cause: unknown } | null>(null)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [resending, setResending] = useState(false)
  const [resendError, setResendError] = useState<{ cause: unknown } | null>(null)
  const switchRef = useRef<HTMLInputElement>(null)
  const refocusRef = useRef(false)
  const detailsId = useId()

  useEffect(() => {
    if (saving || resending || !refocusRef.current) return
    refocusRef.current = false
    switchRef.current?.focus({ preventScroll: true })
  }, [saving, resending])

  const name = pluginName(plugin, language)
  const description = pluginDescription(plugin, language)
  const failed = plugin.status === 'failed'
  const clientFailure = !failed && clientError !== undefined
  const offline = !failed && !clientFailure && plugin.status === 'offline'
  const hasCopy = failed || clientFailure
  const tag = failed || clientFailure ? 'Failed to load' : offline ? 'Temporarily offline' : null
  const reason = failed ? plugin.error : clientFailure ? clientError : offline ? plugin.error : null
  const note = failed
    ? 'Fix the plugin files and restart Skiplec to load it again.'
    : clientFailure
      ? 'Refresh the page to load it again.'
      : offline
        ? 'Skiplec is retrying automatically.'
        : null
  const copyReason = failed ? (plugin.error ?? '') : clientFailure ? (clientError ?? '') : ''

  async function toggle(event: ChangeEvent<HTMLInputElement>) {
    const next = event.target.checked
    refocusRef.current = document.activeElement === event.currentTarget
    setSaveError(null)
    setPendingEnabled(next)
    setSaving(true)
    try {
      await setPluginEnabled(plugin.id, next)
      if (next) {
        notifySuccess(t('Enabled {{name}}', { name }), '')
      } else {
        notifySuccess(t('Disabled {{name}}', { name }), '', true, {
          label: t('Undo'),
          onClick: () => void undoDisable(),
        })
      }
    } catch (cause) {
      captureError(cause, 'plugin-toggle')
      setSaveError({ cause })
    } finally {
      setSaving(false)
      setPendingEnabled(null)
    }
  }

  async function undoDisable() {
    try {
      await setPluginEnabled(plugin.id, true)
    } catch (cause) {
      captureError(cause, 'plugin-toggle-undo')
      notifyError(t('Task failed'), explainFailure('Could not enable the plugin.', cause, t))
    }
  }

  async function copyError() {
    const header = [name, plugin.version].filter(Boolean).join(' ')
    const text = [header, copyReason].filter(Boolean).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setCopyFailed(false)
    } catch (cause) {
      captureError(cause, 'plugin-copy-error')
      setCopyFailed(true)
    }
  }

  async function resendEvents(event: MouseEvent<HTMLButtonElement>) {
    refocusRef.current = document.activeElement === event.currentTarget
    setResendError(null)
    setResending(true)
    try {
      await apiService.retryPluginEvents(plugin.id)
      await refreshPlugins()
    } catch (cause) {
      captureError(cause, 'plugin-resend-events')
      setResendError({ cause })
    } finally {
      setResending(false)
    }
  }

  return (
    <li data-plugin-item={plugin.id} className="flex flex-col gap-3 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span {...contentLabel(name)} className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
              {name}
            </span>
            {tag && (
              <span className="inline-flex shrink-0 items-center rounded-sm bg-foreground/[0.06] px-1.5 py-0.5 text-xs leading-4 text-muted-foreground">
                {t(tag)}
              </span>
            )}
          </div>
          {description && <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{description}</p>}
          {reason && (
            <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
              {formatProviderError(reason, t)}
            </p>
          )}
          {note && <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{t(note)}</p>}
          {copyFailed && (
            <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
              {t('Copy failed. Select the text and copy it manually.')}
            </p>
          )}
          {plugin.failed_events > 0 &&
            (resending ? (
              <p role="status" className="text-sm text-foreground/85">
                {t('Sending…')}
              </p>
            ) : (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <p className="text-sm text-foreground/85 [overflow-wrap:anywhere]">{eventMessage(plugin, t)}</p>
                <button type="button" className={controlButton} onClick={(event) => void resendEvents(event)}>
                  {t('Resend')}
                </button>
              </div>
            ))}
          {resendError && (
            <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
              {t('Not sent. Try again.')} {explainError(resendError.cause, t)}
            </p>
          )}
          {plugin.document_count > 0 && (
            <button
              type="button"
              className={cn(controlQuietButton, '-ml-2 h-7 gap-0.5')}
              onClick={onOpenDocuments}
            >
              {t('{{count}} contents', { count: plugin.document_count })}
              <ChevronRight aria-hidden="true" className="size-3.5" />
            </button>
          )}
          {saveError && (
            <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
              {t('Not saved. Try again.')} {explainError(saveError.cause, t)}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {hasCopy && (
            <button type="button" className={controlButton} onClick={() => void copyError()}>
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              <span>{copied ? t('Copied') : t('Copy error message')}</span>
            </button>
          )}
          {!failed && (
            <>
              <input
                ref={switchRef}
                type="checkbox"
                role="switch"
                className={controlSwitch}
                aria-label={t('Enable {{name}}', { name })}
                checked={pendingEnabled ?? plugin.enabled}
                disabled={saving}
                onChange={(event) => void toggle(event)}
              />
              <Tooltip>
                <button
                  type="button"
                  className={controlIconButton}
                  aria-label={t('Details: {{name}}', { name })}
                  aria-expanded={expanded}
                  aria-controls={expanded ? detailsId : undefined}
                  onClick={() => setExpanded((value) => !value)}
                >
                  <ChevronDown
                    aria-hidden="true"
                    className={cn('transition-transform', expanded && 'rotate-180')}
                  />
                </button>
              </Tooltip>
            </>
          )}
        </div>
      </div>
      {!failed && expanded && (
        <div id={detailsId}>
          <PluginRowDetails plugin={plugin} />
        </div>
      )}
    </li>
  )
}
