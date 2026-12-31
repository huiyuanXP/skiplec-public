import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { agentProviderFailure, explainError } from '../../lib/providerErrors'
import { RotateCcw, AlertTriangle } from 'lucide-react'
import { useModelCatalog } from '../../contexts/ModelCatalogContext'
import { blockNotice, modelBlock } from '../../lib/modelCatalog'
import { UserModelSelector } from '../../components/UserModelSelector'
import { apiService, type ModelPurpose } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { FailedImage } from '../../services/api/types'
import type { NoteStreamSelection } from '../../types'
import { captureError } from '../../lib/errors'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { controlButton, controlPrimaryButton, controlQuietButton, rowList } from '@/components/ui/controls'
import { blockedNoteSelection, switchNoteSelection } from './noteGenerationStreaming'

interface ModelChoice {
  model: string
  provider: string
}

interface FailedImagesPanelProps {
  failedImages: FailedImage[]
  taskId: string
  parsingPurpose?: 'slide_parsing' | 'lecture_parsing'
  noteSelection?: NoteStreamSelection
  defaultModel: string
  provider: string
  /** Runs before the request, so a rejected retry still counts as this session's. */
  onRetryStart: () => void
  onRetryComplete: (updatedFailedImages: FailedImage[]) => void
  onSkipAndGenerate: (noteModel: string, provider: string) => void
}

function retryErrorMessage(error: unknown, context: string): string {
  return error instanceof ApiError && (error.modelRejection || agentProviderFailure(error))
    ? error.message
    : captureError(error, context)
}

function BouncingDots({ className }: { className?: string }) {
  return (
    <span className={cn('flex items-center justify-center gap-1', className)}>
      <span className="size-1.5 rounded-full bg-current animate-bounce [animation-delay:-0.3s]" />
      <span className="size-1.5 rounded-full bg-current animate-bounce [animation-delay:-0.15s]" />
      <span className="size-1.5 rounded-full bg-current animate-bounce" />
    </span>
  )
}

export function FailedImagesPanel({
  failedImages,
  taskId,
  parsingPurpose = 'slide_parsing',
  noteSelection,
  defaultModel,
  provider,
  onRetryStart,
  onRetryComplete,
  onSkipAndGenerate,
}: FailedImagesPanelProps): JSX.Element {
  const { t } = useTranslation()

  const { sources, status } = useModelCatalog()
  const unavailable = (purpose: ModelPurpose, choice: ModelChoice) =>
    status !== 'ready' || !choice.model || !choice.provider ||
    modelBlock(sources, purpose, choice.provider, choice.model) !== null
  const initial = { model: defaultModel, provider }
  const initialNote: ModelChoice = noteSelection
    ? { model: noteSelection.model, provider: noteSelection.provider }
    : initial
  const [retryAll, setRetryAll] = useState(initial)
  const [note, setNote] = useState(initialNote)
  const effectiveNote = noteSelection ? switchNoteSelection(noteSelection, note) : note
  const noteBlock = blockedNoteSelection(sources, effectiveNote)
  const noteChoiceBlock = modelBlock(sources, 'note_generation', note.provider, note.model)
  const chapterBlock = noteBlock && !noteChoiceBlock ? noteBlock : null
  const [perImageModels, setPerImageModels] = useState<Record<string, ModelChoice>>({})
  const [retryingKeys, setRetryingKeys] = useState<Set<string>>(new Set())
  const [retryingAll, setRetryingAll] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const getModelForImage = (pageKey: string): ModelChoice => perImageModels[pageKey] ?? retryAll

  const handleRetryImage = async (pageKey: string) => {
    const choice = getModelForImage(pageKey)
    onRetryStart()
    setRetryingKeys((prev) => new Set([...prev, pageKey]))
    setError(null)

    try {
      const result = await apiService.retryFailedImages(
        taskId,
        [pageKey],
        choice.model,
        choice.provider,
      )
      onRetryComplete(result.failed_images)
    } catch (err) {
      setError(retryErrorMessage(err, 'retry-failed-image'))
    } finally {
      setRetryingKeys((prev) => {
        const next = new Set(prev)
        next.delete(pageKey)
        return next
      })
    }
  }

  const handleRetryAll = async () => {
    const allKeys = failedImages.map((img) => img.page_key)
    onRetryStart()
    setRetryingAll(true)
    setError(null)

    try {
      const result = await apiService.retryFailedImages(
        taskId,
        allKeys,
        retryAll.model,
        retryAll.provider,
      )
      onRetryComplete(result.failed_images)
    } catch (err) {
      setError(retryErrorMessage(err, 'retry-all-failed-images'))
    } finally {
      setRetryingAll(false)
    }
  }

  return (
    <div className="space-y-row rounded-md bg-foreground/[0.06] p-row">
      {/* Header */}
      <div className="flex items-center gap-2">
        <AlertTriangle className="size-4 text-muted-foreground shrink-0" />
        <p className="text-sm font-medium text-foreground">
          {t('failed_images_title', { count: failedImages.length })}
        </p>
      </div>

      {/* Error message */}
      {error && (
        <div role="alert" className="break-words text-xs text-destructive">
          {explainError(error, t)}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-row">
        <div className="flex min-w-0 flex-auto basis-96 flex-wrap items-center gap-2">
          <div className="min-w-0 flex-auto basis-56">
            <UserModelSelector
              purpose={parsingPurpose}
              selectedModel={retryAll.model}
              selectedProvider={retryAll.provider}
              onModelSelect={(model, provider) => setRetryAll({ model, provider })}
              openUpward
            />
          </div>
          <button
            onClick={handleRetryAll}
            disabled={retryingAll || retryingKeys.size > 0 || unavailable(parsingPurpose, retryAll)}
            className={controlPrimaryButton}
          >
            {retryingAll ? (
              <BouncingDots />
            ) : (
              <>
                <RotateCcw aria-hidden="true" />
                {t('Retry All')}
              </>
            )}
          </button>
        </div>
        <div className="flex min-w-0 flex-auto basis-96 flex-wrap items-center gap-2">
          <div className="min-w-0 flex-auto basis-56">
            <UserModelSelector
              purpose="note_generation"
              selectedModel={note.model}
              selectedProvider={note.provider}
              onModelSelect={(model, provider) => setNote({ model, provider })}
              openUpward
            />
          </div>
          <button
            onClick={() => onSkipAndGenerate(note.model, note.provider)}
            disabled={retryingAll || retryingKeys.size > 0 || status !== 'ready' || noteBlock !== null}
            className={cn(controlButton, 'h-auto min-h-8 max-w-full whitespace-normal')}
          >
            {t('Skip failed and generate notes')}
          </button>
        </div>
        {chapterBlock && (
          <p role="alert" className="basis-full text-xs text-destructive">
            {blockNotice(chapterBlock, t)}
          </p>
        )}
      </div>

      {/* Failed images list */}
      <div className={rowList}>
        {failedImages.map((img) => {
          const choice = getModelForImage(img.page_key)
          const isRetrying = retryingKeys.has(img.page_key) || retryingAll
          return (
            <div key={img.page_key} className="py-row first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-row">
                <div className="min-w-0 flex-auto basis-40">
                  <p {...contentLabel(img.filename)} className="text-sm text-foreground truncate">
                    {img.filename}
                  </p>
                  <p className="mt-0.5 break-words text-xs text-muted-foreground">{explainError(img.error, t)}</p>
                </div>
                <div className="flex min-w-0 max-w-sm flex-auto basis-72 items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <UserModelSelector
                      purpose={parsingPurpose}
                      selectedModel={choice.model}
                      selectedProvider={choice.provider}
                      onModelSelect={(model, provider) => setPerImageModels((prev) => ({
                        ...prev, [img.page_key]: { model, provider },
                      }))}
                      openUpward
                    />
                  </div>
                  <button
                    onClick={() => handleRetryImage(img.page_key)}
                    disabled={isRetrying || unavailable(parsingPurpose, choice)}
                    className={controlQuietButton}
                  >
                    {retryingKeys.has(img.page_key) ? (
                      <BouncingDots />
                    ) : (
                      <>
                        <RotateCcw aria-hidden="true" />
                        {t('Retry')}
                      </>
                    )}
                  </button>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
