import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlButton, focusRing, rowList } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { noteLabel } from '@/components/sidebarNotes'
import { NoteEditDiffDialog } from '../../components/ChatInterface/NoteEditDiffDialog'
import { ApiError } from '../../services/api'
import {
  fetchNoteHistory,
  fetchNoteVersion,
  restoreNoteVersion,
  type NoteRestoreResult,
  type NoteVersionDetail,
  type NoteVersionSummary,
} from '../../services/noteContentService'
import { captureError } from '../../lib/errors'
import type { HtmlNoteView } from './types'
import { contentLabel } from '@/lib/contentLabel'

interface NoteHistoryDialogProps {
  selectedNote: HtmlNoteView | null
  isOpen: boolean
  /** Current editor text, used as the "before" side of the version diff. */
  currentContent: string
  /** Current note version sent with the restore request for optimistic locking. */
  currentVersion: number
  onClose: () => void
  onRestored: (taskId: string, result: NoteRestoreResult) => void
}

const SOURCE_LABELS: Record<string, string> = {
  edit: 'Edit',
  enrichment: 'Enrichment',
  restore: 'Restore',
  rename: 'Rename',
  generate: 'Generate',
  import: 'Import',
  replace: 'Replace',
  agent: 'Submitted by an agent',
}

function formatTime(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(date)
  } catch {
    return date.toLocaleString()
  }
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Saved versions of the open note with a diff against the current text before restoring one. */
export function NoteHistoryDialog({
  selectedNote,
  isOpen,
  currentContent,
  currentVersion,
  onClose,
  onRestored,
}: NoteHistoryDialogProps): JSX.Element | null {
  const { t } = useTranslation()
  const tRef = useRef(t)
  tRef.current = t
  const taskId = selectedNote?.taskId ?? null
  const taskIdRef = useRef<string | null>(taskId)
  taskIdRef.current = taskId
  const isOpenRef = useRef(isOpen)
  isOpenRef.current = isOpen
  const listRequestRef = useRef(0)
  const loadMoreRequestRef = useRef(0)
  const versionRequestRef = useRef(0)
  const restoreRequestRef = useRef(0)
  const [reloadToken, setReloadToken] = useState(0)
  const [versions, setVersions] = useState<NoteVersionSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loadingVersionId, setLoadingVersionId] = useState<string | null>(null)
  const [versionError, setVersionError] = useState<string | null>(null)
  const [selectedVersion, setSelectedVersion] = useState<NoteVersionDetail | null>(null)
  const [restoring, setRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState<string | null>(null)

  const isMarkdownNote = selectedNote?.noteType === 'markdown'

  useEffect(() => {
    if (!isOpen || !taskId || !isMarkdownNote) {
      listRequestRef.current += 1
      loadMoreRequestRef.current += 1
      versionRequestRef.current += 1
      restoreRequestRef.current += 1
      return
    }
    const requestId = ++listRequestRef.current
    loadMoreRequestRef.current += 1
    const requestedTaskId = taskId
    versionRequestRef.current += 1
    restoreRequestRef.current += 1
    let cancelled = false
    setVersions([])
    setLoading(true)
    setLoadingMore(false)
    setHasMore(false)
    setNextOffset(null)
    setLoadMoreError(null)
    setError(null)
    setLoadingVersionId(null)
    setVersionError(null)
    setSelectedVersion(null)
    setRestoring(false)
    setRestoreError(null)

    fetchNoteHistory(taskId, 0)
      .then((page) => {
        if (
          cancelled ||
          !isOpenRef.current ||
          requestId !== listRequestRef.current ||
          taskIdRef.current !== requestedTaskId
        )
          return
        setVersions(page.versions)
        setHasMore(page.has_more)
        setNextOffset(page.next_offset)
      })
      .catch((loadError: unknown) => {
        if (
          cancelled ||
          !isOpenRef.current ||
          requestId !== listRequestRef.current ||
          taskIdRef.current !== requestedTaskId
        )
          return
        if (!(loadError instanceof ApiError)) captureError(loadError, 'note-history-load')
        setError(tRef.current('Could not load version history.'))
      })
      .finally(() => {
        if (
          cancelled ||
          !isOpenRef.current ||
          requestId !== listRequestRef.current ||
          taskIdRef.current !== requestedTaskId
        )
          return
        setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [isOpen, taskId, isMarkdownNote, reloadToken])

  useEffect(
    () => () => {
      isOpenRef.current = false
      listRequestRef.current += 1
      loadMoreRequestRef.current += 1
      versionRequestRef.current += 1
      restoreRequestRef.current += 1
    },
    [],
  )

  if (!isOpen || !selectedNote || !taskId || selectedNote.noteType !== 'markdown') return null
  const title = noteLabel(selectedNote)

  const openVersion = async (version: NoteVersionSummary): Promise<void> => {
    const requestId = ++versionRequestRef.current
    const requestedTaskId = taskId
    setLoadingVersionId(version.id)
    setVersionError(null)
    setRestoreError(null)
    try {
      const detail = await fetchNoteVersion(requestedTaskId, version.id)
      if (!isOpenRef.current || requestId !== versionRequestRef.current || taskIdRef.current !== requestedTaskId) return
      setSelectedVersion(detail)
    } catch (loadError) {
      if (!isOpenRef.current || requestId !== versionRequestRef.current || taskIdRef.current !== requestedTaskId) return
      if (loadError instanceof ApiError && loadError.statusCode === 404) {
        setVersionError(t('This version is no longer available.'))
      } else {
        if (!(loadError instanceof ApiError)) captureError(loadError, 'note-history-version')
        setVersionError(t('Could not load this version.'))
      }
    } finally {
      if (isOpenRef.current && requestId === versionRequestRef.current && taskIdRef.current === requestedTaskId) {
        setLoadingVersionId(null)
      }
    }
  }

  const closeDiff = (): void => {
    if (restoring) return
    versionRequestRef.current += 1
    setSelectedVersion(null)
    setVersionError(null)
    setRestoreError(null)
    setLoadingVersionId(null)
  }

  const handleRestore = async (): Promise<void> => {
    if (!selectedVersion || restoring) return
    const requestId = ++restoreRequestRef.current
    const requestedTaskId = taskId
    setRestoring(true)
    setRestoreError(null)
    try {
      const result = await restoreNoteVersion(requestedTaskId, selectedVersion.id, currentVersion)
      // The restore already changed the server; let the page decide by task id whether the open
      // editor still needs the restored text even if this dialog was closed or unmounted meanwhile.
      onRestored(requestedTaskId, result)
    } catch (restoreFailure) {
      if (!isOpenRef.current || requestId !== restoreRequestRef.current || taskIdRef.current !== requestedTaskId) return
      if (restoreFailure instanceof ApiError && restoreFailure.statusCode === 409) {
        setRestoreError(t('This note changed while you were reviewing versions. Reopen version history and try again.'))
      } else if (restoreFailure instanceof ApiError && restoreFailure.statusCode === 404) {
        setRestoreError(t('This version is no longer available.'))
      } else if (restoreFailure instanceof ApiError && restoreFailure.statusCode === 400) {
        setRestoreError(t('This version has a different note format and cannot be restored.'))
      } else if (restoreFailure instanceof ApiError && restoreFailure.statusCode === 503) {
        setRestoreError(t('The note is busy. Try restoring again shortly.'))
      } else {
        if (!(restoreFailure instanceof ApiError)) captureError(restoreFailure, 'note-history-restore')
        setRestoreError(t('Could not restore this version.'))
      }
    } finally {
      if (isOpenRef.current && requestId === restoreRequestRef.current) setRestoring(false)
    }
  }

  const loadMore = async (): Promise<void> => {
    if (loadingMore || !hasMore || nextOffset === null) return
    const requestId = ++loadMoreRequestRef.current
    const requestedTaskId = taskId
    const listRequestId = listRequestRef.current
    setLoadingMore(true)
    setLoadMoreError(null)
    try {
      const page = await fetchNoteHistory(requestedTaskId, nextOffset)
      if (
        !isOpenRef.current ||
        requestId !== loadMoreRequestRef.current ||
        listRequestId !== listRequestRef.current ||
        taskIdRef.current !== requestedTaskId
      )
        return
      setVersions((current) => {
        const seen = new Set(current.map((item) => item.id))
        return [...current, ...page.versions.filter((item) => !seen.has(item.id))]
      })
      setHasMore(page.has_more)
      setNextOffset(page.next_offset)
    } catch (loadError) {
      if (
        !isOpenRef.current ||
        requestId !== loadMoreRequestRef.current ||
        listRequestId !== listRequestRef.current ||
        taskIdRef.current !== requestedTaskId
      )
        return
      if (!(loadError instanceof ApiError)) captureError(loadError, 'note-history-load-more')
      setLoadMoreError(tRef.current('Could not load more versions.'))
    } finally {
      if (isOpenRef.current && requestId === loadMoreRequestRef.current) setLoadingMore(false)
    }
  }

  if (selectedVersion) {
    return (
      <NoteEditDiffDialog
        original={currentContent}
        suggestion={selectedVersion.content}
        variant="note"
        title={t('Restore this version?')}
        description={t(
          'This version was saved {{time}}. Restoring replaces your current note and first saves the current text as a new version. Closing leaves the note unchanged.',
          { time: formatTime(selectedVersion.created_at) },
        )}
        acceptLabel={t('Restore version')}
        rejectLabel={t('Close')}
        busyLabel={t('Restoring…')}
        busy={restoring}
        message={restoreError}
        onAccept={() => void handleRestore()}
        onReject={closeDiff}
      />
    )
  }

  return createPortal(
    <ModalFrame
      title={t('Version history')}
      className="max-w-xl"
      busy={restoring}
      onClose={onClose}
    >
      {!loading && (
        <p {...contentLabel(title)} className="mb-tight truncate text-sm text-muted-foreground">
          {title}
        </p>
      )}
      {loading && (
        <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          {t('Loading versions…')}
        </div>
      )}
      {!loading && error && (
        <div className="flex flex-col items-center gap-3 py-8 text-center">
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
          <Tooltip>
            <button type="button" onClick={() => setReloadToken((value) => value + 1)} className={controlButton}>
              {t('Retry')}
            </button>
          </Tooltip>
        </div>
      )}
      {!loading && !error && versionError && (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {versionError}
        </p>
      )}
      {!loading && !error && versions.length === 0 && (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {t('No saved versions yet. Versions are saved as you edit.')}
        </p>
      )}
      {!loading && !error && versions.length > 0 && (
        <ul className={rowList}>
          {versions.map((version) => {
            const loadingThis = loadingVersionId === version.id
            return (
              <li key={version.id}>
                <Tooltip>
                  <button
                    type="button"
                    disabled={loadingVersionId !== null}
                    onClick={() => void openVersion(version)}
                    className={`${focusRing} flex w-full items-center justify-between gap-row rounded-md px-1 py-row text-left text-sm transition-colors hover:bg-foreground/[0.04] focus-visible:ring-inset disabled:opacity-60`}
                  >
                    <span className="sr-only">{t('View')}</span>
                    <span className="min-w-0">
                      <span className="block font-medium text-foreground">{formatTime(version.created_at)}</span>
                      <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                        {t(SOURCE_LABELS[version.source] ?? version.source)} · {formatSize(version.size)}
                      </span>
                    </span>
                    {loadingThis && (
                      <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
                    )}
                  </button>
                </Tooltip>
              </li>
            )
          })}
        </ul>
      )}
      {!loading && !error && versions.length > 0 && loadMoreError && (
        <p role="alert" className="mt-3 text-center text-sm text-destructive">
          {loadMoreError}
        </p>
      )}
      {!loading && !error && versions.length > 0 && hasMore && (
        <div className="mt-3 flex justify-center">
          <Tooltip>
            <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className={controlButton}>
              {loadingMore ? t('Loading more versions…') : t('Load more versions')}
            </button>
          </Tooltip>
        </div>
      )}
    </ModalFrame>,
    document.body,
  )
}
