import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AudioLines } from 'lucide-react'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { controlButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { DefaultModelNotice } from '../../components/DefaultModelNotice'
import { KnowledgeSuggestionNotice } from '../../components/KnowledgeSuggestionNotice'
import { UserModelSelector } from '../../components/UserModelSelector'
import { useModelCatalog } from '../../contexts/ModelCatalogContext'
import { modelBlock } from '../../lib/modelCatalog'
import { usePurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import type { GenerationModelSelection } from '../../services/api'
import { useTranscriptionIssue } from '../../hooks/useTranscriptionIssue'
import { TranscriptionNotice } from '../../components/TranscriptionNotice'
import { ENRICH_RECORDING_ACCEPT } from './noteEnrichmentFlow'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '@/lib/providerErrors'

interface EnrichNoteDialogProps {
  isOpen: boolean
  suggestPoints?: boolean
  onClose: () => void
  onConfirm: (recording: File, model: string, provider: string) => void | Promise<void>
}

const ACCEPTED_EXTENSIONS = ENRICH_RECORDING_ACCEPT.split(',')

function isAcceptedRecording(file: File): boolean {
  const name = file.name.toLowerCase()
  return ACCEPTED_EXTENSIONS.some((extension) => name.endsWith(extension))
}

/** Pick a lecture recording and a model to enrich the selected note with. */
export function EnrichNoteDialog({
  isOpen,
  suggestPoints = true,
  onClose,
  onConfirm,
}: EnrichNoteDialogProps): JSX.Element | null {
  const { t } = useTranslation()
  const { sources, status: catalogStatus } = useModelCatalog()
  const modelSelection = usePurposeModelSelection('note_generation', { resetKey: isOpen })
  const selectedModel = modelSelection.model
  const writerSelection: GenerationModelSelection | null =
    selectedModel && modelSelection.provider
      ? { model: selectedModel, provider: modelSelection.provider }
      : null
  const modelReady = catalogStatus === 'ready' && Boolean(selectedModel && modelSelection.provider) &&
    modelBlock(sources, 'note_generation', modelSelection.provider, selectedModel) === null
  const [recording, setRecording] = useState<File | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const {
    status: transcriptionStatus,
    issue,
    refresh: refreshTranscription,
  } = useTranscriptionIssue(isOpen)

  if (!isOpen) return null

  function handleFileChange(file: File | null): void {
    setSubmitError(null)
    if (file && !isAcceptedRecording(file)) {
      setRecording(null)
      setFileError(t('Choose an audio or video file ({{formats}}).', { formats: ENRICH_RECORDING_ACCEPT }))
      return
    }
    setFileError(null)
    setRecording(file)
  }

  const transcriptionBlocked =
    transcriptionStatus === 'checking' ||
    transcriptionStatus === 'failed' ||
    transcriptionStatus === 'blocked'

  async function handleConfirm(): Promise<void> {
    if (submitting || !recording || !modelReady || transcriptionBlocked) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const pending = onConfirm(recording, selectedModel, modelSelection.provider)
      if (pending) await pending
      setRecording(null)
      setFileError(null)
    } catch (error) {
      setSubmitError(explainError(error, t))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ModalFrame
      title={t('Enrich with recording')}
      onClose={onClose}
      busy={submitting}
      className="max-w-md"
      footer={
        <>
          <Tooltip>
            <button type="button" onClick={onClose} disabled={submitting} className={controlButton}>
              {t('Cancel')}
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="button"
              onClick={() => void handleConfirm()}
              disabled={submitting || !recording || !modelReady || transcriptionBlocked}
              className={controlPrimaryButton}
            >
              {t('Enrich note')}
            </button>
          </Tooltip>
        </>
      }
    >
      <div className="space-y-row">
        <p className="text-sm text-muted-foreground">
          {t(
            'We back up the note in version history, then add explanations from the recording with [mm:ss] timestamps.',
          )}
        </p>
        {issue && <TranscriptionNotice issue={issue} alert className="text-sm" />}
        {transcriptionStatus === 'failed' && (
          <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
            <span>{t('Could not check the transcription settings.')}</span>
            <button type="button" onClick={refreshTranscription} className={controlButton}>
              {t('Retry')}
            </button>
          </div>
        )}
        {transcriptionStatus === 'checking' && (
          <span role="status" className="sr-only">
            {t('Checking the transcription settings.')}
          </span>
        )}
        <label
          className="flex cursor-pointer items-center gap-row rounded-md border border-dashed border-foreground/25 p-4 hover:border-foreground/40 focus-within:ring-2 focus-within:ring-inset focus-within:ring-foreground/40"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault()
            const file = event.dataTransfer.files[0]
            if (file) handleFileChange(file)
          }}
        >
          <AudioLines className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span id="enrich-recording-selection" className="min-w-0">
            <span className="block text-sm font-medium">{t('Lecture recording')}</span>
            {recording ? (
              <span
                {...contentLabel(recording.name)}
                className="mt-tight block truncate text-xs text-muted-foreground"
                title={recording.name}
              >
                {recording.name}
              </span>
            ) : (
              <span className="mt-tight block text-xs text-muted-foreground">
                {t('Choose or drop an audio or video file')}
              </span>
            )}
          </span>
          <input
            aria-label={t('Lecture recording')}
            aria-describedby="enrich-recording-selection"
            type="file"
            accept={ENRICH_RECORDING_ACCEPT}
            className="sr-only"
            onChange={(event) => {
              handleFileChange(event.target.files?.[0] ?? null)
              event.target.value = ''
            }}
          />
        </label>
        {fileError && (
          <p role="alert" className="text-sm text-destructive">
            {fileError}
          </p>
        )}
        {submitError && (
          <p role="alert" className="text-sm text-destructive">
            {submitError}
          </p>
        )}
        <div className="space-y-tight">
          <label htmlFor="enrich-note-model" className="text-xs text-muted-foreground">
            {t('Note Generation Model')}
          </label>
          <DefaultModelNotice model={selectedModel} />
          <UserModelSelector
            id="enrich-note-model"
            trapTab
            purpose="note_generation"
            selectedModel={selectedModel}
            selectedProvider={modelSelection.provider || undefined}
            onModelSelect={modelSelection.select}
          />
          {suggestPoints && <KnowledgeSuggestionNotice writer={writerSelection} />}
        </div>
      </div>
    </ModalFrame>
  )
}
