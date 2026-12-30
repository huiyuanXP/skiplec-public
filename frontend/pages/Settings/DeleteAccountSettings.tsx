import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Loader2, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { useAuth } from '../../contexts/AuthContext'
import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { AccountDeletionStatus } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlButton, controlDangerButton, controlField, controlQuietButton } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { Tooltip } from '@/components/ui/Tooltip'

const statusLineClass = 'text-sm text-muted-foreground'
const errorLineClass = 'text-sm text-destructive'
const dialogErrorClass = 'rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive'

type DeletionState =
  | { status: 'loading' }
  | { status: 'error'; cause: unknown }
  | { status: 'ready'; info: AccountDeletionStatus }

type RequestFailure = { cause: unknown }

function formatDate(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export function DeleteAccountSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const { user, logout, setDeletionPurgeAfter } = useAuth()
  const [deletion, setDeletion] = useState<DeletionState>({ status: 'loading' })
  const [confirmation, setConfirmation] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<RequestFailure | null>(null)
  const [signedOutNotice, setSignedOutNotice] = useState(false)
  const [cancelBusy, setCancelBusy] = useState(false)
  const [cancelError, setCancelError] = useState<RequestFailure | null>(null)
  const [cancelNotice, setCancelNotice] = useState<string | null>(null)

  const deletionRef = useRef(0)
  const deleteActionRef = useRef(0)
  const cancelRef = useRef(0)

  useEffect(
    () => () => {
      deletionRef.current += 1
      deleteActionRef.current += 1
      cancelRef.current += 1
    },
    [],
  )

  const loadDeletion = useCallback(async (): Promise<void> => {
    const runId = ++deletionRef.current
    setDeletion({ status: 'loading' })
    try {
      const info = await apiService.getAccountDeletion()
      if (runId !== deletionRef.current) return
      setDeletion({ status: 'ready', info })
      setDeletionPurgeAfter(info.scheduled ? info.purge_after : null)
    } catch (error) {
      if (runId !== deletionRef.current) return
      setDeletion({ status: 'error', cause: error })
    }
  }, [setDeletionPurgeAfter])

  useEffect(() => {
    void loadDeletion()
    return () => {
      deletionRef.current += 1
    }
  }, [loadDeletion])

  const contextPurgeAfter = user?.deletionPurgeAfter ?? null
  const lastPurgeAfterRef = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    const previous = lastPurgeAfterRef.current
    lastPurgeAfterRef.current = contextPurgeAfter
    if (
      previous &&
      !contextPurgeAfter &&
      deletion.status === 'ready' &&
      deletion.info.scheduled
    ) {
      setDeletion({
        status: 'ready',
        info: { scheduled: false, requested_at: null, purge_after: null, days_left: null },
      })
      setSignedOutNotice(false)
      setCancelNotice(t('Account deletion cancelled. Your account stays active.'))
    }
  }, [contextPurgeAfter, deletion, t])

  async function handleConfirmDeletion(): Promise<void> {
    if (deleteBusy || confirmation === null) return
    setDeleteBusy(true)
    setDeleteError(null)
    const runId = ++deleteActionRef.current
    try {
      const result = await apiService.requestAccountDeletion(confirmation.trim())
      if (runId !== deleteActionRef.current) return
      setConfirmation(null)
      setDeletion({
        status: 'ready',
        info: {
          scheduled: true,
          requested_at: result.requested_at,
          purge_after: result.purge_after,
          days_left: null,
        },
      })
      setDeletionPurgeAfter(result.purge_after)
      setCancelError(null)
      setCancelNotice(null)
      if (logout) {
        setSignedOutNotice(true)
        logout()
      } else {
        setSignedOutNotice(false)
      }
    } catch (error) {
      if (runId !== deleteActionRef.current) return
      setDeleteError({ cause: error })
    } finally {
      if (runId === deleteActionRef.current) setDeleteBusy(false)
    }
  }

  async function handleCancelDeletion(): Promise<void> {
    if (cancelBusy) return
    setCancelBusy(true)
    setCancelError(null)
    setCancelNotice(null)
    const runId = ++cancelRef.current
    try {
      await apiService.cancelAccountDeletion()
      if (runId !== cancelRef.current) return
      setDeletion({
        status: 'ready',
        info: { scheduled: false, requested_at: null, purge_after: null, days_left: null },
      })
      setDeletionPurgeAfter(null)
      setSignedOutNotice(false)
      setCancelNotice(t('Account deletion cancelled. Your account stays active.'))
    } catch (error) {
      if (runId !== cancelRef.current) return
      setCancelError({ cause: error })
    } finally {
      if (runId === cancelRef.current) setCancelBusy(false)
    }
  }

  const confirmationEmail = user?.email?.trim() ?? ''
  const confirmationUsername = user?.username?.trim() ?? ''
  const confirmationTarget = confirmationEmail || confirmationUsername
  const confirmationKind: 'email' | 'username' = confirmationEmail ? 'email' : 'username'

  if (!active) return null

  const cancelAlert = cancelError && (
    <p role="alert" className={errorLineClass}>
      {cancelError.cause instanceof ApiError && cancelError.cause.statusCode === 401
        ? t('Your session ended. Sign in again to cancel the deletion.')
        : explainError(cancelError.cause, t) || t('Could not cancel the deletion.')}
    </p>
  )

  return (
    <>
      <PageSection
        title={t('Delete account')}
        note={t('Permanently removes your account and all its data.')}
      >
        {confirmation && <SectionNotice kind="unsaved" />}
        {(deletion.status === 'error' || cancelError || deleteError) && <SectionNotice kind="failed" />}
        {signedOutNotice && (
          <p role="status" className="text-sm text-foreground">
            {t('Your account is scheduled for deletion. Sign in again before the purge date and cancel the deletion to keep your account.')}
          </p>
        )}

        {deletion.status === 'loading' && (
          <div role="status" className={cn(statusLineClass, 'flex items-center gap-2')}>
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            <span>{t('Loading account status...')}</span>
          </div>
        )}

        {deletion.status === 'error' && (
          <div className="flex flex-wrap items-center gap-row">
            <p role="alert" className={errorLineClass}>
              {explainError(deletion.cause, t) || t('Could not load the account deletion status.')}
            </p>
            <button type="button" onClick={() => void loadDeletion()} className={controlButton}>
              {t('Retry')}
            </button>
          </div>
        )}

        {deletion.status === 'ready' && deletion.info.scheduled && (
          <>
            <div className="grid gap-tight">
              {(() => {
                const purgeDate = formatDate(deletion.info.purge_after)
                const daysLeft = deletion.info.days_left
                return (
                  <p className="text-sm text-foreground">
                    {purgeDate && daysLeft !== null
                      ? t('Account deletion is scheduled for {{date}}. {{days}} days remain before the account and its data are permanently deleted.', {
                          date: purgeDate,
                          days: daysLeft,
                        })
                      : purgeDate
                        ? t('Account deletion is scheduled for {{date}}.', { date: purgeDate })
                        : t('Account deletion is scheduled.')}
                  </p>
                )
              })()}
              <p className={statusLineClass}>
                {logout
                  ? t('Sign in again during the grace period and cancel the deletion to keep your account.')
                  : t('Cancel the deletion during the grace period to keep your account.')}
              </p>
            </div>
            {cancelNotice && (
              <p role="status" className={statusLineClass}>
                {cancelNotice}
              </p>
            )}
            {cancelAlert}
            <div>
              <button
                type="button"
                onClick={() => void handleCancelDeletion()}
                disabled={cancelBusy}
                aria-busy={cancelBusy}
                className={controlButton}
              >
                {cancelBusy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                {t('Cancel deletion')}
              </button>
            </div>
          </>
        )}

        {deletion.status === 'ready' && !deletion.info.scheduled && (
          <>
            <p className={statusLineClass}>
              {logout
                ? t('Deleting your account starts a 7-day grace period. You can sign in again during that time to cancel it.')
                : t('Deleting your account starts a 7-day grace period. You can cancel it during that time.')}
            </p>
            {cancelNotice && (
              <p role="status" className={statusLineClass}>
                {cancelNotice}
              </p>
            )}
            {cancelAlert}
            <div>
              <button
                type="button"
                onClick={() => {
                  setDeleteError(null)
                  setConfirmation('')
                }}
                className={cn(controlQuietButton, '-ml-2 text-destructive hover:text-destructive')}
              >
                {t('Delete account…')}
              </button>
            </div>
          </>
        )}
      </PageSection>

      {confirmation !== null && (
        <DeleteAccountDialog
          value={confirmation}
          onChange={setConfirmation}
          target={confirmationTarget}
          targetKind={confirmationKind}
          signsOut={logout !== null}
          busy={deleteBusy}
          error={deleteError}
          onCancel={() => {
            if (deleteBusy) return
            setConfirmation(null)
            setDeleteError(null)
          }}
          onConfirm={() => void handleConfirmDeletion()}
        />
      )}
    </>
  )
}

function DeleteAccountDialog({
  value,
  onChange,
  target,
  targetKind,
  signsOut,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  value: string
  onChange: (value: string) => void
  target: string
  targetKind: 'email' | 'username'
  signsOut: boolean
  busy: boolean
  error: RequestFailure | null
  onCancel: () => void
  onConfirm: () => void
}): JSX.Element {
  const { t } = useTranslation()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const expected = target.trim().toLowerCase()
  const matches = expected.length > 0 && value.trim().toLowerCase() === expected

  useLayoutEffect(() => {
    const modal = dialogRef.current
    modal?.showModal()
    inputRef.current?.focus()
    return () => modal?.close()
  }, [])

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="delete-account-title"
      aria-describedby="delete-account-description"
      onCancel={(event) => {
        event.stopPropagation()
        event.preventDefault()
        if (!busy) onCancel()
      }}
      onClose={() => {
        if (busy) dialogRef.current?.showModal()
      }}
      className="m-auto w-[min(30rem,92vw)] rounded-lg bg-popover p-6 text-foreground shadow-lg ring-1 ring-border backdrop:bg-black/40"
    >
      <h2 id="delete-account-title" className="font-serif text-xl">
        {t('Delete account?')}
      </h2>
      <div id="delete-account-description" className="mt-3 grid gap-2 text-sm text-muted-foreground">
        <p>
          {t('Your account enters a 7-day grace period before it is permanently deleted. Notes, courses, files, conversations and settings are erased when the grace period ends.')}
        </p>
        <p>
          {signsOut
            ? t('Signing out takes effect immediately: existing sessions and access tokens stop working, and public share links stop working right away.')
            : t('Public share links stop working right away.')}
        </p>
        <p>
          {signsOut
            ? t('Sign in again during the grace period and cancel the deletion to keep your account.')
            : t('Cancel the deletion during the grace period to keep your account.')}
        </p>
      </div>
      <form
        className="mt-5 grid gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (matches && !busy) onConfirm()
        }}
      >
        <label htmlFor="delete-account-confirmation" className="text-sm text-foreground">
          {targetKind === 'email'
            ? t('Type your email address {{target}} to confirm', { target })
            : t('Type your username {{target}} to confirm', { target })}
        </label>
        <input
          id="delete-account-confirmation"
          ref={inputRef}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          className={cn(controlField, 'h-9')}
        />
        {error && (
          <p role="alert" className={dialogErrorClass}>
            {explainError(error.cause, t) || t('Could not schedule account deletion.')}
          </p>
        )}
        <div className="mt-3 flex justify-end gap-3">
          <Tooltip>
            <button type="button" className={controlButton} disabled={busy} onClick={onCancel}>
              {t('Cancel')}
            </button>
          </Tooltip>
          <Tooltip>
            <button type="submit" className={controlDangerButton} disabled={!matches || busy}>
              {busy ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <Trash2 className="size-4" aria-hidden="true" />}
              {busy ? t('Deleting...') : t('Permanently delete account')}
            </button>
          </Tooltip>
        </div>
      </form>
    </dialog>
  )
}
