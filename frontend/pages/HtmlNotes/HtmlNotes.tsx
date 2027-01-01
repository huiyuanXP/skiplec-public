import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { useRegisterWorkspaceExit } from '@/contexts/WorkspaceExitContext'
import type { SavedChatNote } from '../../components/ChatInterface'
import type { QuotedContext } from '../../components/QuotedContextPopup'
import { NewNoteDialog } from '../../components/NewNoteDialog'
import { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { useTaskNotifications } from '../../components/NotificationSystem'
import { TiptapEditorRef } from '../../components/TiptapEditor'
import { useIsMobile } from '../../hooks/useIsMobile'
import { sourceFailure, useReadingSource } from '../../hooks/useReadingSource'
import { ReadingSourceNotice } from '../../components/ReadingSourceNotice'
import { useCache } from '../../contexts/CacheContext'
import { Menu, MessageCircle } from 'lucide-react'
import { controlBandButton, panelBand } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { Workbench } from '../../components/Workbench/Workbench'
import { MobilePanelDrawer } from '../../components/Workbench/MobilePanelDrawer'
import type { MapJump } from '../../components/KnowledgeMap/NoteMapPanel'
import type { PanelDefinition } from '../../components/Workbench/panelTypes'
import { useWorkbenchLayout } from '../../components/Workbench/useWorkbenchLayout'
import {
  isPanelVisible,
  NOTES_LAYOUT_STORAGE_KEY,
  shownLayout,
  slotOf,
  visiblePanels,
  type LayoutAction,
  type PanelId,
  type WorkbenchLayout,
} from '../../components/Workbench/workbenchLayout'
import type { VideoJumpRequest } from '../../components/VideoPanel/VideoPanel'
import { noteLabel } from '../../components/sidebarNotes'
import type { PdfEntry } from '../../components/SidebarPdfViewer/PdfSwitcher'
import { resolveCitationPdfEntry } from '../../components/TiptapEditor/extensions/CitationNode'
import { API_BASE_URL, apiService, authFetch } from '../../services/api'
import { BatchUserMessageError, NoteBatchError, readBatchError } from '../../services/noteBatch'
import type { ChatResourceScope, MineruLayoutPage, NoteBatchAction, VideoFile } from '../../services/api/types'
import type { UnifiedSearchItem } from '../../services/api/htmlNotesApi'
import { Note, NoteFile, NoteFileType } from '../../types'
import { HtmlNoteView } from './types'
import { useNoteManagement } from './useNoteManagement'
import { useOpenNoteDraft } from './openNoteDraft'
import { useNoteGeneration } from './useNoteGeneration'
import { useCourseNoteSelection } from './useCourseNoteSelection'
import { useFolders } from './useFolders'
import { useCourseScope } from '../Courses/useCourseScope'
import { DownloadNoteDialog } from './DownloadNoteDialog'
import { explainError } from '@/lib/providerErrors'
import { transfer } from './exportTransfer'
import { useNoteDownload } from './useNoteDownload'
import { NoteContentPanel } from './NoteContentPanel'
import { NoteToolbar } from './NoteToolbar'
import { GlobalSearch, GlobalSearchButton, useGlobalSearch, type GlobalSearchDocument, type GlobalSearchResult, type HandedSearchResult } from '../../components/GlobalSearch'
import { recordRecentNote } from './noteRecents'
import type { NoteSearchPositionRequest } from '../../components/DocumentFind/documentSearch'
import { readHistoryLinkAppliedTask } from './noteReadingPosition'
import { useNoteLocation } from './useNoteLocation'
import { useReadingProgress } from './useReadingProgress'
import { parseNoteUrlState, type NotePanel } from './noteUrlState'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { PanelCatalogSnapshot, PanelLayoutMeta } from '../../platform/workbenchPanels'
import { panelLayoutMeta, urlPanelsOf, useEmptyPanelCatalog } from '../../platform/workbenchPanels'
import type { SlotRender, WorkbenchPanelOwner } from '../../platform/slots'
import { CORE_PANEL_IDS as CORE_PANEL } from '../../platform/corePanelIds'
import { useNoteWriteback } from './useNoteWriteback'
import type { NoteSearchResult } from '../../services/api/htmlNotesApi'
import type { NoteRestoreResult } from '../../services/noteContentService'
import { SourceChangeBanner } from './SourceChangeBanner'
import { OutlineFallbackNotice } from './OutlineFallbackNotice'
import { ScreenshotFailureNotice } from './ScreenshotFailureNotice'
import { AcceptanceNotice, type NoteWithAcceptance } from './AcceptanceNotice'
import { TranscriptPrecisionNotice } from './TranscriptPrecisionNotice'
import { EnrichNoteDialog } from './EnrichNoteDialog'
import { ShareNoteDialog } from './ShareNoteDialog'
import { NoteHistoryDialog } from './NoteHistoryDialog'
import { ReconnectSharedMediaDialog } from './ReconnectSharedMediaDialog'
import { subscribeNoteBodyChanged } from '../../components/AgentProposals/proposalEvents'
import { useNoteSuggestions } from '../../hooks/useNoteSuggestions'
import { useOnboarding } from '../../hooks/useOnboarding'
import { urlPanelAfter, urlPanelOf } from './workbenchUrlPanel'
import { refuseStrayFileDrop } from '../../lib/fileDrop'
import { createNoteFile, SLIDES_ACCEPT } from '../../lib/noteFiles'
import { parseVideoJumpEvent, VIDEO_JUMP_EVENT } from '../../lib/videoCitations'
import { cn } from '@/lib/utils'
import {
  emitMineruBlockHover,
  emitMineruBlockSelect,
  flashMineruBlockClick,
  mineruBlockSelector,
  type MineruBlockEventSource,
} from '../../lib/mineruBlockEvents'

const NO_LAYOUT_PAGES: MineruLayoutPage[] = []

async function readPdfEntries(taskId: string): Promise<PdfEntry[]> {
  const manifest = await apiService.getPdfManifest(taskId)
  return Object.entries(manifest).map(([hash, info]) => ({
    hash,
    originalName: info.original_name,
    hashName: info.hash_name,
    pages: info.pages,
    aliases: Array.isArray(info.aliases) ? info.aliases : [],
  }))
}

const NO_PDF_ENTRIES: PdfEntry[] = []
const NO_VIDEOS: VideoFile[] = []
// The panel the address named most recently in this tab, so a saved split keeps its named panel.
let lastUrlPanel: NotePanel | undefined
// Opening a panel from the URL records it as the one a later Back may close. A panel already on
// screen as a hidden-panel fill-in or as half of a saved split is not the URL's to close.
function urlOpenedPanel(
  panel: PanelId,
  saved: WorkbenchLayout,
  shown: WorkbenchLayout,
  meta: readonly PanelLayoutMeta[],
): boolean {
  if (!isPanelVisible(shown, panel, meta)) return true
  const savedVisible = visiblePanels(saved, slotOf(saved, panel, meta))
  return savedVisible.length === 1 && savedVisible[0] === panel
}

type NoteEnrichmentProps = Pick<ComponentProps<typeof EnrichNoteDialog>, 'onClose' | 'onConfirm'> & {
  taskId: string
}

function NoteEnrichment({ taskId, ...props }: NoteEnrichmentProps) {
  const { status } = useNoteSuggestions(taskId, undefined, () => undefined)
  return <EnrichNoteDialog {...props} isOpen suggestPoints={status !== 'off'} />
}

interface HtmlNotesProps {
  renderSlot?: SlotRender
  useWorkbenchPanels?: SnapshotSelectorHook<PanelCatalogSnapshot>
}

export function HtmlNotes({ renderSlot, useWorkbenchPanels = useEmptyPanelCatalog }: HtmlNotesProps): JSX.Element {
  const { t } = useTranslation()
  const { notifyError, notifySuccess } = useTaskNotifications()
  const { clearMarkdownCache, updateNoteInCache } = useCache()
  const isMobile = useIsMobile()
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  const importedTaskIdRef = useRef<string | null>(
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('importedTaskId'),
  )
  const suppressGenericOnboardingRef = useRef(importedTaskIdRef.current !== null)

  useOnboarding(suppressGenericOnboardingRef.current)

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const tiptapEditorRef = useRef<TiptapEditorRef>(null)
  const [editorControlsHost, setEditorControlsHost] = useState<HTMLDivElement | null>(null)
  const [noteToolbarHost, setNoteToolbarHost] = useState<HTMLDivElement | null>(null)
  const titleRowRef = useRef<HTMLDivElement>(null)
  const [titleRowWidth, setTitleRowWidth] = useState(0)
  const searchTitleRef = useRef<HTMLHeadingElement>(null)
  const [searchRequest, setSearchRequest] = useState<NoteSearchPositionRequest | null>(null)
  const location = useLocation()
  // A result chosen in the paper page's search opens here once; reload and back keep the plain page.
  const handedResultRef = useRef(
    navigationType === 'PUSH' ? ((location.state as HandedSearchResult | null)?.searchResult ?? null) : null,
  )

  useLayoutEffect(() => {
    const element = titleRowRef.current
    if (!element) return
    const read = () => {
      const width = element.getBoundingClientRect().width || element.clientWidth || 0
      setTitleRowWidth((current) => (Math.abs(current - width) < 0.5 ? current : width))
    }
    read()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', read)
      return () => window.removeEventListener('resize', read)
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? element.clientWidth
      setTitleRowWidth((current) => (Math.abs(current - width) < 0.5 ? current : width))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const panelSnapshot = useWorkbenchPanels((snapshot) => snapshot)
  const panels = panelSnapshot.panels
  const layoutMeta = useMemo(() => panelLayoutMeta(panels), [panels])
  const urlPanels = useMemo(() => urlPanelsOf(panels).map((panel) => panel.id), [panels])
  // Mobile shows one panel at a time in a drawer.
  const [mobilePanel, setMobilePanel] = useState<PanelId | null>(null)
  const [trashRestored, setTrashRestored] = useState(0)
  const [relationsRestored, setRelationsRestored] = useState(0)

  const ignoreCacheClearError = useCallback((error: unknown) => {
    void error
  }, [])

  // Files dropped on the notes list open the new-note dialog with them
  const [droppedFiles, setDroppedFiles] = useState<NoteFile[]>([])
  const [newNoteFolderId, setNewNoteFolderId] = useState<string | null>(null)
  const [newNoteTopic, setNewNoteTopic] = useState<string | null>(null)

  function classifyDroppedFile(file: File): NoteFileType | null {
    const name = file.name.toLowerCase()
    if (file.type.startsWith('audio/') || file.type.startsWith('video/') || name.endsWith('.ts')) return 'recording'
    if (SLIDES_ACCEPT.split(',').some((ext) => name.endsWith(ext))) return 'slides'
    if (['.srt', '.vtt', '.txt'].some((ext) => name.endsWith(ext))) return 'subtitle'
    return null
  }

  function handleDropFiles(files: File[]): void {
    const classified: NoteFile[] = files
      .map((file) => {
        const type = classifyDroppedFile(file)
        return type ? createNoteFile(type, file) : null
      })
      .filter((f): f is NoteFile => f !== null)
    if (classified.length > 0) {
      setNewNoteFolderId(null)
      setDroppedFiles(classified)
      setIsDialogOpen(true)
    }
  }

  const [editorReloadKey, setEditorReloadKey] = useState(0)
  const reloadEditor = useCallback(() => setEditorReloadKey((value) => value + 1), [])
  const noteManagement = useNoteManagement({
    initialTaskId: parseNoteUrlState(new URLSearchParams(window.location.search)).note ?? importedTaskIdRef.current,
    editorRef: tiptapEditorRef,
    onEditorReload: reloadEditor,
  })
  const noteGeneration = useNoteGeneration()
  const folderManager = useFolders({ onRestored: noteManagement.fetchNotes })
  const { locked: draftSaving, withSavedDraft } = useOpenNoteDraft({
    selectedNoteId: noteManagement.selectedNoteId,
    editorRef: tiptapEditorRef,
  })
  const beforeMove = useCallback(
    (noteId: string, move: () => Promise<void>) => withSavedDraft([noteId], move),
    [withSavedDraft],
  )
  const courseScope = useCourseScope(
    noteManagement.notes,
    noteManagement.setNotes,
    {
      selectedNoteId: noteManagement.selectedNoteId,
      setSelectedNoteId: noteManagement.setSelectedNoteId,
    },
    beforeMove,
  )
  const selectOpenedNote = noteManagement.setSelectedNoteId
  const clearGeneratingCard = noteGeneration.setSelectedGeneratingNoteId
  const openNote = useCallback(
    (noteId: string | null) => {
      selectOpenedNote(noteId)
      clearGeneratingCard(null)
    },
    [selectOpenedNote, clearGeneratingCard],
  )
  const handleMoveNoteToFolder = useCallback(
    async (noteId: string, folderId: string | null) => {
      const note = noteManagement.notes.find((n) => n.id === noteId)
      if (!note) return
      const folder = folderManager.folders.find((entry) => entry.id === folderId)
      const courseId = folder ? folder.course_id ?? null : note.courseId ?? null
      await withSavedDraft([noteId], async () => {
        await folderManager.moveNoteToFolder(note.taskId, folderId)
        // Moving into a folder assigns its course in the same server write.
        noteManagement.setNotes((prev) => prev.map((n) => (n.id === noteId ? { ...n, folderId, courseId } : n)))
        await updateNoteInCache(note.taskId, { folder_id: folderId, course_id: courseId })
      })
    },
    [noteManagement, folderManager, updateNoteInCache, withSavedDraft],
  )

  const noteChoiceSettled = useCourseNoteSelection({
    notes: noteManagement.notes,
    folders: folderManager.folders,
    courseId: courseScope.currentCourseId,
    ready: !courseScope.loading && !folderManager.loadingFolders,
    notesLoaded: noteManagement.notesLoaded,
    selectedNoteId: noteManagement.selectedNoteId,
    cardOpen: noteGeneration.selectedGeneratingNoteId !== null,
    courseOf: courseScope.courseOf,
    selectCourse: courseScope.onSelectCourse,
    openNote,
  })

  const {
    notes,
    setNotes,
    selectedNoteId,
    setSelectedNoteId,
    loadingNotes,
    notesLoaded,
    notesError,
    isDialogOpen,
    setIsDialogOpen,
    selectedNote,
    isNoteEditEnabled,
    noteContentData,
    setNoteContentData,
    loadingNoteContent,
    noteContentError,
    deleteDialogOpen,
    noteToDelete,
    isDeleting,
    quotedContext,
    quotedContextVersion,
    autoConfirmQuotedContext,
    imageDescriptions,
    imageDescriptionFailure,
    fetchNotes,
    refreshNotes,
    retryLoadNoteContent,
    reloadNoteContent,
    refreshOpenNote,
    handleSelectNote,
    handleRenameNote,
    handleTogglePinNote,
    handleDuplicateNote,
    handleDeleteNoteRequest,
    handleDeleteNoteCancel,
    handleDeleteGeneratingNote,
    handleDeleteGeneratingNoteConfirm,
    handleClearQuotedContext,
    handleConfirmQuotedContext,
    handleEditorTextSelect,
    handleAttachQuotedContext,
    chatSelection,
  } = noteManagement

  const {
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
    handleSkipFailedAndGenerate,
    handleSubmitOutlineReview,
    handleRetryOutlineReview,
    handleOutlineReviewDraftChange,
    handleEnrichNote,
    handleSelectGeneratingNote,
    recoverActiveTasks,
  } = noteGeneration

  const [pdfJumpRequest, setPdfJumpRequest] = useState<{ page: number; requestId: number } | null>(null)
  const pdfJumpRequestIdRef = useRef(0)
  // PDF reader state is stored with the task it belongs to: the render that follows a note switch
  // never pairs the new task id with the previous note's PDF hash or manifest.
  const pdfTaskId = selectedNote?.taskId ?? ''
  const pdfTaskIdRef = useRef(pdfTaskId)
  pdfTaskIdRef.current = pdfTaskId
  const [activePdf, setActivePdf] = useState({ taskId: '', hash: '' })
  const [pdfManifestRefreshKey, setPdfManifestRefreshKey] = useState(0)
  const pdfManifest = useReadingSource(pdfTaskId, readPdfEntries, pdfManifestRefreshKey)
  const activePdfHash = activePdf.taskId === pdfTaskId ? activePdf.hash : ''
  const pdfEntries = pdfManifest?.data ?? NO_PDF_ENTRIES
  const defaultPdfHash = pdfEntries[0]?.hash ?? ''
  // The manifest answer for the open note has arrived. An empty successful answer means the note
  // has no PDF; a failed request leaves the answer unknown so citations can still open a PDF.
  const pdfManifestLoaded = pdfManifest !== null
  const pdfManifestFailed = Boolean(pdfManifest?.failure)
  const setActivePdfHash = useCallback((hash: string) => setActivePdf({ taskId: pdfTaskIdRef.current, hash }), [])
  const sourceLayout = useReadingSource(selectedNote?.taskId, apiService.getMineruLayout)
  const mineruLayoutPages = sourceLayout?.data?.pages ?? NO_LAYOUT_PAGES
  const [isShareDialogOpen, setIsShareDialogOpen] = useState(false)
  const [isHistoryDialogOpen, setIsHistoryDialogOpen] = useState(false)
  const [restoringNotes, setRestoringNotes] = useState<string[]>([])
  const restoring = !!selectedNote && restoringNotes.includes(selectedNote.taskId)
  // The editor remounts after restore, so keep the saved text stable until the request settles.
  const editorLock = restoring || draftSaving ? { inert: '' } : {}
  const selectedNoteRef = useRef(selectedNote)
  selectedNoteRef.current = selectedNote
  const noteContentDataRef = useRef(noteContentData)
  useLayoutEffect(() => {
    noteContentDataRef.current = noteContentData
  }, [noteContentData])
  const [isReconnectDialogOpen, setIsReconnectDialogOpen] = useState(false)
  const showingSelectedNote =
    noteContentData &&
    selectedNote &&
    noteContentData.task_id === selectedNote.taskId &&
    !selectedGeneratingNoteId
  const historyReady =
    selectedNote?.noteType === 'markdown' &&
    noteContentData?.task_id === selectedNote.taskId &&
    !loadingNoteContent &&
    !noteContentError
  const historyReadyRef = useRef(historyReady)
  historyReadyRef.current = historyReady

  const prepareHistory = async (taskId: string, saveError: string) => {
    const ready = () => historyReadyRef.current && selectedNoteRef.current?.taskId === taskId
    if (!ready()) return null
    const editor = tiptapEditorRef.current
    const saved = !editor || (await editor.save())
    if (!ready()) return null
    if (!saved) {
      notifyError(t('Task failed'), saveError)
      return null
    }
    return noteContentDataRef.current?.version ?? null
  }

  const openHistoryDialog = async () => {
    if (!selectedNote) return
    const version = await prepareHistory(
      selectedNote.taskId,
      t('Could not save the current note before opening version history.'),
    )
    if (version !== null) setIsHistoryDialogOpen(true)
  }

  useEffect(() => {
    if (!historyReady) setIsHistoryDialogOpen(false)
  }, [historyReady])

  useEffect(() => {
    setIsHistoryDialogOpen(false)
  }, [selectedNote?.taskId])

  const handleVersionRestored = useCallback(
    (taskId: string, result: NoteRestoreResult) => {
      if (selectedNoteRef.current?.taskId === taskId) {
        if (noteContentDataRef.current?.task_id === taskId) {
          setNoteContentData((previous: NoteWithAcceptance | null) => {
            if (previous?.task_id !== taskId) return previous
            const updated = { ...previous, content: result.content, version: result.version }
            if (previous.acceptance?.issues.some((issue) => issue.kind === 'note.final')) updated.acceptance = null
            return updated
          })
          setEditorReloadKey((value) => value + 1)
        }
        reloadNoteContent(taskId)
        setIsHistoryDialogOpen(false)
      }
      clearMarkdownCache(taskId).catch(ignoreCacheClearError)
      void fetchNotes()
      notifySuccess(t('Success'), t('Version restored'))
    },
    [clearMarkdownCache, ignoreCacheClearError, fetchNotes, notifySuccess, reloadNoteContent, t],
  )

  const handleAgentNoteWrite = useCallback(
    async (taskId: string) => {
      clearMarkdownCache(taskId).catch(ignoreCacheClearError)
      void fetchNotes()
      await refreshOpenNote(taskId)
    },
    [clearMarkdownCache, fetchNotes, ignoreCacheClearError, refreshOpenNote],
  )

  useEffect(() => subscribeNoteBodyChanged((taskId) => void handleAgentNoteWrite(taskId)), [handleAgentNoteWrite])

  const [videoJumpRequest, setVideoJumpRequest] = useState<VideoJumpRequest | null>(null)
  const videoJumpRequestIdRef = useRef(0)
  const videoTaskId = selectedNote?.taskId ?? ''
  const videoManifest = useReadingSource(videoTaskId, apiService.getVideoManifest)
  const [selectedVideo, setSelectedVideo] = useState({ taskId: '', fileName: '' })
  const videos = Array.isArray(videoManifest?.data?.videos) ? videoManifest.data.videos : NO_VIDEOS
  const videoManifestLoaded = videoManifest !== null
  const videoManifestFailed = Boolean(videoManifest?.failure)
  const materialsFailure = sourceFailure(pdfManifest?.failure, videoManifest?.failure, sourceLayout?.failure)
  const sourcesFailure = sourceFailure(materialsFailure, imageDescriptionFailure)
  const [readRetries, setReadRetries] = useState(0)
  const retryFailedReads = () => {
    setReadRetries((count) => count + 1)
    if (noteContentError) retryLoadNoteContent()
    sourcesFailure?.retry()
  }
  const activeVideoName = selectedVideo.taskId === videoTaskId ? selectedVideo.fileName : ''
  const effectiveVideo = videos.find((video) => video.file_name === activeVideoName) ?? videos[0] ?? null
  const videoUrl =
    selectedNote && effectiveVideo
      ? `${API_BASE_URL}/html_notes/task/${selectedNote.taskId}/video/${encodeURIComponent(effectiveVideo.file_name)}`
      : ''

  useEffect(() => {
    const importedTaskId = importedTaskIdRef.current
    if (!importedTaskId || loadingNotes) return

    const importedNote = notes.find((note) => note.taskId === importedTaskId)
    if (!importedNote) return

    handleSelectNote(importedNote.id)
    setIsReconnectDialogOpen(true)
    importedTaskIdRef.current = null

    const params = new URLSearchParams(window.location.search)
    params.delete('importedTaskId')
    const search = params.toString()
    navigate({ search: search ? `?${search}` : '' }, { replace: true })
  }, [handleSelectNote, loadingNotes, navigate, notes])

  // Reset reader state only when switching notes. A manifest refresh after direct
  // attachment must keep the active hash so the sidebar stays on the new PDF.
  useEffect(() => {
    setPdfJumpRequest(null)
    setVideoJumpRequest(null)
  }, [selectedNote?.taskId])

  const mineruBlocks = useMemo(() => mineruLayoutPages.flatMap((page) => page.blocks), [mineruLayoutPages])
  const mineruBlockById = useMemo(() => new Map(mineruBlocks.map((block) => [block.id, block])), [mineruBlocks])

  // Use the active hash when the manifest still has it; a refreshed manifest falls back
  // to its own default PDF instead of requesting a replaced PDF hash.
  const activePdfEntry = resolveCitationPdfEntry(activePdfHash, pdfEntries)
  const effectivePdfHash =
    activePdfHash && (pdfEntries.length === 0 || activePdfEntry)
      ? (activePdfEntry?.hash ?? activePdfHash)
      : defaultPdfHash
  const effectivePdfEntry = pdfEntries.find((entry) => entry.hash === effectivePdfHash)
  const effectivePdfFileName = effectivePdfEntry?.hashName

  // Panels without content in the open note (no PDF, no video) give way in the layout derived at
  // render time; the saved layout stays as the user left it. While either manifest of the newly
  // selected note is still loading, the previous result stays to avoid flicker.
  const hasPagePdf = Boolean(effectivePdfHash)
  const hasPageVideo = Boolean(videoUrl)
  const hiddenPanelsRef = useRef<PanelId[]>([])
  const hiddenPanels = useMemo(() => {
    const bothLoaded = pdfManifestLoaded && videoManifestLoaded
    // A panel with content returns as soon as its own manifest shows it, even while the other
    // manifest is still loading; a missing panel is only added once both manifests have answered.
    const hidden = (id: PanelId, hasContent: boolean) =>
      hasContent ? false : bothLoaded ? true : hiddenPanelsRef.current.includes(id)
    const next: PanelId[] = []
    if (hidden(CORE_PANEL.pdf, hasPagePdf)) next.push(CORE_PANEL.pdf)
    if (hidden(CORE_PANEL.video, hasPageVideo)) next.push(CORE_PANEL.video)
    const previous = hiddenPanelsRef.current
    if (previous.length === next.length && previous.every((id, index) => id === next[index])) return previous
    hiddenPanelsRef.current = next
    return next
  }, [pdfManifestLoaded, videoManifestLoaded, hasPagePdf, hasPageVideo])
  // Manifests that have not answered yet for the open note: until they do, a panel in the layout
  // might still give way, so a URL `panel=` that could be that replacement waits for the answer.
  const pendingPanels = useMemo<PanelId[]>(() => {
    if (!selectedNote) return [CORE_PANEL.pdf, CORE_PANEL.video]
    const pending: PanelId[] = []
    if (!pdfManifestLoaded) pending.push(CORE_PANEL.pdf)
    if (!videoManifestLoaded) pending.push(CORE_PANEL.video)
    return pending
  }, [selectedNote, pdfManifestLoaded, videoManifestLoaded])
  const manifestStateRef = useRef({
    pdfLoaded: pdfManifestLoaded,
    videoLoaded: videoManifestLoaded,
    hasPdf: hasPagePdf,
    hasVideo: hasPageVideo,
  })
  manifestStateRef.current = {
    pdfLoaded: pdfManifestLoaded,
    videoLoaded: videoManifestLoaded,
    hasPdf: hasPagePdf,
    hasVideo: hasPageVideo,
  }
  // Desktop: every panel's place comes from the workbench layout (persisted locally).
  const { layout, dispatch: dispatchLayout, getLayout, getSavedLayout } = useWorkbenchLayout(
    NOTES_LAYOUT_STORAGE_KEY,
    layoutMeta,
    hiddenPanels,
  )

  const navigationRequestRef = useRef(0)
  const saveBeforeNavigation = useCallback(async (request: number) => {
    const editor = tiptapEditorRef.current
    if (editor && !(await editor.save())) return false
    return request === navigationRequestRef.current
  }, [])

  // Back/Forward select the note the URL names. A failed save keeps the editor on the open note;
  // useNoteLocation then points the URL back at it.
  const selectNoteFromUrl = useCallback(
    async (noteId: string): Promise<boolean> => {
      const request = ++navigationRequestRef.current
      setSearchRequest(null)
      if (!(await saveBeforeNavigation(request))) return false
      handleSelectNote(noteId)
      setSelectedGeneratingNoteId(null)
      return true
    },
    [handleSelectNote, saveBeforeNavigation, setSelectedGeneratingNoteId],
  )
  const {
    urlState,
    readingPosition,
    restoreRequest,
    reportReadingPosition,
    markLinkApplied,
    setPanel,
    setNode,
    jumpTo,
  } = useNoteLocation({
    notes,
    loadingNotes,
    selectedTaskId: selectedNote?.taskId ?? null,
    cardOpen: selectedGeneratingNoteId !== null,
    urlPanels,
    selectNote: selectNoteFromUrl,
  })

  // `?newNote=<topic>` (from a knowledge-map node) opens the new-note dialog once and leaves the URL clean.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const topic = params.get('newNote')
    if (topic === null) return
    params.delete('newNote')
    const search = params.toString()
    navigate({ search: search ? `?${search}` : '' }, { replace: true })
    setNewNoteFolderId(null)
    if (topic.trim()) setNewNoteTopic(topic.trim().slice(0, 200))
    setIsDialogOpen(true)
  }, [navigate, setIsDialogOpen])
  const readingProgress = useReadingProgress(
    selectedNote?.noteType === 'markdown' && !selectedGeneratingNoteId ? selectedNote.taskId : null,
  )

  // A user-driven layout change also names the open panel in the URL. The layout already reflects
  // that change, so the URL→layout effect skips the URL update the app wrote itself.
  const writtenPanelRef = useRef<{ panel: NotePanel | undefined } | null>(null)
  const panelRestoredRef = useRef(false)
  const applyLayoutAction = useCallback(
    (action: LayoutAction) => {
      const next = dispatchLayout(action)
      const current = parseNoteUrlState(new URLSearchParams(window.location.search), urlPanels).panel
      const named = urlPanelAfter(action, next, current, urlPanels)
      if (!named) return
      writtenPanelRef.current = named.panel === current ? null : { panel: named.panel }
      setPanel(named.panel)
    },
    [dispatchLayout, setPanel],
  )
  const showPanel = useCallback(
    (panel: PanelId) => {
      if (isMobile) setMobilePanel(panel)
      // A panel already on screen keeps the layout as it is, so a split stays while the reader
      // follows a citation or the study panel opens on a card.
      else if (!isPanelVisible(getLayout(), panel, layoutMeta)) applyLayoutAction({ type: 'activate', panel })
    },
    [isMobile, applyLayoutAction, getLayout],
  )
  const handleAddToChat = useCallback(
    (context: QuotedContext) => {
      handleAttachQuotedContext(context)
      showPanel(CORE_PANEL.chat)
    },
    [handleAttachQuotedContext, showPanel],
  )
  const selectMobilePanel = useCallback(
    (panel: PanelId) => {
      setMobilePanel(panel)
      setPanel(urlPanels.includes(panel) ? panel : undefined)
    },
    [setPanel, urlPanels],
  )
  const closeMobilePanel = useCallback(() => {
    setMobilePanel(null)
    setPanel(undefined)
  }, [setPanel])
  const leaveWorkspace = useCallback(
    async (action: () => void) => {
      const request = ++navigationRequestRef.current
      if (await saveBeforeNavigation(request)) action()
      else if (isMobile && request === navigationRequestRef.current) closeMobilePanel()
    },
    [closeMobilePanel, isMobile, saveBeforeNavigation],
  )
  useRegisterWorkspaceExit(leaveWorkspace)
  const sidebarCourseScope = useMemo(
    () => ({
      ...courseScope,
      onSelectCourse: (courseId: string | null) => void leaveWorkspace(() => courseScope.onSelectCourse(courseId)),
    }),
    [courseScope, leaveWorkspace],
  )

  // A link or Back/Forward that names a panel shows it; Back/Forward to an entry of the same note that
  // names none hides the panel it left.
  const previousPanelRef = useRef<NotePanel | undefined>(undefined)
  const deferredUrlPanelRef = useRef<{ panel: PanelId; taskId: string } | null>(null)
  const seenUrlRef = useRef<{ note?: string; panel?: NotePanel } | null>(null)
  const pendingPanelsRef = useRef(pendingPanels)
  pendingPanelsRef.current = pendingPanels
  const navigationTypeRef = useRef(navigationType)
  navigationTypeRef.current = navigationType
  const layoutMetaRef = useRef(layoutMeta)
  layoutMetaRef.current = layoutMeta
  const restoreRequestRef = useRef(restoreRequest)
  restoreRequestRef.current = restoreRequest
  const failedPanelsRef = useRef<PanelId[]>([])
  failedPanelsRef.current = [
    ...(pdfManifestFailed ? [CORE_PANEL.pdf] : []),
    ...(videoManifestFailed ? [CORE_PANEL.video] : []),
  ]
  const restoredPdfTokenRef = useRef<number | null>(null)
  const restoredVideoTokenRef = useRef<number | null>(null)
  const maybeMarkLinkApplied = useCallback(
    (taskId?: string) => {
      const restore = restoreRequestRef.current
      const note = taskId ?? restore?.taskId
      if (!note || selectedNoteRef.current?.taskId !== note) return
      if (!restore || restore.taskId !== note) return
      if (deferredUrlPanelRef.current) return
      // A panel whose manifest failed is hidden only for now: while it still holds the saved place of
      // the `panel=` this link names, that panel is just filling in and the link stays open.
      const named = parseNoteUrlState(new URLSearchParams(window.location.search), urlPanels).panel
      if (named) {
        const saved = getSavedLayout()
        const visible = visiblePanels(saved, slotOf(saved, named, layoutMetaRef.current))
        if (!visible.includes(named) && visible.some((id) => failedPanelsRef.current.includes(id))) return
      }
      if (restore.urlPdf && restoredPdfTokenRef.current !== restore.token) return
      if (restore.urlVideo && restoredVideoTokenRef.current !== restore.token) return
      markLinkApplied(note)
      // Arriving without `panel=` keeps the saved layout, so the URL names its open panel once per mount.
      // The saved layout leaves out panels that only fill in for a missing PDF or video.
      const url = parseNoteUrlState(new URLSearchParams(window.location.search), urlPanels)
      if (!panelRestoredRef.current && url.note === note) {
        panelRestoredRef.current = true
        const open = urlPanelOf(getSavedLayout(), urlPanels, lastUrlPanel)
        if (!isMobile && !url.panel && open) setPanel(open)
      }
    },
    [markLinkApplied, urlPanels, getSavedLayout, isMobile, setPanel],
  )
  useEffect(() => {
    const previous = previousPanelRef.current
    const written = writtenPanelRef.current
    const nextPanel = urlState.panel
    if (nextPanel) lastUrlPanel = nextPanel
    const panelMeta = layoutMetaRef.current
    if (written && written.panel === nextPanel) {
      seenUrlRef.current = { note: urlState.note, panel: nextPanel }
      writtenPanelRef.current = null
      previousPanelRef.current = nextPanel
      deferredUrlPanelRef.current = null
      maybeMarkLinkApplied()
      return
    }
    const urlNote = urlState.note
    const seen = seenUrlRef.current
    if (!isMobile && seen && seen.note === urlNote && seen.panel === nextPanel) {
      maybeMarkLinkApplied(urlNote)
      return
    }
    const applied = !!urlNote && readHistoryLinkAppliedTask() === urlNote
    const crossingNote = !seen || seen.note !== urlNote || (!!pdfTaskIdRef.current && urlNote !== pdfTaskIdRef.current)
    // Reloading or returning to another note keeps the user's saved layout; the entry's panel= is a
    // record of what was shown when it was written, not a new request.
    if (!isMobile && applied && crossingNote) {
      seenUrlRef.current = { note: urlNote, panel: nextPanel }
      writtenPanelRef.current = null
      deferredUrlPanelRef.current = null
      const saved = getSavedLayout()
      const savedVisible = nextPanel ? visiblePanels(saved, slotOf(saved, nextPanel, panelMeta)) : []
      previousPanelRef.current =
        nextPanel && savedVisible.length === 1 && savedVisible[0] === nextPanel ? nextPanel : undefined
      maybeMarkLinkApplied(urlNote)
      return
    }
    // Carrying the same `panel=` to another note keeps the layout; a changed value opens its panel.
    // Map jumps and opened searched conversations activate their panel directly.
    if (seen && seen.note && seen.note !== urlNote && seen.panel === nextPanel) {
      seenUrlRef.current = { note: urlNote, panel: nextPanel }
      maybeMarkLinkApplied(urlNote)
      return
    }
    // Back/Forward changes the URL before the note it names opens. The panel belongs to that note;
    // wait for the switch so the old note's manifests and layout do not decide whether to show it.
    if (!isMobile && urlNote && pdfTaskIdRef.current && urlNote !== pdfTaskIdRef.current) {
      seenUrlRef.current = { note: urlNote, panel: nextPanel }
      writtenPanelRef.current = null
      previousPanelRef.current = undefined
      if (nextPanel) deferredUrlPanelRef.current = { panel: nextPanel, taskId: urlNote }
      else deferredUrlPanelRef.current = null
      maybeMarkLinkApplied(urlNote)
      return
    }
    const current = getLayout()
    // The app bar's Notes entry and other in-app links to the open note name no panel. They keep the
    // layout, and the URL names the panel that is still on screen again. Anything but POP counts,
    // because useNoteLocation replaces the bare route right after the push.
    if (
      !isMobile &&
      !nextPanel &&
      seen?.panel &&
      navigationTypeRef.current !== 'POP' &&
      (!urlNote || urlNote === seen.note) &&
      isPanelVisible(current, seen.panel, panelMeta)
    ) {
      setPanel(seen.panel)
      return
    }
    seenUrlRef.current = { note: urlNote, panel: nextPanel }
    const saved = getSavedLayout()
    // While the open note's manifests are loading, the URL panel might be the panel that gives
    // way when a manifest shows no content. Wait for the answer so clicking a panel's content
    // (which writes `panel=`) never turns a fill-in panel into the saved layout.
    if (!isMobile && nextPanel && !isPanelVisible(current, nextPanel, panelMeta)) {
      const slotPanels = saved.slots[slotOf(saved, nextPanel, panelMeta)].panels
      const pending = pendingPanelsRef.current
      const state = manifestStateRef.current
      const waitingPdf =
        slotPanels.includes(CORE_PANEL.pdf) &&
        (!state.pdfLoaded || (!state.hasPdf && pending.length > 0))
      const waitingVideo =
        slotPanels.includes(CORE_PANEL.video) &&
        (!state.videoLoaded || (!state.hasVideo && pending.length > 0))
      if (waitingPdf || waitingVideo) {
        deferredUrlPanelRef.current = { panel: nextPanel, taskId: pdfTaskIdRef.current }
        writtenPanelRef.current = null
        previousPanelRef.current = undefined
        return
      }
    }
    deferredUrlPanelRef.current = null
    writtenPanelRef.current = null
    previousPanelRef.current = nextPanel
      ? isMobile || nextPanel === previous || urlOpenedPanel(nextPanel, saved, current, panelMeta)
        ? nextPanel
        : undefined
      : undefined
    if (nextPanel) {
      if (isMobile) setMobilePanel(nextPanel)
      else if (!isPanelVisible(current, nextPanel, panelMeta)) {
        dispatchLayout({ type: 'activate', panel: nextPanel })
      }
    } else if (previous) {
      if (isMobile) setMobilePanel((open) => (open === previous ? null : open))
      else if (isPanelVisible(current, previous, panelMeta)) {
        dispatchLayout({ type: 'collapse', slot: slotOf(current, previous, panelMeta) })
      }
    }
    maybeMarkLinkApplied(urlNote)
  }, [
    urlState.panel,
    urlState.note,
    isMobile,
    getLayout,
    getSavedLayout,
    dispatchLayout,
    maybeMarkLinkApplied,
    setPanel,
  ])

  // Finish a URL panel that waited for the manifest answer, only on the note it was deferred for.
  useEffect(() => {
    const deferred = deferredUrlPanelRef.current
    if (!deferred) return
    if (urlState.panel !== deferred.panel) {
      deferredUrlPanelRef.current = null
      return
    }
    if (urlState.note && deferred.taskId && urlState.note !== deferred.taskId) {
      deferredUrlPanelRef.current = null
      return
    }
    if (!pdfTaskId) return
    if (deferred.taskId && deferred.taskId !== pdfTaskId) {
      if (urlState.note && urlState.note !== deferred.taskId) deferredUrlPanelRef.current = null
      return
    }
    deferred.taskId = pdfTaskId
    const saved = getSavedLayout()
    const slot = slotOf(saved, deferred.panel, layoutMeta)
    const slotPanels = saved.slots[slot].panels
    if (pendingPanels.some((id) => slotPanels.includes(id))) return
    // Predict hidden panels from the manifests already answered for this note, so a delayed
    // manifest outside this slot cannot leave a stale saved panel visible while a fill-in shows.
    const predictedHidden: PanelId[] = []
    if (pdfManifestLoaded && !hasPagePdf && slotPanels.includes(CORE_PANEL.pdf)) {
      predictedHidden.push(CORE_PANEL.pdf)
    }
    if (videoManifestLoaded && !hasPageVideo && slotPanels.includes(CORE_PANEL.video)) {
      predictedHidden.push(CORE_PANEL.video)
    }
    const predictedShown = shownLayout(saved, predictedHidden)
    const visible = isPanelVisible(predictedShown, deferred.panel, layoutMeta)
    deferredUrlPanelRef.current = null
    writtenPanelRef.current = null
    previousPanelRef.current = urlOpenedPanel(deferred.panel, saved, predictedShown, layoutMeta)
      ? deferred.panel
      : undefined
    if (!isMobile && !visible) {
      dispatchLayout({ type: 'activate', panel: deferred.panel })
    }
    maybeMarkLinkApplied(urlState.note ?? deferred.taskId)
  }, [
    hiddenPanels,
    pendingPanels,
    pdfManifestLoaded,
    videoManifestLoaded,
    hasPagePdf,
    hasPageVideo,
    pdfTaskId,
    urlState.panel,
    urlState.note,
    isMobile,
    getSavedLayout,
    dispatchLayout,
    layoutMeta,
    maybeMarkLinkApplied,
  ])

  const handlePdfPageChange = useCallback(
    (page: number) => {
      if (selectedNote) reportReadingPosition(selectedNote.taskId, { page, hash: effectivePdfHash || undefined })
    },
    [selectedNote, effectivePdfHash, reportReadingPosition],
  )

  // The viewer found its file missing. Another tab may have replaced it under a new hash whose
  // manifest entry aliases the old hash, so re-read the manifest first and pin the old hash until
  // the refreshed manifest resolves it to the replacement file. The jump request carries the page
  // the viewer asked to keep onto the new file.
  const handlePdfMissingRetry = useCallback(
    async (page: number) => {
      const taskId = pdfTaskIdRef.current
      if (!taskId) return
      let entries: PdfEntry[]
      try {
        entries = await readPdfEntries(taskId)
      } catch {
        return
      }
      if (pdfTaskIdRef.current !== taskId) return
      const target = resolveCitationPdfEntry(effectivePdfHash, entries)
      if (!target) return
      if (target.hash === effectivePdfHash && target.hashName === effectivePdfFileName) return
      setActivePdfHash(effectivePdfHash)
      pdfJumpRequestIdRef.current += 1
      setPdfJumpRequest({ page, requestId: pdfJumpRequestIdRef.current })
      setPdfManifestRefreshKey((key) => key + 1)
    },
    [effectivePdfHash, effectivePdfFileName, setActivePdfHash],
  )

  const handleVideoTimeChange = useCallback(
    (seconds: number) => {
      if (selectedNote) reportReadingPosition(selectedNote.taskId, { videoTime: seconds })
    },
    [selectedNote, reportReadingPosition],
  )

  const handleVideoJumpConsumed = useCallback((requestId: number) => {
    setVideoJumpRequest((current) => (current?.requestId === requestId ? null : current))
  }, [])

  // The document a link names wins its slot over a `panel=` still waiting for that slot's manifests.
  const openLinkedPanel = useCallback(
    (panel: PanelId) => {
      const saved = dispatchLayout({ type: 'activate', panel })
      const deferred = deferredUrlPanelRef.current
      if (deferred && slotOf(saved, deferred.panel, layoutMetaRef.current) === slotOf(saved, panel, layoutMetaRef.current)) {
        deferredUrlPanelRef.current = null
      }
    },
    [dispatchLayout],
  )

  // Open the source PDF at the page a restored position names, once the manifest has loaded.
  useEffect(() => {
    const restore = restoreRequest
    const position = restore?.position
    if (!restore || restore.taskId !== selectedNote?.taskId || !position) return
    if (restoredPdfTokenRef.current === restore.token) return
    if (restore.urlPdf) {
      // A link waits for a successful manifest answer; a pending or failed answer leaves the
      // entry unmarked so a reload can still open the PDF.
      if (!pdfManifestLoaded || pdfManifestFailed) return
      const entry = position.hash
        ? resolveCitationPdfEntry(position.hash, pdfEntries)
        : position.page
          ? pdfEntries[0]
          : undefined
      restoredPdfTokenRef.current = restore.token
      if (entry) {
        setActivePdfHash(entry.hash)
        if (position.page) {
          pdfJumpRequestIdRef.current += 1
          setPdfJumpRequest({ page: position.page, requestId: pdfJumpRequestIdRef.current })
        }
        if (!isMobile) openLinkedPanel('pdf')
      }
      maybeMarkLinkApplied(restore.taskId)
      return
    }
    if ((!position.hash && !position.page) || pdfEntries.length === 0) return
    restoredPdfTokenRef.current = restore.token
    const entry = position.hash ? resolveCitationPdfEntry(position.hash, pdfEntries) : pdfEntries[0]
    if (!entry) return
    setActivePdfHash(entry.hash)
    if (position.page) {
      pdfJumpRequestIdRef.current += 1
      setPdfJumpRequest({ page: position.page, requestId: pdfJumpRequestIdRef.current })
    }
    maybeMarkLinkApplied(restore.taskId)
  }, [
    restoreRequest,
    pdfEntries,
    pdfManifestLoaded,
    pdfManifestFailed,
    selectedNote?.taskId,
    isMobile,
    openLinkedPanel,
    maybeMarkLinkApplied,
    setActivePdfHash,
  ])

  // Open the Video panel at the position an explicit URL `t=` names once the manifest has loaded.
  useEffect(() => {
    const restore = restoreRequest
    const position = restore?.position
    if (!restore || restore.taskId !== selectedNote?.taskId || !position) return
    if (restoredVideoTokenRef.current === restore.token) return
    if (restore.urlVideo) {
      if (!videoManifestLoaded || videoManifestFailed) return
      restoredVideoTokenRef.current = restore.token
      if (position.videoTime !== undefined && videoUrl) {
        videoJumpRequestIdRef.current += 1
        setVideoJumpRequest({ time: position.videoTime, requestId: videoJumpRequestIdRef.current, autoplay: false })
        if (!isMobile) openLinkedPanel('video')
      }
      maybeMarkLinkApplied(restore.taskId)
      return
    }
    if (position.videoTime === undefined || !videoUrl) return
    restoredVideoTokenRef.current = restore.token
    videoJumpRequestIdRef.current += 1
    setVideoJumpRequest({ time: position.videoTime, requestId: videoJumpRequestIdRef.current, autoplay: false })
    maybeMarkLinkApplied(restore.taskId)
  }, [
    restoreRequest,
    videoUrl,
    videoManifestLoaded,
    videoManifestFailed,
    selectedNote?.taskId,
    isMobile,
    openLinkedPanel,
    maybeMarkLinkApplied,
  ])

  useEffect(() => {
    maybeMarkLinkApplied()
  }, [
    restoreRequest,
    pdfManifestLoaded,
    pdfManifestFailed,
    videoManifestLoaded,
    videoManifestFailed,
    selectedNote?.taskId,
    maybeMarkLinkApplied,
  ])

  const noteWriteback = useNoteWriteback(
    tiptapEditorRef,
    readingPosition,
    isNoteEditEnabled && selectedNote?.noteType === 'markdown' && !selectedGeneratingNoteId,
  )

  const chatResourceScope = useMemo<ChatResourceScope | undefined>(
    () =>
      selectedNote
        ? {
            kind: 'html_note',
            task_id: selectedNote.taskId,
            file_name: selectedNote.fileName,
            current_page: readingPosition.page,
            current_hash: readingPosition.hash,
            current_time: readingPosition.time,
          }
        : undefined,
    [selectedNote, readingPosition],
  )

  // Listen for citation-jump events from CitationNode
  useEffect(() => {
    const handleCitationJump = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (!detail || !selectedNote) return
      // A desktop note whose manifest succeeded and shows no PDF keeps its layout; a failed
      // manifest leaves the PDF unknown, so the citation can still open it.
      if (!isMobile && pdfManifestLoaded && !pdfManifestFailed && pdfEntries.length === 0) return
      pdfJumpRequestIdRef.current += 1
      const citedHash = typeof detail.hash === 'string' ? detail.hash : ''
      const citedEntry = resolveCitationPdfEntry(citedHash, pdfEntries)
      const nextHash =
        citedEntry?.hash ?? (citedHash && pdfEntries.length === 0 ? citedHash : defaultPdfHash || citedHash)
      setActivePdfHash(nextHash)
      setPdfJumpRequest({
        page: Number(detail.page) || 1,
        requestId: pdfJumpRequestIdRef.current,
      })
      showPanel(CORE_PANEL.pdf)
    }
    window.addEventListener('citation-jump', handleCitationJump)
    return () => window.removeEventListener('citation-jump', handleCitationJump)
  }, [showPanel, selectedNote, pdfEntries, defaultPdfHash, setActivePdfHash, isMobile, pdfManifestLoaded, pdfManifestFailed])

  // Video citations and frame-image capsules open the Video panel and seek the referenced video.
  useEffect(() => {
    const handleVideoJump = (event: Event) => {
      const reference = parseVideoJumpEvent(event)
      if (!reference || !selectedNote) return
      const target = reference.fileName
        ? videos.find((video) => video.file_name === reference.fileName)
        : effectiveVideo
      if (!target) return
      setSelectedVideo({ taskId: selectedNote.taskId, fileName: target.file_name })
      videoJumpRequestIdRef.current += 1
      setVideoJumpRequest({ time: reference.time, requestId: videoJumpRequestIdRef.current, autoplay: true })
      reportReadingPosition(selectedNote.taskId, { videoTime: reference.time })
      showPanel(CORE_PANEL.video)
    }
    window.addEventListener(VIDEO_JUMP_EVENT, handleVideoJump)
    return () => window.removeEventListener(VIDEO_JUMP_EVENT, handleVideoJump)
  }, [selectedNote, videos, effectiveVideo, reportReadingPosition, showPanel])

  // Build PDF URL from effective hash and selected note
  const pdfUrl =
    selectedNote && effectivePdfHash
      ? `${API_BASE_URL}/html_notes/task/${selectedNote.taskId}/file/${encodeURIComponent(effectivePdfFileName || `${effectivePdfHash}.pdf`)}`
      : ''

  useEffect(() => {
    if (!pdfUrl) return
    const controller = new AbortController()
    authFetch(pdfUrl, { signal: controller.signal, cache: 'force-cache' }).catch(() => undefined)
    return () => controller.abort()
  }, [pdfUrl])

  const handleMineruBlockHover = useCallback((blockId: string | null, source: MineruBlockEventSource) => {
    emitMineruBlockHover(blockId, source)
  }, [])

  const scrollNoteBlockIntoView = useCallback((blockId: string) => {
    requestAnimationFrame(() => {
      const markdownRoot = document.querySelector<HTMLElement>('.markdown-renderer')
      const noteBlock = markdownRoot?.querySelector<HTMLElement>(mineruBlockSelector(blockId))
      noteBlock?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      })
      if (markdownRoot) {
        flashMineruBlockClick(markdownRoot, blockId)
        requestAnimationFrame(() => flashMineruBlockClick(markdownRoot, blockId))
      }
    })
  }, [])

  const handleMineruBlockClick = useCallback(
    (blockId: string, source: MineruBlockEventSource) => {
      const block = mineruBlockById.get(blockId)
      emitMineruBlockSelect(blockId, source)
      if (!block) return

      if (source === 'note') {
        pdfJumpRequestIdRef.current += 1
        setPdfJumpRequest({
          page: block.pageIndex + 1,
          requestId: pdfJumpRequestIdRef.current,
        })
        if (!isMobile) dispatchLayout({ type: 'activate', panel: CORE_PANEL.pdf })
        return
      }

      scrollNoteBlockIntoView(blockId)
    },
    [mineruBlockById, scrollNoteBlockIntoView, isMobile, getLayout, dispatchLayout],
  )

  const handleNoteEnriched = useCallback(
    (taskFolder: string) => {
      clearMarkdownCache(taskFolder).catch(ignoreCacheClearError)
      void refreshOpenNote(taskFolder)
    },
    [clearMarkdownCache, ignoreCacheClearError, refreshOpenNote],
  )

  // Recover active backend tasks on mount (restores progress bars after page refresh)
  const recoveryCalledRef = useRef(false)
  useEffect(() => {
    if (recoveryCalledRef.current) return
    recoveryCalledRef.current = true
    recoverActiveTasks(setSelectedNoteId, fetchNotes, handleNoteEnriched)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const { isDownloading, handleDownloadNote, handleDownloadBatch } = useNoteDownload(
    selectedNote,
    tiptapEditorRef,
    historyReady ? noteContentData : null,
  )

  const handleRegenerateNote = useCallback(() => {
    if (!selectedNote?.taskId) return
    const taskFolder = selectedNote.taskId
    void leaveWorkspace(() => navigate(`/notes/${encodeURIComponent(taskFolder)}/regenerate`))
  }, [selectedNote, leaveWorkspace, navigate])

  const [isEnrichDialogOpen, setIsEnrichDialogOpen] = useState(false)

  const handleEnrichSelectedNote = useCallback(
    async (recording: File, model: string, provider: string) => {
      const note = selectedNote
      if (!note?.taskId) return
      await withSavedDraft('open', async () => {
        setIsEnrichDialogOpen(false)
        void handleEnrichNote(
          { noteId: note.id, taskFolder: note.taskId, title: noteLabel(note), recording, model, provider },
          {
            setSelectedNoteId,
            fetchNotes,
            onNoteEnriched: handleNoteEnriched,
          },
        )
      })
    },
    [
      selectedNote,
      withSavedDraft,
      handleEnrichNote,
      setSelectedNoteId,
      fetchNotes,
      handleNoteEnriched,
    ],
  )

  // Both lists have loaded, so a failed request never reads as a course without notes.
  const courseEmpty =
    notesLoaded &&
    courseScope.coursesLoaded &&
    !notes.some((note) => (note.courseId ?? null) === courseScope.currentCourseId)

  // Get current display title
  const noteTitle = selectedGeneratingNote
    ? selectedGeneratingNote.title
    : (selectedNote && noteLabel(selectedNote)) || undefined
  const currentTitle = noteTitle ?? t('Select a note to view')

  // Mobile: auto-close sidebar when a note is selected
  const handleMobileSelectNote = useCallback(
    async (noteId: string, query?: string, snippet?: string) => {
      const request = ++navigationRequestRef.current
      setSearchRequest(null)
      if (noteId !== selectedNoteId && !(await saveBeforeNavigation(request))) return
      handleSelectNote(noteId)
      setSelectedGeneratingNoteId(null)
      if (query) setSearchRequest({ noteId, query, snippet, requestId: request })
      if (isMobile) closeMobilePanel()
    },
    [handleSelectNote, selectedNoteId, saveBeforeNavigation, setSelectedGeneratingNoteId, isMobile, closeMobilePanel],
  )

  function markTaskRetried(id: string) {
    setGeneratingNotes((current) =>
      current.map((task) => (task.id === id && task.recovery === 'history' ? { ...task, recovery: 'session' } : task)),
    )
  }

  const handleMobileSelectGeneratingNote = useCallback(
    async (id: string) => {
      const request = ++navigationRequestRef.current
      setSearchRequest(null)
      if (!(await saveBeforeNavigation(request))) return
      handleSelectGeneratingNote(id, setSelectedNoteId)
      if (isMobile) closeMobilePanel()
    },
    [handleSelectGeneratingNote, saveBeforeNavigation, setSelectedNoteId, isMobile, closeMobilePanel],
  )

  const handleSelectSearchResult = useCallback(
    async (result: NoteSearchResult, query: string) => {
      const match = notes.find((note) => note.taskId === result.task_id && note.fileName === result.file_name)
      if (match) {
        await handleMobileSelectNote(match.id, query, result.snippet)
        return
      }
      const request = ++navigationRequestRef.current
      setSearchRequest(null)
      await fetchNotes()
      if (request === navigationRequestRef.current) {
        await handleMobileSelectNote(result.task_id, query, result.snippet)
      }
    },
    [notes, handleMobileSelectNote, fetchNotes],
  )

  useEffect(() => {
    setSearchRequest((request) => (request && request.noteId !== selectedNoteId ? null : request))
  }, [selectedNoteId])

  // The shared search panel opens from the title-row magnifier and Cmd/Ctrl+K on both pages.
  const globalSearch = useGlobalSearch()
  // A search hit on a folder names the place in the sidebar; the sidebar scrolls to it and flashes.
  const [highlightFolderId, setHighlightFolderId] = useState<string | null>(null)
  // A search hit on a conversation names it; the chat panel opens that conversation by id.
  // The request carries the conversation's note so it is consumed only once that note is on
  // screen; otherwise the note's own history load would override the requested conversation.
  // A request without a note belongs to no document: the panel opens detached from the note
  // that happens to be on screen.
  const [chatSessionRequest, setChatSessionRequest] = useState<{ sessionId: string; noteTaskId: string | null; nonce: number } | null>(() => {
    const named = parseNoteUrlState(new URLSearchParams(window.location.search), urlPanels)
    return named.conversation ? { sessionId: named.conversation, noteTaskId: named.note ?? null, nonce: 1 } : null
  })
  const openChatSession = chatSessionRequest &&
    (!chatSessionRequest.noteTaskId || chatSessionRequest.noteTaskId === selectedNote?.taskId)
      ? { sessionId: chatSessionRequest.sessionId, nonce: chatSessionRequest.nonce }
      : null
  // The request belongs to one document: drop it when the workbench selects another one, so a
  // stale `conversation` URL parameter (or a later switch) can never reopen the wrong session.
  useEffect(() => {
    setChatSessionRequest((current) => {
      if (!current?.noteTaskId) return current
      const loaded = selectedNote?.taskId
      return loaded && current.noteTaskId !== loaded ? null : current
    })
  }, [selectedNoteId, selectedNote?.taskId])
  // A folder hit clears the sidebar's title filter, which would otherwise hide the target.
  const [sidebarFilterReset, setSidebarFilterReset] = useState(0)
  useEffect(() => {
    if (!globalSearch.open) return
    const clear = () => setHighlightFolderId(null)
    window.addEventListener('pointerdown', clear, { once: true })
    return () => window.removeEventListener('pointerdown', clear)
  }, [globalSearch.open])

  // One unified search panel: every hit type opens at its own destination.
  // Destructured so the callback's dependencies stay referentially stable.
  const workspaceFolders = folderManager.folders
  const toggleFolderCollapse = folderManager.toggleFolderCollapse
  const handleOpenGroupItem = useCallback(
    (item: UnifiedSearchItem, query: string) => {
      const go = (action: () => void) => void leaveWorkspace(action)
      switch (item.type) {
        case 'note':
          if (item.task_id && item.file_name) {
            void handleSelectSearchResult(
              { task_id: item.task_id, file_name: item.file_name, title: item.title, snippet: item.snippet ?? '', note_type: (item.note_type as 'markdown' | 'html') ?? 'markdown' },
              query,
            )
          }
          return
        case 'folder': {
          if (item.folder_kind === 'paper') {
            go(() => navigate(`/paper-reader?folder=${encodeURIComponent(item.id)}`))
            return
          }
          const folder = workspaceFolders.find((entry) => entry.id === item.id)
          if (!folder) {
            notifyError(t('Search'), t('The target folder no longer exists.'))
            return
          }
          // The course switch, folder expansion and highlight all wait behind saving the open
          // edit; a failed save keeps the current course and the editor content untouched.
          go(() => {
            // The folder lives in a course; the sidebar shows one course at a time.
            if ((folder.course_id ?? null) !== courseScope.currentCourseId) courseScope.onSelectCourse(folder.course_id ?? null)
            if (folder.is_collapsed) void toggleFolderCollapse(folder.id)
            setSidebarFilterReset((value) => value + 1)
            setHighlightFolderId(folder.id)
            // Show the place: the desktop notes panel comes out of its collapsed rail and the
            // mobile sidebar drawer opens on top of the note.
            if (isMobile) setMobilePanel(CORE_PANEL.notes)
            else if (!isPanelVisible(getLayout(), CORE_PANEL.notes, layoutMeta)) dispatchLayout({ type: 'activate', panel: CORE_PANEL.notes })
          })
          return
        }
        case 'knowledge':
          go(() => navigate(`/knowledge?q=${encodeURIComponent(item.title)}`))
          return
        case 'conversation': {
          // The conversation itself is the destination; the chat panel opens it by id. The
          // request fires inside the save-success callback, so a failed save neither switches
          // the panel away from the current conversation nor opens the target early.
          const openRequest = () =>
            setChatSessionRequest((current) => ({ sessionId: item.id, noteTaskId: item.note_id ?? null, nonce: (current?.nonce ?? 0) + 1 }))
          const noteId = item.note_id
          if (item.note_kind === 'paper' && noteId) go(() => { openRequest(); navigate(`/paper-reader?paper=${encodeURIComponent(noteId)}&conversation=${encodeURIComponent(item.id)}`) })
          else if (noteId) go(() => {
            openRequest()
            if (!isMobile) dispatchLayout({ type: 'activate', panel: CORE_PANEL.chat })
            navigate(`/html-notes?note=${encodeURIComponent(noteId)}&panel=chat&conversation=${encodeURIComponent(item.id)}`)
          })
          else go(() => { openRequest(); navigate('/html-notes?panel=chat') })
          return
        }
        case 'paper':
          go(() => navigate(`/paper-reader?paper=${encodeURIComponent(item.id)}`))
          return
        case 'course':
          go(() => navigate(`/courses/${encodeURIComponent(item.id)}`))
          return
      }
    },
    [leaveWorkspace, navigate, handleSelectSearchResult, workspaceFolders, toggleFolderCollapse, courseScope, notifyError, t, isMobile, setMobilePanel, getLayout, dispatchLayout],
  )
  useEffect(() => {
    const handed = handedResultRef.current
    if (!handed) return
    const { item, query } = handed
    if (item.type === 'note' && selectedNoteId && selectedNote?.taskId === item.task_id) {
      handedResultRef.current = null
      setSearchRequest({
        noteId: selectedNoteId,
        query,
        snippet: item.snippet,
        requestId: ++navigationRequestRef.current,
      })
    } else if (item.type === 'folder' && item.folder_kind !== 'paper') {
      const folder = workspaceFolders.find((entry) => entry.id === item.id)
      // Switching to the folder's course needs the course list as well.
      if (!folder || (folder.course_id && !courseScope.courses.some((course) => course.id === folder.course_id))) return
      handedResultRef.current = null
      handleOpenGroupItem(item, query)
    }
  }, [selectedNote, selectedNoteId, workspaceFolders, courseScope.courses, handleOpenGroupItem])

  const handleGlobalSearchResult = useCallback(
    (result: GlobalSearchResult) => {
      if (result.kind === 'note') {
        void handleMobileSelectNote(result.note.id)
      } else if (result.kind === 'navigate') {
        void leaveWorkspace(() => navigate(result.path))
      } else {
        handleOpenGroupItem(result.item, result.query)
      }
    },
    [handleMobileSelectNote, leaveWorkspace, navigate, handleOpenGroupItem],
  )

  const revealNoteSearch = useCallback(
    (query: string, start?: number) => {
      if (!selectedNoteId) return
      if (isMobile) closeMobilePanel()
      setSearchRequest({
        noteId: selectedNoteId,
        query,
        start,
        requestId: ++navigationRequestRef.current,
      })
    },
    [selectedNoteId, isMobile, closeMobilePanel],
  )

  const globalSearchDocument = useMemo<GlobalSearchDocument | undefined>(() => {
    if (!selectedNote) return undefined
    return {
      kind: 'note',
      root: () => {
        if (selectedNote.noteType === 'html') return iframeRef.current?.contentDocument?.body ?? null
        const panel = window.document.querySelector<HTMLElement>('[data-onboarding="note-panel"]')
        if (!panel) return null
        return (
          panel.querySelector<HTMLElement>('.tiptap') ??
          panel.querySelector<HTMLElement>('.markdown-renderer')
        )
      },
      reveal: revealNoteSearch,
    }
  }, [selectedNote, revealNoteSearch])

  // The switcher's empty state lists the notes opened last, whichever way they were opened.
  const openedTaskId = selectedNote?.taskId
  const openedFileName = selectedNote?.fileName
  useEffect(() => {
    if (openedTaskId && openedFileName) recordRecentNote({ taskId: openedTaskId, fileName: openedFileName })
  }, [openedTaskId, openedFileName])

  const [exportIds, setExportIds] = useState<string[] | null>(null)

  // Choosing a note from the list or a course keeps the list on screen on desktop: it is the
  // user choosing the list, so the saved layout names it. Quick switching and history keep the
  // saved layout so a note with a PDF returns to its PDF.
  const handleSidebarSelectNote = useCallback(
    (noteId: string, query?: string, snippet?: string) => {
      if (!isMobile) applyLayoutAction({ type: 'activate', panel: CORE_PANEL.notes })
      return handleMobileSelectNote(noteId, query, snippet)
    },
    [applyLayoutAction, handleMobileSelectNote, isMobile],
  )
  const handleSidebarSelectGeneratingNote = useCallback(
    (id: string) => {
      if (!isMobile) applyLayoutAction({ type: 'activate', panel: CORE_PANEL.notes })
      return handleMobileSelectGeneratingNote(id)
    },
    [applyLayoutAction, handleMobileSelectGeneratingNote, isMobile],
  )

  // Shared sidebar props
  const sidebarProps = {
    onDropFiles: handleDropFiles,
    noteProgress:
      selectedNote?.noteType === 'markdown' && !selectedGeneratingNoteId
        ? { taskId: selectedNote.taskId, source: readingProgress.store }
        : undefined,
    selectedNoteId,
    onSelectNote: handleSidebarSelectNote,
    onNewNote: (folderId: string | null = null) => {
      setNewNoteFolderId(folderId)
      setIsDialogOpen(true)
    },
    notes,
    onNotesChange: (updated: Note[]) => setNotes(updated as HtmlNoteView[]),
    onRenameNote: (noteId: string, newTitle: string) =>
      withSavedDraft([noteId], () => handleRenameNote(noteId, newTitle)),
    onTogglePinNote: handleTogglePinNote,
    onDuplicateNote: async (noteId: string) => {
      try {
        await withSavedDraft([noteId], () => handleDuplicateNote(noteId))
      } catch (error) {
        notifyError(t('Task failed'), error instanceof Error ? error.message : String(error))
      }
    },
    onBatchNotes: async (ids: string[], action: NoteBatchAction, target?: string | null) => {
      let actionStarted = false
      try {
        return await withSavedDraft(ids, async () => {
          actionStarted = true
          try {
            return await noteManagement.handleBatchNotes(ids, action, target)
          } catch (error) {
            const remainingIds = error instanceof NoteBatchError ? error.remainingIds : undefined
            const { status, missingTarget } = readBatchError(error)
            if (missingTarget) {
              await Promise.allSettled([folderManager.fetchFolders(), courseScope.refresh?.() ?? Promise.resolve()])
              throw new BatchUserMessageError(
                missingTarget === 'Course not found'
                  ? t('The target course no longer exists.')
                  : t('The target folder no longer exists.'),
                { remainingIds, cause: error },
              )
            }
            if (error instanceof NoteBatchError) {
              const message =
                status === 429
                  ? t('Too many requests. Wait a moment, then retry the remaining selection.')
                  : status === null || status === 408 || status === 504
                    ? t('The connection failed or timed out. Retry the remaining selection.')
                    : t('Some notes failed. Retry the remaining selection.')
              throw new BatchUserMessageError(message, { remainingIds, cause: error })
            }
            throw error
          }
        })
      } catch (error) {
        if (!actionStarted) {
          throw new BatchUserMessageError(error instanceof Error ? error.message : String(error))
        }
        throw error
      }
    },
    onExportNotes: setExportIds,
    onDeleteNote: handleDeleteNoteRequest,
    generatingNotes,
    selectedGeneratingNoteId,
    onSelectGeneratingNote: handleSidebarSelectGeneratingNote,
    onDeleteGeneratingNote: handleDeleteGeneratingNote,
    onRefresh: () => {
      void fetchNotes()
      void recoverActiveTasks(setSelectedNoteId, fetchNotes, handleNoteEnriched)
    },
    loadingNotes,
    notesError,
    courseScope: sidebarCourseScope,
    onTrashRestored: async (kind: import('../../services/api').TrashKind) => {
      if (kind === 'study_branch') {
        setTrashRestored((value) => value + 1)
        return
      }
      if (kind === 'knowledge_relation') {
        setRelationsRestored((value) => value + 1)
        return
      }
      if (kind === 'paper') {
        // The paper reader caches its document list in sessionStorage; refreshing it here drops the stale copy.
        try {
          await apiService.listPaperReaderDocuments({ force: true })
        } catch {
          // The paper page reads the list in the background on its next mount.
        }
        return
      }
      await Promise.all([fetchNotes(), folderManager.fetchFolders(), courseScope.refresh?.()])
    },
    // Folder props
    folders: folderManager.folders,
    onCreateFolder: folderManager.createFolder,
    onRenameFolder: folderManager.renameFolder,
    onDeleteFolder: folderManager.deleteFolder,
    onToggleFolderCollapse: folderManager.toggleFolderCollapse,
    onReorderFolders: folderManager.reorderFolders,
    onMoveNoteToFolder: handleMoveNoteToFolder,
    readNoteOrder: () => apiService.listHtmlNotes(),
    onSaveMovePin: async (taskId: string, pinned: boolean) => {
      await apiService.pinNote(taskId, pinned)
      await updateNoteInCache(taskId, { pinned })
    },
    onReorderNotes: async (taskIds: string[]) => {
      await folderManager.reorderNotes(taskIds)
      // Sync cache so sort order survives page refresh (index = new sort_order, mirrors backend)
      await Promise.all(taskIds.map((taskId, idx) => updateNoteInCache(taskId, { sort_order: idx })))
    },
  } as const

  const handleMapJump = useCallback(
    (jump: MapJump) => {
      if (isMobile) setMobilePanel(null)
      // Following the map into another note chooses the map there, also where it only filled in for a hidden panel.
      else if (jump.note !== selectedNote?.taskId) dispatchLayout({ type: 'activate', panel: CORE_PANEL.map })
      jumpTo({ ...jump, panel: isMobile ? undefined : CORE_PANEL.map, node: isMobile ? undefined : jump.node })
    },
    [isMobile, jumpTo, dispatchLayout, selectedNote?.taskId],
  )

  const handleChatNoteSaved = useCallback(() => {
    void fetchNotes()
  }, [fetchNotes])

  const handleOpenChatNote = useCallback(
    async (note: SavedChatNote) => {
      const request = ++navigationRequestRef.current
      setSearchRequest(null)
      if (!(await saveBeforeNavigation(request))) return
      const noteId = note.taskId
      const refreshed = await refreshNotes()
      if (request !== navigationRequestRef.current) return
      if (!refreshed?.some((candidate) => candidate.id === noteId)) return
      handleSelectNote(noteId)
      setSelectedGeneratingNoteId(null)
      if (isMobile) closeMobilePanel()
    },
    [refreshNotes, handleSelectNote, saveBeforeNavigation, isMobile, closeMobilePanel, setSelectedGeneratingNoteId],
  )

  const owner: WorkbenchPanelOwner = {
    t,
    isMobile,
    inDrawer: isMobile,
    layout,
    applyLayoutAction,
    getLayout,
    closeMobilePanel,
    openPanel: showPanel,
    isPanelVisible: (panelId) => isPanelVisible(getLayout(), panelId, layoutMeta),
    mobilePanel,
    urlPanel: urlState.panel,
    urlNode: urlState.node,
    setUrlNode: setNode,
    trashRestored,
    readRetries,
    requestNoteSearch: (query, start) => {
      if (!selectedNoteId) return
      if (isMobile) closeMobilePanel()
      setSearchRequest({
        noteId: selectedNoteId,
        query,
        start,
        passage: true,
        requestId: ++navigationRequestRef.current,
      })
    },
    note: {
      selectedNoteId,
      selectedNote,
      taskId: selectedNote?.taskId ?? null,
      title: currentTitle,
      contentVersion: noteContentData?.version,
      content: noteContentData,
      resourceScope: chatResourceScope,
    },
    notes: {
      props: sidebarProps as WorkbenchPanelOwner['notes']['props'],
      highlightFolderId,
      clearFilterToken: sidebarFilterReset,
      onToggle: () => applyLayoutAction({ type: 'collapse', slot: slotOf(getLayout(), CORE_PANEL.notes, layoutMeta) }),
    },
    pdf: {
      url: pdfUrl,
      manifestFailed: pdfManifestFailed,
      jumpRequest: pdfJumpRequest,
      onPageChange: handlePdfPageChange,
      onMissingRetry: handlePdfMissingRetry,
      mineruPages: mineruLayoutPages,
      onBlockHover: handleMineruBlockHover,
      onBlockClick: handleMineruBlockClick,
    },
    video: {
      video: effectiveVideo,
      url: videoUrl,
      jumpRequest: videoJumpRequest,
      onJumpConsumed: handleVideoJumpConsumed,
      onTimeChange: handleVideoTimeChange,
    },
    map: {
      noteTaskId: selectedNote?.taskId ?? null,
      activeNodeId: urlState.panel === CORE_PANEL.map ? urlState.node : undefined,
      onJump: handleMapJump,
      onSelectNode: setNode,
      revision: `${noteContentData?.version}:${relationsRestored}`,
    },
    chat: {
      selection: chatSelection,
      noteId: selectedNote?.taskId ?? null,
      documentMarkdown: showingSelectedNote && selectedNote.noteType === 'markdown' ? noteContentData.content : undefined,
      openSession: openChatSession,
      resourceScope: chatResourceScope,
      noteWriteback: noteWriteback as WorkbenchPanelOwner['chat']['noteWriteback'],
      quotedContext,
      quotedContextVersion,
      autoConfirmQuotedContext,
      onClearQuotedContext: handleClearQuotedContext,
      onConfirmQuotedContext: handleConfirmQuotedContext,
      onNoteSaved: handleChatNoteSaved,
      onOpenNote: handleOpenChatNote,
      opening:
        selectedNote || selectedGeneratingNoteId !== null || noteChoiceSettled
          ? null
          : { failed: notesError != null && !notesLoaded && !loadingNotes, retry: () => void fetchNotes() },
    },
  }

  /** Registered panels bound to this page; the layout decides where each one sits. */
  const panelDefinitions: PanelDefinition[] = panels.map((panel) => ({
    id: panel.id,
    label: t(panel.labelKey),
    icon: panel.icon,
    render: () => (renderSlot ? renderSlot('workbench.panel', owner, { only: panel.id }) : null),
    disabled: panel.disabled?.(owner),
    disabledReason: panel.disabledReason?.(owner),
    keepAlive: panel.keepAlive,
    ownHeader: panel.ownHeader,
    placement: panel.defaultSlot,
  }))

  const downloadInMenu = isMobile || (titleRowWidth > 0 && titleRowWidth < 500)
  const canOpenFormat =
    isNoteEditEnabled && selectedNote?.noteType === 'markdown' && !selectedGeneratingNote
  const openFormat = () => {
    editorControlsHost?.querySelector<HTMLButtonElement>('[data-note-format-trigger]')?.click()
  }

  const centerContent = (topRail?: ReactNode) => (
    <div className="relative flex-1 flex flex-col min-h-0 min-w-0 pb-[env(safe-area-inset-bottom,0px)]">
      <div className="flex gap-4 flex-1 min-h-0 border-b border-border lg:border-b-0">
        <div data-onboarding="note-panel" className="flex flex-1 flex-col min-h-0 min-w-0 [container-type:size]">
          {/* Note Panel Header */}
          <div
            ref={titleRowRef}
            data-panel-header
            data-testid="note-title-row"
            {...editorLock}
            className={cn(
              panelBand,
              'relative min-w-0 gap-0.5 px-1 sm:px-1.5 [@media(pointer:coarse)]:[&_button]:min-h-10 [@media(pointer:coarse)]:[&_button]:min-w-10',
              isMobile && '[&_button]:min-h-10 [&_button]:min-w-10',
            )}
          >
            {topRail}
            {isMobile && (
              <Tooltip>
                <button
                  data-onboarding="mobile-sidebar"
                  onClick={() => selectMobilePanel(CORE_PANEL.notes)}
                  className={controlBandButton}
                  aria-label={t('Open Notes')}
                >
                  <Menu className="size-5" aria-hidden="true" />
                </button>
              </Tooltip>
            )}
            <h1 ref={searchTitleRef} className="sr-only">
              {currentTitle}
            </h1>
            <div
              ref={setNoteToolbarHost}
              data-testid="note-toolbar-row"
              className="flex min-w-0 flex-1 items-center"
            />
            <div className="flex shrink-0 items-center gap-0.5">
              <GlobalSearchButton
                open={globalSearch.open}
                onClick={() => globalSearch.openSearch()}
              />
              <div
                ref={setEditorControlsHost}
                data-note-format-in-menu={isMobile ? '' : undefined}
                className={cn(
                  'flex items-center gap-0.5 empty:hidden',
                  isMobile && '[&_[data-note-format-trigger]]:hidden',
                )}
              />
              <NoteToolbar
                renderSlot={renderSlot}
                compact={downloadInMenu}
                selectedNote={selectedNote}
                selectedGeneratingNote={selectedGeneratingNote}
                isDownloading={isDownloading}
                onDownloadNote={handleDownloadNote}
                notes={notes}
                onDownloadBatch={handleDownloadBatch}
                onRegenerateNote={handleRegenerateNote}
                onEnrichNote={() => setIsEnrichDialogOpen(true)}
                onShareNote={() => setIsShareDialogOpen(true)}
                onOpenHistory={historyReady ? () => void openHistoryDialog() : undefined}
                onOpenFormat={isMobile && canOpenFormat ? openFormat : undefined}
                canReconnectSharedMedia={!!selectedNote?.sharedSourceTaskId}
                onReconnectSharedMedia={() => setIsReconnectDialogOpen(true)}
              />
              {isMobile && (
                <Tooltip>
                  <button
                    data-onboarding="mobile-chat"
                    onClick={() => selectMobilePanel(CORE_PANEL.chat)}
                    className={controlBandButton}
                    aria-label={t('Open Chat')}
                  >
                    <MessageCircle className="size-5" aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          <SourceChangeBanner taskId={selectedNote?.taskId ?? null} />
          {showingSelectedNote && noteContentData.outline_fallback && (
            <div className="shrink-0 px-2 pt-2 lg:px-3">
              <OutlineFallbackNotice
                fallback={noteContentData.outline_fallback}
                onRegenerate={() =>
                  void leaveWorkspace(() =>
                    navigate(`/notes/${encodeURIComponent(selectedNote.taskId)}/regenerate?steps=outline`),
                  )
                }
              />
            </div>
          )}

          {sourcesFailure && !selectedGeneratingNoteId && (
            <ReadingSourceNotice
              failure={{ cause: sourcesFailure.cause, retry: retryFailedReads }}
              source={pdfManifestFailed ? 'pdf' : materialsFailure ? 'materials' : 'descriptions'}
            />
          )}
          {showingSelectedNote && noteContentData.screenshot_failure && (
            <div className="shrink-0 px-2 pt-2 lg:px-3">
              <ScreenshotFailureNotice
                failure={noteContentData.screenshot_failure}
                onOpenMaterials={() => void leaveWorkspace(() => navigate('/resource-management'))}
                onRegenerate={() =>
                  void leaveWorkspace(() =>
                    navigate(`/notes/${encodeURIComponent(selectedNote.taskId)}/regenerate?changed=media`),
                  )
                }
              />
            </div>
          )}

          {showingSelectedNote && (
            <AcceptanceNotice
              note={noteContentData}
              restoring={restoring}
              setRestoring={(busy) =>
                setRestoringNotes((ids) =>
                  busy ? [...ids, noteContentData.task_id] : ids.filter((id) => id !== noteContentData.task_id),
                )
              }
              prepareRestore={
                historyReady
                  ? () => prepareHistory(noteContentData.task_id, t('Could not save the open note. Save it, then try again.'))
                  : undefined
              }
              onRestored={handleVersionRestored}
            />
          )}

          {showingSelectedNote && noteContentData.transcript_coarse_seconds != null && (
            <TranscriptPrecisionNotice
              key={`${noteContentData.task_id}:${noteContentData.transcript_coarse_seconds}`}
              taskId={noteContentData.task_id}
              seconds={noteContentData.transcript_coarse_seconds}
            />
          )}

          {/* Note Content */}
          <div {...editorLock} className="flex-1 relative overflow-auto bg-background">
            <NoteContentPanel
              editorControlsHost={editorControlsHost}
              toolbarHost={noteToolbarHost}
              restoreRequest={restoreRequest}
              onReadingPositionChange={reportReadingPosition}
              readingProgress={readingProgress}
              renderSlot={renderSlot}
              openPanel={showPanel}
              isPanelVisible={(panelId) => isPanelVisible(getLayout(), panelId, layoutMeta)}
              setUrlNode={setNode}
              mobilePanel={mobilePanel}
              searchRequest={searchRequest}
              onSearchAll={globalSearch.openSearch}
              searchTitleRef={searchTitleRef}
              selectedNote={selectedNote}
              initialNotesError={
                !notesLoaded && notesError != null
                  ? { cause: notesError, retry: fetchNotes, loading: loadingNotes }
                  : null
              }
              selectedGeneratingNote={selectedGeneratingNote}
              selectedGeneratingNoteId={selectedGeneratingNoteId}
              noteContentData={noteContentData}
              editorReloadKey={editorReloadKey}
              loadingNoteContent={loadingNoteContent}
              noteContentError={noteContentError}
              isNoteEditEnabled={isNoteEditEnabled}
              imageDescriptions={imageDescriptions}
              retrySelection={retrySelection}
              iframeRef={iframeRef}
              tiptapEditorRef={tiptapEditorRef}
              onRetryModelSelect={handleRetryModelSelect}
              onRetryStage={(generatingId, stageName) => {
                markTaskRetried(generatingId)
                return handleRetryStage(generatingId, stageName, setSelectedNoteId, fetchNotes, handleNoteEnriched)
              }}
              onFailedImagesRetry={markTaskRetried}
              onFailedImagesUpdate={(generatingId, failedImages) =>
                handleFailedImagesUpdate(generatingId, failedImages, setSelectedNoteId, fetchNotes)
              }
              onSkipFailedAndGenerate={(generatingId, noteModel, provider) => {
                markTaskRetried(generatingId)
                return handleSkipFailedAndGenerate(generatingId, noteModel, provider, setSelectedNoteId, fetchNotes)
              }}
              onRetryFile={handleRetryFile}
              onSkipFile={handleSkipFile}
              onSkipFailedFiles={handleSkipFailedFiles}
              onSubmitOutlineReview={(generatingId, outline) =>
                handleSubmitOutlineReview(generatingId, outline, setSelectedNoteId, fetchNotes)
              }
              onRetryOutlineReview={handleRetryOutlineReview}
              onOutlineReviewDraftChange={handleOutlineReviewDraftChange}
              onEditorTextSelect={handleEditorTextSelect}
              onNoteContentDataChange={(updater) => {
                // A restore can follow the save before React renders the new version.
                const previous = noteContentDataRef.current
                noteContentDataRef.current = updater(previous)
                setNoteContentData(updater)
                // The list names a default-named note by its heading.
                const heading = (data: typeof previous) => data?.content.match(/^#[ \t].*$/m)?.[0]
                if (selectedNote?.title === 'note' && heading(previous) !== heading(noteContentDataRef.current)) {
                  void fetchNotes()
                }
              }}
              onClearMarkdownCache={(taskId) => clearMarkdownCache(taskId).catch(ignoreCacheClearError)}
              onAddToChat={handleAddToChat}
              selectedNoteId={selectedNoteId}
              courseEmpty={courseEmpty}
              onNewNote={() => sidebarProps.onNewNote()}
              onRetryLoadNoteContent={retryFailedReads}
              pdfEntries={pdfEntries}
              hasVideo={videos.length > 0}
              mineruBlocks={mineruBlocks}
              onMineruBlockHover={handleMineruBlockHover}
              onMineruBlockClick={handleMineruBlockClick}
            />
          </div>
        </div>
      </div>
    </div>
  )

  const cardToDelete = generatingNotes.find((card) => card.id === noteToDelete?.id)
  const removingEnrichmentCard = !!cardToDelete?.enrichment
  const deletingUnfinishedFolder =
    cardToDelete &&
    !cardToDelete.enrichment &&
    !cardToDelete.regenerate &&
    !notes.some((note) => note.taskId === cardToDelete.taskFolder)

  const workspace = (
    <div
      className="relative flex h-full min-h-0 w-full max-w-full overflow-hidden bg-background text-foreground"
      onDragOver={refuseStrayFileDrop}
      onDrop={refuseStrayFileDrop}
    >
      <Workbench
        compact={isMobile}
        layout={layout}
        onAction={applyLayoutAction}
        panels={panelDefinitions}
        panelMeta={layoutMeta}
      >
        {centerContent}
      </Workbench>
      {isMobile && (
        <MobilePanelDrawer
          panels={panelDefinitions}
          activePanel={mobilePanel}
          onSelect={selectMobilePanel}
          onClose={closeMobilePanel}
        />
      )}

      <GlobalSearch
        open={globalSearch.open}
        initialQuery={globalSearch.initialQuery}
        notes={notes}
        courses={courseScope.courses}
        folders={folderManager.folders}
        selectedNote={selectedNote}
        revision={noteContentData}
        thisDocument={globalSearchDocument}
        onOpen={globalSearch.openSearch}
        onClose={globalSearch.closeSearch}
        onOpenResult={handleGlobalSearchResult}
      />
      <ShareNoteDialog
        key={isShareDialogOpen ? selectedNote?.taskId : null}
        selectedNote={selectedNote}
        isOpen={isShareDialogOpen}
        onClose={() => setIsShareDialogOpen(false)}
      />
      <NoteHistoryDialog
        key={isHistoryDialogOpen && historyReady ? selectedNote?.taskId : 'history-closed'}
        selectedNote={selectedNote}
        isOpen={isHistoryDialogOpen && historyReady}
        currentContent={noteContentData?.content ?? ''}
        currentVersion={noteContentData?.version ?? 0}
        onClose={() => setIsHistoryDialogOpen(false)}
        onRestored={handleVersionRestored}
      />
      <ReconnectSharedMediaDialog
        selectedNote={selectedNote}
        isOpen={isReconnectDialogOpen}
        onClose={() => setIsReconnectDialogOpen(false)}
        onCompleted={(pdfHash) => {
          void fetchNotes()
          retryLoadNoteContent()
          setActivePdfHash(pdfHash)
          if (!isMobile) dispatchLayout({ type: 'activate', panel: CORE_PANEL.pdf })
          setPdfManifestRefreshKey((prev) => prev + 1)
        }}
      />

      <NewNoteDialog
        isOpen={isDialogOpen}
        initialFiles={droppedFiles}
        topic={newNoteTopic ?? undefined}
        onClose={() => {
          setIsDialogOpen(false)
          setNewNoteFolderId(null)
          setDroppedFiles([])
          setNewNoteTopic(null)
        }}
        onSubmit={async (options) => {
          await withSavedDraft('open', async () => {
            setDroppedFiles([])
            setNewNoteTopic(null)
            void handleCreateNote(
              { ...options, folderId: newNoteFolderId, courseId: courseScope.currentCourseId },
              setIsDialogOpen, setSelectedNoteId, fetchNotes,
            )
          })
        }}
      />

      {exportIds && (
        <DownloadNoteDialog
          title={t('Batch export')}
          notes={notes.filter((note) => exportIds.includes(note.id))}
          onClose={() => setExportIds(null)}
          onDownloadBatch={async (batch, copyright, signal) => {
            // Cancelling the export stops the wait while the editor finishes saving.
            try {
              const saveFailure = await transfer(signal, async () => {
                try {
                  await withSavedDraft(batch.map((note) => note.id), async () => undefined)
                  return null
                } catch (error) {
                  return error instanceof Error ? error.message : String(error)
                }
              })
              if (signal.aborted) return false
              if (saveFailure) {
                notifyError(t('Task failed'), saveFailure)
                return false
              }
            } catch (error) {
              if (!signal.aborted) notifyError(t('Download failed'), explainError(error, t))
              return false
            }
            return handleDownloadBatch(batch, copyright, signal, true)
          }}
        />
      )}
      <DeleteConfirmDialog
        isOpen={deleteDialogOpen}
        recovery={deletingUnfinishedFolder || removingEnrichmentCard ? 'permanent' : 'trash'}
        noteTitle={noteToDelete?.title || ''}
        dialogTitle={
          deletingUnfinishedFolder
            ? 'Delete Unfinished Task'
            : removingEnrichmentCard
              ? 'Remove this enrichment'
              : undefined
        }
        description={
          deletingUnfinishedFolder
            ? 'This note is not finished, so its files and progress are permanently deleted.'
            : removingEnrichmentCard
              ? 'The note stays. This enrichment result will not be written to it.'
              : undefined
        }
        isDeleting={isDeleting}
        onConfirm={() =>
          handleDeleteGeneratingNoteConfirm(
            generatingNotes,
            selectedGeneratingNoteId,
            setGeneratingNotes,
            setSelectedGeneratingNoteId,
            generationTasks,
            courseScope.currentCourseId,
          )
        }
        onCancel={handleDeleteNoteCancel}
      />

      {isEnrichDialogOpen && selectedNote?.taskId && (
        <NoteEnrichment
          key={selectedNote.taskId}
          taskId={selectedNote.taskId}
          onClose={() => setIsEnrichDialogOpen(false)}
          onConfirm={handleEnrichSelectedNote}
        />
      )}
    </div>
  )
  return workspace
}
