import { ContentText } from '@/components/ContentText'
import { useCallback, useEffect, useState } from 'react'
import { Download, Loader2, LocateFixed, RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { controlButton, controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { downloadPaperAnnotationsMarkdown, isAnnotationPositionLost } from '../../lib/paperReaderAnnotationsExport'
import { apiService } from '../../services/api'
import type { PaperReaderAnnotationsOverview as Overview } from '../../services/api/paperReaderApi'
import { PositionLostLabel } from './PaperReaderLensPanel'
import { contentLabel } from '@/lib/contentLabel'

const HIGHLIGHT_DOT: Record<string, string> = {
  yellow: 'bg-yellow-400',
  green: 'bg-green-400',
  blue: 'bg-blue-400',
  pink: 'bg-pink-400',
  purple: 'bg-purple-400',
}

interface PaperReaderAnnotationsOverviewProps {
  /** Saves one paper's unsaved edits, or every paper's when `taskId` is omitted; resolves whether they all saved. */
  saveEdits: (taskId?: string) => Promise<boolean>
  /** Opens the paper and scrolls to the block; `blockId` is null for a paper without a recorded position. */
  onOpen: (taskId: string, blockId: string | null) => void
}

function hasAnnotations(paper: Overview['papers'][number]): boolean {
  return paper.annotations.length > 0 || Object.values(paper.notes).some((text) => text.trim())
}

/** Highlights, selection notes and block notes of every paper, each linking back to its position. */
export function PaperReaderAnnotationsOverview({
  saveEdits,
  onOpen,
}: PaperReaderAnnotationsOverviewProps): JSX.Element {
  const { t } = useTranslation()
  const [overview, setOverview] = useState<Overview | null>(null)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [exportNotice, setExportNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setFailed(false)
    setExportNotice(null)
    try {
      await saveEdits()
      setOverview(await apiService.listPaperReaderAnnotations())
    } catch {
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }, [saveEdits])

  useEffect(() => {
    void load()
  }, [load])

  const exportAnnotations = async (taskId?: string): Promise<void> => {
    setExporting(true)
    setExportNotice(null)
    try {
      if (!(taskId === undefined ? await saveEdits() : await saveEdits(taskId))) {
        setExportNotice(
          t('Some annotations are not saved yet, so nothing was exported. Retry saving, then export again.'),
        )
        return
      }
      const fresh = await apiService.listPaperReaderAnnotations()
      setOverview(fresh)
      if (taskId === undefined) {
        downloadPaperAnnotationsMarkdown(fresh.papers)
        return
      }
      const paper = fresh.papers.find((item) => item.task_id === taskId)
      if (paper && hasAnnotations(paper)) downloadPaperAnnotationsMarkdown([paper], paper.title)
    } catch {
      setExportNotice(t('Could not read the saved annotations, so nothing was exported. Please try again.'))
    } finally {
      setExporting(false)
    }
  }

  const papers = overview?.papers ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="paper-reader-all-annotations">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="text-xs text-muted-foreground">{t('Annotations across all papers')}</span>
        <div className="flex items-center gap-1">
          <Tooltip>
            <button
              type="button"
              onClick={() => void load()}
              aria-label={t('Refresh annotations')}
              className={controlIconButton}
            >
              <RefreshCw className={loading ? 'animate-spin' : ''} />
            </button>
          </Tooltip>
          <button
            type="button"
            disabled={papers.length === 0 || exporting}
            onClick={() => void exportAnnotations()}
            className={cn(controlButton, 'text-xs')}
          >
            <Download />
            {t('Export all (Markdown)')}
          </button>
        </div>
      </div>
      {exportNotice && (
        <p role="alert" className="px-3 py-2 text-xs text-destructive">
          {exportNotice}
        </p>
      )}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        {loading && !overview && (
          <div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            {t('Loading annotations')}
          </div>
        )}
        {failed && <p className="px-2 py-3 text-xs text-destructive">{t('Failed to load annotations.')}</p>}
        {!failed && !loading && papers.length === 0 && (
          <p className="px-2 py-3 text-xs text-muted-foreground">{t('No annotations in any paper yet.')}</p>
        )}
        {papers.map((paper) => {
          const blockNotes = Object.entries(paper.notes).filter(([, text]) => text.trim())
          return (
            <section key={paper.task_id} aria-label={paper.title} className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 {...contentLabel(paper.title)} className="min-w-0 flex-1 truncate text-sm font-medium">
                  {paper.title}
                </h3>
                <Tooltip>
                  <button
                    type="button"
                    disabled={exporting}
                    onClick={() => void exportAnnotations(paper.task_id)}
                    aria-label={`${t('Export Markdown')} ${paper.title}`}
                    className={cn(controlIconButton, 'size-7')}
                  >
                    <Download />
                  </button>
                </Tooltip>
              </div>
              <ul className="space-y-2">
                {paper.annotations.map((annotation) => {
                  const positionLost = isAnnotationPositionLost(annotation)
                  return (
                    <li key={annotation.id} className="rounded-md border border-border bg-card p-2 text-xs">
                      <div className="flex items-start gap-2">
                        <span
                          className={cn(
                            'mt-1 size-2 shrink-0 rounded-full',
                            annotation.color ? HIGHLIGHT_DOT[annotation.color] : 'bg-foreground/30',
                          )}
                          aria-hidden="true"
                        />
                        <p
                          {...contentLabel(annotation.selectedText.slice(0, 240))}
                          className="min-w-0 flex-1 break-words text-foreground/90"
                        >
                          <ContentText text={annotation.selectedText.slice(0, 240)} />
                        </p>
                        {positionLost && <PositionLostLabel />}
                        <Tooltip>
                          <button
                            type="button"
                            onClick={() =>
                              onOpen(paper.task_id, positionLost ? null : (annotation.blockIds[0] ?? null))
                            }
                            aria-label={`${t('Open in paper')} ${paper.title}`}
                            className={cn(controlIconButton, 'size-7')}
                          >
                            <LocateFixed />
                          </button>
                        </Tooltip>
                      </div>
                      {annotation.noteText.trim() && (
                        <p
                          {...contentLabel(annotation.noteText)}
                          className="mt-1 whitespace-pre-wrap break-words pl-4 text-muted-foreground"
                        >
                          <ContentText text={annotation.noteText} />
                        </p>
                      )}
                    </li>
                  )
                })}
                {blockNotes.map(([blockId, text]) => (
                  <li key={blockId} className="rounded-md border border-border bg-card p-2 text-xs">
                    <div className="flex items-start gap-2">
                      <p
                        {...contentLabel(text)}
                        className="min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground/90"
                      >
                        <ContentText text={text} />
                      </p>
                      <Tooltip>
                        <button
                          type="button"
                          onClick={() => onOpen(paper.task_id, blockId)}
                          aria-label={`${t('Open in paper')} ${paper.title}`}
                          className={cn(controlIconButton, 'size-7')}
                        >
                          <LocateFixed />
                        </button>
                      </Tooltip>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
      </div>
    </div>
  )
}
