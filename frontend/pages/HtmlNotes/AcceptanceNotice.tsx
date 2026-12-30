import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { RotateCcw } from 'lucide-react'
import { controlButton, controlQuietButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import { cn } from '@/lib/utils'
import { captureError } from '@/lib/errors'
import { isDismissed, rememberDismissal } from '@/lib/dismissals'
import { ApiError, type NoteAcceptance } from '@/services/api'
import { restoreNoteVersion, type NoteContent, type NoteRestoreResult } from '@/services/noteContentService'

export type NoteWithAcceptance = NoteContent & { acceptance?: NoteAcceptance | null }

interface AcceptanceNoticeProps {
  note: Pick<NoteWithAcceptance, 'task_id' | 'chaptered' | 'acceptance'>
  restoring: boolean
  setRestoring: (busy: boolean) => void
  prepareRestore?: () => Promise<number | null>
  onRestored: (taskId: string, result: NoteRestoreResult) => void
}

const MAX_REASONS = 5

function summarize(issues: NoteAcceptance['issues']) {
  const groups = new Map<string, { kind: string; code: string; count: number }>()
  let slides = false
  let recording = false
  for (const { kind, code } of issues) {
    slides ||= kind.startsWith('slides.')
    recording ||= kind.startsWith('recording.')
    const key = `${kind}:${code}`
    const group = groups.get(key)
    if (group) group.count++
    else groups.set(key, { kind, code, count: 1 })
  }
  const reasons = [...groups.values()].slice(0, MAX_REASONS)
  const remaining = issues.length - reasons.reduce((total, group) => total + group.count, 0)
  const changed = [slides && 'slides', recording && 'media'].filter(Boolean).join(',')
  return { reasons, remaining, changed, recording }
}

export function AcceptanceNotice(props: AcceptanceNoticeProps): JSX.Element | null {
  const report = props.note.acceptance
  if (!report?.issues.length) return null
  return <ReportNotice key={report.report_id} {...props} report={report} />
}

function ReportNotice({
  note,
  report,
  restoring,
  setRestoring,
  prepareRestore,
  onRestored,
}: AcceptanceNoticeProps & { report: NoteAcceptance }) {
  const { t } = useTranslation()
  const { navigate } = useWorkspaceNavigation()
  const key = `skiplec.acceptance.dismissed:${report.report_id}`
  const [dismissed, setDismissed] = useState(() => isDismissed(key))
  const [restoreError, setRestoreError] = useState<string | null>(null)
  if (dismissed) return null

  const restorePrevious = async () => {
    if (!report.previous_version_id || !prepareRestore || restoring) return
    setRestoring(true)
    setRestoreError(null)
    try {
      const version = await prepareRestore()
      if (version === null) return
      const result = await restoreNoteVersion(note.task_id, report.previous_version_id, version)
      onRestored(note.task_id, result)
    } catch (error) {
      const status = error instanceof ApiError ? error.statusCode : null
      if (status === 409) {
        setRestoreError(t('This note changed while you were reviewing versions. Reopen version history and try again.'))
      } else if (status === 404) {
        setRestoreError(t('This version is no longer available.'))
      } else if (status === 400) {
        setRestoreError(t('This version has a different note format and cannot be restored.'))
      } else if (status === 503) {
        setRestoreError(t('The note is busy. Try restoring again shortly.'))
      } else {
        if (!(error instanceof ApiError)) captureError(error, 'note-history-restore')
        setRestoreError(t('Could not restore this version.'))
      }
    } finally {
      setRestoring(false)
    }
  }

  const { reasons, remaining, changed, recording } = summarize(report.issues)
  // The outline preset includes chapters and repair. Single notes use the whole-note default.
  const query = changed ? `?changed=${changed}` : note.chaptered ? '?steps=outline' : ''
  const title = t('This note has {{count}} items to review.', { count: report.issues.length })

  return (
    <div className="shrink-0 px-2 pt-2 lg:px-3">
      <section
        aria-label={title}
        className="rounded-md bg-foreground/[0.06] px-row py-2 text-sm text-foreground"
      >
        <p className="font-medium">{title}</p>
        <ul className="mt-1 max-h-[35vh] list-disc space-y-0.5 overflow-y-auto pl-5">
          {reasons.map(({ kind, code, count }) => (
            <li key={`${kind}:${code}`}>
              {t([`acceptance.${kind}.${code}`, `acceptance.${code}`, 'Check this part against the source materials.'])}
              {count > 1 && <span className="ml-1 text-muted-foreground">{t('({{count}} places)', { count })}</span>}
            </li>
          ))}
        </ul>
        {remaining > 0 && <p className="text-muted-foreground">{t('{{count}} more', { count: remaining })}</p>}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-auto text-xs text-muted-foreground">
            {recording ? t('Check that the recording and subtitles match.') : t('You can also edit the note directly.')}
          </p>
          <div className="flex min-w-0 items-center gap-tight">
            <Tooltip>
              <button
                type="button"
                className={cn(controlQuietButton, 'h-auto min-h-8 shrink whitespace-normal text-xs')}
                disabled={restoring}
                onClick={() => {
                  rememberDismissal(key)
                  setDismissed(true)
                }}
              >
                {t('Got it')}
              </button>
            </Tooltip>
            {report.previous_version_id && prepareRestore && (
              <Tooltip>
                <button
                  type="button"
                  className={cn(controlQuietButton, 'h-auto min-h-8 shrink whitespace-normal text-xs')}
                  disabled={restoring}
                  onClick={() => void restorePrevious()}
                >
                  {restoring ? t('Restoring…') : t('Restore previous version')}
                </button>
              </Tooltip>
            )}
            <Tooltip>
              <button
                type="button"
                className={cn(controlButton, 'text-xs')}
                disabled={restoring}
                onClick={() => navigate(`/notes/${encodeURIComponent(note.task_id)}/regenerate${query}`)}
              >
                <RotateCcw aria-hidden="true" />
                {t('Regenerate')}
              </button>
            </Tooltip>
          </div>
        </div>
        {restoreError && (
          <p role="alert" className="mt-2 text-destructive">
            {restoreError}
          </p>
        )}
      </section>
    </div>
  )
}
