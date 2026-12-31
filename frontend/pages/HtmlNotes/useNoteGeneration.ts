import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useToken } from '../../contexts/TokenContext'
import { useOptionalModelCatalog } from '../../contexts/ModelCatalogContext'
import { useTaskNotifications } from '../../components/NotificationSystem'
import {
  GeneratingNote,
  type NoteStreamSelection,
  type OutlineReviewResume,
} from '../../types'
import type { FailedImage, OutlineDoc } from '../../services/api/types'
import { blockNotice } from '../../lib/modelCatalog'
import { StreamingAccumulator, type RetrySelection, type RetryStageName } from './types'
import { handleCreateNoteFlow, handleRetryStageFlow, type NoteCreationOptions } from './noteCreationFlows'
import {
  blockedNoteSelection,
  retryOutlineReviewForGeneratingNote,
  runNoteStreamingForGeneratingNote,
  savedNoteSelection,
  switchNoteSelection,
} from './noteGenerationStreaming'
import { recoverActiveTasks as recoverActiveTasksImpl } from './taskRecovery'
import {
  retryNoteEnrichmentFlow,
  runNoteEnrichmentFlow,
  type NoteEnrichmentCallbacks,
  type NoteEnrichmentDeps,
  type NoteEnrichmentRequest,
} from './noteEnrichmentFlow'
import { findUploadBatch, type UploadStage } from './multiFileUpload'
import { GenerationRegistry } from './generationRegistry'
import { saveOutlineReviewDraft } from './outlineReviewDraft'

export interface UseNoteGenerationReturn {
  generatingNotes: GeneratingNote[]
  setGeneratingNotes: React.Dispatch<React.SetStateAction<GeneratingNote[]>>
  selectedGeneratingNoteId: string | null
  setSelectedGeneratingNoteId: React.Dispatch<React.SetStateAction<string | null>>
  selectedGeneratingNote: GeneratingNote | undefined
  retrySelection: RetrySelection | null
  handleRetryModelSelect: (
    generatingId: string,
    stage: RetryStageName,
    model: string,
    provider: string,
  ) => void
  generationTasks: GenerationRegistry
  /** Retry a single failed file upload of a source */
  handleRetryFile: (generatingId: string, stage: UploadStage, fileIndex: number) => Promise<void>
  /** Skip a single failed file upload of a source */
  handleSkipFile: (generatingId: string, stage: UploadStage, fileIndex: number) => Promise<void>
  /** Skip all failed files of a source upload and continue with whatever succeeded */
  handleSkipFailedFiles: (generatingId: string, stage: UploadStage) => Promise<void>
  handleCreateNote: (
    options: NoteCreationOptions,
    setIsDialogOpen: React.Dispatch<React.SetStateAction<boolean>>,
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
  ) => Promise<void>
  handleRetryStage: (
    generatingId: string,
    stageName: 'slides' | 'recording' | 'note',
    setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes?: () => Promise<void>,
    onNoteEnriched?: (taskFolder: string) => void,
  ) => Promise<void>
  handleFailedImagesUpdate: (
    generatingId: string,
    updatedFailedImages: FailedImage[],
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
  ) => void
  handleSkipFailedAndGenerate: (
    generatingId: string,
    noteModel: string,
    noteProvider: string,
    setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes?: () => Promise<void>,
  ) => Promise<void>
  /** Start generating from the outline the user reviewed (a note waiting as `awaiting_review`). */
  handleSubmitOutlineReview: (
    generatingId: string,
    outline: OutlineDoc,
    setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes?: () => Promise<void>,
  ) => Promise<void>
  /** Retry model outline generation for a paused review, keeping its edits when it fails. */
  handleRetryOutlineReview: (generatingId: string, taskId: string) => Promise<void>
  /** Keep unsubmitted outline edits with the generating note so switching notes does not lose them. */
  handleOutlineReviewDraftChange: (generatingId: string, draft: OutlineDoc) => void
  handleSelectGeneratingNote: (
    generatingNoteId: string,
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
  ) => void
  /** Enrich an existing markdown note with its lecture recording (`runNoteEnrichmentFlow`). */
  handleEnrichNote: (request: NoteEnrichmentRequest, callbacks: NoteEnrichmentCallbacks) => Promise<void>
  recoverActiveTasks: (
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
    onNoteEnriched?: (taskFolder: string) => void,
  ) => Promise<void>
}

export function useNoteGeneration(): UseNoteGenerationReturn {
  const { t } = useTranslation()
  const catalog = useOptionalModelCatalog()
  const { refreshBalance } = useToken()
  const { notifyError, notifySuccess } = useTaskNotifications()

  const [generatingNotes, setGeneratingNotes] = useState<GeneratingNote[]>([])
  const [selectedGeneratingNoteId, setSelectedGeneratingNoteId] = useState<string | null>(null)
  const [retrySelection, setRetrySelection] = useState<RetrySelection | null>(null)
  const handleRetryModelSelect = (
    generatingId: string,
    stage: RetryStageName,
    model: string,
    provider: string,
  ): void => {
    if (stage === 'note' && generatingNotes.some((note) => note.id === generatingId && note.outlineReview)) {
      setGeneratingNotes((prev) =>
        prev.map((note) =>
          note.id === generatingId && note.outlineReview
            ? { ...note, outlineReview: { ...note.outlineReview, selection: { model, provider } } }
            : note,
        ),
      )
      return
    }
    setRetrySelection({ generatingId, stage, model, provider })
  }
  const clearRetrySelection = (generatingId: string, stage: RetryStageName): void => {
    setRetrySelection((prev) =>
      prev && prev.generatingId === generatingId && prev.stage === stage ? null : prev,
    )
  }
  const [generationTasks] = useState(() => new GenerationRegistry())
  useEffect(() => {
    generationTasks.resume()
    return () => generationTasks.stopAll()
  }, [generationTasks])
  generationTasks.watch(selectedGeneratingNoteId)
  const recoveryPollingRef = useRef<Set<string>>(new Set())
  const streamingAccumulatorsRef = useRef<Map<string, StreamingAccumulator>>(new Map())

  const selectedGeneratingNote = generatingNotes.find((n) => n.id === selectedGeneratingNoteId)

  /**
   * Flush accumulated streaming content to React state (throttled)
   */
  const flushStreamingContent = useCallback((generatingId: string) => {
    const accumulator = streamingAccumulatorsRef.current.get(generatingId)
    if (!accumulator) return

    setGeneratingNotes((prev) => prev.map((n) => (n.id === generatingId ? { ...n, content: accumulator.content } : n)))
    accumulator.lastFlush = Date.now()
  }, [])

  // Shared deps object for the enrichment first run and its note-stage retry.
  const enrichmentDeps: NoteEnrichmentDeps = {
    setGeneratingNotes,
    setSelectedGeneratingNoteId,
    generationTasks,
    notifySuccess,
    notifyError,
    t,
    refreshBalance,
  }

  // Shared deps object for creation flow functions
  const buildDeps = (provider = '') => ({
    generatingNotes,
    setGeneratingNotes,
    setSelectedGeneratingNoteId,
    clearRetrySelection,
    generationTasks,
    streamingAccumulatorsRef,
    flushStreamingContent,
    provider,
    notifySuccess,
    notifyError,
    t,
    refreshBalance,
  })

  const handleCreateNote = async (
    options: NoteCreationOptions,
    setIsDialogOpen: React.Dispatch<React.SetStateAction<boolean>>,
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
  ): Promise<void> => {
    await handleCreateNoteFlow(
      options,
      setIsDialogOpen,
      setSelectedNoteId,
      fetchNotes,
      buildDeps(),
    )
  }

  /** Retry a single failed file upload of a source */
  const handleRetryFile = async (generatingId: string, stage: UploadStage, fileIndex: number): Promise<void> => {
    await findUploadBatch(generatingId, stage)?.retry(fileIndex)
  }

  /** Skip a single failed file and clean up any partial S3 object */
  const handleSkipFile = async (generatingId: string, stage: UploadStage, fileIndex: number): Promise<void> => {
    await findUploadBatch(generatingId, stage)?.skip(fileIndex)
  }

  /** Skip all errored files and force-continue with whatever succeeded */
  const handleSkipFailedFiles = async (generatingId: string, stage: UploadStage): Promise<void> => {
    await findUploadBatch(generatingId, stage)?.skipFailed()
  }

  const handleRetryStage = async (
    generatingId: string,
    stageName: 'slides' | 'recording' | 'note',
    setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes?: () => Promise<void>,
    onNoteEnriched?: (taskFolder: string) => void,
  ): Promise<void> => {
    const selection =
      retrySelection && retrySelection.generatingId === generatingId && retrySelection.stage === stageName
        ? { model: retrySelection.model, provider: retrySelection.provider }
        : undefined
    const card = generatingNotes.find((n) => n.id === generatingId)
    if (card?.enrichment && stageName === 'note') {
      const model = selection?.model ?? card.retryParams?.noteModel ?? card.retryParams?.model ?? ''
      const provider = selection?.provider ?? card.retryParams?.provider ?? ''
      const retry = retryNoteEnrichmentFlow(
        card,
        { model, provider },
        {
          setSelectedNoteId: setSelectedNoteId ?? (() => undefined),
          fetchNotes: fetchNotes ?? (async () => undefined),
          onNoteEnriched: onNoteEnriched ?? (() => undefined),
        },
        enrichmentDeps,
      )
      clearRetrySelection(generatingId, stageName)
      await retry
      return
    }
    await handleRetryStageFlow(
      generatingId, stageName, buildDeps(), selection, setSelectedNoteId, fetchNotes,
    )
  }

  const handleSelectGeneratingNote = (
    generatingNoteId: string,
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
  ): void => {
    setSelectedGeneratingNoteId(generatingNoteId)
    setSelectedNoteId(null)
  }

  const submittingReviewsRef = useRef<Set<string>>(new Set())
  const retryingReviewsRef = useRef<Set<string>>(new Set())

  const handleOutlineReviewDraftChange = (generatingId: string, draft: OutlineDoc): void => {
    const review = generatingNotes.find((n) => n.id === generatingId)?.outlineReview
    if (review) saveOutlineReviewDraft(review.taskId, review.outline, draft)
    setGeneratingNotes((prev) =>
      prev.map((n) =>
        n.id === generatingId && n.outlineReview && n.outlineReview.draft !== draft
          ? { ...n, outlineReview: { ...n.outlineReview, draft } }
          : n,
      ),
    )
  }

  const handleRetryOutlineReview = async (generatingId: string, taskId: string): Promise<void> => {
    const note = generatingNotes.find((n) => n.id === generatingId)
    if (!note?.outlineReview) return
    if (retryingReviewsRef.current.has(generatingId)) return
    retryingReviewsRef.current.add(generatingId)
    try {
      await retryOutlineReviewForGeneratingNote(
        generatingId, note.taskFolder, taskId, buildDeps(), note.outlineReview.selection,
      )
    } finally {
      retryingReviewsRef.current.delete(generatingId)
    }
  }

  const handleSubmitOutlineReview = async (
    generatingId: string,
    outline: OutlineDoc,
    setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes?: () => Promise<void>,
  ): Promise<void> => {
    const note = generatingNotes.find((n) => n.id === generatingId)
    if (!note?.outlineReview) return
    // A ref guard keeps a fast double click from opening two streams before React re-renders.
    if (submittingReviewsRef.current.has(generatingId)) return
    submittingReviewsRef.current.add(generatingId)
    try {
      const resumeSelection = note.outlineReview.selection
      const savedSelection = note.retryParams ? savedNoteSelection(note.retryParams) : undefined
      const resumeModel = resumeSelection?.model
        || (savedSelection?.mode === 'chaptered' ? savedSelection.chapterModel : undefined)
        || savedSelection?.model
        || ''
      const resume: OutlineReviewResume = {
        taskId: note.outlineReview.taskId,
        outline,
        originalOutline: note.outlineReview.outline,
        draft: note.outlineReview.draft,
        fallback: note.outlineReview.fallback,
        revision: note.outlineReview.revision,
        selection: resumeSelection,
      }
      await runNoteStreamingForGeneratingNote(
        generatingId,
        note.taskFolder,
        resumeModel,
        note.retryParams?.language || '',
        fetchNotes || (async () => undefined),
        setSelectedNoteId || (() => undefined),
        buildDeps(),
        true,
        resume,
      )
    } finally {
      submittingReviewsRef.current.delete(generatingId)
    }
  }

  const handleEnrichNote = async (
    request: NoteEnrichmentRequest,
    callbacks: NoteEnrichmentCallbacks,
  ): Promise<void> => {
    await runNoteEnrichmentFlow(request, callbacks, enrichmentDeps)
  }

  const recoverActiveTasks = async (
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
    onNoteEnriched?: (taskFolder: string) => void,
  ): Promise<void> => {
    await recoverActiveTasksImpl(setSelectedNoteId, fetchNotes, {
      recoveryPollingRef,
      existingNotes: generatingNotes,
      setGeneratingNotes,
      setSelectedGeneratingNoteId,
      generationTasks,
      streamingAccumulatorsRef,
      flushStreamingContent,
      // Recovered cards use the source recorded with the task; a folder without one stays unselected.
      provider: '',
      notifySuccess,
      notifyError,
      t,
      refreshBalance,
      onNoteEnriched,
    })
  }

  /** Update failed images list after a retry (or clear them if all succeeded) */
  const handleFailedImagesUpdate = (
    generatingId: string,
    updatedFailedImages: FailedImage[],
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
  ): void => {
    if (updatedFailedImages.length === 0) {
      const note = generatingNotes.find((n) => n.id === generatingId)
      const [next, ...pendingImageRetries] = note?.pendingImageRetries ?? []
      if (next) {
        setGeneratingNotes((prev) =>
          prev.map((n) => n.id === generatingId ? { ...n, ...next, pendingImageRetries } : n),
        )
        return
      }
      if (note?.retryParams) {
        const retry = note.retryParams
        const block = catalog && retry.provider
          ? blockedNoteSelection(catalog.sources, savedNoteSelection(retry))
          : null
        if (catalog && retry.provider && (catalog.status !== 'ready' || block)) {
          const message = catalog.status === 'ready' && block
            ? blockNotice(block, t)
            : t('Failed to load models for this task.')
          setGeneratingNotes((prev) =>
            prev.map((item) =>
              item.id === generatingId
                ? {
                    ...item,
                    status: 'error',
                    errorMessage: message,
                    stages: item.stages?.map((stage) =>
                      stage.name === 'note'
                        ? { ...stage, status: 'error' as const, progress: 0, errorMessage: message }
                        : stage),
                  }
                : item,
            ),
          )
          return
        }
        void continueAfterImageFailures(
          generatingId,
          retry.noteModel || retry.model,
          retry.provider,
          setSelectedNoteId,
          fetchNotes,
        )
      }
    } else {
      // Still have failures — update the list
      setGeneratingNotes((prev) =>
        prev.map((n) => (n.id === generatingId ? { ...n, failedImages: updatedFailedImages } : n)),
      )
    }
  }

  const continueAfterImageFailures = async (
    generatingId: string,
    noteModel: string,
    noteProvider: string,
    setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes?: () => Promise<void>,
  ): Promise<void> => {
    const note = generatingNotes.find((n) => n.id === generatingId)
    if (!note?.taskFolder) return

    setGeneratingNotes((prev) =>
      prev.map((n) => n.id === generatingId ? {
        ...n,
        status: 'generating',
        failedImages: undefined,
        failedImagesTaskId: undefined,
        pendingImageRetries: undefined,
      } : n),
    )

    const retry = note.retryParams
    const saved: NoteStreamSelection = {
      model: retry?.noteModel || retry?.model || noteModel,
      provider: retry?.provider || noteProvider,
      ...(retry?.mode ? { mode: retry.mode } : {}),
      ...(retry?.mode === 'chaptered'
        ? { chapterModel: retry.chapterModel, chapterProvider: retry.chapterProvider }
        : {}),
    }
    const selection = switchNoteSelection(saved, { model: noteModel, provider: noteProvider })
    await runNoteStreamingForGeneratingNote(
      generatingId,
      note.taskFolder,
      noteModel,
      note.retryParams?.language || '',
      fetchNotes || (async () => undefined),
      setSelectedNoteId || (() => undefined),
      buildDeps(),
      true,
      selection,
    )
  }

  return {
    generatingNotes,
    setGeneratingNotes,
    selectedGeneratingNoteId,
    setSelectedGeneratingNoteId,
    selectedGeneratingNote,
    retrySelection,
    handleRetryModelSelect,
    generationTasks,
    handleCreateNote,
    handleRetryStage,
    handleRetryFile,
    handleSkipFile,
    handleSkipFailedFiles,
    handleFailedImagesUpdate,
    handleSkipFailedAndGenerate: continueAfterImageFailures,
    handleSubmitOutlineReview,
    handleRetryOutlineReview,
    handleOutlineReviewDraftChange,
    handleEnrichNote,
    handleSelectGeneratingNote,
    recoverActiveTasks,
  }
}
