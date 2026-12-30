import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { Loader2, Upload } from 'lucide-react'
import { controlButton, controlField, controlPrimaryButton, focusRing } from '@/components/ui/controls'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { Tooltip } from '@/components/ui/Tooltip'
import { ModelSetupLink } from '@/components/ModelSetupLink'
import { cn } from '@/lib/utils'
import { apiService } from '../../services/api'
import {
  PaperReaderUploadError,
  type PaperReaderParseStatus,
  type PaperReaderUploadResponse,
  type PaperUploadTarget,
} from '../../services/api/types'
import { PaperParseFailure, PaperParseProgress } from './PaperReaderParseStatus'
import { contentLabel } from '@/lib/contentLabel'

export interface PaperReaderUploadParseState {
  documentId: string
  status: PaperReaderParseStatus
  step: string | null
  progress: number
  error: string | null
  taskId: string | null
}

interface PaperReaderUploadDialogProps {
  isOpen: boolean
  onClose: () => void
  onUploaded: (document: PaperReaderUploadResponse, target: PaperUploadTarget) => void
  folders?: { id: string; label: string }[]
  target?: PaperUploadTarget
  parseState?: PaperReaderUploadParseState | null
  onRetryParse?: (documentId: string) => void
  isRetryingParse?: boolean
  parseRetryError?: string | null
}

interface FileSelection {
  file: File | null
  error?: string
}

function fileBaseName(file: File | null): string {
  if (!file) return ''
  return file.name.replace(/\.[^.]+$/u, '')
}

function dedupeSuggestions(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)))
}

export function PaperReaderUploadDialog({
  isOpen,
  onClose,
  onUploaded,
  folders = [],
  target = { folderId: null, courseId: null },
  parseState = null,
  onRetryParse,
  isRetryingParse = false,
  parseRetryError = null,
}: PaperReaderUploadDialogProps): JSX.Element | null {
  const { t } = useTranslation()
  const [{ file: pdfFile, error: pdfError }, setPdf] = useState<FileSelection>({ file: null })
  const [{ file: jsonFile, error: jsonError }, setJson] = useState<FileSelection>({ file: null })
  const [displayName, setDisplayName] = useState('')
  const [displayNameTouched, setDisplayNameTouched] = useState(false)
  const [serverSuggestions, setServerSuggestions] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [isUploading, setIsUploading] = useState(false)
  const [folderId, setFolderId] = useState<string | null>(target.folderId)
  const [submittedDocumentId, setSubmittedDocumentId] = useState<string | null>(null)
  const uploadAttemptRef = useRef(0)
  const targetRef = useRef(target)
  targetRef.current = target
  const jsonNoteId = useId()
  const destinationId = useId()
  const formId = useId()

  const pdfBaseName = fileBaseName(pdfFile)
  const jsonBaseName = fileBaseName(jsonFile)
  const namesMismatch = Boolean(pdfBaseName && jsonBaseName && pdfBaseName !== jsonBaseName)
  const suggestions = useMemo(
    () => dedupeSuggestions([...serverSuggestions, pdfBaseName, jsonBaseName]),
    [jsonBaseName, pdfBaseName, serverSuggestions],
  )
  const selectedSuggestion = suggestions.includes(displayName) ? displayName : ''
  const submittedParse = parseState && parseState.documentId === submittedDocumentId ? parseState : null

  useEffect(() => {
    if (!isOpen) {
      uploadAttemptRef.current += 1
      setPdf({ file: null })
      setJson({ file: null })
      setDisplayName('')
      setDisplayNameTouched(false)
      setServerSuggestions([])
      setError(null)
      setIsUploading(false)
      setFolderId(null)
      setSubmittedDocumentId(null)
    } else {
      setFolderId(targetRef.current.folderId)
    }
  }, [isOpen])

  useEffect(() => {
    if (!isOpen || folderId === null) return
    if (!folders.some((folder) => folder.id === folderId)) {
      setFolderId(null)
    }
  }, [folderId, folders, isOpen])

  useEffect(() => {
    if (displayNameTouched) return
    setDisplayName(pdfBaseName || jsonBaseName)
  }, [displayNameTouched, jsonBaseName, pdfBaseName])

  useEffect(() => {
    if (!isOpen || !submittedDocumentId) return
    if (parseState && parseState.documentId !== submittedDocumentId) {
      setSubmittedDocumentId(null)
    }
  }, [isOpen, parseState, submittedDocumentId])

  useEffect(() => {
    if (!isOpen || !submittedDocumentId || submittedParse?.status !== 'completed') return
    onClose()
  }, [isOpen, onClose, submittedDocumentId, submittedParse?.status])

  if (!isOpen) return null

  const busy = isUploading || (submittedParse !== null && isRetryingParse)
  const canSubmit = pdfFile !== null && !jsonError && !busy

  function selectFile(kind: 'pdf' | 'json', files: FileList | null): void {
    if (isUploading) return
    const file = files?.[0] ?? null
    const valid = files?.length === 1 && file?.name.toLowerCase().endsWith('.' + kind)
    if (kind === 'pdf') {
      setPdf(valid ? { file } : { file: null, error: 'Select one PDF file.' })
    } else {
      setJson(valid || !files?.length ? { file } : { file: null, error: 'Select one JSON file.' })
    }
    setServerSuggestions([])
    setError(null)
  }

  function handleSuggestedNameChange(value: string): void {
    setDisplayName(value)
    setDisplayNameTouched(true)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!canSubmit) return
    if (namesMismatch && !displayName.trim()) {
      setError('Choose a paper name before uploading mismatched files.')
      return
    }

    const attempt = uploadAttemptRef.current
    const uploadTarget: PaperUploadTarget = { folderId, courseId: target.courseId }
    setIsUploading(true)
    setError(null)
    try {
      const response = await apiService.uploadPaperReaderDocument({
        pdfFile,
        jsonFile: jsonFile ?? undefined,
        displayName: displayName.trim() || undefined,
        target: uploadTarget,
      })
      if (attempt !== uploadAttemptRef.current) return
      onUploaded(response, uploadTarget)
      if (response.status === 'pending' || response.parse_status === 'parsing') {
        setSubmittedDocumentId(response.document_id)
      } else {
        onClose()
      }
    } catch (uploadError) {
      if (attempt !== uploadAttemptRef.current) return
      if (uploadError instanceof PaperReaderUploadError && uploadError.detail?.reason === 'file_name_mismatch') {
        const nextSuggestions = dedupeSuggestions(uploadError.detail.suggestions)
        setServerSuggestions(nextSuggestions)
        setDisplayName((current) => current || nextSuggestions[0] || '')
        setError('The PDF and JSON names do not match. Choose or edit the paper name.')
      } else {
        const message = uploadError instanceof Error ? uploadError.message : uploadError
        setError(typeof message === 'string' ? message : '')
      }
    } finally {
      if (attempt === uploadAttemptRef.current) {
        setIsUploading(false)
      }
    }
  }

  return (
    <ModalFrame
      className="bg-popover"
      title={t('Upload paper')}
      onClose={onClose}
      busy={busy}
      footer={
        submittedDocumentId ? (
          <Tooltip>
            <button type="button" onClick={onClose} disabled={busy} className={controlButton}>
              {t('Close')}
            </button>
          </Tooltip>
        ) : (
          <>
            <Tooltip>
              <button type="button" onClick={onClose} disabled={busy} className={controlButton}>
                {t('Cancel')}
              </button>
            </Tooltip>
            <Tooltip>
              <button
                type="submit"
                form={formId}
                disabled={!canSubmit}
                aria-describedby={destinationId}
                className={controlPrimaryButton}
              >
                {isUploading && <Loader2 className="animate-spin" />}
                {t('Upload')}
              </button>
            </Tooltip>
          </>
        )
      }
    >
      {submittedDocumentId ? (
        <div className="space-y-row">
          <p {...contentLabel(pdfFile?.name)} className="truncate text-sm text-muted-foreground" title={pdfFile?.name}>
            {pdfFile?.name}
          </p>
          {submittedParse?.status === 'failed' ? (
            <PaperParseFailure
              error={submittedParse.error}
              retryError={parseRetryError}
              isRetrying={isRetryingParse}
              onRetry={() => onRetryParse?.(submittedDocumentId)}
            />
          ) : (
            <>
              <h4 className="text-sm font-medium">{t('Parsing…')}</h4>
              <PaperParseProgress
                currentStep={submittedParse?.step ?? 'uploading'}
                progress={submittedParse?.progress ?? 0}
              />
            </>
          )}
        </div>
      ) : (
        <form id={formId} onSubmit={(event) => void handleSubmit(event)} className="space-y-row">
          <label
            className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed border-foreground/25 px-4 py-block text-sm hover:bg-foreground/[0.04] focus-within:ring-2 focus-within:ring-foreground/40"
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => {
              event.preventDefault()
              selectFile('pdf', event.dataTransfer.files)
            }}
          >
            <Upload className="size-5 text-muted-foreground" aria-hidden="true" />
            {pdfFile ? (
              <span {...contentLabel(pdfFile.name)} className="max-w-full truncate" title={pdfFile.name}>
                {pdfFile.name}
              </span>
            ) : (
              t('Drop a PDF here or click to choose one')
            )}
            <input
              aria-label={t('PDF file')}
              type="file"
              accept=".pdf,application/pdf"
              className="sr-only"
              disabled={isUploading}
              onChange={(event) => {
                selectFile('pdf', event.target.files)
                event.target.value = ''
              }}
            />
          </label>

          {pdfError && <p role="alert" className="text-xs text-destructive">{explainError(pdfError, t)}</p>}

          {folders.length > 0 && (
            <label className="flex items-center justify-between gap-row text-sm">
              <span className="shrink-0 text-xs text-muted-foreground">{t('Save to folder')}</span>
              <select
                aria-label={t('Save to folder')}
                disabled={busy}
                value={folderId ?? ''}
                onChange={(event) => setFolderId(event.target.value || null)}
                className={cn(controlField, 'h-9')}
              >
                <option {...contentLabel(t('Top level'))} value="">
                  {t('Top level')}
                </option>
                {folders.map((folder) => (
                  <option {...contentLabel(folder.label)} key={folder.id} value={folder.id}>
                    {folder.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          <details open={Boolean(jsonFile || jsonError)} className="space-y-row">
            <summary tabIndex={0} className={cn(focusRing, 'w-fit cursor-pointer rounded-sm text-sm text-muted-foreground')}>
              {t('Already have a parse result?')}
            </summary>
            <label className="flex cursor-pointer items-center gap-row rounded-md text-sm focus-within:ring-2 focus-within:ring-foreground/40">
              <span className={controlButton}>{t('Select JSON')}</span>
              {jsonFile ? (
                <span {...contentLabel(jsonFile.name)} className="truncate" title={jsonFile.name}>
                  {jsonFile.name}
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">{t('MinerU JSON (optional)')}</span>
              )}
              <input
                aria-label={t('MinerU JSON file')}
                type="file"
                accept=".json,application/json"
                aria-describedby={jsonFile ? jsonNoteId : undefined}
                className="sr-only"
                disabled={isUploading}
                onChange={(event) => {
                  selectFile('json', event.target.files)
                  event.target.value = ''
                }}
              />
            </label>
          </details>
          {jsonError && <p role="alert" className="text-xs text-destructive">{explainError(jsonError, t)}</p>}

          {jsonFile && (
            <p id={jsonNoteId} role="note" className="rounded-md bg-foreground/[0.06] p-3 text-xs text-muted-foreground">
              {t(
                'The new parse result creates a new paper. Highlights and notes on existing papers stay with those papers and are not carried over.',
              )}
            </p>
          )}

          {namesMismatch && (
            <div className="space-y-2 rounded-md bg-foreground/[0.06] p-3">
              <p className="text-xs text-muted-foreground">
                {t('File names do not match. Choose the name used for the PaperReader folder and file list.')}
              </p>
              <div className="grid gap-2 sm:grid-cols-[minmax(0,0.8fr)_minmax(0,1fr)]">
                <label className="text-xs text-muted-foreground">
                  {t('Suggested name')}
                  <select
                    disabled={isUploading}
                    aria-label={t('Suggested paper name')}
                    {...contentLabel(selectedSuggestion)}
                    value={selectedSuggestion}
                    onChange={(event) => handleSuggestedNameChange(event.target.value)}
                    className={cn(controlField, 'font-sans mt-1 h-9')}
                  >
                    <option value="" disabled>
                      {t('Select')}
                    </option>
                    {suggestions.map((suggestion) => (
                      <option {...contentLabel(suggestion)} key={suggestion} value={suggestion}>
                        {suggestion}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-xs text-muted-foreground">
                  {t('Paper name')}
                  <input
                    disabled={isUploading}
                    aria-label={t('Paper display name')}
                    {...contentLabel(displayName)}
                    value={displayName}
                    onChange={(event) => handleSuggestedNameChange(event.target.value)}
                    className={cn(controlField, 'mt-1 h-9')}
                  />
                </label>
              </div>
            </div>
          )}

          {error !== null && (
            <p role="alert" className="text-xs text-destructive">
              {explainError(error, t) || explainFailure('Failed to upload PDF.', null, t)}
              {error === 'MinerU 未配置' && (
                <ModelSetupLink item="mineru" onBeforeNavigate={onClose} className="ml-1" />
              )}
            </p>
          )}
          <p id={destinationId} className="text-xs text-muted-foreground">
            {jsonFile
              ? t('The parse result will be imported directly from the JSON file.')
              : t('If you upload only a PDF, it will be sent to MinerU for parsing.')}
          </p>
        </form>
      )}
    </ModalFrame>
  )
}
