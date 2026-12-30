import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Download, FileText, Loader2, Printer, Trash2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { controlButton, controlField, controlIconButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { useTrashUndo } from '../../hooks/useTrashUndo'
import { describeApiError } from '../../lib/describeApiError'
import MarkdownRenderer from '../../components/MarkdownRenderer'
import { DefaultModelNotice } from '../../components/DefaultModelNotice'
import { UserModelSelector } from '../../components/UserModelSelector'
import { useEndpointConfig } from '../../contexts/EndpointConfigContext'
import { endpointIssue } from '../../lib/endpointState'
import { useMissingDefaults, usePurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { apiService, type Course } from '../../services/api'
import { prepareCheatSheetMarkdown } from './cheatSheetMarkdown'
import { useCheatSheets } from './useCheatSheets'
import './cheatSheetPrint.css'

interface CheatSheetDialogProps {
  course: Course
  onClose: () => void
}

/** The worker's `current_step` values, as English keys of the locale files. */
const STEP_LABELS: Record<string, string> = {
  starting: 'Starting',
  pending: 'Starting',
  reading_notes: 'Reading your notes',
  planning: 'Planning from your mastery',
  writing: 'Writing the cheat sheet',
  saving: 'Saving the cheat sheet',
}

/** Generated cheat sheets of one course: read, download, delete, generate a new one, print to PDF. */
export function CheatSheetDialog({ course, onClose }: CheatSheetDialogProps): JSX.Element {
  const { t } = useTranslation()
  const {
    sheets,
    current,
    loading,
    loadError,
    generating,
    progress,
    generateError,
    sheetToReload,
    reloadingSheet,
    select,
    generate,
    reloadSheet,
    reload,
    remove,
  } = useCheatSheets({
    type: 'course',
    id: course.id,
  })
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isDownloading, setIsDownloading] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const notifyTrash = useTrashUndo(reload)
  const modelSelection = usePurposeModelSelection('cheatsheet')
  const modelIssue = endpointIssue(useEndpointConfig(), modelSelection.provider)
  const loadingModel = useMissingDefaults() === 'loading' && !modelSelection.model
  const markdown = useMemo(() => (current ? prepareCheatSheetMarkdown(current.markdown) : ''), [current])
  const title = `${t('Cheat sheet')}: ${course.name}`

  const handleDelete = async () => {
    if (!current || isDeleting) return
    const deleted = current
    setIsDeleting(true)
    setActionError(null)
    try {
      await remove(deleted.id)
      notifyTrash('cheatsheet', deleted.id, deleted.title || course.name)
      setConfirmDelete(false)
    } catch (error) {
      setActionError(describeApiError(error, 'cheatsheet-delete'))
    } finally {
      setIsDeleting(false)
    }
  }

  const handleDownload = async () => {
    if (!current || isDownloading) return
    setIsDownloading(true)
    setActionError(null)
    try {
      const { blob, fileName } = await apiService.downloadCheatSheet(current.id)
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = fileName
      link.rel = 'noopener'
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch (error) {
      setActionError(describeApiError(error, 'cheatsheet-download'))
    } finally {
      setIsDownloading(false)
    }
  }

  return createPortal(
    <div
      className="cheatsheet-portal fixed inset-0 z-50 flex items-center justify-center"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div role="presentation" className="cheatsheet-backdrop absolute inset-0 bg-black/50" onClick={onClose} />

      <div className="cheatsheet-panel relative mx-4 flex h-[90vh] w-full max-w-4xl flex-col rounded-lg bg-card shadow-lg ring-1 ring-border">
        <header className="cheatsheet-chrome flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
          <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h2 className="flex-1 truncate font-serif text-lg font-medium text-foreground">{title}</h2>
          {sheets.length > 1 && (
            <select
              className={cn(controlField, 'h-8 w-auto max-w-56 py-0 text-xs')}
              aria-label={t('Saved cheat sheets')}
              value={current?.id ?? ''}
              disabled={generating}
              onChange={(event) => void select(event.target.value)}
            >
              {sheets.map((sheet) => (
                <option key={sheet.id} value={sheet.id}>
                  {new Date(sheet.created_at).toLocaleString()}
                </option>
              ))}
            </select>
          )}
          <div className="min-w-0 max-w-56">
            <UserModelSelector
              purpose="cheatsheet"
              selectedModel={modelSelection.model}
              selectedProvider={modelSelection.provider || undefined}
              onModelSelect={modelSelection.select}
              onModelSelectAuto={modelSelection.selectAuto}
            />
          </div>
          <button
            type="button"
            className={controlPrimaryButton}
            disabled={generating || loadingModel || !!modelIssue}
            onClick={() =>
              void generate(
                modelSelection.model
                  ? { model: modelSelection.model, ...(modelSelection.provider ? { provider: modelSelection.provider } : {}) }
                  : undefined,
              )
            }
          >
            {generating ? t('Generating cheat sheet...') : t('Generate cheat sheet')}
          </button>
          <Tooltip hint={t('Download the cheat sheet as Markdown')}>
            <button
              type="button"
              className={controlButton}
              aria-label={t('Download')}
              disabled={!current || isDownloading}
              onClick={() => void handleDownload()}
            >
              {isDownloading ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <Download aria-hidden="true" />
              )}
              {t('Download')}
            </button>
          </Tooltip>
          <button type="button" className={controlButton} disabled={!current} onClick={() => window.print()}>
            <Printer aria-hidden="true" />
            {t('Print or save as PDF')}
          </button>
          <Tooltip hint={t('Moves this cheat sheet to Trash for 7 days')}>
            <button
              type="button"
              className={controlIconButton}
              aria-label={t('Delete cheat sheet')}
              disabled={!current || generating || isDeleting}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip>
            <button type="button" className={controlIconButton} aria-label={t('Close')} onClick={onClose}>
              <X aria-hidden="true" />
            </button>
          </Tooltip>
        </header>

        <div className="cheatsheet-body flex-1 overflow-y-auto px-6 py-4">
          <DefaultModelNotice model={modelSelection.model} className="cheatsheet-chrome mb-3" />
          {sheetToReload && (
            <div
              role="alert"
              className="cheatsheet-chrome mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              <div className="min-w-0 space-y-0.5">
                <p>{t('Cheat sheet generated, but its content did not load.')}</p>
                {generateError && <p className="text-xs">{explainError(generateError, t)}</p>}
              </div>
              <button
                type="button"
                className={controlButton}
                disabled={reloadingSheet}
                onClick={() => void reloadSheet()}
              >
                {reloadingSheet && <Loader2 aria-hidden="true" className="animate-spin" />}
                {t('Reload content')}
              </button>
            </div>
          )}
          {generateError && !sheetToReload && (
            <p
              role="alert"
              className="cheatsheet-chrome mb-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {explainError(generateError, t)}
            </p>
          )}
          {actionError && (
            <p
              role="alert"
              className="cheatsheet-chrome mb-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {explainError(actionError, t)}
            </p>
          )}
          {loadError && (
            <p
              role="alert"
              className="cheatsheet-chrome mb-3 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {explainError(loadError, t)}
            </p>
          )}
          {loading && <p className="text-sm text-muted-foreground">{t('Loading cheat sheets...')}</p>}
          {generating && (
            <p role="status" className="cheatsheet-chrome mb-3 text-sm text-muted-foreground">
              {t(STEP_LABELS[progress?.step ?? 'starting'] ?? STEP_LABELS.starting)}
              {progress && progress.percent > 0 ? ` ${progress.percent}%` : ''}
              {' · '}
              {t('Writing the cheat sheet from your notes and mastery. This can take a minute.')}
            </p>
          )}
          {!loading && !loadError && !current && !generating && !sheetToReload && (
            <p className="cheatsheet-chrome rounded-md bg-muted/40 px-4 py-6 text-center text-sm text-muted-foreground">
              {t("No cheat sheet yet. Generate one from this course's notes and your knowledge-point mastery.")}
            </p>
          )}
          {current && (
            <>
              {!current.personalized && (
                <p className="cheatsheet-chrome mb-3 text-xs text-muted-foreground">
                  {t('None of your knowledge points appear in these notes, so this sheet is not personalized.')}
                </p>
              )}
              {current.sources_truncated && (
                <p className="cheatsheet-chrome mb-3 text-xs text-muted-foreground">
                  {t('Some of the notes were too long and were cut for this sheet.')}
                </p>
              )}
              <article className="cheatsheet-sheet prose-sm max-w-none">
                <MarkdownRenderer content={markdown} baseImagePath="" />
              </article>
            </>
          )}
        </div>
      </div>
      <DeleteConfirmDialog
        isOpen={confirmDelete}
        noteTitle={current?.title || course.name}
        dialogTitle={t('Delete cheat sheet')}
        recovery="trash"
        isDeleting={isDeleting}
        onCancel={() => {
          if (!isDeleting) setConfirmDelete(false)
        }}
        onConfirm={() => void handleDelete()}
      />
    </div>,
    document.body,
  )
}
