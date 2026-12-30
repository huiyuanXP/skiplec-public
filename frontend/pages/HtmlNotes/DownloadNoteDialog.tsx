import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Download, Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { noteDetails, noteLabel } from '@/components/sidebarNotes'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlButton, controlPrimaryButton, controlQuietButton, rowList } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { BATCH_EXPORT_NOTE_LIMIT, type NoteDownloadFormat } from './useNoteDownload'
import { untilAborted } from './exportTransfer'
import type { HtmlNoteView } from './types'
import { contentLabel } from '@/lib/contentLabel'

export interface DownloadNoteDialogProps {
  title: string
  onClose: () => void
  onDownload?: (format: NoteDownloadFormat, signal: AbortSignal) => Promise<boolean>
  notes?: HtmlNoteView[]
  selectedNoteId?: string
  onDownloadBatch?: (notes: HtmlNoteView[], copyright: boolean, signal: AbortSignal) => Promise<boolean>
}

export function DownloadNoteDialog({
  title,
  onClose,
  onDownload,
  notes = [],
  selectedNoteId,
  onDownloadBatch,
}: DownloadNoteDialogProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const [format, setFormat] = useState<NoteDownloadFormat>('html')
  const [status, setStatus] = useState<'idle' | 'exporting' | 'retry'>('idle')
  const isExporting = status === 'exporting'
  const active = useRef<AbortController | null>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const downloadButton = useRef<HTMLButtonElement>(null)
  const [batch, setBatch] = useState(!onDownload)
  const [copyright, setCopyright] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    !onDownload ? notes.map((note) => note.id) : selectedNoteId ? [selectedNoteId] : [],
  )
  const details = batch ? noteDetails(notes, i18n?.language) : null
  const selectedNotes = notes.filter((note) => selectedIds.includes(note.id))
  const overBatchLimit = batch && selectedNotes.length > BATCH_EXPORT_NOTE_LIMIT

  useLayoutEffect(() => () => active.current?.abort(), [])

  useLayoutEffect(() => {
    if (status === 'exporting') cancelButton.current?.focus()
    else if (status === 'retry') downloadButton.current?.focus()
  }, [status])

  function cancelExport() {
    active.current?.abort()
  }

  async function download(): Promise<void> {
    if (active.current || (batch && (selectedNotes.length === 0 || overBatchLimit))) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setStatus('exporting')
    try {
      const success = await untilAborted(signal, async () =>
        batch ? onDownloadBatch?.(selectedNotes, copyright, signal) : onDownload?.(format, signal),
      )
      if (success && !signal.aborted) onClose()
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      active.current = null
      setStatus('retry')
    }
  }

  return createPortal(
    <ModalFrame
      title={t('Download note')}
      onClose={onClose}
      busy={isExporting}
      onCancel={cancelExport}
      className="max-w-md"
      footer={
        <>
          <Tooltip>
            <button ref={cancelButton} type="button" onClick={isExporting ? cancelExport : onClose} className={controlButton}>
              {t(isExporting ? 'Cancel export' : 'Cancel')}
            </button>
          </Tooltip>
          <Tooltip>
            <button
              ref={downloadButton}
              type="button"
              onClick={() => void download()}
              disabled={isExporting || (batch && (selectedNotes.length === 0 || overBatchLimit))}
              className={controlPrimaryButton}
            >
              {isExporting ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download aria-hidden="true" />}
              {t(isExporting ? 'Downloading…' : 'Download')}
            </button>
          </Tooltip>
        </>
      }
    >
      {onDownload && (
        <p {...contentLabel(title)} className="mb-tight truncate text-sm text-muted-foreground">
          {title}
        </p>
      )}
      <fieldset disabled={isExporting} className="min-w-0 disabled:opacity-50">
        <legend className="sr-only">{t('Download format')}</legend>
        <div className={rowList}>
          {(
            [
              {
                value: 'html',
                title: 'HTML',
                description: batch
                  ? 'A ZIP archive with separate HTML notes, PDFs and a searchable index.'
                  : 'Read the note, PDF, formulas and linked citations offline in one file.',
              },
              {
                value: 'markdown',
                title: 'Markdown',
                description: 'A ZIP archive with Markdown and images for your own editor.',
              },
            ] as const
          ).map(({ value, title: label, description }) => (
            <label key={value} className="flex cursor-pointer items-start gap-row py-row hover:bg-foreground/[0.04]">
              <input
                type="radio"
                name="note-download-format"
                value={value}
                autoFocus={format === value}
                checked={format === value}
                disabled={batch && value === 'markdown'}
                onChange={() => setFormat(value)}
                className="mt-1 size-4 shrink-0 accent-foreground"
              />
              <span>
                <span className="block text-sm font-medium">{label}</span>
                <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{t(description)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {onDownloadBatch && notes.length > 0 && (
        <fieldset disabled={isExporting} className="mt-row min-w-0 space-y-row disabled:opacity-50">
          <legend className="sr-only">{t('Batch export')}</legend>
          <label className="flex cursor-pointer items-center gap-3 text-sm font-medium">
            <input
              type="checkbox"
              checked={batch}
              disabled={!onDownload}
              onChange={(event) => {
                setBatch(event.target.checked)
                if (event.target.checked) setFormat('html')
              }}
              className="size-4 shrink-0 accent-foreground"
            />
            {t('Batch export')}
          </label>
          {batch && (
            <>
              {overBatchLimit && (
                <p role="alert" className="text-xs leading-relaxed text-destructive">
                  {t(
                    'Export at most {{count}} notes at a time. Narrow the selection below; every batch export, including Download, has the same limit.',
                    { count: BATCH_EXPORT_NOTE_LIMIT },
                  )}
                </p>
              )}
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {t('Selected notes')}: {selectedNotes.length} / {notes.length}
                </span>
                <Tooltip>
                  <button
                    type="button"
                    className={controlQuietButton}
                    onClick={() =>
                      setSelectedIds(selectedNotes.length === notes.length ? [] : notes.map((note) => note.id))
                    }
                  >
                    {t(selectedNotes.length === notes.length ? 'Clear selection' : 'Select all')}
                  </button>
                </Tooltip>
              </div>
              <div className={`${rowList} max-h-40 overflow-y-auto`}>
                {notes.map((note) => {
                  const label = noteLabel(note)
                  const detail = details?.get(note.id)
                  return (
                    <label
                      key={note.id}
                      className="flex cursor-pointer items-start gap-row py-2 text-sm hover:bg-foreground/[0.06]"
                    >
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(note.id)}
                        onChange={(event) =>
                          setSelectedIds((ids) =>
                            event.target.checked ? [...ids, note.id] : ids.filter((id) => id !== note.id),
                          )
                        }
                        className="mt-1 size-4 shrink-0 accent-foreground"
                      />
                      <span className="min-w-0 break-words">
                        <span {...contentLabel(label)}>{label}</span>
                        {detail && (
                          <span {...contentLabel(detail)} className="block text-xs text-muted-foreground">
                            {detail}
                          </span>
                        )}
                      </span>
                    </label>
                  )
                })}
              </div>
              <label className="flex cursor-pointer items-start gap-row text-sm">
                <input
                  type="checkbox"
                  checked={copyright}
                  onChange={(event) => setCopyright(event.target.checked)}
                  className="mt-1 size-4 shrink-0 accent-foreground"
                  aria-label={t('Copyright mode')}
                />
                <span>
                  <span className="font-medium">{t('Copyright mode')}</span>{' '}
                  <span className="text-xs text-muted-foreground">
                    {t('Export placeholders and add your PDFs from the index.')}
                  </span>
                </span>
              </label>
              <p className="text-xs text-muted-foreground">
                {selectedNotes.length * 2 + 2} {t('files')}: {selectedNotes.length} HTML + {selectedNotes.length} PDF +
                index.html + readme.md
              </p>
            </>
          )}
        </fieldset>
      )}
    </ModalFrame>,
    document.body,
  )
}
