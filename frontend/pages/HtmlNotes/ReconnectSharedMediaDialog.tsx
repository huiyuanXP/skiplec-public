import { useEffect, useState } from 'react'
import { Loader2, Upload } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '../../lib/providerErrors'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlQuietButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { HtmlNoteView } from './types'
import { apiService } from '../../services/api'
import { captureError } from '../../lib/errors'

interface ReconnectSharedMediaDialogProps {
  selectedNote: HtmlNoteView | null
  isOpen: boolean
  onClose: () => void
  onCompleted: (pdfHash: string) => void
}

function isPdf(file: File): boolean {
  return file.name.toLowerCase().endsWith('.pdf') && (!file.type || file.type === 'application/pdf')
}

export function ReconnectSharedMediaDialog({
  selectedNote,
  isOpen,
  onClose,
  onCompleted,
}: ReconnectSharedMediaDialogProps): JSX.Element | null {
  const { t } = useTranslation()
  const [pdfFile, setPdfFile] = useState<File | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (isOpen) return
    setPdfFile(null)
    setIsSubmitting(false)
    setUploadProgress(0)
    setError(null)
  }, [isOpen])

  if (!isOpen || !selectedNote) return null

  const handlePdfChange = (file: File | null): void => {
    setError(null)
    setUploadProgress(0)
    if (!file) {
      setPdfFile(null)
      return
    }
    if (!isPdf(file)) {
      setPdfFile(null)
      setError(t('Choose a PDF file.'))
      return
    }
    setPdfFile(file)
  }

  const handleSubmit = async (): Promise<void> => {
    if (!pdfFile || isSubmitting) return

    setIsSubmitting(true)
    setError(null)
    setUploadProgress(0)
    try {
      const result = await apiService.attachSharedPdf(selectedNote.taskId, pdfFile, setUploadProgress)
      onCompleted(result.pdf_hash)
      onClose()
    } catch (uploadError) {
      captureError(uploadError, 'shared-pdf-attach')
      setError(uploadError instanceof Error ? uploadError.message : t('Failed to upload PDF.'))
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <ModalFrame
      title={t('Connect your PDF')}
      onClose={onClose}
      busy={isSubmitting}
      footer={
        <>
          <Tooltip>
            <button type="button" onClick={onClose} disabled={isSubmitting} className={controlQuietButton}>
              {t('Skip for now')}
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!pdfFile || isSubmitting}
              className={controlPrimaryButton}
            >
              {isSubmitting && <Loader2 className="animate-spin" aria-hidden="true" />}
              {isSubmitting ? t('Uploading...') : t('Upload PDF')}
            </button>
          </Tooltip>
        </>
      }
    >
      <div className="space-y-row">
        <p className="text-sm text-muted-foreground">
          {t('Open the matching PDF in the left reader without parsing or AI processing.')}
        </p>
        <label className="flex cursor-pointer items-center gap-row rounded-md border border-dashed border-foreground/25 p-4 hover:border-foreground/40 focus-within:ring-2 focus-within:ring-inset focus-within:ring-foreground/40 has-[:disabled]:cursor-not-allowed">
          <Upload className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span id="shared-pdf-selection" className="min-w-0 flex-1">
            <span className="block text-sm font-medium">{t('PDF file')}</span>
            {pdfFile ? (
              <span
                {...contentLabel(pdfFile.name)}
                className="mt-tight block truncate text-xs text-muted-foreground"
                title={pdfFile.name}
              >
                {pdfFile.name}
              </span>
            ) : (
              <span className="mt-tight block text-xs text-muted-foreground">
                {t('Choose the source PDF for this note')}
              </span>
            )}
          </span>
          {isSubmitting && <span className="text-xs tabular-nums text-muted-foreground">{uploadProgress}%</span>}
          <input
            aria-label={t('PDF file')}
            aria-describedby="shared-pdf-selection"
            type="file"
            required
            accept=".pdf,application/pdf"
            disabled={isSubmitting}
            className="sr-only"
            onChange={(event) => handlePdfChange(event.target.files?.[0] ?? null)}
          />
        </label>
        {isSubmitting && (
          <div
            role="progressbar"
            aria-label={t('PDF upload progress')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={uploadProgress}
            className="h-1 overflow-hidden rounded-full bg-foreground/10"
          >
            <div
              className="h-full rounded-full bg-foreground transition-[width] duration-200"
              style={{ width: `${uploadProgress}%` }}
            />
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {explainError(error, t)}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t('Video uploads are temporarily unavailable.')}</p>
      </div>
    </ModalFrame>
  )
}
