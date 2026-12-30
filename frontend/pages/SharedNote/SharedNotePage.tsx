import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { contentLanguage } from '@/lib/contentLanguage'
import { withBundledInlineFonts } from '@/lib/htmlNoteFonts'
import { explainError, explainFailure } from '../../lib/providerErrors'
import { SkipLecLogo } from '../../components/SkipLecLogo'
import { MarkdownRenderer } from '../../components/MarkdownRenderer'
import { apiService, type SharedNote } from '../../services/api'
import { ApiError } from '../../services/api/client'
import { useAuth } from '../../contexts/AuthContext'
import { captureError } from '../../lib/errors'
import { loginUrl } from '../../lib/loginRedirect'
import { sanitizeRichHtml } from '../../utils/markdownConverter'
import { controlButton, controlPrimaryButton, pageTitle } from '../../components/ui/controls'
import { cn } from '../../lib/utils'

const PENDING_IMPORT_KEY = 'skiplec.pending-share-import'
const PENDING_IMPORT_ROUTE = 'import'

function buildLoginRedirect(): string {
  return loginUrl(`/shared/${PENDING_IMPORT_ROUTE}`)
}

function takePendingShareImport(): string | null {
  try {
    const shareId = sessionStorage.getItem(PENDING_IMPORT_KEY)
    sessionStorage.removeItem(PENDING_IMPORT_KEY)
    return shareId
  } catch {
    return null
  }
}

function rememberPendingShareImport(shareId: string): void {
  try {
    sessionStorage.setItem(PENDING_IMPORT_KEY, shareId)
  } catch {
    // sessionStorage is unavailable: the login redirect still carries the tokenless marker.
  }
}

function buildImportedNotePath(taskId: string): string {
  return `/html-notes?importedTaskId=${encodeURIComponent(taskId)}`
}

const withoutSpaces = (text: string): string => text.replace(/\s+/g, '')

export function SharedNotePage(): JSX.Element {
  const { t, i18n } = useTranslation()
  const { shareId: routeShareId = '' } = useParams()
  const navigate = useNavigate()
  const location = useLocation()
  const { user, isLoading } = useAuth()
  const isPendingImportRoute = routeShareId === PENDING_IMPORT_ROUTE
  const [pendingShareId] = useState<string | null>(() => (isPendingImportRoute ? takePendingShareImport() : null))
  const shareId = isPendingImportRoute ? (pendingShareId ?? '') : routeShareId

  const [note, setNote] = useState<SharedNote | null>(null)
  const [deadLink, setDeadLink] = useState(false)
  const [loadError, setLoadError] = useState<{ cause: unknown } | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [isImporting, setIsImporting] = useState(false)
  const [importError, setImportError] = useState<{ cause: unknown } | null>(null)
  const autoImportStartedRef = useRef(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [titleInBody, setTitleInBody] = useState(false)

  const shouldAutoImport = useMemo(
    () => isPendingImportRoute || new URLSearchParams(location.search).get('import') === '1',
    [isPendingImportRoute, location.search],
  )

  useEffect(() => {
    if (isPendingImportRoute && !pendingShareId) {
      navigate('/', { replace: true })
    }
  }, [isPendingImportRoute, pendingShareId, navigate])
  const sanitizedSharedHtml = useMemo(() => {
    if (!note || note.note_type !== 'html') return ''
    return sanitizeRichHtml(withBundledInlineFonts(note.content))
  }, [note])

  // A note usually opens with its own title as the first heading; the page then leaves the title to the body.
  useLayoutEffect(() => {
    const heading = bodyRef.current?.querySelector('h1')?.textContent
    setTitleInBody(Boolean(note && heading && withoutSpaces(heading) === withoutSpaces(note.title)))
  }, [note, loadError])

  useEffect(() => {
    if (!shareId) return

    const controller = new AbortController()
    setDeadLink(false)
    setLoadError(null)

    apiService
      .getSharedNote(shareId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setNote(result)
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        captureError(error, 'shared-note-load')
        // Only these statuses say the share is gone; anything else may pass on a retry.
        if (error instanceof ApiError && (error.statusCode === 404 || error.statusCode === 410)) {
          setDeadLink(true)
          return
        }
        setLoadError({ cause: error })
      })

    return () => {
      controller.abort()
    }
  }, [shareId, reloadToken])

  const handleRetryLoad = (): void => {
    setReloadToken((token) => token + 1)
  }

  useEffect(() => {
    if (!shareId || !user || !shouldAutoImport || isLoading || autoImportStartedRef.current) return

    let cancelled = false
    autoImportStartedRef.current = true
    setIsImporting(true)
    setImportError(null)

    apiService
      .importSharedNote(shareId)
      .then((result) => {
        if (!cancelled) {
          navigate(buildImportedNotePath(result.imported_task_id), { replace: true })
        }
      })
      .catch((error) => {
        captureError(error, 'shared-note-auto-import')
        if (!cancelled) {
          setImportError({ cause: error })
          setIsImporting(false)
        }
      })

    return () => {
      cancelled = true
    }
  }, [shareId, user, shouldAutoImport, isLoading, navigate])

  const handleSaveToMyNotes = async (): Promise<void> => {
    if (!shareId) return
    if (!user) {
      rememberPendingShareImport(shareId)
      navigate(buildLoginRedirect())
      return
    }

    setIsImporting(true)
    setImportError(null)
    try {
      const result = await apiService.importSharedNote(shareId)
      navigate(buildImportedNotePath(result.imported_task_id), { replace: true })
    } catch (error) {
      captureError(error, 'shared-note-import')
      setImportError({ cause: error })
      setIsImporting(false)
    }
  }

  const saveLabel = isImporting ? t('Saving...') : user ? t('Save to my notes') : t('Log in to save')
  const meta = [
    note?.owner_display_name && t('Shared by {{name}}', { name: note.owner_display_name }),
    note?.expires_at &&
      t('Available until {{date}}', {
        date: new Date(note.expires_at).toLocaleDateString(i18n.resolvedLanguage || i18n.language),
      }),
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b border-border bg-card">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-row px-4 py-row">
          <Link to="/" className="inline-flex">
            <SkipLecLogo className="text-foreground" />
          </Link>
          {!deadLink && (
            <button type="button" onClick={handleSaveToMyNotes} disabled={isImporting} className={controlPrimaryButton}>
              {saveLabel}
            </button>
          )}
        </div>
        {importError && !deadLink && (
          <p role="alert" className="mx-auto max-w-3xl px-4 pb-row text-sm text-destructive">
            {explainFailure('Failed to save note', importError.cause, t)}
          </p>
        )}
      </header>

      <main className="mx-auto max-w-3xl px-4 py-section max-sm:py-block">
        {deadLink ? (
          <>
            <h1 className={pageTitle}>{t('This shared link cannot be opened')}</h1>
            <p className="mt-tight text-sm text-muted-foreground">
              {t(
                'The link may have expired or been revoked, or the note was deleted. Ask the person who shared it for a new link.',
              )}
            </p>
            <Link to="/" className={cn(controlButton, 'mt-block')}>
              {t('Go to the home page')}
            </Link>
          </>
        ) : loadError ? (
          <div role="alert" className="space-y-row">
            <p className="text-sm text-destructive">{explainError(loadError.cause, t)}</p>
            <button type="button" onClick={handleRetryLoad} className={controlButton}>
              {t('Retry')}
            </button>
          </div>
        ) : !note ? (
          <p className="text-sm text-muted-foreground">{t('Loading')}</p>
        ) : (
          <>
            <div className="mb-block space-y-tight">
              {!titleInBody && (
                <h1 {...contentLabel(note.title)} className="break-words font-serif text-3xl text-foreground">
                  {note.title}
                </h1>
              )}
              {meta && <p className="text-sm text-muted-foreground">{meta}</p>}
            </div>

            <div ref={bodyRef} className="min-w-0">
              {note.note_type === 'markdown' ? (
                <MarkdownRenderer
                  content={note.content}
                  baseImagePath=""
                  className="shared-note-markdown [&>:first-child]:mt-0"
                  id={note.share_id}
                />
              ) : (
                <div
                  lang={contentLanguage(note.content)}
                  className="shared-note-html prose prose-slate max-w-none dark:prose-invert [&>:first-child]:mt-0"
                  dangerouslySetInnerHTML={{ __html: sanitizedSharedHtml }}
                />
              )}
            </div>

            <div className="mt-section flex flex-wrap items-center justify-between gap-row border-t border-border pt-block">
              <p className="text-sm text-muted-foreground">
                {t(
                  'Save it to your own notes to keep asking questions and connect your own PDF. Video uploads are temporarily unavailable.',
                )}
              </p>
              <button type="button" onClick={handleSaveToMyNotes} disabled={isImporting} className={controlButton}>
                {saveLabel}
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  )
}
