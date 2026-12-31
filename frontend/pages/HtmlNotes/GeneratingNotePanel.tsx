import { useTranslation } from 'react-i18next'
import { useEffect, useRef, useState } from 'react'
import { MarkdownRenderer } from '../../components/MarkdownRenderer'
import { useModelCatalog } from '../../contexts/ModelCatalogContext'
import { blockNotice, modelBlock } from '../../lib/modelCatalog'
import { UserModelSelector } from '../../components/UserModelSelector'
import { Check, RotateCcw } from 'lucide-react'
import { controlButton, controlPrimaryButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { API_BASE_URL } from '../../services/api'
import type { FailedImage, OutlineDoc } from '../../services/api/types'
import { GeneratingNote, GeneratingStage } from '../../types'
import { getProgressBarColor, getProgressWidth, type RetrySelection, type RetryStageName } from './types'
import {
  blockedNoteSelection,
  savedNoteSelection,
  switchNoteSelection,
} from './noteGenerationStreaming'
import type { UploadStage } from './multiFileUpload'
import { FailedImagesPanel } from './FailedImagesPanel'
import { ChapterStreamView } from './ChapterStreamView'
import { explainError } from '../../lib/providerErrors'
import { enrichmentRetryStep } from './noteEnrichmentFlow'
import { screenshotFailure } from './screenshotFailure'
import { useWorkspaceNavigation } from '../../contexts/WorkspaceExitContext'
import { contentLabel } from '@/lib/contentLabel'

function ParsingStageRetry({
  purpose,
  model,
  provider,
  onSelect,
  onRetry,
}: {
  purpose: 'slide_parsing' | 'lecture_parsing'
  model: string
  provider: string
  onSelect: (model: string, provider: string) => void
  onRetry: () => void
}): JSX.Element {
  const { t } = useTranslation()
  const { sources, status } = useModelCatalog()
  const ready = status === 'ready' && Boolean(model && provider) &&
    modelBlock(sources, purpose, provider, model) === null
  return (
    <div className="flex min-w-0 items-center gap-2">
      <UserModelSelector
        purpose={purpose}
        selectedModel={model}
        selectedProvider={provider}
        onModelSelect={onSelect}
      />
      <button type="button" disabled={!ready} onClick={onRetry} className={cn(controlButton, 'h-7 px-2 text-xs')}>
        {t('Retry')}
      </button>
    </div>
  )
}

/** Map backend current_step values to i18n keys */
const STEP_LABEL_KEYS: Record<string, string> = {
  downloading: 'step_downloading',
  waiting_for_upload: 'step_waiting_for_upload',
  initializing: 'step_initializing',
  extracting_frames: 'step_extracting_frames',
  converting_pdf: 'step_converting_pdf',
  analyzing_slides: 'step_analyzing_slides',
  transcribing_and_analyzing: 'step_transcribing_and_analyzing',
  finalizing: 'step_finalizing',
  starting: 'step_starting',
  backing_up: 'step_backing_up',
  aligning: 'step_aligning',
  enriching: 'step_enriching',
  assembling: 'step_assembling',
  saving: 'step_saving',
  outline: 'step_outline',
  chapters: 'step_chapters',
  reconnecting: 'step_reconnecting',
}

function showsFileList(fileUploads: GeneratingStage['fileUploads']): boolean {
  return !!fileUploads && (fileUploads.length > 1 || fileUploads.some((file) => file.status === 'error'))
}

interface GeneratingNotePanelProps {
  generatingNote: GeneratingNote
  retrySelection: RetrySelection | null
  onRetryModelSelect: (generatingId: string, stage: RetryStageName, modelId: string, provider: string) => void
  onRetryStage: (generatingId: string, stageName: 'slides' | 'recording' | 'note') => void
  onFailedImagesRetry?: (generatingId: string) => void
  onFailedImagesUpdate: (generatingId: string, failedImages: FailedImage[]) => void
  onSkipFailedAndGenerate: (generatingId: string, noteModel: string, provider: string) => void
  onRetryFile?: (generatingId: string, stage: UploadStage, fileIndex: number) => void
  onSkipFile?: (generatingId: string, stage: UploadStage, fileIndex: number) => void
  onSkipFailedFiles?: (generatingId: string, stage: UploadStage) => void
  /** The user reviewed the outline of a paused generation and starts generating. */
  onSubmitOutlineReview?: (generatingId: string, outline: OutlineDoc) => void
  /** Retry model outline generation for a paused review. */
  onRetryOutlineReview?: (generatingId: string, taskId: string) => void
  /** Keep unsubmitted outline edits with the generating note. */
  onOutlineReviewDraftChange?: (generatingId: string, draft: OutlineDoc) => void
}

interface Announcement {
  en: string
  zh: string
}

export function GeneratingNotePanel({
  generatingNote,
  retrySelection,
  onRetryModelSelect,
  onRetryStage,
  onFailedImagesRetry,
  onFailedImagesUpdate,
  onSkipFailedAndGenerate,
  onRetryFile,
  onSkipFile,
  onSkipFailedFiles,
  onSubmitOutlineReview,
  onRetryOutlineReview,
  onOutlineReviewDraftChange,
}: GeneratingNotePanelProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const { navigate } = useWorkspaceNavigation()
  const { sources, status: catalogStatus } = useModelCatalog()
  const [announcement, setAnnouncement] = useState<Announcement | null>(null)

  const hasStages = generatingNote.stages && generatingNote.stages.length > 0
  const outlineReview = generatingNote.outlineReview
  const failedStage = generatingNote.stages?.find((s) => s.status === 'error')
  const imageStage = generatingNote.stages?.find((s) => s.taskId && s.taskId === generatingNote.failedImagesTaskId)
  const hasError = generatingNote.status === 'error' || !!failedStage
  // Enrichment retries its failed note step on the card; a stepwise run continues on the regenerate page.
  const canRetry = !generatingNote.regenerate
  // A recording transcribed before its enrichment started waits here for the user to continue.
  const pendingEnrichment = !!generatingNote.enrichment && generatingNote.status === 'pending'
  const fallbackStep = enrichmentRetryStep(generatingNote)

  const retryParams = generatingNote.retryParams
  const noteModel = retryParams?.noteModel || retryParams?.model || ''
  const noteProvider = retryParams?.provider || ''
  const retryForStage = (stage: RetryStageName): RetrySelection | null =>
    retrySelection && retrySelection.generatingId === generatingNote.id && retrySelection.stage === stage
      ? retrySelection
      : null

  const noteRetry = retryForStage('note')
  const savedNote = retryParams ? savedNoteSelection(retryParams) : undefined
  const noteChoice = { model: noteRetry?.model || noteModel, provider: noteRetry?.provider || noteProvider }
  const effectiveNote = savedNote ? switchNoteSelection(savedNote, noteChoice) : noteChoice
  const noteBlock = blockedNoteSelection(sources, effectiveNote)
  const noteChoiceBlock = modelBlock(sources, 'note_generation', noteChoice.provider, noteChoice.model)
  const chapterBlock = noteBlock && !noteChoiceBlock ? noteBlock : null
  const noteFailed = generatingNote.stages?.some((stage) => stage.name === 'note' && stage.status === 'error')
  const regenerateFailed =
    Boolean(generatingNote.regenerate) && (hasError || generatingNote.status === 'pending')
  const [stagesFading, setStagesFading] = useState(false)
  const [stagesGone, setStagesGone] = useState(false)
  const fadeTimersRef = useRef<ReturnType<typeof setTimeout>[]>([])

  useEffect(() => {
    setStagesFading(false)
    setStagesGone(false)
  }, [generatingNote.id])

  useEffect(() => {
    if (generatingNote.status !== 'completed' || !hasStages) return
    const t1 = setTimeout(() => setStagesFading(true), 600)
    const t2 = setTimeout(() => setStagesGone(true), 1200)
    fadeTimersRef.current = [t1, t2]
    return () => fadeTimersRef.current.forEach(clearTimeout)
  }, [generatingNote.status, generatingNote.id, hasStages])

  // One failed upload can populate several stages and individual files.
  const shownErrors = new Set<string>()
  const firstOccurrence = (message: string) => {
    if (!message || shownErrors.has(message)) return false
    shownErrors.add(message)
    return true
  }

  /** Render per-file upload progress when a source has several files or a failed file */
  const renderFileUploads = (stage: GeneratingStage) => {
    const { fileUploads } = stage
    if (!fileUploads || stage.name === 'note' || !showsFileList(fileUploads)) return null
    const stageName = stage.name

    const completedCount = fileUploads.filter((f) => f.status === 'completed').length
    const hasErrors = fileUploads.some((f) => f.status === 'error')
    const hasManyFiles = fileUploads.length > 1

    return (
      <div className="mt-2 space-y-2">
        {fileUploads.map((file, index) => {
          const isCompleted = file.status === 'completed'
          const isError = file.status === 'error'
          const fileError = isError ? explainError(file.errorMessage, t, fallbackStep) : ''
          const isSkipped = file.status === 'skipped'
          const isUploading = file.status === 'uploading'

          return (
            <div key={index}>
              <div className="flex items-center justify-between mb-0.5">
                <span
                  {...contentLabel(file.fileName)}
                  className={`text-xs truncate max-w-[60%] ${
                    isError ? 'text-destructive/80' : isSkipped ? 'text-muted-foreground/50' : 'text-muted-foreground'
                  }`}
                >
                  {file.fileName}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  {isCompleted && <Check className="size-3 text-muted-foreground" />}
                  {isUploading && <span className="text-xs text-muted-foreground tabular-nums">{file.progress}%</span>}
                  {isError && (
                    <>
                      <button
                        onClick={() => onRetryFile?.(generatingNote.id, stageName, index)}
                        className={cn(controlButton, 'h-7 px-2 text-xs')}
                      >
                        {t('Retry')}
                      </button>
                      {hasManyFiles && (
                        <button
                          onClick={() => onSkipFile?.(generatingNote.id, stageName, index)}
                          className={cn(controlButton, 'h-7 px-2 text-xs')}
                        >
                          {t('Skip')}
                        </button>
                      )}
                    </>
                  )}
                  {isSkipped && <span className="text-xs text-muted-foreground/50">{t('Skipped')}</span>}
                </div>
              </div>
              <div
                className="h-1 w-full rounded-full overflow-hidden"
                style={{ background: isError ? 'rgba(176,64,64,0.1)' : 'rgba(44,40,37,0.08)' }}
              >
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    isError
                      ? 'bg-destructive/40'
                      : isSkipped
                        ? 'bg-foreground/20'
                        : isCompleted
                          ? 'bg-foreground'
                          : 'bg-foreground/50'
                  }`}
                  style={{ width: `${isCompleted || isSkipped ? 100 : file.progress}%` }}
                />
              </div>
              {firstOccurrence(fileError) && (
                <p className="mt-0.5 text-xs text-destructive/60">{fileError}</p>
              )}
            </div>
          )
        })}

        {hasErrors && hasManyFiles && (
          <button
            onClick={() => onSkipFailedFiles?.(generatingNote.id, stageName)}
            className={cn(controlButton, 'mt-1 h-7 px-3 text-xs')}
          >
            {t('Force Continue')} ({completedCount}/{fileUploads.length} {t('uploaded')})
          </button>
        )}
      </div>
    )
  }

  useEffect(() => {
    if (!hasError) return
    let cancelled = false
    const fetchAnnouncement = async () => {
      try {
        const response = await fetch(`${API_BASE_URL}/config/announcement`)
        if (!response.ok || cancelled) return
        const data: Announcement = await response.json()
        if (!cancelled && (data.en || data.zh)) setAnnouncement(data)
      } catch {
        // optional — ignore
      }
    }
    fetchAnnouncement()
    return () => {
      cancelled = true
    }
  }, [hasError])

  const announcementText = announcement ? (i18n.language === 'zh' ? announcement.zh : announcement.en) : ''

  return (
    <div className="p-6">
      {/* Title */}
      <h2 {...contentLabel(generatingNote.title)} className="font-serif text-lg font-medium mb-5">
        {generatingNote.title}
      </h2>

      {/* Stage progress — thin lines, no box */}
      {hasStages && !stagesGone && (
        <div className={`mb-6 space-y-3 transition-opacity duration-500 ${stagesFading ? 'opacity-0' : 'opacity-100'}`}>
          {(generatingNote.stages ?? []).map((stage) => {
            const isError = stage.status === 'error'
            const stageError = isError ? explainError(stage.errorMessage, t, fallbackStep) : ''
            const showStageError = firstOccurrence(stageError)
            const warning =
              stage.status === 'completed' && stage.screenshotFailure ? screenshotFailure(stage.screenshotFailure) : null
            const isProcessing = stage.status === 'processing'
            const isUploading = stage.status === 'uploading'
            const rowRetry = retryForStage(stage.name)

            const hasFileUploads = showsFileList(stage.fileUploads)
            const uploadedCount = stage.fileUploads?.filter((f) => f.status === 'completed').length ?? 0
            const totalCount = stage.fileUploads?.length ?? 0

            return (
              <div key={stage.name}>
                <div className="flex items-center justify-between mb-1">
                  <span
                    className={`text-xs ${isError && !hasFileUploads ? 'text-destructive/60' : 'text-muted-foreground'}`}
                  >
                    {stage.label}
                    {hasFileUploads && (isUploading || isProcessing) && (
                      <span className="ml-1 text-muted-foreground/60">
                        ({uploadedCount}/{totalCount})
                      </span>
                    )}
                  </span>
                  {isProcessing && stage.name === 'note' && stage.charCount != null && stage.charCount > 0 && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {stage.charCount.toLocaleString()} {t('chars')}
                    </span>
                  )}
                  {isProcessing &&
                    (stage.name !== 'note' || (stage.currentStep && STEP_LABEL_KEYS[stage.currentStep])) &&
                    !hasFileUploads && (
                      <span className="text-xs text-muted-foreground">
                        {stage.currentStep && STEP_LABEL_KEYS[stage.currentStep]
                          ? `${t(STEP_LABEL_KEYS[stage.currentStep])} `
                          : ''}
                        {stage.progress}%
                      </span>
                    )}
                  {isUploading && stage.name !== 'note' && !hasFileUploads && (
                    <span className="text-xs text-muted-foreground">
                      {t('Uploading')} {stage.progress}%
                    </span>
                  )}
                  {canRetry && !generatingNote.enrichment && isError && stage.name !== 'note' && (!hasFileUploads || stage.taskId) && (
                    stage.name === 'recording' && !stage.selection ? (
                      <button
                        type="button"
                        onClick={() => onRetryStage(generatingNote.id, stage.name)}
                        className={cn(controlButton, 'h-7 px-2 text-xs')}
                      >
                        {t('Retry')}
                      </button>
                    ) : (
                      <ParsingStageRetry
                        purpose={stage.name === 'slides' ? 'slide_parsing' : 'lecture_parsing'}
                        model={rowRetry?.model || stage.selection?.model || ''}
                        provider={rowRetry?.provider || stage.selection?.provider || ''}
                        onSelect={(model, endpoint) => onRetryModelSelect(generatingNote.id, stage.name, model, endpoint)}
                        onRetry={() => onRetryStage(generatingNote.id, stage.name)}
                      />
                    )
                  )}
                </div>
                {!hasFileUploads && (
                    <div
                      className={`h-1.5 w-full rounded-full overflow-hidden ${
                        isError ? 'bg-destructive/10' : 'bg-foreground/8'
                      }`}
                      style={{ background: isError ? 'rgba(176,64,64,0.1)' : 'rgba(44,40,37,0.08)' }}
                    >
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${getProgressBarColor(stage.status)}`}
                        style={{ width: `${getProgressWidth(stage.status, stage.progress)}%` }}
                      />
                    </div>
                )}
                {hasFileUploads && renderFileUploads(stage)}
                {showStageError && (
                  <p role="alert" className="mt-1 text-xs text-destructive">{stageError}</p>
                )}
                {warning && (
                  <p role="status" className="mt-1 text-xs text-muted-foreground">
                    {t('{{reason}} {{step}}', {
                      reason: t(warning.key, warning.values),
                      step: t('The note is still generated. When it finishes, the note page shows how to add them.'),
                    })}
                  </p>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* Failed images panel — shown when parsing had partial failures */}
      {generatingNote.status === 'partial_failure' &&
        generatingNote.failedImages &&
        generatingNote.failedImages.length > 0 &&
        generatingNote.failedImagesTaskId && (
          <div className="mb-6">
            <FailedImagesPanel
              failedImages={generatingNote.failedImages}
              taskId={generatingNote.failedImagesTaskId}
              key={generatingNote.failedImagesTaskId}
              parsingPurpose={imageStage?.name === 'recording' ? 'lecture_parsing' : 'slide_parsing'}
              defaultModel={imageStage?.selection?.model || ''}
              provider={imageStage?.selection?.provider || ''}
              noteSelection={retryParams ? savedNoteSelection(retryParams) : undefined}
              onRetryStart={() => onFailedImagesRetry?.(generatingNote.id)}
              onRetryComplete={(updatedFailedImages) => onFailedImagesUpdate(generatingNote.id, updatedFailedImages)}
              onSkipAndGenerate={(noteModel, provider) => onSkipFailedAndGenerate(generatingNote.id, noteModel, provider)}
            />
          </div>
        )}

      {/* Announcement (admin-set) */}
      {hasError && announcementText && <p className="mb-4 text-xs text-muted-foreground">{announcementText}</p>}

      {regenerateFailed ? (
        <div className="mb-5">
          <button
            type="button"
            className={controlPrimaryButton}
            onClick={() =>
              navigate(`/notes/${encodeURIComponent(generatingNote.taskFolder)}/regenerate`)
            }
          >
            {t('Continue regeneration')}
          </button>
        </div>
      ) : (
        <>
          {generatingNote.status === 'pending' && !generatingNote.canGenerateNote && !generatingNote.enrichment && (
            <p className="mb-row text-sm text-muted-foreground">
              {t('This folder has no completed parsing result. Delete the folder to remove this task, or upload the files again.')}
            </p>
          )}

          {pendingEnrichment && (
            <p className="mb-row text-sm text-muted-foreground">
              {t('Recording transcribed. Ready to enrich the note.')}
            </p>
          )}

          {canRetry &&
            (noteFailed ||
              pendingEnrichment ||
              (generatingNote.status === 'pending' &&
                generatingNote.canGenerateNote &&
                !generatingNote.enrichment)) && (
            <div className="mb-5 flex flex-wrap items-center gap-row">
              <div className="min-w-0 max-w-xs flex-auto basis-48">
                <UserModelSelector
                  purpose="note_generation"
                  selectedModel={noteRetry?.model || noteModel}
                  selectedProvider={noteRetry?.provider || noteProvider}
                  onModelSelect={(model, selectedProvider) =>
                    onRetryModelSelect(generatingNote.id, 'note', model, selectedProvider)
                  }
                />
              </div>
              <button
                disabled={catalogStatus !== 'ready' || noteBlock !== null}
                onClick={() => onRetryStage(generatingNote.id, 'note')}
                className={controlPrimaryButton}
              >
                {noteFailed && <RotateCcw aria-hidden="true" />}
                {noteFailed ? t('Retry') : pendingEnrichment ? t('Continue enrichment') : t('Generate Note')}
              </button>
              {chapterBlock && (
                <p role="alert" className="basis-full text-xs text-destructive">
                  {blockNotice(chapterBlock, t)}
                </p>
              )}
            </div>
          )}
        </>
      )}

      {outlineReview && (outlineReview.modelRejection || outlineReview.selection) && (
        <div className="mb-3 max-w-xs">
          <UserModelSelector
            purpose="note_generation"
            selectedModel={outlineReview.selection?.model ?? outlineReview.modelRejection?.model ?? noteModel}
            selectedProvider={outlineReview.selection?.provider ?? outlineReview.modelRejection?.endpointId ?? noteProvider}
            onModelSelect={(model, endpoint) => onRetryModelSelect(generatingNote.id, 'note', model, endpoint)}
            disabled={outlineReview.retrying}
            endpointsOnly
          />
        </div>
      )}

      {/* Content: chaptered streams show the outline and per-chapter cards; single streams show markdown */}
      {outlineReview ? (
        <ChapterStreamView
          key={`${outlineReview.taskId}:${outlineReview.revision ?? 0}`}
          review={{
            outline: outlineReview.outline,
            draft: outlineReview.draft,
            onDraftChange: onOutlineReviewDraftChange
              ? (draft) => onOutlineReviewDraftChange(generatingNote.id, draft)
              : undefined,
            error: outlineReview.error,
            onSubmit: (outline) => onSubmitOutlineReview?.(generatingNote.id, outline),
            fallback: outlineReview.fallback,
            retrying: outlineReview.retrying,
            retryError: outlineReview.retryError,
            retryErrorCode: outlineReview.retryErrorCode,
            onRetry: onRetryOutlineReview
              ? () => onRetryOutlineReview(generatingNote.id, outlineReview.taskId)
              : undefined,
          }}
        />
      ) : generatingNote.chapterStream ? (
        <ChapterStreamView
          key={generatingNote.id}
          chapterStream={generatingNote.chapterStream}
          active={generatingNote.status === 'generating'}
        />
      ) : (
        generatingNote.content && (
          <MarkdownRenderer
            id={generatingNote.id}
            content={generatingNote.content}
            baseImagePath={`${API_BASE_URL}/html_notes/task/${generatingNote.taskFolder}/file/`}
          />
        )
      )}
    </div>
  )
}
