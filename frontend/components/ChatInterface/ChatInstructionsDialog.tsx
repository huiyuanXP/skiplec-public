import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlButton, controlField, controlPrimaryButton, controlQuietButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { captureError } from '../../lib/errors'
import { explainFailure } from '../../lib/providerErrors'
import { apiService } from '../../services/api'

const DEFAULT_MAX_LENGTH = 4000

interface ChatInstructionsDialogProps {
  /** Per-conversation instruction override; null means the user's saved instruction applies. */
  conversationInstruction: string | null
  onSave: (instruction: string) => void | Promise<void>
  /** Clears the conversation override so the user's instruction applies again. */
  onReset: () => void | Promise<void>
  onClose: () => void
}

export function ChatInstructionsDialog({
  conversationInstruction,
  onSave,
  onReset,
  onClose,
}: ChatInstructionsDialogProps): JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(conversationInstruction)
  const [maxLength, setMaxLength] = useState(DEFAULT_MAX_LENGTH)
  const [loadFailure, setLoadFailure] = useState<{ error: unknown } | null>(null)
  const [busy, setBusy] = useState<'save' | 'reset' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const mountedRef = useRef(true)
  const loadId = useRef(0)

  const loadInstruction = useCallback(async () => {
    // Reset can start a fresh read while the opening request is still in flight.
    const id = ++loadId.current
    const isCurrent = () => mountedRef.current && id === loadId.current
    textareaRef.current?.closest<HTMLElement>('[role="dialog"]')?.focus()
    setLoadFailure(null)
    try {
      const { instruction, default_instruction, is_custom, max_length } = await apiService.getChatInstruction()
      if (!isCurrent()) return
      setMaxLength(Number.isInteger(max_length) && max_length > 0 ? max_length : DEFAULT_MAX_LENGTH)
      // An empty string can be an intentional edit made while the request was in flight.
      setDraft((current) => current ?? (is_custom ? instruction : default_instruction))
    } catch (err) {
      if (!isCurrent()) return
      captureError(err, 'chat-instruction-load')
      setLoadFailure({ error: err })
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void loadInstruction()
    return () => {
      mountedRef.current = false
    }
  }, [loadInstruction])

  const waiting = draft === null
  useEffect(() => {
    const field = textareaRef.current
    if (!waiting && field?.closest('[role="dialog"]') === document.activeElement) field?.focus()
  }, [waiting, loadFailure])

  const value = draft ?? ''
  const trimmed = value.trim()
  const tooLong = value.length > maxLength
  const canSave = trimmed.length > 0 && !tooLong && busy === null

  async function handleSave(): Promise<void> {
    if (!canSave) return
    setBusy('save')
    setError(null)
    try {
      await onSave(trimmed)
      onClose()
    } catch (err) {
      captureError(err, 'chat-instruction-save')
      if (mountedRef.current) setError(explainFailure('Could not save chat instruction.', err, t))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  async function handleReset(): Promise<void> {
    if (busy) return
    setBusy('reset')
    setError(null)
    try {
      await onReset()
      if (mountedRef.current) {
        setDraft(null)
        void loadInstruction()
      }
    } catch (err) {
      captureError(err, 'chat-instruction-reset')
      if (mountedRef.current) setError(explainFailure('Could not reset chat instruction.', err, t))
    } finally {
      if (mountedRef.current) setBusy(null)
    }
  }

  // Portal to the body so the mobile drawer's transform cannot constrain the dialog.
  return createPortal(
    <ModalFrame
      className="bg-popover"
      title={t('Chat instructions')}
      onClose={onClose}
      busy={busy !== null}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <Tooltip>
            <button
              type="button"
              className={cn(controlQuietButton, 'mr-auto')}
              onClick={() => void handleReset()}
              disabled={waiting || busy !== null}
            >
              {busy === 'reset' ? t('Resetting...') : t('Reset to default')}
            </button>
          </Tooltip>
          <Tooltip>
            <button type="button" className={controlButton} onClick={onClose} disabled={busy !== null}>
              {t('Cancel')}
            </button>
          </Tooltip>
          <Tooltip>
            <button type="button" className={controlPrimaryButton} onClick={() => void handleSave()} disabled={!canSave}>
              {busy === 'save' ? t('Saving...') : t('Save')}
            </button>
          </Tooltip>
        </div>
      }
    >
      <p className="text-sm text-muted-foreground">{t('Only for this conversation.')}</p>
      <textarea
        ref={textareaRef}
        value={value}
        disabled={waiting}
        placeholder={waiting && !loadFailure ? t('Loading...') : undefined}
        maxLength={maxLength}
        aria-label={t('Chat instruction')}
        aria-invalid={tooLong || undefined}
        onChange={(event) => setDraft(event.target.value)}
        rows={6}
        className={cn(controlField, 'mt-row block resize-y py-2 leading-6')}
      />

      <div className="mt-2 flex justify-end text-xs text-muted-foreground">
        <span className={tooLong ? 'text-destructive' : undefined}>{`${value.length}/${maxLength}`}</span>
      </div>

      {tooLong && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {t('Keep it within {{count}} characters.', { count: maxLength })}
        </p>
      )}
      {loadFailure && (
        <div className="mt-2 flex flex-wrap items-center gap-row">
          <p role="alert" className="text-sm text-destructive">
            {explainFailure('Could not load chat instruction.', loadFailure.error, t)}
          </p>
          <Tooltip>
            <button type="button" className={controlButton} onClick={() => void loadInstruction()} disabled={busy !== null}>
              {t('Retry')}
            </button>
          </Tooltip>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </ModalFrame>,
    document.body,
  )
}
