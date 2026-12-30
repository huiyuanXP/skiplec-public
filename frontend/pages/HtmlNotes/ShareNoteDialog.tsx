import { Tooltip } from '@/components/ui/Tooltip'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainFailure } from '@/lib/providerErrors'
import { noteLabel } from '@/components/sidebarNotes'
import {
  controlButton,
  controlDangerButton,
  controlPrimaryButton,
  controlQuietButton,
  controlSegmentButton,
  controlSegmentTrack,
} from '@/components/ui/controls'
import { HtmlNoteView } from './types'
import { ApiError, apiService, type NoteShareStatus } from '../../services/api'
import { captureError } from '../../lib/errors'
import { isShareUsable } from '../../lib/shareStatus'
import { contentLabel } from '@/lib/contentLabel'

interface ShareNoteDialogProps {
  selectedNote: HtmlNoteView | null
  isOpen: boolean
  onClose: () => void
}

const DURATION_OPTIONS = [
  { value: 1, label: '1 day' },
  { value: 7, label: '7 days' },
  { value: 30, label: '30 days' },
] as const

async function loadShare(taskId: string) {
  try {
    const status = await apiService.getShareStatus(taskId)
    return status.is_revoked ? null : status
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) return null
    throw error
  }
}

export function ShareNoteDialog({ selectedNote, isOpen, onClose }: ShareNoteDialogProps): JSX.Element | null {
  const { t } = useTranslation()
  const [durationDays, setDurationDays] = useState<number>(7)
  const [shareStatus, setShareStatus] = useState<NoteShareStatus | null>()
  const [isLoading, setIsLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState<{ key: string; cause?: unknown } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [copied, setCopied] = useState(false)

  const shareUrl = useMemo(() => {
    if (!shareStatus) return ''
    if (typeof window === 'undefined') return shareStatus.share_path
    return `${window.location.origin}${shareStatus.share_path}`
  }, [shareStatus])

  const isPermanent = shareStatus?.expires_at === null
  const usable = !!shareStatus && isShareUsable(shareStatus)

  const taskId = selectedNote?.taskId
  useEffect(() => {
    if (!isOpen || !taskId) return

    let cancelled = false
    setError(null)
    setCopied(false)
    setShareStatus(undefined)
    setIsLoading(true)

    loadShare(taskId)
      .then((status) => {
        if (!cancelled) setShareStatus(status)
      })
      .catch((cause) => {
        if (!cancelled) setError({ key: 'Could not load shares.', cause })
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [isOpen, taskId, reload])

  if (!isOpen || !selectedNote) return null
  const title = noteLabel(selectedNote)

  const refreshChangedShare = async (id: string) => {
    setShareStatus(undefined)
    setCopied(false)
    try {
      setShareStatus(await loadShare(id))
      setError({ key: 'This share changed. The latest status is shown.' })
    } catch (cause) {
      setError({ key: 'Could not load shares.', cause })
    }
  }

  const handleCreateShare = async (): Promise<void> => {
    setIsLoading(true)
    setError(null)
    try {
      const status = await apiService.createShare(selectedNote.taskId, durationDays, shareStatus?.share_id)
      setShareStatus(status)
    } catch (err) {
      if (shareStatus && err instanceof ApiError && err.statusCode === 404) {
        await refreshChangedShare(selectedNote.taskId)
        return
      }
      captureError(err, 'share-note-create')
      setError({ key: shareStatus ? 'Could not renew link.' : 'Failed to create share link.', cause: err })
    } finally {
      setIsLoading(false)
    }
  }

  const handleDisableShare = async (): Promise<void> => {
    if (!shareStatus) return
    setIsLoading(true)
    setError(null)
    try {
      await apiService.disableShare(selectedNote.taskId, shareStatus.share_id)
      setShareStatus(null)
      setCopied(false)
    } catch (err) {
      if (err instanceof ApiError && err.statusCode === 404) {
        await refreshChangedShare(selectedNote.taskId)
        return
      }
      captureError(err, 'share-note-disable')
      setError({ key: 'Failed to disable share link.', cause: err })
    } finally {
      setConfirming(false)
      setIsLoading(false)
    }
  }

  const handleCopy = async (): Promise<void> => {
    if (!shareUrl || !shareStatus) return
    if (!isShareUsable(shareStatus)) {
      setCopied(false)
      setError({ key: 'This share is no longer active.' })
      return
    }
    setError(null)
    setIsLoading(true)
    try {
      await navigator.clipboard.writeText(shareUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      captureError(err, 'share-note-copy')
      setError({ key: 'Failed to copy share link.', cause: err })
    } finally {
      setIsLoading(false)
    }
  }

  return (
    <>
      <ModalFrame title={t('Share note')} onClose={onClose} busy={isLoading && shareStatus !== undefined}>
        <div className="space-y-row text-sm">
          {isLoading && shareStatus === undefined ? (
            <p role="status" className="text-muted-foreground">
              {t('Loading…')}
            </p>
          ) : shareStatus === undefined ? (
            <Tooltip>
              <button type="button" className={controlButton} onClick={() => setReload((value) => value + 1)}>
                {t('Retry')}
              </button>
            </Tooltip>
          ) : (
            <>
              {shareStatus && (
                <>
                  <div className="flex items-center gap-row">
                    {usable ? (
                      <p className="ph-no-capture min-w-0 flex-1 break-all">{shareUrl}</p>
                    ) : (
                      <span className="flex-1 text-destructive">{t('Expired')}</span>
                    )}
                    <Tooltip>
                      <button
                        type="button"
                        onClick={handleCopy}
                        disabled={!usable || isLoading}
                        className={usable ? controlPrimaryButton : controlQuietButton}
                      >
                        {copied ? t('Copied') : t('Copy link')}
                      </button>
                    </Tooltip>
                  </div>
                  <div className="flex flex-wrap gap-x-row gap-y-tight text-xs text-muted-foreground">
                    <span>
                      {shareStatus.expires_at
                        ? `${t('Expires')} ${new Date(shareStatus.expires_at).toLocaleString()}`
                        : t('Never expires')}
                    </span>
                    <span>
                      {t('Visits')} {shareStatus.visit_count}
                    </span>
                  </div>
                </>
              )}
              <p className="text-muted-foreground">
                {t('Visitors can read the note. Chat, PDFs, images and video references require sign-in.')}
              </p>
              {!isPermanent && (
                <div className="flex flex-wrap items-center justify-between gap-row">
                  <span>{t('Share duration')}</span>
                  <div role="group" aria-label={t('Share duration')} className={controlSegmentTrack}>
                    {DURATION_OPTIONS.map(({ value, label }) => (
                      <Tooltip key={value}>
                        <button
                          type="button"
                          className={controlSegmentButton}
                          disabled={isLoading}
                          aria-pressed={value === durationDays}
                          onClick={() => setDurationDays(value)}
                        >
                          {t(label)}
                        </button>
                      </Tooltip>
                    ))}
                  </div>
                </div>
              )}
              <div className="flex flex-wrap justify-end gap-row pt-row">
                {shareStatus && (
                  <Tooltip>
                    <button
                      type="button"
                      onClick={() => setConfirming(true)}
                      disabled={isLoading}
                      className={controlQuietButton}
                    >
                      {t('Disable share')}
                    </button>
                  </Tooltip>
                )}
                {!isPermanent && (
                  <Tooltip>
                    <button
                      type="button"
                      onClick={handleCreateShare}
                      disabled={isLoading}
                      className={usable ? controlButton : controlPrimaryButton}
                    >
                      {shareStatus ? t('Extend link') : t('Create share link')}
                    </button>
                  </Tooltip>
                )}
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="text-destructive">
              {'cause' in error ? explainFailure(error.key, error.cause, t) : t(error.key)}
            </p>
          )}
        </div>
      </ModalFrame>
      {confirming && (
        <ModalFrame
          title={t('Revoke public link?')}
          className="max-w-md"
          busy={isLoading}
          onClose={() => setConfirming(false)}
          footer={
            <>
              <Tooltip>
                <button
                  type="button"
                  autoFocus
                  className={controlButton}
                  disabled={isLoading}
                  onClick={() => setConfirming(false)}
                >
                  {t('Cancel')}
                </button>
              </Tooltip>
              <Tooltip>
                <button type="button" className={controlDangerButton} disabled={isLoading} onClick={handleDisableShare}>
                  {t('Revoke link')}
                </button>
              </Tooltip>
            </>
          }
        >
          <p {...contentLabel(title)} className="break-words font-medium">
            {title}
          </p>
          <p className="mt-row text-sm text-muted-foreground">
            {t('This link will stop working permanently. Sharing again creates a new link.')}
          </p>
        </ModalFrame>
      )}
    </>
  )
}
