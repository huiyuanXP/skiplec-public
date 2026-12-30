import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useEndpointConfig } from '../../contexts/EndpointConfigContext'
import { useToken } from '../../contexts/TokenContext'
import { useTaskNotifications } from '../../components/NotificationSystem'
import { GeneratingNote, FileUploadState } from '../../types'
import type { FailedImage, OutlineDoc } from '../../services/api/types'
import { StreamingAccumulator, type RetrySelection, type RetryStageName } from './types'
import { handleCreateNoteFlow, handleRetryStageFlow, type NoteCreationOptions } from './noteCreationFlows'
import { retryOutlineReviewForGeneratingNote, runNoteStreamingForGeneratingNote } from './noteGenerationStreaming'
import { recoverActiveTasks as recoverActiveTasksImpl } from './taskRecovery'
import {
  retryNoteEnrichmentFlow,
  runNoteEnrichmentFlow,
  type NoteEnrichmentCallbacks,
  type NoteEnrichmentDeps,
  type NoteEnrichmentRequest,
} from './noteEnrichmentFlow'
import {
  retryFileUpload,
  skipFileUpload,
  skipAllFailedUploads,
  resolveFileSettlement,
  areAllFilesSettled,
} from './multiFileUpload'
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
  /** Retry a single failed file in a multi-file slides upload */
  handleRetrySlideFile: (generatingId: string, fileIndex: number) => Promise<void>
  /** Skip a single failed/pending file in a multi-file slides upload */
  handleSkipSlideFile: (generatingId: string, fileIndex: number) => Promise<void>
  /** Skip all failed files and continue with whatever succeeded */
  handleForceContinueSlides: (generatingId: string) => Promise<void>
  handleCreateNote: (
    options: NoteCreationOptions,
    selectedChatModel: string,
    defaultModel: string,
    setIsDialogOpen: React.Dispatch<React.SetStateAction<boolean>>,
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
  ) => Promise<void>
  handleRetryStage: (
    generatingId: string,
    stageName: 'slides' | 'recording' | 'note',
    overrideModel?: string,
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
  ) => Promise<void>
}

export function useNoteGeneration(): UseNoteGenerationReturn {
  const { t } = useTranslation()
  const { endpointId } = useEndpointConfig()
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
  const buildDeps = () => ({
    generatingNotes,
    setGeneratingNotes,
    setSelectedGeneratingNoteId,
    clearRetrySelection,
    generationTasks,
    streamingAccumulatorsRef,
    flushStreamingContent,
    provider: endpointId,
    notifySuccess,
    notifyError,
    t,
    refreshBalance,
  })

  const handleCreateNote = async (
    options: NoteCreationOptions,
    selectedChatModel: string,
    defaultModel: string,
    setIsDialogOpen: React.Dispatch<React.SetStateAction<boolean>>,
    setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes: () => Promise<void>,
  ): Promise<void> => {
    await handleCreateNoteFlow(
      options,
      selectedChatModel,
      defaultModel,
      setIsDialogOpen,
      setSelectedNoteId,
      fetchNotes,
      buildDeps(),
    )
  }

  /** Retry a single failed file in a multi-file slides upload */
  const handleRetrySlideFile = async (generatingId: string, fileIndex: number): Promise<void> => {
    const note = generatingNotes.find((n) => n.id === generatingId)
    const slidesStage = note?.stages?.find((s) => s.name === 'slides')
    const currentFileUploads = slidesStage?.fileUploads
    if (!note || !currentFileUploads) return

    const file = note.slidesFiles?.[fileIndex]
    if (!file) return

    const updatedStates = await retryFileUpload(
      file,
      fileIndex,
      note.taskFolder,
      currentFileUploads,
      (states: FileUploadState[]) => {
        setGeneratingNotes((prev) =>
          prev.map((n) => {
            if (n.id !== generatingId) return n
            const stages = n.stages?.map((s) =>
              s.name === 'slides' ? { ...s, fileUploads: states } : s,
            )
            return { ...n, stages }
          }),
        )
      },
    )

    if (areAllFilesSettled(updatedStates)) {
      resolveFileSettlement(generatingId, updatedStates)
    }
  }

  /** Skip a single failed file and clean up any partial S3 object */
  const handleSkipSlideFile = async (generatingId: string, fileIndex: number): Promise<void> => {
    const note = generatingNotes.find((n) => n.id === generatingId)
    const slidesStage = note?.stages?.find((s) => s.name === 'slides')
    const currentFileUploads = slidesStage?.fileUploads
    if (!currentFileUploads) return

    const updatedStates = await skipFileUpload(
      fileIndex,
      currentFileUploads,
      (states: FileUploadState[]) => {
        setGeneratingNotes((prev) =>
          prev.map((n) => {
            if (n.id !== generatingId) return n
            const stages = n.stages?.map((s) =>
              s.name === 'slides' ? { ...s, fileUploads: states } : s,
            )
            return { ...n, stages }
          }),
        )
      },
    )

    if (areAllFilesSettled(updatedStates)) {
      resolveFileSettlement(generatingId, updatedStates)
    }
  }

  /** Skip all errored files and force-continue with whatever succeeded */
  const handleForceContinueSlides = async (generatingId: string): Promise<void> => {
    const note = generatingNotes.find((n) => n.id === generatingId)
    const slidesStage = note?.stages?.find((s) => s.name === 'slides')
    const currentFileUploads = slidesStage?.fileUploads
    if (!currentFileUploads) return

    const updatedStates = await skipAllFailedUploads(
      currentFileUploads,
      (states: FileUploadState[]) => {
        setGeneratingNotes((prev) =>
          prev.map((n) => {
            if (n.id !== generatingId) return n
            const stages = n.stages?.map((s) =>
              s.name === 'slides' ? { ...s, fileUploads: states } : s,
            )
            return { ...n, stages }
          }),
        )
      },
    )

    resolveFileSettlement(generatingId, updatedStates)
  }

  const handleRetryStage = async (
    generatingId: string,
    stageName: 'slides' | 'recording' | 'note',
    overrideModel?: string,
    setSelectedNoteId?: React.Dispatch<React.SetStateAction<string | null>>,
    fetchNotes?: () => Promise<void>,
    onNoteEnriched?: (taskFolder: string) => void,
  ): Promise<void> => {
    const selection =
      retrySelection && retrySelection.generatingId === generatingId && retrySelection.stage === stageName
        ? retrySelection
        : null
    const card = generatingNotes.find((n) => n.id === generatingId)
    if (card?.enrichment && stageName === 'note') {
      const model =
        selection?.model ?? overrideModel ?? card.retryParams?.noteModel ?? card.retryParams?.model ?? ''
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
      generatingId, stageName,
      {
        ...buildDeps(),
        retryProvider: selection?.provider,
      },
      selection?.model ?? overrideModel, setSelectedNoteId, fetchNotes,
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
      await runNoteStreamingForGeneratingNote(
        generatingId,
        note.taskFolder,
        note.outlineReview.selection?.model || note.retryParams?.noteModel || note.retryParams?.model || '',
        note.retryParams?.language || '',
        fetchNotes || (async () => undefined),
        setSelectedNoteId || (() => undefined),
        buildDeps(),
        true,
        {
          taskId: note.outlineReview.taskId,
          outline,
          originalOutline: note.outlineReview.outline,
          draft: note.outlineReview.draft,
          fallback: note.outlineReview.fallback,
          revision: note.outlineReview.revision,
          selection: note.outlineReview.selection,
        },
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
  ): Promise<void> => {
    await recoverActiveTasksImpl(setSelectedNoteId, fetchNotes, {
      recoveryPollingRef,
      existingNotes: generatingNotes,
      setGeneratingNotes,
      setSelectedGeneratingNoteId,
      generationTasks,
      streamingAccumulatorsRef,
      flushStreamingContent,
      provider: endpointId,
      notifySuccess,
      notifyError,
      t,
      refreshBalance,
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
        void continueAfterImageFailures(
          generatingId,
          note.retryParams.noteModel || note.retryParams.model,
          note.retryParams.provider || endpointId,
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

    const deps = { ...buildDeps(), provider: noteProvider }
    await runNoteStreamingForGeneratingNote(
      generatingId,
      note.taskFolder,
      noteModel,
      note.retryParams?.language || '',
      fetchNotes || (async () => undefined),
      setSelectedNoteId || (() => undefined),
      deps,
      true,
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
    handleRetrySlideFile,
    handleSkipSlideFile,
    handleForceContinueSlides,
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
