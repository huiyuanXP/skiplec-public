import { useState, useEffect, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { X, Upload } from 'lucide-react'
import { NoteFile, NoteCreationOptions } from '../types'
import { UserModelSelector } from './UserModelSelector'
import { DefaultModelNotice } from './DefaultModelNotice'
import { useEndpointConfig, type EndpointId } from '../contexts/EndpointConfigContext'
import { usePurposeModelSelection } from '../hooks/usePurposeModelSelection'
import { useToken } from '../contexts/TokenContext'
import { endpointIssue } from '../lib/endpointState'
import { cn } from '@/lib/utils'
import {
  controlBandButton,
  controlButton,
  controlField,
  controlPrimaryButton,
  controlQuietButton,
  rowList,
} from '@/components/ui/controls'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { Tooltip } from '@/components/ui/Tooltip'
import { createNoteFile, getActiveGenerationFiles, normalizeNoteFile, recordingUsesTranscript } from '../lib/noteFiles'
import { loadNoteFilePreview } from '../lib/noteFilePreview'
import { TermsAgreementCheckbox } from './TermsAgreementCheckbox'
import { getReviewOutlinePreference, setReviewOutlinePreference } from '../pages/HtmlNotes/outlineReviewPreference'
import {
  OUTPUT_LANGUAGES,
  defaultOutputLanguage,
  getNewNoteLanguage,
  getNewNoteTermsAccepted,
  setNewNoteLanguage,
  setNewNoteTermsAccepted,
} from '../lib/newNotePreferences'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '@/lib/providerErrors'
import { TranscriptionNotice } from './TranscriptionNotice'
import { useTranscriptionIssue } from '../hooks/useTranscriptionIssue'

type FileType = 'recording' | 'slides' | 'subtitle'

interface NewNoteDialogProps {
  isOpen: boolean
  onClose: () => void
  onSubmit: (options: NoteCreationOptions) => void | Promise<void>
  initialFiles?: NoteFile[]
  /** What the note is about, when it starts from a knowledge-map node; shown above the file sections. */
  topic?: string
}

type ParsingModels = Partial<Record<'slides' | 'recording', { model: string; provider: EndpointId }>>

interface FileTypeConfig {
  accept: string
  uploadLabel: string
  modelLabel: string
  multiple: boolean
}

const FILE_TYPE_CONFIG: Record<'recording' | 'slides', FileTypeConfig> = {
  recording: {
    accept: 'audio/*,video/*,.ts',
    uploadLabel: 'Upload audio or video file',
    modelLabel: 'Parsing Model for Recording',
    multiple: false,
  },
  slides: {
    accept: '.pdf,.ppt,.pptx,.key',
    uploadLabel: 'Upload presentation file',
    modelLabel: 'Parsing Model for Slides',
    multiple: true,
  },
}

function FileUploadZone({
  accept,
  multiple = false,
  uploadLabel,
  compact = false,
  onFileSelect,
}: {
  accept: string
  multiple?: boolean
  compact?: boolean
  uploadLabel: string
  onFileSelect: (files: File[]) => void
}): ReactNode {
  const { t } = useTranslation()

  function handleChange(event: React.ChangeEvent<HTMLInputElement>): void {
    const selectedFiles = Array.from(event.target.files ?? [])
    if (selectedFiles.length > 0) onFileSelect(selectedFiles)
    event.target.value = ''
  }

  return (
    <label
      className={cn(
        'cursor-pointer focus-within:ring-2 focus-within:ring-foreground/40',
        compact
          ? controlQuietButton
          : 'flex flex-col items-center gap-2 rounded-lg border border-dashed border-foreground/25 px-4 py-5 text-center text-xs text-muted-foreground hover:bg-foreground/[0.04]',
      )}
    >
      <Upload className="size-4" aria-hidden="true" />
      {compact ? t('Add slides') : t(uploadLabel)}
      <input
        type="file"
        aria-label={t(uploadLabel)}
        name="note-file"
        accept={accept}
        multiple={multiple}
        onChange={handleChange}
        className="sr-only"
      />
    </label>
  )
}

function SourceSelectionRow({
  noteFile,
  onRemove,
  onToggleSource,
}: {
  noteFile: NoteFile
  onRemove: () => void
  onToggleSource: (source: 'screenshot' | 'transcript') => void
}): ReactNode {
  const { t } = useTranslation()
  const normalizedFile = normalizeNoteFile(noteFile)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    if (noteFile.type === 'subtitle') {
      setPreviewUrl(null)
      return
    }

    void loadNoteFilePreview(noteFile).then((nextPreviewUrl) => {
      if (!cancelled) {
        setPreviewUrl(nextPreviewUrl)
      }
    })

    return () => {
      cancelled = true
    }
  }, [noteFile])

  const sourceOptions =
    normalizedFile.type === 'recording'
      ? [
          { source: 'transcript' as const, label: 'Use transcript' },
          { source: 'screenshot' as const, label: 'Use screenshots' },
        ]
      : [{ source: 'screenshot' as const, label: 'Use slide screenshots' }]

  const previewFallback =
    normalizedFile.type === 'recording' ? (normalizedFile.file.type.startsWith('audio/') ? 'Audio' : 'Video') : 'Slides'

  return (
    <li className="flex items-center gap-2 py-2">
      <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-md bg-foreground/[0.06] text-xs text-muted-foreground">
        {previewUrl ? (
          <img src={previewUrl} alt={t('{{name}} preview', { name: normalizedFile.name })} className="size-full object-cover" />
        ) : (
          t(previewFallback)
        )}
      </div>
      <div className="min-w-0 flex-1 space-y-tight">
        <p {...contentLabel(normalizedFile.name)} className="truncate text-sm font-medium" title={normalizedFile.name}>
          {normalizedFile.name}
        </p>
        <div className="flex flex-wrap gap-x-row gap-y-tight">
          {sourceOptions.map((option) => (
            <label key={option.source} className="flex cursor-pointer items-center gap-tight text-xs">
              <input
                type="checkbox"
                name={`source-${normalizedFile.type}-${option.source}`}
                aria-label={t(option.label)}
                checked={normalizedFile.selectedSources?.includes(option.source) ?? false}
                onChange={() => onToggleSource(option.source)}
                className="size-4 shrink-0 accent-foreground"
              />
              {t(option.label)}
            </label>
          ))}
        </div>
      </div>
      <Tooltip>
        <button
          type="button"
          onClick={onRemove}
          className={controlBandButton}
          aria-label={`${t('Remove')}: ${normalizedFile.name}`}
        >
          <X aria-hidden="true" />
        </button>
      </Tooltip>
    </li>
  )
}

export function NewNoteDialog({ isOpen, onClose, onSubmit, initialFiles, topic }: NewNoteDialogProps): ReactNode {
  const { t, i18n } = useTranslation()
  const endpointConfig = useEndpointConfig()
  const { activeEndpoint, chatModels } = endpointConfig
  const {
    model: noteModel,
    provider: noteProvider,
    select: selectNoteModel,
    selectAuto: selectAutoNoteModel,
  } = usePurposeModelSelection('note_generation', { resetKey: isOpen })
  const { balance, refreshBalance } = useToken()
  const [files, setFiles] = useState<NoteFile[]>([])
  const [wantsSubtitleFile, setWantsSubtitleFile] = useState(false)
  const [chosenLanguage, setChosenLanguage] = useState<string | null>(getNewNoteLanguage)
  const language = chosenLanguage ?? defaultOutputLanguage(i18n?.language)
  // Hosted asks for the terms on every note; self-hosted asks once and remembers a successful submission.
  const [termsRemembered, setTermsRemembered] = useState(() => IS_LOCAL_AUTH_MODE && getNewNoteTermsAccepted())
  const [termsAccepted, setTermsAccepted] = useState(termsRemembered)
  const [termsShake, setTermsShake] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [reviewOutline, setReviewOutline] = useState(getReviewOutlinePreference)
  const [parsing, setParsing] = useState<ParsingModels>({})
  const {
    status: transcriptionStatus,
    issue,
    coarse,
    coarseSeconds,
    refresh: refreshTranscription,
  } = useTranscriptionIssue(isOpen)

  useEffect(() => {
    if (!isOpen) setParsing({})
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    setChosenLanguage(getNewNoteLanguage())
    const remembered = IS_LOCAL_AUTH_MODE && getNewNoteTermsAccepted()
    setTermsRemembered(remembered)
    setTermsAccepted(remembered)
  }, [isOpen])

  useEffect(() => {
    if (isOpen) {
      void refreshBalance()
      if (initialFiles && initialFiles.length > 0) {
        setFiles(initialFiles.map(normalizeNoteFile))
        setWantsSubtitleFile(initialFiles.some((file) => file.type === 'subtitle'))
      }
    }
  }, [isOpen, initialFiles, refreshBalance])

  useEffect(() => {
    if (files.some(recordingUsesTranscript)) {
      return
    }

    if (wantsSubtitleFile) {
      setWantsSubtitleFile(false)
    }
    if (files.some((file) => file.type === 'subtitle')) {
      setFiles((prev) => prev.filter((file) => file.type !== 'subtitle'))
    }
  }, [files, wantsSubtitleFile])

  const activeEndpointId = activeEndpoint?.endpoint_id ?? ''
  if (!isOpen) return null

  const getFilesByType = (type: FileType): NoteFile[] => files.filter((f) => f.type === type)
  const hasRecording = files.some((file) => file.type === 'recording')
  const subtitle = files.find((file) => file.type === 'subtitle')
  const activeGenerationFiles = getActiveGenerationFiles(files)
  const hasActiveRecording = activeGenerationFiles.some((file) => file.type === 'recording')
  const hasActiveSlides = activeGenerationFiles.some((file) => file.type === 'slides')
  const parsingReady = (type: keyof ParsingModels) => {
    const choice = parsing[type]
    return choice && !endpointIssue(endpointConfig, choice.provider) &&
      chatModels.some((item) => item.id === choice.model && item.endpoint_id === choice.provider)
  }
  const hasRequiredModels = Boolean(
    noteModel && (noteProvider || activeEndpointId) && !endpointIssue(endpointConfig, noteProvider) &&
    (!hasActiveRecording || parsingReady('recording')) &&
    (!hasActiveSlides || parsingReady('slides')),
  )
  const canSubmit = activeGenerationFiles.length > 0 && hasRequiredModels
  const isComplete = hasActiveRecording && hasActiveSlides
  const subtitleAllowed = files.some(recordingUsesTranscript)
  const needsTranscription = subtitleAllowed && !subtitle
  const transcriptionNoticeApplies = !subtitle && (!hasRecording || subtitleAllowed)
  const transcriptionBlocked = needsTranscription && (
    transcriptionStatus === 'checking' ||
    transcriptionStatus === 'failed' ||
    transcriptionStatus === 'blocked'
  )
  const showTranscriptionNotice = Boolean(issue && transcriptionNoticeApplies)
  const showTranscriptionCheckFailed = transcriptionStatus === 'failed' && transcriptionNoticeApplies
  const showTranscriptionChecking = transcriptionStatus === 'checking' && transcriptionNoticeApplies
  const showCoarse = coarse && !subtitle && subtitleAllowed

  // With usage-based billing, exact cost is unknown upfront.
  // Block only if balance is already negative (check_negative_balance handles server-side).
  const hasInsufficientBalance = balance !== null && balance < 0

  function addFiles(type: FileType, selectedFiles: File[]): void {
    const newFiles: NoteFile[] = selectedFiles.map((file) => createNoteFile(type, file))
    setFiles((prev) => {
      if (type !== 'slides') {
        return [...prev.filter((f) => f.type !== type), newFiles[0]]
      }

      const nonSlides = prev.filter((f) => f.type !== 'slides')
      const existingSlides = prev.filter((f) => f.type === 'slides')
      const mergedSlides = [...existingSlides]

      newFiles.forEach((newFile) => {
        const existingIndex = mergedSlides.findIndex((file) => file.name === newFile.name)
        if (existingIndex >= 0) {
          mergedSlides[existingIndex] = newFile
        } else {
          mergedSlides.push(newFile)
        }
      })

      return [...nonSlides, ...mergedSlides]
    })
  }

  function removeFile(type: FileType, fileName?: string): void {
    setFiles((prev) => {
      if (type === 'slides' && fileName) {
        return prev.filter((f) => !(f.type === 'slides' && f.name === fileName))
      }
      return prev.filter((f) => f.type !== type)
    })
    if (type === 'subtitle') setWantsSubtitleFile(false)
  }

  function toggleFileSource(type: 'recording' | 'slides', fileName: string, source: 'screenshot' | 'transcript'): void {
    setFiles((prev) =>
      prev.map((file) => {
        if (file.type !== type || file.name !== fileName) {
          return file
        }

        const normalized = normalizeNoteFile(file)
        const selectedSources = new Set(normalized.selectedSources)
        if (selectedSources.has(source)) {
          selectedSources.delete(source)
        } else {
          selectedSources.add(source)
        }

        return {
          ...file,
          selectedSources: Array.from(selectedSources),
        }
      }),
    )
  }

  function getSubmitOptions(): NoteCreationOptions {
    return {
      files: files.map(normalizeNoteFile),
      language,
      ...(topic && { topic }),
      slidesModel: hasActiveSlides ? parsing.slides?.model : undefined,
      slidesProvider: hasActiveSlides ? parsing.slides?.provider : undefined,
      recordingModel: hasActiveRecording ? parsing.recording?.model : undefined,
      recordingProvider: hasActiveRecording ? parsing.recording?.provider : undefined,
      noteModel,
      noteProvider: noteProvider || activeEndpointId,
    }
  }

  function handleClose(): void {
    setFiles([])
    setWantsSubtitleFile(false)
    setTermsAccepted(termsRemembered)
    setTermsShake(false)
    setSubmitError(null)
    onClose()
  }

  async function handleSubmit(): Promise<void> {
    if (submitting || !canSubmit || hasInsufficientBalance || transcriptionBlocked) return
    if (!termsAccepted) {
      setTermsShake(true)
      // Reset shake after animation completes so it can retrigger
      setTimeout(() => setTermsShake(false), 600)
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const pending = onSubmit(getSubmitOptions())
      if (pending) await pending
      if (IS_LOCAL_AUTH_MODE) setNewNoteTermsAccepted()
      handleClose()
    } catch (error) {
      setSubmitError(explainError(error, t))
    } finally {
      setSubmitting(false)
    }
  }

  function renderFileSection(type: 'recording' | 'slides', title: string): ReactNode {
    const cfg = FILE_TYPE_CONFIG[type]
    const selectedFiles = getFilesByType(type)
    const hasFiles = selectedFiles.length > 0
    const upload = (
      <FileUploadZone
        accept={cfg.accept}
        multiple={cfg.multiple}
        uploadLabel={cfg.uploadLabel}
        compact={hasFiles}
        onFileSelect={(selected) => addFiles(type, selected)}
      />
    )

    return (
      <section className="min-w-0 space-y-row">
        <div className="flex min-h-8 flex-wrap items-center justify-between gap-tight">
          <h4 className="text-sm font-medium">{t(title)}</h4>
          {hasFiles && cfg.multiple && upload}
        </div>
        {hasFiles ? (
          <>
            <ul className={rowList}>
              {selectedFiles.map((file) => (
                <SourceSelectionRow
                  key={file.name}
                  noteFile={file}
                  onRemove={() => removeFile(type, file.name)}
                  onToggleSource={(source) => toggleFileSource(type, file.name, source)}
                />
              ))}
            </ul>
            <div className="space-y-tight">
              <p className="text-xs text-muted-foreground">{t(cfg.modelLabel)}</p>
              <UserModelSelector
                trapTab
                purpose={type === 'recording' ? 'lecture_parsing' : 'slide_parsing'}
                selectedModel={parsing[type]?.model ?? ''}
                selectedProvider={parsing[type]?.provider}
                onModelSelect={(model, provider) => setParsing((prev) => ({ ...prev, [type]: { model, provider } }))}
              />
            </div>
          </>
        ) : upload}
      </section>
    )
  }

  return (
    <ModalFrame
      title={t('Create New Note')}
      onClose={handleClose}
      busy={submitting}
      className="max-w-3xl bg-popover"
      footer={
        <div className="w-full min-w-0 space-y-2">
          <DefaultModelNotice model={noteModel} />
          {!termsRemembered && (
            <TermsAgreementCheckbox
              checked={termsAccepted}
              onChange={(v) => {
                setTermsAccepted(v)
                if (v) setTermsShake(false)
              }}
              shake={termsShake}
            />
          )}

          {canSubmit && !isComplete && (
            <p className="text-xs text-muted-foreground">
              {t('incomplete_materials_inline', {
                type: hasActiveRecording ? t('lecture recording') : t('lecture slides'),
              })}
            </p>
          )}

          {submitError && (
            <p role="alert" className="text-xs text-destructive">
              {submitError}
            </p>
          )}

          <div className="flex items-center justify-between gap-2">
            <Tooltip>
              <button type="button" onClick={handleClose} disabled={submitting} className={controlButton}>
                {t('Cancel')}
              </button>
            </Tooltip>

            <div className="flex min-w-0 items-center gap-2">
              {canSubmit && balance !== null && (
                <div className="min-w-0 break-words text-right text-xs text-muted-foreground">
                  <p className={hasInsufficientBalance ? 'text-destructive' : undefined}>
                    {t('balance')}: {Math.floor(balance)} {t('tokens')}
                  </p>
                  {hasInsufficientBalance && (
                    <p className="text-xs text-destructive mt-0.5">
                      {t('Insufficient tokens.')}{' '}
                      <a href="/tokens" target="_blank" rel="noopener noreferrer" className="underline hover:text-destructive/80">
                        {t('Get more')}
                      </a>
                    </p>
                  )}
                </div>
              )}

              <Tooltip>
                <button
                  type="button"
                  onClick={() => void handleSubmit()}
                  disabled={submitting || !canSubmit || hasInsufficientBalance || transcriptionBlocked}
                  className={controlPrimaryButton}
                >
                  {t('Generate Note')}
                </button>
              </Tooltip>
            </div>
          </div>
        </div>
      }
    >
      <div className="space-y-block">
        {topic && (
          <p className="break-words text-sm" data-testid="new-note-topic">
            {t('New note about')}: <strong {...contentLabel(topic)} className="font-medium">{topic}</strong>
          </p>
        )}

        <div className="grid gap-block md:grid-cols-2">
          <div className="min-w-0 space-y-row">
            {renderFileSection('recording', 'Lecture Recording')}
            {showTranscriptionCheckFailed && (
              <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
                <span>{t('Could not check the transcription settings.')}</span>
                <button type="button" onClick={refreshTranscription} className={controlButton}>
                  {t('Retry')}
                </button>
              </div>
            )}
            {showTranscriptionChecking && (
              <span role="status" className="sr-only">
                {t('Checking the transcription settings.')}
              </span>
            )}
            {showTranscriptionNotice && issue && (
              <TranscriptionNotice
                issue={issue}
                alert={transcriptionBlocked}
                detail={
                  transcriptionBlocked
                    ? t('You can also upload a subtitle file, or uncheck “Use transcript”.')
                    : undefined
                }
              />
            )}
            {showCoarse && (
              <p className="text-xs text-muted-foreground">
                {t('The current service returns text only, so jumps land within about {{seconds}} seconds.', {
                  seconds: coarseSeconds ?? 60,
                })}
              </p>
            )}
            {!hasRecording && (
              <p className="text-xs text-muted-foreground">
                {t('Upload audio or video. Subtitles are optional (SRT, VTT or TXT).')}
              </p>
            )}
            {subtitleAllowed && (
              <>
                <label className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    name="subtitle-file-enabled"
                    checked={wantsSubtitleFile}
                    onChange={(event) => setWantsSubtitleFile(event.target.checked)}
                    className="size-4 shrink-0 accent-foreground"
                  />
                  {t('I have subtitle file (SRT, VTT, TXT)')}
                </label>
                {wantsSubtitleFile && !subtitle && (
                  <label className={cn(controlQuietButton, 'ml-4 cursor-pointer focus-within:ring-2 focus-within:ring-foreground/40')}>
                    <Upload aria-hidden="true" />
                    {t('Upload subtitle file')}
                    <input
                      type="file"
                      name="subtitle-file"
                      accept=".srt,.vtt,.txt"
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        if (file) addFiles('subtitle', [file])
                      }}
                      className="sr-only"
                    />
                  </label>
                )}
                {subtitle && (
                  <div className="ml-6 flex items-center justify-between gap-2">
                    <p {...contentLabel(subtitle.name)} className="truncate text-xs" title={subtitle.name}>
                      {subtitle.name}
                    </p>
                    <Tooltip>
                      <button
                        type="button"
                        onClick={() => removeFile('subtitle')}
                        className={controlBandButton}
                        aria-label={`${t('Remove')}: ${subtitle.name}`}
                      >
                        <X aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                )}
              </>
            )}
          </div>
          {renderFileSection('slides', 'Lecture Slides')}
        </div>

        <label className="grid items-center gap-2 sm:grid-cols-2">
          <span className="text-sm font-medium">{t('Output Language')}</span>
          <select
            className={cn(controlField, 'h-9')}
            value={language}
            onChange={(event) => {
              setChosenLanguage(event.target.value)
              setNewNoteLanguage(event.target.value)
            }}
          >
            {OUTPUT_LANGUAGES.map(({ value, label }) => (
              <option key={value} value={value}>{t(label)}</option>
            ))}
          </select>
        </label>

        <div className="grid items-center gap-2 sm:grid-cols-2">
          <h4 className="text-sm font-medium">{t('Note Generation Model')}</h4>
          <UserModelSelector
            trapTab
            purpose="note_generation"
            selectedModel={noteModel}
            selectedProvider={noteProvider || undefined}
            onModelSelect={selectNoteModel}
            onModelSelectAuto={selectAutoNoteModel}
            openUpward
          />
        </div>

        <label className="flex cursor-pointer items-start gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            checked={reviewOutline}
            onChange={(e) => {
              setReviewOutline(e.target.checked)
              setReviewOutlinePreference(e.target.checked)
            }}
            className="mt-0.5 size-4 shrink-0 accent-foreground"
          />
          <span>
            {t('Review the outline before generating')}
            <span className="block text-xs text-muted-foreground">
              {t('You can edit the chapters before generating the note.')}
            </span>
          </span>
        </label>
      </div>
    </ModalFrame>
  )
}
