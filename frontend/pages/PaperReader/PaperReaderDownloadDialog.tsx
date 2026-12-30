import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainFailure } from '@/lib/providerErrors'
import { Check, Download, Loader2 } from 'lucide-react'
import { controlButton, controlChip, controlPrimaryButton } from '@/components/ui/controls'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { Tooltip } from '@/components/ui/Tooltip'
import type { PaperReaderExportFormat, PaperReaderExportLanguageMode } from '../../lib/paperReaderExport'
import { contentLabel } from '@/lib/contentLabel'

export interface PaperReaderDownloadDialogOptions {
  languageMode: PaperReaderExportLanguageMode
  formats: PaperReaderExportFormat[]
}

interface PaperReaderDownloadDialogProps {
  isOpen: boolean
  title: string
  isExporting: boolean
  error: string | null
  onClose: () => void
  onDownload: (options: PaperReaderDownloadDialogOptions) => void
}

const FORMAT_OPTIONS: Array<{ value: PaperReaderExportFormat; label: string }> = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'html', label: 'HTML' },
  { value: 'pdf', label: 'PDF' },
]

function languageModeFromFlags(
  includeSource: boolean,
  includeTranslation: boolean,
): PaperReaderExportLanguageMode | null {
  if (includeSource && includeTranslation) return 'both'
  if (includeSource) return 'source'
  if (includeTranslation) return 'translation'
  return null
}

export function PaperReaderDownloadDialog({
  isOpen,
  title,
  isExporting,
  error,
  onClose,
  onDownload,
}: PaperReaderDownloadDialogProps): JSX.Element | null {
  const { t } = useTranslation()
  const [includeSource, setIncludeSource] = useState(true)
  const [includeTranslation, setIncludeTranslation] = useState(true)
  const [formats, setFormats] = useState<PaperReaderExportFormat[]>(['markdown'])
  const languageMode = useMemo(
    () => languageModeFromFlags(includeSource, includeTranslation),
    [includeSource, includeTranslation],
  )
  const canDownload = Boolean(languageMode) && formats.length > 0 && !isExporting

  useEffect(() => {
    if (!isOpen) return
    setIncludeSource(true)
    setIncludeTranslation(true)
    setFormats(['markdown'])
  }, [isOpen])

  if (!isOpen) return null

  function toggleFormat(format: PaperReaderExportFormat): void {
    setFormats((current) =>
      current.includes(format) ? current.filter((value) => value !== format) : [...current, format],
    )
  }

  function chip(label: string, pressed: boolean, toggle: () => void): JSX.Element {
    return (
      <Tooltip key={label}>
        <button
          type="button"
          className={`${controlChip} aria-pressed:bg-foreground/15 aria-pressed:text-foreground aria-pressed:ring-foreground/30 disabled:opacity-50`}
          aria-pressed={pressed}
          disabled={isExporting}
          onClick={toggle}
        >
          <Check aria-hidden="true" className={pressed ? 'size-3' : 'invisible size-3'} />
          {label}
        </button>
      </Tooltip>
    )
  }

  return (
    <ModalFrame
      title={t('Download paper')}
      onClose={onClose}
      className="max-w-md bg-popover"
      busy={isExporting}
      footer={
        <>
          <Tooltip>
            <button type="button" onClick={onClose} disabled={isExporting} className={controlButton}>
              {t('Cancel')}
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="button"
              disabled={!canDownload}
              onClick={() => languageMode && onDownload({ languageMode, formats })}
              className={controlPrimaryButton}
            >
              {isExporting ? <Loader2 className="animate-spin" /> : <Download />}
              {t('Download')}
            </button>
          </Tooltip>
        </>
      }
    >
      <div className="space-y-block">
        <p {...contentLabel(title)} className="truncate text-sm text-muted-foreground" title={title}>
          {title}
        </p>
        <fieldset className="min-w-0">
          <legend className="mb-2 text-xs text-muted-foreground">{t('Language')}</legend>
          <div className="flex flex-wrap gap-2">
            {chip(t('Original language'), includeSource, () => setIncludeSource(!includeSource))}
            {chip(t('Translation language'), includeTranslation, () => setIncludeTranslation(!includeTranslation))}
          </div>
        </fieldset>
        <fieldset className="min-w-0">
          <legend className="mb-2 text-xs text-muted-foreground">{t('Format')}</legend>
          <div className="flex flex-wrap gap-2">
            {FORMAT_OPTIONS.map(({ label, value }) => chip(label, formats.includes(value), () => toggleFormat(value)))}
          </div>
        </fieldset>
        {error !== null && (
          <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {explainFailure('Failed to export this paper.', error, t)}
          </p>
        )}
      </div>
    </ModalFrame>
  )
}
