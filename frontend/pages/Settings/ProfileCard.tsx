import { useEffect, useId, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { useAuth } from '../../contexts/AuthContext'
import { cn } from '@/lib/utils'
import { controlField, controlPrimaryButton } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'

const MAX_DISPLAY_NAME_LENGTH = 64

/** The problem with a display name draft, or null when it can be saved. */
export function displayNameProblem(draft: string): string | null {
  const length = draft.trim().length
  if (length === 0) return 'Display name cannot be empty.'
  if (length > MAX_DISPLAY_NAME_LENGTH) return 'Display name is limited to 64 characters.'
  return null
}

export function ProfileCard({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const { user, updateDisplayName } = useAuth()
  const nameInputId = useId()
  const savedName = user?.displayName ?? ''
  const [draft, setDraft] = useState(savedName)
  const [isSaving, setIsSaving] = useState(false)
  const [status, setStatus] = useState<
    { type: 'success' } | { type: 'error'; cause: unknown } | null
  >(null)

  useEffect(() => {
    setDraft(savedName)
  }, [savedName])

  if (!active || !user) return null

  const problem = displayNameProblem(draft)
  const invalidDraft = draft !== savedName && problem
  const unchanged = draft.trim() === savedName

  async function handleSave(): Promise<void> {
    if (problem) {
      setStatus({ type: 'error', cause: problem })
      return
    }
    setIsSaving(true)
    setStatus(null)
    try {
      await updateDisplayName(draft.trim())
      setStatus({ type: 'success' })
    } catch (error) {
      setStatus({ type: 'error', cause: error })
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <PageSection
      title={t('Profile')}
      note={t('Your username and the name shown in Skiplec.')}
    >
      {draft !== savedName && <SectionNotice kind="unsaved" />}
      {(invalidDraft || status?.type === 'error') && <SectionNotice kind="failed" />}
      <dl className="grid gap-tight text-sm">
        <dt className="text-muted-foreground">{t('Username')}</dt>
        <dd className="break-all text-foreground">{user.username}</dd>
      </dl>
      <form
        className="grid gap-tight text-sm"
        onSubmit={(event) => {
          event.preventDefault()
          void handleSave()
        }}
      >
        <label htmlFor={nameInputId} className="text-muted-foreground">
          {t('Display name')}
        </label>
        <div className="flex flex-wrap items-center gap-row">
          <input
            id={nameInputId}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value)
              setStatus(null)
            }}
            aria-invalid={invalidDraft ? true : undefined}
            className={cn(controlField, 'h-9 sm:w-72')}
          />
          <button type="submit" disabled={isSaving || unchanged} className={controlPrimaryButton}>
            {isSaving && <Loader2 className="animate-spin" aria-hidden="true" />}
            {t('Save display name')}
          </button>
        </div>
        {invalidDraft && <span className="text-destructive">{t(invalidDraft)}</span>}
        {status && (
          <span
            role={status.type === 'error' ? 'alert' : 'status'}
            className={status.type === 'error' ? 'text-destructive' : 'text-muted-foreground'}
          >
            {status.type === 'success'
              ? t('Display name updated.')
              : explainError(status.cause, t) || t('Failed to update the display name.')}
          </span>
        )}
      </form>
    </PageSection>
  )
}
