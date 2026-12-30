import { useEffect, useRef, type FormEvent, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import {
  controlFieldInner,
  controlFieldShell,
  controlPrimaryButton,
  controlQuietButton,
} from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { explainFailure } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'

interface RestoreNameFormProps {
  /** Main name without the extension; owned by the dialog so a list refresh keeps the typed value. */
  stem: string
  extension: string
  /** Name that conflicted in the note, shown in the conflict message. */
  takenName: string
  /** Non-conflict restore failure shown inside the form. */
  failure: unknown | null
  invalid: boolean
  disabled: boolean
  onStemChange: (stem: string) => void
  onSubmit: () => void
  onCancel: () => void
}

/** Inline rename form under a source material row whose restore hit an existing file name. */
export function RestoreNameForm({
  stem,
  extension,
  takenName,
  failure,
  invalid,
  disabled,
  onStemChange,
  onSubmit,
  onCancel,
}: RestoreNameFormProps): JSX.Element {
  const { t } = useTranslation()
  const formRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const wasDisabledRef = useRef(disabled)
  const canSubmit = stem.trim().length > 0 && !disabled

  useEffect(() => {
    formRef.current?.scrollIntoView?.({ block: 'nearest' })
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  useEffect(() => {
    // ModalFrame moves focus to the dialog when the focused control is disabled; a finished
    // submit that leaves the form open puts the user back in the field without resetting selection.
    if (wasDisabledRef.current && !disabled) inputRef.current?.focus()
    wasDisabledRef.current = disabled
  }, [disabled])

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (canSubmit) onSubmit()
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    if (!disabled) onCancel()
  }

  const message = failure
    ? explainFailure('Failed to restore from Trash', failure, t)
    : t('The note already has "{{name}}". Restore this one under a new name to keep both.', { name: takenName })

  return (
    <form
      ref={formRef}
      onSubmit={handleSubmit}
      onKeyDown={handleKeyDown}
      className="mt-2 flex min-w-0 flex-col gap-2"
    >
      <p role="alert" className="min-w-0 text-sm text-destructive">
        {message}
      </p>
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
        <label className={cn(controlFieldShell, 'h-9 w-full min-w-0 px-3 sm:flex-1')}>
          <input
            ref={inputRef}
            autoFocus
            {...contentLabel(stem)}
            value={stem}
            onChange={(event) => onStemChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key !== 'Enter') return
              event.preventDefault()
              if (canSubmit) onSubmit()
            }}
            readOnly={disabled}
            aria-label={t('New name')}
            aria-invalid={invalid || undefined}
            className={cn(controlFieldInner, 'min-w-0')}
          />
          {extension && <span className="shrink-0 select-none text-sm text-muted-foreground">{extension}</span>}
        </label>
        <div className="flex items-center gap-2">
          <Tooltip>
            <button type="submit" className={controlPrimaryButton} disabled={!canSubmit}>
              {t('Restore')}
            </button>
          </Tooltip>
          <Tooltip>
            <button type="button" className={controlQuietButton} disabled={disabled} onClick={onCancel}>
              {t('Cancel')}
            </button>
          </Tooltip>
        </div>
      </div>
    </form>
  )
}
