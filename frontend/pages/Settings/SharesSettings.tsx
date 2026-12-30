import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { explainFailure } from '@/lib/providerErrors'
import { apiService, type NoteShareStatus } from '@/services/api'
import { isShareUsable } from '@/lib/shareStatus'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlButton, controlPrimaryButton, controlQuietButton, rowList } from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/EmptyState'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import { cn } from '@/lib/utils'
import { RevokeShareDialog } from '../SharedNote/RevokeShareDialog'
import { contentLabel } from '@/lib/contentLabel'

/** The label of a link that needs attention; a working link carries none. */
function shareStatusLabel(row: NoteShareStatus, unverified: boolean): string | null {
  if (row.is_revoked) return 'No longer active'
  if (!isShareUsable(row)) return 'Expired'
  return unverified ? 'Not verified' : null
}

type StaleReason = { cause: unknown } | 'changed'

export function SharesSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const [rows, setRows] = useState<NoteShareStatus[]>()
  const [pending, setPending] = useState<NoteShareStatus>()
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  // Why the rows on screen may be outdated; holds until a list loads.
  const [staleReason, setStaleReason] = useState<StaleReason>()
  // Rows the server confirmed one by one since the list went stale.
  const [confirmedIds, setConfirmedIds] = useState<string[]>([])
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState<{ key: string; cause?: unknown }>()
  const [notice, setNotice] = useState('')
  const busyRef = useRef(false)

  // The section stays mounted, so every visit reloads. An action in flight owns the rows until it settles.
  useEffect(() => {
    if (!active || busyRef.current) return
    let current = true
    setLoading(true)
    // An action that settled while the reader was away spoke about the rows being replaced.
    setNotice('')
    apiService
      .listShares()
      .then((data) => {
        if (!current) return
        setRows(data)
        setStaleReason(undefined)
        // A fresh list supersedes any message about the rows it replaces.
        setError(undefined)
      })
      .catch((cause) => {
        if (!current) return
        // A share known to have changed says more than another failed load.
        setStaleReason((reason) => (reason === 'changed' ? reason : { cause }))
        setConfirmedIds([])
      })
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [active, attempt])

  useEffect(() => {
    if (active) return
    setPending(undefined)
    setError(undefined)
    setNotice('')
  }, [active])

  async function refreshChangedShare(row: NoteShareStatus) {
    const invalidate = (item: NoteShareStatus) =>
      item.share_id === row.share_id ? { ...item, is_active: false, is_revoked: true } : item
    setRows((items) => items?.map(invalidate))
    try {
      const latest = await apiService.listShares()
      setRows(latest.map(invalidate))
      setStaleReason(undefined)
      setError({ key: 'This share changed. The latest status is shown.' })
    } catch {
      setStaleReason('changed')
      setConfirmedIds([])
    }
  }

  async function run(row: NoteShareStatus, action: 'copy' | 'renew' | 'revoke') {
    busyRef.current = true
    setBusy(true)
    setError(undefined)
    setNotice('')
    try {
      if (action === 'copy') {
        if (!isShareUsable(row)) {
          setError({ key: 'This share is no longer active.' })
          return
        }
        await navigator.clipboard.writeText(window.location.origin + row.share_path)
        setNotice('Link copied')
      } else if (action === 'renew') {
        const updated = await apiService.createShare(row.task_id, 30, row.share_id)
        setRows((items) => items?.map((item) => (item.share_id === row.share_id ? updated : item)))
        setConfirmedIds((ids) => [...ids, updated.share_id])
        setNotice('Link extended by 30 days')
      } else {
        await apiService.disableShare(row.task_id, row.share_id)
        setRows((items) => items?.filter((item) => item.share_id !== row.share_id))
        setNotice('Link revoked')
      }
    } catch (err) {
      if ((err as { statusCode?: number })?.statusCode === 404) {
        setNotice('')
        await refreshChangedShare(row)
        return
      }
      setError({
        key: { copy: 'Could not copy link.', renew: 'Could not renew link.', revoke: 'Could not revoke link.' }[action],
        cause: err,
      })
    } finally {
      busyRef.current = false
      setBusy(false)
      setPending(undefined)
    }
  }

  if (!active) return null

  const locked = busy || loading

  return (
    <PageSection title={t('Shared by me')} titleHidden note={t('Anyone with an active link can read the note.')}>
      {(error || staleReason) && <SectionNotice kind="failed" />}
      <div className="grid gap-row">
        {/* Stays mounted for announcements and leaves the grid flow while silent, so it takes no gap. */}
        <div role="status" className={notice ? 'text-sm' : 'sr-only'}>
          {notice ? t(notice) : null}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {'cause' in error ? explainFailure(error.key, error.cause, t) : t(error.key)}
          </p>
        )}
        {staleReason && (
          <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
            <span>
              {staleReason === 'changed'
                ? t('This share changed. Retry to see the latest links.')
                : explainFailure('Could not load shares.', staleReason.cause, t)}
            </span>
            <Tooltip>
              <button
                type="button"
                disabled={locked}
                onClick={() => setAttempt((value) => value + 1)}
                className={controlButton}
              >
                {t(loading ? 'Loading…' : 'Retry')}
              </button>
            </Tooltip>
          </div>
        )}
        {!staleReason && (!rows || (loading && rows.length === 0)) && (
          <p className="text-sm text-muted-foreground">{t('Loading…')}</p>
        )}
        {rows?.length === 0 && !loading && !staleReason && (
          <EmptyState
            title={t('No shared notes yet')}
            action={
              <Link to="/html-notes" className={controlPrimaryButton}>
                {t('Go to notes')}
              </Link>
            }
          >
            {t('Open a note and choose Share under More actions in its title row to create a link.')}
          </EmptyState>
        )}
        {rows && rows.length > 0 && (
          <ul className={rowList}>
            {rows.map((row) => {
              const usable = isShareUsable(row)
              // Copying hands out a link with no server check, so it waits for confirmation; renew and revoke are checked there.
              const unverified = staleReason !== undefined && !confirmedIds.includes(row.share_id)
              const status = shareStatusLabel(row, unverified)
              return (
                <li key={row.share_id} className="flex flex-wrap items-center justify-between gap-row py-3">
                  <div className="grid min-w-0 gap-tight">
                    <div className="flex items-center gap-2">
                      <h3 {...contentLabel(row.title)} className="min-w-0 break-words text-sm font-medium">
                        {row.title}
                      </h3>
                      {status && (
                        <span
                          className={cn(
                            'shrink-0 rounded-sm bg-foreground/[0.06] px-1.5 py-0.5 text-xs',
                            usable ? 'text-muted-foreground' : 'text-destructive',
                          )}
                        >
                          {t(status)}
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {t('Created')} {new Date(row.created_at).toLocaleDateString()} · {t('Visits')} {row.visit_count}
                      {row.expires_at && !row.is_revoked ? (
                        <>
                          {' '}
                          · {t(usable ? 'Expires' : 'Expired')} {new Date(row.expires_at).toLocaleDateString()}
                        </>
                      ) : (
                        usable && <> · {t('Never expires')}</>
                      )}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Tooltip>
                      <button
                        type="button"
                        className={controlButton}
                        disabled={locked || unverified || !usable}
                        onClick={() => run(row, 'copy')}
                      >
                        {t('Copy link')}
                      </button>
                    </Tooltip>
                    {row.expires_at !== null && !row.is_revoked && (
                      <Tooltip>
                        <button
                          type="button"
                          className={controlQuietButton}
                          disabled={locked}
                          onClick={() => run(row, 'renew')}
                        >
                          {t('Renew 30 days')}
                        </button>
                      </Tooltip>
                    )}
                    <Tooltip>
                      <button type="button" className={controlQuietButton} disabled={locked} onClick={() => setPending(row)}>
                        {t('Revoke')}
                      </button>
                    </Tooltip>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      {pending && (
        <RevokeShareDialog
          title={pending.title}
          busy={busy}
          cancel={() => setPending(undefined)}
          confirm={() => run(pending, 'revoke')}
        />
      )}
    </PageSection>
  )
}
