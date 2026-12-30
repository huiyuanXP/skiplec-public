import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { apiService } from '../../services/api'
import { resolveApiUrl } from '../../services/api/client'
import { cn } from '@/lib/utils'
import { controlButton, controlQuietButton } from '@/components/ui/controls'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'

export const ACCOUNT_EXPORT_POLL_INTERVAL_MS = 1000
const FAILED_TASK_STATUSES = new Set(['failed', 'cancelled', 'error', 'timed_out'])
const statusLineClass = 'text-sm text-muted-foreground'
const errorLineClass = 'text-sm text-destructive'

type ExportState =
  | { stage: 'idle' }
  | { stage: 'starting' }
  | { stage: 'processing'; taskId: string; existing: boolean }
  | { stage: 'completed'; exportId: string; existing: boolean }
  | { stage: 'failed'; errorCode: string | null; existing: boolean; cause?: unknown }

type RequestFailure = { cause: unknown }

function existingExportNotice(exportState: ExportState): boolean {
  return exportState.stage !== 'idle' && exportState.stage !== 'starting' && exportState.existing
}

interface ExportDataSettingsProps {
  /** Poll interval for the background export task; tests shorten it to run on real timers. */
  pollIntervalMs?: number
  active?: boolean
}

export function ExportDataSettings({
  pollIntervalMs = ACCOUNT_EXPORT_POLL_INTERVAL_MS,
  active = true,
}: ExportDataSettingsProps): JSX.Element | null {
  const { t } = useTranslation()
  const [exportState, setExportState] = useState<ExportState>({ stage: 'idle' })
  const [downloading, setDownloading] = useState(false)
  const [downloadRequested, setDownloadRequested] = useState(false)
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null)
  const [downloadError, setDownloadError] = useState<RequestFailure | null>(null)

  const startRef = useRef({ busy: false, runId: 0 })
  const downloadRef = useRef(0)

  useEffect(
    () => () => {
      startRef.current.runId += 1
      downloadRef.current += 1
    },
    [],
  )

  useEffect(() => {
    if (exportState.stage !== 'processing') return
    const { taskId, existing } = exportState
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function poll(): Promise<void> {
      try {
        const task = await apiService.getTaskStatus(taskId)
        if (cancelled) return
        if (task.status === 'completed') {
          const exportId = task.result?.export_id
          if (exportId) setExportState({ stage: 'completed', exportId, existing })
          else setExportState({ stage: 'failed', errorCode: null, existing })
          return
        }
        if (FAILED_TASK_STATUSES.has(task.status)) {
          setExportState({
            stage: 'failed',
            errorCode: task.result?.error_code ?? null,
            existing,
          })
          return
        }
        timer = setTimeout(() => void poll(), pollIntervalMs)
      } catch (cause) {
        if (cancelled) return
        setExportState({ stage: 'failed', errorCode: null, existing, cause })
      }
    }

    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [exportState, pollIntervalMs])

  async function handleStartExport(): Promise<void> {
    if (startRef.current.busy) return
    startRef.current.busy = true
    const runId = ++startRef.current.runId
    setDownloadNotice(null)
    setDownloadError(null)
    setDownloadRequested(false)
    setExportState({ stage: 'starting' })
    try {
      const response = await apiService.startAccountExport()
      if (runId !== startRef.current.runId) return
      setExportState({ stage: 'processing', taskId: response.task_id, existing: response.existing })
    } catch (cause) {
      if (runId !== startRef.current.runId) return
      setExportState({ stage: 'failed', errorCode: null, existing: false, cause })
    } finally {
      if (runId === startRef.current.runId) startRef.current.busy = false
    }
  }

  async function handleDownload(exportId: string): Promise<void> {
    if (downloading) return
    setDownloading(true)
    setDownloadError(null)
    setDownloadNotice(null)
    const runId = ++downloadRef.current
    try {
      const link = await apiService.createAccountExportDownloadLink(exportId)
      if (runId !== downloadRef.current) return
      const anchor = document.createElement('a')
      anchor.href = resolveApiUrl(link.url)
      anchor.rel = 'noopener'
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setDownloadRequested(true)
      setDownloadNotice(t('Download started. The link can be used once.'))
    } catch (error) {
      if (runId !== downloadRef.current) return
      setDownloadError({ cause: error })
    } finally {
      if (runId === downloadRef.current) setDownloading(false)
    }
  }

  const exportInFlight = exportState.stage === 'starting' || exportState.stage === 'processing'
  const existingNotice = existingExportNotice(exportState)

  if (!active) return null

  return (
    <PageSection
      title={t('Export data')}
      note={t('Package your notes, courses, files, conversations and settings, then download the file here once it is ready.')}
    >
      {(exportState.stage === 'failed' || downloadError) && <SectionNotice kind="failed" />}
      {existingNotice && (
        <p role="status" className={statusLineClass}>
          {t('An export was already in progress, so this page follows that existing export.')}
        </p>
      )}

      {exportInFlight && (
        <div role="status" className={cn(statusLineClass, 'flex items-center gap-2')}>
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          <span>{t('Preparing export...')}</span>
        </div>
      )}

      {exportState.stage === 'failed' && (
        <p role="alert" className={errorLineClass}>
          {exportState.errorCode === 'export_too_large'
            ? t('Your account data is too large to export (limit 1.5 GiB).')
            : explainFailure('The export could not be completed.', exportState.cause, t)}
        </p>
      )}

      {downloadNotice && (
        <p role="status" className={statusLineClass}>
          {downloadNotice}
        </p>
      )}

      {downloadError && (
        <p role="alert" className={errorLineClass}>
          {explainError(downloadError.cause, t) || t('Could not prepare the download.')}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-row">
        {exportState.stage === 'completed' ? (
          <>
            <button
              type="button"
              onClick={() => void handleDownload(exportState.exportId)}
              disabled={downloading || downloadRequested}
              aria-busy={downloading}
              className={controlButton}
            >
              {downloading && <Loader2 className="animate-spin" aria-hidden="true" />}
              {downloading ? t('Preparing download...') : t('Download')}
            </button>
            <button
              type="button"
              onClick={() => void handleStartExport()}
              disabled={downloading}
              className={controlQuietButton}
            >
              {t('Start new export')}
            </button>
          </>
        ) : exportState.stage === 'failed' ? (
          <button type="button" onClick={() => void handleStartExport()} disabled={startRef.current.busy} className={controlButton}>
            {t('Retry export')}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void handleStartExport()}
            disabled={exportInFlight}
            aria-busy={exportInFlight}
            className={controlButton}
          >
            {t('Start export')}
          </button>
        )}
      </div>
    </PageSection>
  )
}
