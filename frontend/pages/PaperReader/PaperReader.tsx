import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { Loader2, Menu } from 'lucide-react'
import { controlBandButton, controlButton, panelBand } from '@/components/ui/controls'
import { ReadingBar } from '@/components/ui/ReadingBar'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { useTaskNotifications } from '../../components/NotificationSystem'
import type { ChatOpening, SavedChatNote } from '../../components/ChatInterface'
import { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { TrashDialog } from '../../components/TrashDialog'
import { DocumentFind } from '../../components/DocumentFind/DocumentFind'
import { findMatches, isPaperUiRange, type DocumentSearchRequest } from '../../components/DocumentFind/documentSearch'
import {
  GlobalSearch,
  useGlobalSearch,
  type GlobalSearchDocument,
  type GlobalSearchResult,
  type HandedSearchResult,
} from '../../components/GlobalSearch'
import { MarkdownRenderer } from '../../components/MarkdownRenderer'
import { DefaultModelNotice } from '../../components/DefaultModelNotice'
import { MobilePanelDrawer } from '../../components/Workbench/MobilePanelDrawer'
import type { PanelDefinition } from '../../components/Workbench/panelTypes'
import { useWorkbenchLayout } from '../../components/Workbench/useWorkbenchLayout'
import { Workbench } from '../../components/Workbench/Workbench'
import {
  isPanelVisible,
  PAPER_LAYOUT_STORAGE_KEY,
  slotOf,
  visiblePanels,
  type PanelId,
} from '../../components/Workbench/workbenchLayout'
import type { RouteRenderContext } from '../../platform/routeCatalog'
import type { PaperPanelOwner } from '../../platform/slots'
import { panelLayoutMeta, useEmptyPanelCatalog } from '../../platform/workbenchPanels'
import { sourceFailure, useReadingSource } from '../../hooks/useReadingSource'
import { ReadingSourceNotice } from '../../components/ReadingSourceNotice'
import type { PdfEntry } from '../../components/SidebarPdfViewer/PdfSwitcher'
import type { QuotedContext } from '../../components/QuotedContextPopup'
import { useModelCatalog } from '../../contexts/ModelCatalogContext'
import { modelBlock } from '../../lib/modelCatalog'
import { settingsSectionUrl } from '../Settings/settingsRouting'
import { useRegisterWorkspaceExit } from '../../contexts/WorkspaceExitContext'
import { useMissingDefaults, usePurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { useIsMobile } from '../../hooks/useIsMobile'
import { useTrashUndo } from '../../hooks/useTrashUndo'
import { paperChatKey } from '../../services/legacyNoteId'
import { API_BASE_URL, apiService, authFetch, hasPaperReaderDocumentListCache } from '../../services/api'
import type {
  Course,
  MineruLayoutBlock,
  NoteFolder,
  PaperMove,
  PaperMoveResult,
  PaperReaderDocumentItem,
  PaperReaderParseStatus,
  PaperReaderTranslationBlockRequest,
  PaperReaderUploadResponse,
  PaperUploadTarget,
  TrashKind,
} from '../../services/api/types'
import {
  emitMineruBlockHover,
  emitMineruBlockSelect,
  flashMineruBlockClick,
  mineruBlockSelector,
  type MineruBlockEventSource,
} from '../../lib/mineruBlockEvents'
import {
  extractPaperReaderTableCellTranslationBlocks,
  type PaperReaderTranslationSkipLog,
} from '../../lib/paperReaderTableTranslations'
import { orderPaperDocuments, sortPapersInManualOrder } from '../../lib/paperReaderLibrary'
import { paperReaderTranslationRunner, type PaperReaderTranslationError } from '../../lib/paperReaderTranslationRunner'
import {
  acquirePaperReaderTranslationRunLock,
  createPaperReaderTranslationRun,
  endPaperReaderTranslationRun,
  isPaperReaderTranslationRunShared,
  listPaperReaderTranslationRunDocumentIds,
  readPaperReaderTranslationRun,
  subscribePaperReaderBlockQueues,
  subscribePaperReaderTranslationRun,
  waitForPaperReaderTranslationRunLock,
  writePaperReaderTranslationRun,
  type PaperReaderTranslationRun,
  type PaperReaderTranslationRunLock,
} from '../../lib/paperReaderTranslationRun'
import {
  getHeldPaperReaderTranslationRun,
  hasPaperReaderTranslationRun,
  holdPaperReaderTranslationRun,
  isHeldPaperReaderTranslationRun,
  isPaperReaderBlockQueueActiveElsewhere,
  stopAllPaperReaderTranslation,
  stopPaperReaderTranslationRun,
  subscribePaperReaderTranslationRunHost,
  updateHeldPaperReaderTranslationRunSource,
  type HeldPaperReaderTranslationRun,
} from '../../lib/paperReaderTranslationRunHost'
import {
  loadPaperReaderTranslationsVisible,
  savePaperReaderTranslationsVisible,
} from '../../lib/paperReaderTranslationVisibility'
import {
  DEFAULT_PAPER_READER_FONT_SIZE,
  loadPaperReaderFontSize,
  savePaperReaderFontSize,
  stepPaperReaderFontSize,
} from '../../lib/paperReaderFontSize'
import {
  PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT,
  loadPaperReaderTranslationSettingsFromApi,
  loadPaperReaderTranslationSettings,
  type PaperReaderTranslationSettings,
} from '../../lib/paperReaderTranslationSettings'
import { PaperReaderUploadDialog } from './PaperReaderUploadDialog'
import type { PaperPlacement } from './PaperReaderLibrary'
import { usePaperFolders } from './usePaperFolders'
import { PaperParseFailure, PaperParseProgress } from './PaperReaderParseStatus'
import { PaperReaderLensStatus } from './PaperReaderLensStatus'
import { PaperReaderDownloadDialog, type PaperReaderDownloadDialogOptions } from './PaperReaderDownloadDialog'
import { PaperToolbar } from './PaperToolbar'
import { usePaperReadingProgress } from './usePaperReadingProgress'
import { PaperReaderSelectionNotePopover } from './PaperReaderSelectionNotePopover'
import { PanelToolbar } from '../../components/PanelToolbar'
import { ReadingSelectionToolbar } from '../../components/ReadingSelectionToolbar'
import { ReadingContextualGroup } from '../../components/ReadingContextualGroup'
import { topToolIdsFor } from '../../lib/actions/registry'
import { ImagePreviewDialog, type ImagePreviewSource } from '../../components/ImagePreviewDialog'
import { findPreviewImageInRoot } from '../../lib/imagePreviewTrigger'
import type { HighlightToolChoice } from '../../components/HighlightPalette'
import { useHighlightUndo } from '../../hooks/useHighlightUndo'
import { useReadingSelection } from '../../hooks/useReadingSelection'
import { useReadingShortcuts } from '../../hooks/useReadingShortcuts'
import { useToolMode } from '../../hooks/useToolMode'
import { useToolbarPreferences } from '../../hooks/useToolbarPreferences'
import type { ReadingActionCommands, ReadingActionId } from '../../lib/actions/types'
import { captureError } from '../../lib/errors'
import { localizeTranslationFailure as localizeTranslationFailureText } from '../../lib/translationFailure'
import { tableHtmlToCsv } from '../../lib/paperReaderTableCsv'
import {
  copyImageSource,
  copyText,
  downloadImageSource,
  downloadTextFile,
  imageActionErrorMessage,
  runImageSourceAction,
} from '../../lib/imageActions'
import { createPaperAnchorIndex } from './paperReaderAnchorDom'
import {
  cloneQuotableContents,
  createSelectionAnnotationFromRange,
  cutHighlights,
  findPassageIndex,
  getSelectionContent,
  paintedRanges,
  selectionIsFullyCovered,
  visibleSelectionRanges,
  type PaperSelectionSurface,
} from './paperReaderHighlights'
import {
  paperBlockElements,
  renderedBlockRange,
  resolvePaperBlockTarget,
  resolvePaperTargetFromEvent,
  selectedPaperBlockIds,
  type PaperBlockTarget,
} from './paperReaderTargets'
import {
  createPaperReaderExportArchive,
  createPaperReaderExportFiles,
  downloadPaperReaderExportFile,
} from '../../lib/paperReaderExport'
import { collectPaperReaderExportFigures } from '../../lib/paperReaderExportFigures'
import { createPdfFigureCropper, type PdfFigurePageSize } from '../../lib/pdfFigureCropper'
import {
  buildPaperReaderArtifacts,
  buildPaperReaderOutline,
  createPaperReaderBoardItem,
  emptyPaperReaderLensWorkspace,
  hasLegacyPaperReaderLensWorkspace,
  normalizePaperReaderLensWorkspace,
  paperReaderLensLimitKind,
  type PaperReaderHandoffCard,
  type PaperReaderLensLimitKind,
  type PaperReaderLensWorkspace,
  type PaperReaderSelectionAnchor,
  type PaperReaderSelectionAnnotation,
} from '../../lib/paperReaderLensWorkspace'
import {
  migrateLegacyPaperReaderLensWorkspace,
  PaperReaderLensLimitError,
  type PaperReaderLensSession,
  type PaperReaderLensSnapshot,
} from '../../lib/paperReaderLensSync'
import { paperReaderLensStore } from '../../lib/paperReaderLensStore'
import { noteViewFromItem } from '../HtmlNotes/noteView'
import type { HtmlNoteView } from '../HtmlNotes/types'
import { downloadPaperAnnotationsMarkdown } from '../../lib/paperReaderAnnotationsExport'
import { isPaperAnchorLost } from '../../lib/paperReaderAnchor'
import { HIGHLIGHT_COLORS, type HighlightColor } from '../../lib/highlightColors'
import { contentLabel } from '@/lib/contentLabel'

const LIMIT_MESSAGES: Record<PaperReaderLensLimitKind, string> = {
  annotation: 'This selection is too long to save. Select a shorter passage.',
  workspace: "This paper's notes and highlights are over the size limit. Shorten or delete some notes first.",
}

interface PaperDocumentView {
  id: string
  title: string
  taskId: string
  fileName: string
  /** Upload time of this paper's metadata (ISO 8601); `""` when the metadata has none. */
  createdAt: string
  mtime: number
  courseId: string | null
  folderId: string | null
  placementVersion: number
  parseStatus: PaperReaderParseStatus
  parseError: string | null
  parseTaskId: string | null
  sortOrder: number
}

const PARSE_POLL_INITIAL_INTERVAL_MS = 1500
const PARSE_POLL_MAX_INTERVAL_MS = 10000

type MarkdownLayoutMode = 'contained' | 'full'

interface PaperReaderTranslationUnit extends PaperReaderTranslationBlockRequest {
  sourceBlockId: string
}

interface SelectionPopupPosition {
  top: number
  left: number
}

interface PaperReaderSelectionNoteDraft {
  anchor: PaperReaderSelectionAnchor
  /** The record whose note the popover opened with. */
  recordId?: string
  blockIds: string[]
  selectedHtml: string
  selectedText: string
  noteText: string
  top: number
  left: number
}

interface PaperReaderSelectionActionDraft {
  surface: PaperSelectionSurface
  /** Null when the selection holds no text of the parse result; it can still be copied or quoted. */
  anchor: PaperReaderSelectionAnchor | null
  blockId: string | null
  blockIds: string[]
  context: QuotedContext
  notePosition: SelectionPopupPosition
  position: SelectionPopupPosition
  range: Range
  selectedHtml: string
}

const TRANSLATION_PREFETCH_BLOCKS = 2
// Pointer travel that turns a press into a drag selection.
const DRAG_THRESHOLD_PX = 4
const QUOTED_CONTEXT_POPUP_WIDTH = 320
const SELECTION_TOOLBAR_ESTIMATED_HEIGHT = 44
const QUOTED_CONTEXT_POPUP_GAP = 8
const QUOTED_CONTEXT_POPUP_EDGE_PADDING = 12
const NOTE_POPOVER_WIDTH = 320
const NOTE_POPOVER_EDGE_PADDING = 12

/** The run record this page observes, shared through storage or held in memory. */
function currentTranslationRun(documentId: string): PaperReaderTranslationRun | null {
  return readPaperReaderTranslationRun(documentId) ?? getHeldPaperReaderTranslationRun(documentId)
}

const MISSING_PARSE_TASK_ERROR = 'Paper parsing task is unavailable.'

function parseErrorStatusCode(error: unknown): number | null {
  const statusCode = (error as { statusCode?: unknown } | null)?.statusCode
  return typeof statusCode === 'number' ? statusCode : null
}

function isPermanentParsePollError(error: unknown): boolean {
  const statusCode = parseErrorStatusCode(error)
  return (
    statusCode !== null &&
    statusCode >= 400 &&
    statusCode < 500 &&
    statusCode !== 408 &&
    statusCode !== 429
  )
}

function toPaperDocument(item: PaperReaderDocumentItem | PaperReaderUploadResponse): PaperDocumentView {
  const title = item.display_name || item.file_name.replace(/\.(md|html)$/i, '')
  const documentId = 'document_id' in item && item.document_id ? item.document_id : item.task_id
  const parseTaskId = item.parse_task_id ?? null
  const rawParseStatus: PaperReaderParseStatus = item.parse_status ?? 'completed'
  const missingParseTask = rawParseStatus === 'parsing' && !parseTaskId
  const parseStatus: PaperReaderParseStatus = missingParseTask ? 'failed' : rawParseStatus
  return {
    id: `${documentId}-${item.file_name}`,
    title,
    taskId: documentId,
    fileName: item.file_name,
    createdAt: item.created_at,
    mtime: item.mtime,
    courseId: item.course_id ?? null,
    folderId: item.folder_id ?? null,
    placementVersion: item.placement_version ?? 0,
    parseStatus,
    parseError: missingParseTask ? MISSING_PARSE_TASK_ERROR : (item.parse_error ?? null),
    parseTaskId,
    sortOrder: item.sort_order ?? 0,
  }
}

function getTranslationSkipReason(block: MineruLayoutBlock, settings: PaperReaderTranslationSettings): string | null {
  if (block.isTranslatableText !== false) return null
  if (block.translationSkipKind === 'soft' && settings.translateMineruNonTranslatableText) return null
  return 'layout_marked_non_translatable'
}

function logSkippedTranslation(skip: PaperReaderTranslationSkipLog): void {
  console.info('[PaperReader] Skipping translation unit', `${skip.id} (${skip.reason})`, skip)
}

/**
 * The page's translations after reading the server's complete snapshot: blocks changed on this page
 * during the read, additions and deletions alike, keep their local result; every other block follows
 * `saved`, so blocks missing from it are removed.
 */
function reconcilePaperTranslations(
  saved: Record<string, string>,
  before: Record<string, string>,
  current: Record<string, string>,
): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [blockId, text] of Object.entries(saved)) {
    if (current[blockId] !== before[blockId]) continue
    next[blockId] = text
  }
  for (const [blockId, text] of Object.entries(current)) {
    if (text !== before[blockId]) next[blockId] = text
  }
  return next
}

/** Whether an annotation counts its offsets in a block's translation, so placing it needs the latest translations. */
function hasTranslationAnchor(annotations: PaperReaderSelectionAnnotation[]): boolean {
  return annotations.some(
    ({ anchor }) =>
      anchor !== null && (anchor.start.part === 'translation' || anchor.end.part === 'translation'),
  )
}

function lostAnnotationIdsFor(
  annotations: PaperReaderSelectionAnnotation[],
  hasLayout: boolean,
  mineruBlockById: Map<string, MineruLayoutBlock>,
  blockTranslations: Record<string, string>,
): Set<string> {
  return new Set(
    annotations
      .filter(({ anchor }) =>
        hasLayout ? isPaperAnchorLost(anchor, mineruBlockById, blockTranslations) : anchor === null,
      )
      .map(({ id }) => id),
  )
}

function clampSelectionPopupValue(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

function getSelectionAnchorRect(range: Range): DOMRect | null {
  const rects = (typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []).filter(
    (rect) => rect.width > 0 && rect.height > 0,
  )
  if (rects.length === 0) {
    const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null
    return rect && (rect.width > 0 || rect.height > 0) ? rect : null
  }

  const visibleRect = rects.find((rect) => rect.bottom >= 0 && rect.top <= window.innerHeight)
  return visibleRect ?? rects[0] ?? null
}

function getSelectionPopupPosition(range: Range): SelectionPopupPosition | null {
  const rects = (typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []).filter(
    (item) => item.width > 0 && item.height > 0,
  )
  const rect = rects[rects.length - 1] ?? getSelectionAnchorRect(range)
  if (!rect) return null

  const edge = QUOTED_CONTEXT_POPUP_EDGE_PADDING
  const width = Math.min(QUOTED_CONTEXT_POPUP_WIDTH, window.innerWidth - edge * 2)
  const left = clampSelectionPopupValue(rect.left, edge, window.innerWidth - width - edge)
  const top = rect.bottom + QUOTED_CONTEXT_POPUP_GAP

  return {
    top: clampSelectionPopupValue(top, edge, window.innerHeight - SELECTION_TOOLBAR_ESTIMATED_HEIGHT - edge),
    left,
  }
}

function getSelectionNotePosition(range: Range, fallbackElement: Element): SelectionPopupPosition {
  const rect = getSelectionAnchorRect(range) ?? fallbackElement.getBoundingClientRect()
  const top = Math.min(Math.max(rect.bottom + 10, 56), Math.max(window.innerHeight - 220, 56))
  const scrollBoundary = document.querySelector<HTMLElement>('[data-testid="paper-reader-markdown-scroll"]')
  const boundaryRect = scrollBoundary?.getBoundingClientRect()
  const hasUsableBoundary = boundaryRect && boundaryRect.width > NOTE_POPOVER_WIDTH + NOTE_POPOVER_EDGE_PADDING * 2
  const minLeft = hasUsableBoundary
    ? Math.max(NOTE_POPOVER_EDGE_PADDING, boundaryRect.left + NOTE_POPOVER_EDGE_PADDING)
    : NOTE_POPOVER_EDGE_PADDING
  const maxLeft = hasUsableBoundary
    ? Math.min(
        window.innerWidth - NOTE_POPOVER_WIDTH - NOTE_POPOVER_EDGE_PADDING,
        boundaryRect.right - NOTE_POPOVER_WIDTH - NOTE_POPOVER_EDGE_PADDING,
      )
    : window.innerWidth - NOTE_POPOVER_WIDTH - NOTE_POPOVER_EDGE_PADDING
  const left = clampSelectionPopupValue(rect.left, minLeft, maxLeft)
  return { top, left }
}

function centerElementInScrollContainer(container: HTMLElement, target: HTMLElement): void {
  const containerRect = container.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  const targetTop = container.scrollTop + targetRect.top - containerRect.top
  const targetHeight = targetRect.height || target.offsetHeight
  const maxScrollTop = Math.max(container.scrollHeight - container.clientHeight, 0)
  const nextScrollTop = Math.min(Math.max(targetTop - (container.clientHeight - targetHeight) / 2, 0), maxScrollTop)
  container.scrollTop = nextScrollTop
  if (typeof container.scrollTo === 'function') {
    try {
      container.scrollTo({ top: nextScrollTop, behavior: 'smooth' })
    } catch {
      container.scrollTop = nextScrollTop
    }
  }
}

function buildPaperSelectionDraft(surface: PaperSelectionSurface, range: Range): PaperReaderSelectionActionDraft | null {
  const { root, index, blocksById } = surface
  const container = range.commonAncestorContainer
  const containerElement = container.nodeType === Node.ELEMENT_NODE ? (container as Element) : container.parentElement
  if (!containerElement || !root.contains(containerElement)) return null
  const wrapper = document.createElement('div')
  wrapper.appendChild(cloneQuotableContents(root, range))
  const content = getSelectionContent(wrapper)
  if (!content.text && !wrapper.querySelector('img')) return null
  const anchor = index.anchorFromRange(range)
  const blockIds = selectedPaperBlockIds(root, range, blocksById)
  const position = getSelectionPopupPosition(range) ?? { top: 0, left: 0 }
  return {
    surface,
    anchor,
    blockId: blockIds[0] ?? null,
    blockIds,
    context: content,
    notePosition: getSelectionNotePosition(range, containerElement),
    position,
    range: range.cloneRange(),
    selectedHtml: content.html,
  }
}

const EMPTY_LENS_SNAPSHOT: PaperReaderLensSnapshot = {
  workspace: emptyPaperReaderLensWorkspace(),
  status: 'idle',
  loadFailed: false,
}

const noopSubscribe = (): (() => void) => () => undefined

type PaperReaderProps = Pick<RouteRenderContext, 'renderSlot' | 'usePaperPanels'>

export function PaperReader({ renderSlot, usePaperPanels = useEmptyPanelCatalog }: PaperReaderProps): JSX.Element {
  const { t } = useTranslation()
  const { notifyInfo, notifyError } = useTaskNotifications()
  const navigate = useNavigate()
  const isMobile = useIsMobile()
  const panels = usePaperPanels((snapshot) => snapshot.panels)
  const layoutMeta = useMemo(() => panelLayoutMeta(panels), [panels])
  const { layout, dispatch: dispatchLayout, getLayout } = useWorkbenchLayout(PAPER_LAYOUT_STORAGE_KEY, layoutMeta)
  const [mobilePanel, setMobilePanel] = useState<PanelId | null>(null)
  const lastMobilePanel = useRef<PanelId>('files')
  useEffect(() => {
    if (mobilePanel && mobilePanel !== 'chat') lastMobilePanel.current = mobilePanel
  }, [mobilePanel])

  const showPanel = useCallback(
    (panel: PanelId) => {
      if (isMobile) setMobilePanel(panel)
      else if (!isPanelVisible(getLayout(), panel, layoutMeta)) dispatchLayout({ type: 'activate', panel })
    },
    [dispatchLayout, getLayout, isMobile, layoutMeta],
  )

  // Uploads and parse retries can finish after the reader has rearranged the panels.
  const showPdfAfterSelection = useCallback(() => {
    if (isMobile) {
      setMobilePanel((panel) => (panel === 'files' ? 'pdf' : panel))
      return
    }
    const current = getLayout()
    const slot = slotOf(current, 'pdf', layoutMeta)
    const visible = visiblePanels(current, slot)
    if (visible.length === 1 && visible[0] === 'files') showPanel('pdf')
  }, [getLayout, isMobile, layoutMeta, showPanel])

  const [documents, setDocuments] = useState<PaperDocumentView[]>([])
  const [selectedDocumentId, setSelectedDocumentId] = useState<string | null>(null)
  // A global-search paper hit deep-links here as ?paper=<task id>; selection lands once loaded.
  // A stale session-cache list without the target keeps the request pending for the
  // authoritative refresh; a fresh list without it is a visible error, never a silent fallback.
  const requestedPaperRef = useRef<string | null>(
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('paper'),
  )
  // A global-search paper folder hit deep-links here as ?folder=<id>; it lands once both lists load.
  const requestedFolderRef = useRef<string | null>(
    typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('folder'),
  )
  const [requestedPaperMissing, setRequestedPaperMissing] = useState(false)
  // A searched paper conversation opens with the panel; the paper itself lands via ?paper=.
  // The request is consumed only once the conversation's own paper is on screen, so the
  // paper's history load cannot override the requested conversation. It follows the URL so a
  // later navigation re-derives it instead of replaying the mount-time one.
  const [openConversationRequest, setOpenConversationRequest] = useState<{ sessionId: string; paperTaskId: string | null; nonce: number } | null>(() => {
    if (typeof window === 'undefined') return null
    const params = new URLSearchParams(window.location.search)
    const conversation = params.get('conversation')
    return conversation ? { sessionId: conversation, paperTaskId: params.get('paper'), nonce: 1 } : null
  })
  const openConversationSearchRef = useRef(typeof window === 'undefined' ? '' : window.location.search)
  const openConversationNonceRef = useRef(1)
  const location = useLocation()
  useEffect(() => {
    if (window.location.search === openConversationSearchRef.current) return
    openConversationSearchRef.current = window.location.search
    const params = new URLSearchParams(window.location.search)
    const conversation = params.get('conversation')
    if (!conversation) {
      setOpenConversationRequest(null)
      return
    }
    setOpenConversationRequest({ sessionId: conversation, paperTaskId: params.get('paper'), nonce: ++openConversationNonceRef.current })
  }, [location.search])
  const [courses, setCourses] = useState<Course[]>([])
  const [loadingDocuments, setLoadingDocuments] = useState(false)
  const [documentsLoaded, setDocumentsLoaded] = useState(false)
  // Tracks only the list read, so upload and delete failures do not read as an unreadable list.
  const [documentsLoadFailed, setDocumentsLoadFailed] = useState(false)
  // Bumped by every placement update; a background list refresh issued before it cannot apply stale placements.
  const placementSequenceRef = useRef(0)
  const [documentFailure, setDocumentFailure] = useState<string | { action: string; cause: unknown } | null>(null)
  const documentError =
    typeof documentFailure === 'string'
      ? explainError(documentFailure, t)
      : documentFailure && explainFailure(documentFailure.action, documentFailure.cause, t)
  const [markdownResult, setMarkdownResult] = useState<{
    paperId: string
    content: string
    failure?: { cause: unknown }
  } | null>(null)
  const [markdownLoadAttempt, setMarkdownLoadAttempt] = useState(0)
  const [parseProgressByTaskId, setParseProgressByTaskId] = useState<
    Record<string, { taskId: string; step: string | null; progress: number }>
  >({})
  const [parseRetryError, setParseRetryError] = useState<string | null>(null)
  const [retryingParseDocumentIds, setRetryingParseDocumentIds] = useState<string[]>([])
  const selectedDocumentIdRef = useRef<string | null>(null)
  const retryParseSequenceRef = useRef(0)
  const retryParseAttemptsRef = useRef(new Map<string, number>())
  const [activePdfHash, setActivePdfHash] = useState('')
  const [pdfJumpRequest, setPdfJumpRequest] = useState<{ page: number; blockId?: string; requestId: number } | null>(
    null,
  )
  const [blockTranslations, setBlockTranslations] = useState<Record<string, string>>({})
  const [paperReaderTranslationSettings, setPaperReaderTranslationSettings] = useState<PaperReaderTranslationSettings>(
    loadPaperReaderTranslationSettings,
  )
  const [isTranslating, setIsTranslating] = useState(false)
  const [isTranslatingBlocks, setIsTranslatingBlocks] = useState(false)
  const [isTranslatingBlocksElsewhere, setIsTranslatingBlocksElsewhere] = useState(false)
  // The shared run record of the paper on screen, whether this page dispatches it or follows another page.
  const [observedTranslationRun, setObservedTranslationRun] = useState<PaperReaderTranslationRun | null>(null)
  // The paper whose saved translations are being read before a full-text run starts.
  const [preparingDocumentId, setPreparingDocumentId] = useState<string | null>(null)
  const isFullTextRunning =
    isTranslating ||
    (preparingDocumentId !== null && preparingDocumentId === selectedDocumentId) ||
    observedTranslationRun !== null
  const canStopTranslation = isFullTextRunning || isTranslatingBlocks || isTranslatingBlocksElsewhere
  const [failedTranslationBlocks, setFailedTranslationBlocks] = useState<Record<string, PaperReaderTranslationError>>(
    {},
  )
  const [busyTranslationBlockIds, setBusyTranslationBlockIds] = useState<string[]>([])
  // Translation runs carry structured failures and page actions carry messages.
  const [translationError, setTranslationError] = useState<PaperReaderTranslationError | string | null>(null)
  const localizeTranslationFailure = useCallback(
    (failure: PaperReaderTranslationError): string => localizeTranslationFailureText(failure, t),
    [t],
  )
  const translationFailures = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(failedTranslationBlocks).map(([blockId, failure]) => [
          blockId,
          localizeTranslationFailure(failure),
        ]),
      ),
    [failedTranslationBlocks, localizeTranslationFailure],
  )
  const [translationsVisible, setTranslationsVisible] = useState(loadPaperReaderTranslationsVisible)
  const [translationToDelete, setTranslationToDelete] = useState<PaperDocumentView | null>(null)
  const [isDeletingTranslations, setIsDeletingTranslations] = useState(false)
  const [quotedContext, setQuotedContext] = useState<QuotedContext | null>(null)
  const [quotedContextVersion, setQuotedContextVersion] = useState(0)
  const [autoConfirmQuotedContext, setAutoConfirmQuotedContext] = useState(false)
  const [markdownLayoutMode, setMarkdownLayoutMode] = useState<MarkdownLayoutMode>('contained')
  const [readingFontSize, setReadingFontSize] = useState<number>(loadPaperReaderFontSize)
  const hasEditedReadingFontSizeRef = useRef(false)
  const [isUploadDialogOpen, setIsUploadDialogOpen] = useState(false)
  const [uploadTarget, setUploadTarget] = useState<PaperUploadTarget>({ folderId: null, courseId: null })
  const [isDownloadDialogOpen, setIsDownloadDialogOpen] = useState(false)
  const [paperToDelete, setPaperToDelete] = useState<PaperDocumentView | null>(null)
  const [isDeletingPaper, setIsDeletingPaper] = useState(false)
  const [isTrashOpen, setIsTrashOpen] = useState(false)
  const [isExportingPaper, setIsExportingPaper] = useState(false)
  const [paperExportError, setPaperExportError] = useState<string | null>(null)
  const [lensSession, setLensSession] = useState<PaperReaderLensSession | null>(null)
  const [notesScope, setNotesScope] = useState<'paper' | 'all'>('paper')
  const [pendingBlockJump, setPendingBlockJump] = useState<{ taskId: string; blockId: string } | null>(null)
  const lensSessionRef = useRef<PaperReaderLensSession | null>(null)
  const exportingAnnotationsRef = useRef(false)
  const removedBlockNotesRef = useRef(new Map<string, { blockId: string; text: string }>())
  const [selectionNoteDraft, setSelectionNoteDraft] = useState<PaperReaderSelectionNoteDraft | null>(null)
  const [selectedPaperTarget, setSelectedPaperTarget] = useState<PaperBlockTarget | null>(null)
  const [paperPreviewImage, setPaperPreviewImage] = useState<ImagePreviewSource | null>(null)
  const [lensOverlayDismissSignal, setLensOverlayDismissSignal] = useState(0)
  const [paperActionError, setPaperActionError] = useState<string | null>(null)
  // The banner reports the latest operation only, so each new one starts without it.
  const clearActionErrors = useCallback(() => {
    if (selectedDocumentRef.current) paperReaderTranslationRunner.dismissError(selectedDocumentRef.current.id)
    setTranslationError(null)
    setPaperActionError(null)
  }, [])
  const reportActionFailure = useCallback((failure: unknown, message: string) => {
    captureError(failure, 'paper-reader-action')
    setPaperActionError(message)
  }, [])
  const editLensHighlights = useCallback(
    (
      updater: (current: PaperReaderLensWorkspace) => PaperReaderLensWorkspace,
    ): { groupId: string | null; rejected: boolean } => {
      setPaperActionError(null)
      try {
        return { groupId: lensSessionRef.current?.editHighlights(updater) ?? null, rejected: false }
      } catch (failure) {
        if (!(failure instanceof PaperReaderLensLimitError)) throw failure
        setPaperActionError(t(LIMIT_MESSAGES[failure.kind]))
        return { groupId: null, rejected: true }
      }
    },
    [t],
  )
  const { preferences: toolbarPreferences } = useToolbarPreferences()
  // Readers open a paper with click-to-translate, unless they removed that tool from their toolbar.
  const defaultPaperTool: ReadingActionId =
    toolbarPreferences.top.includes('translate-selection') &&
    !toolbarPreferences.hidden.includes('translate-selection')
      ? 'translate-selection'
      : 'select'
  const availablePaperTools = useMemo(
    () => topToolIdsFor('paper', toolbarPreferences),
    [toolbarPreferences],
  )
  const { activeTool: activePaperTool, setActiveTool: setActivePaperTool } = useToolMode(
    defaultPaperTool,
    selectedDocumentId ?? null,
    availablePaperTools,
  )
  const [highlightChoice, setHighlightChoice] = useState<HighlightToolChoice>('yellow')
  const catalog = useModelCatalog()
  const translationSelection = usePurposeModelSelection('translation')
  const translationProvider = translationSelection.provider
  const translationBlock =
    catalog.status === 'ready' && translationSelection.model
      ? modelBlock(catalog.sources, 'translation', translationSelection.provider, translationSelection.model)
      : null
  const translationModel =
    catalog.status === 'ready' && translationSelection.model && !translationBlock
      ? translationSelection.model
      : ''
  const isTranslationRunSourceAvailable = useCallback(
    (run: PaperReaderTranslationRun): boolean =>
      catalog.status === 'ready' && modelBlock(catalog.sources, 'translation', run.provider, run.model) === null,
    [catalog.sources, catalog.status],
  )
  const missingDefaults = useMissingDefaults()
  const explainMissingTranslationModel = useCallback(() => {
    // DefaultModelNotice already explains a failed read.
    if (missingDefaults === 'failed') return
    setTranslationError(
      missingDefaults
        ? t('Your default model is still loading. Try again in a moment.')
        : t('Choose a model to translate.'),
    )
  }, [missingDefaults, t])
  const pdfJumpRequestIdRef = useRef(0)
  const [readingPage, setReadingPage] = useState<number | undefined>()
  const markdownScrollRef = useRef<HTMLDivElement>(null)
  const markdownBodyRef = useRef<HTMLDivElement>(null)
  const selectedDocumentRef = useRef<PaperDocumentView | null>(null)
  const ignoreMineruBlockClickRef = useRef(false)
  const pointerDownRef = useRef<{ x: number; y: number } | null>(null)
  const dragSelectedRef = useRef(false)
  const preparingTranslationRef = useRef<{ documentId: string; runId: string; cancelled: boolean } | null>(null)
  const waitingTranslationRunsRef = useRef(new Map<string, { runId: string; controller: AbortController }>())
  const translationReaderMountedRef = useRef(true)
  const selectedContextElementsRef = useRef<HTMLElement[]>([])
  const blockTranslationsRef = useRef<Record<string, string>>({})
  const documentTranslationsRef = useRef<Record<string, Record<string, string>>>({})
  const autoResumedTranslationDocumentIdsRef = useRef<Set<string>>(new Set())
  // Counts the times each paper's translations moved to the Trash from this page.
  const translationDeletionsRef = useRef<Record<string, number>>({})

  useEffect(() => {
    if (!hasEditedReadingFontSizeRef.current) return
    savePaperReaderFontSize(readingFontSize)
  }, [readingFontSize])

  const handleDecreaseReadingFontSize = useCallback(() => {
    hasEditedReadingFontSizeRef.current = true
    setReadingFontSize((current) => stepPaperReaderFontSize(current, -1))
  }, [])

  const handleIncreaseReadingFontSize = useCallback(() => {
    hasEditedReadingFontSizeRef.current = true
    setReadingFontSize((current) => stepPaperReaderFontSize(current, 1))
  }, [])

  const handleResetReadingFontSize = useCallback(() => {
    hasEditedReadingFontSizeRef.current = true
    setReadingFontSize(DEFAULT_PAPER_READER_FONT_SIZE)
  }, [])

  useEffect(() => {
    const handleSettingsChanged = (event: Event) => {
      const nextSettings =
        event instanceof CustomEvent && event.detail ? event.detail : loadPaperReaderTranslationSettings()
      setPaperReaderTranslationSettings(nextSettings as PaperReaderTranslationSettings)
    }
    window.addEventListener(PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT, handleSettingsChanged)
    return () => window.removeEventListener(PAPER_READER_TRANSLATION_SETTINGS_CHANGED_EVENT, handleSettingsChanged)
  }, [])

  useEffect(() => {
    let cancelled = false
    void loadPaperReaderTranslationSettingsFromApi()
      .then((settings) => {
        if (!cancelled) setPaperReaderTranslationSettings(settings)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    return paperReaderTranslationRunner.subscribe((snapshot) => {
      if (!snapshot.documentId) return
      // Papers in the background keep their results for when the reader returns.
      documentTranslationsRef.current[snapshot.documentId] = snapshot.translations
      if (snapshot.documentId !== selectedDocumentRef.current?.id) return
      setBlockTranslations(snapshot.translations)
      blockTranslationsRef.current = snapshot.translations
      setIsTranslating(snapshot.isTranslating)
      setIsTranslatingBlocks(snapshot.isTranslatingBlocks)
      setBusyTranslationBlockIds(snapshot.busyBlockIds)
      setFailedTranslationBlocks(snapshot.blockFailures)
      setTranslationError(snapshot.error)
    })
  }, [])

  const selectedDocument = useMemo(
    () => documents.find((document) => document.id === selectedDocumentId) ?? null,
    [documents, selectedDocumentId],
  )

  const chatNoteId = selectedDocument ? paperChatKey(selectedDocument.taskId) : null
  const chatModelSelection = usePurposeModelSelection('chat', { resetKey: chatNoteId })

  // A background list refresh yields new document objects for the same paper; loading follows identity of the paper only.
  const paperId = selectedDocument?.id
  const selectedTaskId = selectedDocument?.taskId
  const selectedFileName = selectedDocument?.fileName
  const selectedParseStatus = selectedDocument?.parseStatus ?? 'completed'
  const sourceTaskId = selectedParseStatus === 'completed' && selectedFileName ? selectedTaskId : undefined
  const manifest = useReadingSource(sourceTaskId, apiService.getPaperReaderPdfManifest)
  const layoutRead = useReadingSource(sourceTaskId, apiService.getPaperReaderMineruLayout)
  const sourcesFailure = sourceFailure(manifest?.failure, layoutRead?.failure)
  const body = markdownResult?.paperId === paperId ? markdownResult : null
  const markdownContent = body?.content ?? ''
  const markdownLoadFailure = body?.failure
  const loadingMarkdown = Boolean(sourceTaskId && (!body || !manifest || !layoutRead))
  const paperProgressReady =
    Boolean(sourceTaskId && markdownContent.trim()) && !loadingMarkdown && !markdownLoadFailure
  const { position, flushBeforeDelete, pauseAfterDelete } = usePaperReadingProgress({
    paperId: selectedTaskId ?? null,
    createdAt: selectedDocument?.createdAt ?? '',
    scrollerRef: markdownScrollRef,
    enabled: paperProgressReady,
    remeasureKey: `${selectedTaskId ?? ''}:${markdownContent.length}:${readingFontSize}:${markdownLayoutMode}`,
  })
  const [hasMarkdownHeading, setHasMarkdownHeading] = useState(false)
  useLayoutEffect(() => {
    // The renderer resolves Markdown, HTML and code fences before the first paint.
    const heading = markdownBodyRef.current?.querySelector('.markdown-renderer > :is(h1, h2, h3, h4, h5, h6)')
    setHasMarkdownHeading(Boolean(heading))
  }, [loadingMarkdown, markdownContent, markdownLoadFailure, selectedParseStatus])

  const globalSearch = useGlobalSearch()
  const [findRequest, setFindRequest] = useState<
    { taskId: string; request: DocumentSearchRequest } | undefined
  >(undefined)
  const findRequestIdRef = useRef(0)
  const [searchNotes, setSearchNotes] = useState<HtmlNoteView[]>([])
  const [searchFolders, setSearchFolders] = useState<NoteFolder[]>([])
  const searchLibraryLoadedRef = useRef(false)
  const [highlightFolderId, setHighlightFolderId] = useState<string | null>(null)
  const [filterResetToken, setFilterResetToken] = useState(0)
  const [pendingPaperSearch, setPendingPaperSearch] = useState<{
    taskId: string
    query: string
    snippet?: string
  } | null>(null)
  useEffect(() => {
    setFindRequest((current) => (current && current.taskId !== selectedTaskId ? undefined : current))
  }, [selectedTaskId])
  const revealPaperSearch = useCallback(
    (query: string, start?: number) => {
      if (!selectedTaskId) return
      setFindRequest({
        taskId: selectedTaskId,
        request: { query, start, requestId: ++findRequestIdRef.current },
      })
    },
    [selectedTaskId],
  )
  const paperSearchDocument = useMemo<GlobalSearchDocument | undefined>(
    () =>
      selectedDocument
        ? { kind: 'paper', paper: selectedDocument, root: () => markdownBodyRef.current, reveal: revealPaperSearch }
        : undefined,
    [selectedDocument, revealPaperSearch],
  )

  useEffect(() => {
    if (!globalSearch.open || searchLibraryLoadedRef.current) return
    let cancelled = false
    // Without these lists the panel still searches; it offers fewer filters.
    void Promise.all([apiService.listHtmlNotes(), apiService.listFolders()])
      .then(([noteList, folderList]) => {
        if (cancelled) return
        searchLibraryLoadedRef.current = true
        setSearchNotes(noteList.map(noteViewFromItem))
        setSearchFolders(folderList)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [globalSearch.open])

  useEffect(() => {
    if (!highlightFolderId) return
    const clear = () => setHighlightFolderId(null)
    window.addEventListener('pointerdown', clear, { once: true })
    return () => window.removeEventListener('pointerdown', clear)
  }, [highlightFolderId])

  useEffect(() => {
    if (
      !pendingPaperSearch ||
      !selectedDocument ||
      selectedDocument.taskId !== pendingPaperSearch.taskId ||
      loadingMarkdown
    )
      return
    const root = markdownBodyRef.current
    const matches = root
      ? findMatches(root, pendingPaperSearch.query, undefined, { ignore: isPaperUiRange })
      : null
    const pending = pendingPaperSearch
    setPendingPaperSearch(null)
    if (matches?.hits.length) {
      setFindRequest({
        taskId: pending.taskId,
        request: {
          query: pending.query,
          snippet: pending.snippet,
          requestId: ++findRequestIdRef.current,
        },
      })
    }
  }, [pendingPaperSearch, selectedDocument, loadingMarkdown, markdownContent])

  // Anchors and the translation runner need the layout together with the saved translations.
  const currentLayout = loadingMarkdown || markdownLoadFailure ? undefined : layoutRead?.data
  const pdfEntries = useMemo<PdfEntry[]>(
    () =>
      Object.entries(manifest?.data ?? {}).map(([hash, info]) => ({
        hash,
        originalName: info.original_name,
        hashName: info.hash_name,
        pages: info.pages,
      })),
    [manifest],
  )
  const defaultPdfHash = pdfEntries[0]?.hash ?? ''

  const selectionToolbar = useReadingSelection({
    root: markdownBodyRef,
    enabled: Boolean(selectedDocument) && !loadingMarkdown && !markdownLoadFailure && !paperPreviewImage,
    resetKey: selectedDocumentId,
  })

  const { track } = useHighlightUndo({
    taskId: selectedTaskId ?? null,
    enabled: Boolean(selectedDocument),
    undo: (taskId, groupId) => {
      const removedNote = removedBlockNotesRef.current.get(groupId)
      if (removedNote) {
        removedBlockNotesRef.current.delete(groupId)
        const session = lensSessionRef.current
        if (session?.taskId !== taskId) throw new Error('Paper reader session changed')
        let restored = false
        persistLensWorkspace((current) => {
          if (current.notes[removedNote.blockId]?.trim()) return current
          restored = true
          return { ...current, notes: { ...current.notes, [removedNote.blockId]: removedNote.text } }
        })
        return Promise.resolve(restored)
      }
      const session = lensSessionRef.current
      if (session?.taskId !== taskId) throw new Error('Paper reader session changed')
      return session.undoHighlights(groupId)
    },
  })
  const selectedParseTaskId = selectedDocument?.parseTaskId ?? null
  const selectedParseProgress = selectedParseTaskId ? (parseProgressByTaskId[selectedParseTaskId] ?? null) : null
  const lensSnapshot = useSyncExternalStore(
    lensSession ? lensSession.subscribe : noopSubscribe,
    () => (lensSession && lensSession.taskId === selectedTaskId ? lensSession.getSnapshot() : EMPTY_LENS_SNAPSHOT),
  )
  const lensWorkspace = lensSnapshot.workspace
  const lensStatus = lensSnapshot.status
  const lensLoadFailed = lensSnapshot.loadFailed
  const failedTaskIds = useSyncExternalStore(
    paperReaderLensStore.subscribe,
    paperReaderLensStore.getFailedTaskIds,
  )
  const otherUnsavedTitles = useMemo(
    () =>
      failedTaskIds.flatMap((taskId) => {
        if (taskId === selectedTaskId) return []
        const target = documents.find((document) => document.taskId === taskId)
        return target ? [target.title] : []
      }),
    [documents, failedTaskIds, selectedTaskId],
  )

  const parsingTargets = useMemo(
    () =>
      documents
        .filter((document) => document.parseStatus === 'parsing')
        .map((document) => ({ documentId: document.id, parseTaskId: document.parseTaskId })),
    [documents],
  )
  const parsingTargetsKey = parsingTargets
    .map((target) => `${target.documentId}:${target.parseTaskId ?? ''}`)
    .join('|')

  useEffect(() => {
    selectedDocumentIdRef.current = selectedDocumentId
    setParseRetryError(null)
  }, [selectedDocumentId])

  const conversationRequestReady =
    openConversationRequest && (!openConversationRequest.paperTaskId || selectedTaskId === openConversationRequest.paperTaskId)
  useEffect(() => {
    if (conversationRequestReady) showPanel('chat')
  }, [conversationRequestReady, openConversationRequest, showPanel])

  const mineruLayoutPages = useMemo(() => currentLayout?.pages ?? [], [currentLayout])
  const mineruBlocks = useMemo(() => mineruLayoutPages.flatMap((page) => page.blocks), [mineruLayoutPages])
  const mineruBlockById = useMemo(() => new Map(mineruBlocks.map((block) => [block.id, block])), [mineruBlocks])
  const paperReaderOutline = useMemo(() => buildPaperReaderOutline(mineruBlocks), [mineruBlocks])
  const paperReaderArtifacts = useMemo(() => buildPaperReaderArtifacts(mineruBlocks), [mineruBlocks])
  const lostAnnotationIds = useMemo(
    () =>
      lostAnnotationIdsFor(
        lensWorkspace.annotations,
        Boolean(currentLayout),
        mineruBlockById,
        blockTranslations,
      ),
    [blockTranslations, currentLayout, lensWorkspace.annotations, mineruBlockById],
  )
  const boardBlockIds = useMemo(() => lensWorkspace.board.map((item) => item.blockId), [lensWorkspace.board])
  const translatableMineruBlocks = useMemo<PaperReaderTranslationUnit[]>(() => {
    const seen = new Set<string>()
    const translationUnits: PaperReaderTranslationUnit[] = []
    for (const block of mineruBlocks) {
      if (block.type === 'table') {
        for (const cell of extractPaperReaderTableCellTranslationBlocks(
          block,
          logSkippedTranslation,
          paperReaderTranslationSettings,
        )) {
          if (seen.has(cell.id)) continue
          seen.add(cell.id)
          translationUnits.push({ id: cell.id, text: cell.text, sourceBlockId: block.id })
        }
        continue
      }

      const skipReason = getTranslationSkipReason(block, paperReaderTranslationSettings)
      if (skipReason) {
        logSkippedTranslation({
          id: block.id,
          type: block.type,
          reason: skipReason,
          textPreview: block.text.trim().slice(0, 120),
        })
        continue
      }

      if (seen.has(block.id)) continue
      seen.add(block.id)
      translationUnits.push({ id: block.id, text: block.markdown ?? block.text, sourceBlockId: block.id })
    }
    return translationUnits
  }, [mineruBlocks, paperReaderTranslationSettings])
  const translatableBlockIds = useMemo(
    () => translatableMineruBlocks.map((block) => block.id),
    [translatableMineruBlocks],
  )
  const translationUnitIdsBySourceBlockId = useMemo(() => {
    const bySource = new Map<string, string[]>()
    for (const block of translatableMineruBlocks) {
      const ids = bySource.get(block.sourceBlockId) ?? []
      ids.push(block.id)
      bySource.set(block.sourceBlockId, ids)
    }
    return bySource
  }, [translatableMineruBlocks])
  const sourceBlockIdByTranslationUnitId = useMemo(() => {
    const byUnit = new Map<string, string>()
    for (const block of translatableMineruBlocks) {
      byUnit.set(block.id, block.sourceBlockId)
    }
    return byUnit
  }, [translatableMineruBlocks])
  const activeTranslationRenderBlockIds = useMemo(() => {
    const ids = new Set<string>()
    for (const blockId of busyTranslationBlockIds) {
      ids.add(blockId)
      const sourceBlockId = sourceBlockIdByTranslationUnitId.get(blockId)
      if (sourceBlockId) ids.add(sourceBlockId)
    }
    return [...ids]
  }, [busyTranslationBlockIds, sourceBlockIdByTranslationUnitId])
  const translatedBlockCount = useMemo(
    () => translatableBlockIds.filter((blockId) => Boolean(blockTranslations[blockId]?.trim())).length,
    [blockTranslations, translatableBlockIds],
  )
  const hasTranslatableBlocks = translatableMineruBlocks.length > 0
  const isTranslationComplete = hasTranslatableBlocks && translatedBlockCount === translatableBlockIds.length
  // 100% means every block is done, so rounding stops at 99% before that.
  const translationPercent = isTranslationComplete
    ? 100
    : Math.min(99, Math.round((translatedBlockCount / Math.max(translatableBlockIds.length, 1)) * 100))
  // Show, hide and delete act on what is saved, whatever the current settings would translate.
  const hasSavedTranslations = useMemo(
    () => Object.values(blockTranslations).some((text) => Boolean(text?.trim())),
    [blockTranslations],
  )
  const effectivePdfHash = activePdfHash || defaultPdfHash
  const activePdfEntry = pdfEntries.find((entry) => entry.hash === effectivePdfHash)
  const activePdfFileName = activePdfEntry?.hashName || (effectivePdfHash ? `${effectivePdfHash}.pdf` : '')
  const pdfUrl =
    selectedDocument && activePdfFileName
      ? `${API_BASE_URL}/paper_reader/task/${selectedDocument.taskId}/file/${encodeURIComponent(activePdfFileName)}`
      : ''
  const pdfFigureCropper = useMemo(() => (pdfUrl ? createPdfFigureCropper(pdfUrl) : null), [pdfUrl])
  const mineruPageSizes = useMemo<Record<number, PdfFigurePageSize>>(() => {
    const sizes: Record<number, PdfFigurePageSize> = {}
    for (const page of mineruLayoutPages) {
      if (page.width > 0 && page.height > 0) {
        sizes[page.pageIndex] = { width: page.width, height: page.height }
      }
    }
    return sizes
  }, [mineruLayoutPages])
  const paperReaderBaseImagePath = selectedDocument
    ? `${API_BASE_URL}/paper_reader/task/${selectedDocument.taskId}/file/`
    : ''

  useEffect(() => () => pdfFigureCropper?.destroy(), [pdfFigureCropper])

  useEffect(() => {
    selectedDocumentRef.current = selectedDocument
  }, [selectedDocument])

  useEffect(() => {
    blockTranslationsRef.current = blockTranslations
  }, [blockTranslations])

  useEffect(() => {
    const root = markdownScrollRef.current?.querySelector<HTMLElement>('.markdown-renderer')
    const highlightRegistry = (
      globalThis.CSS as unknown as {
        highlights?: { set: (name: string, highlight: unknown) => void; delete: (name: string) => void }
      }
    )?.highlights
    const HighlightConstructor = Reflect.get(globalThis, 'Highlight') as
      | (new (...ranges: Range[]) => unknown)
      | undefined
    const names = HIGHLIGHT_COLORS.map(({ color }) => `paper-reader-highlight-${color}`)
    if (!root || !highlightRegistry || !HighlightConstructor) return

    for (const name of names) highlightRegistry.delete(name)
    const highlights = lensWorkspace.annotations.filter((annotation) => annotation.color)
    if (highlights.length === 0) return
    const surface = {
      root,
      index: createPaperAnchorIndex(root, mineruBlocks, blockTranslations),
      blocksById: mineruBlockById,
    }
    for (const { color } of HIGHLIGHT_COLORS) {
      const ranges = highlights
        .filter((annotation) => annotation.color === color)
        .flatMap(({ anchor }) => (anchor ? paintedRanges(surface, anchor) : []))
      if (ranges.length > 0) {
        highlightRegistry.set(`paper-reader-highlight-${color}`, new HighlightConstructor(...ranges))
      }
    }

    return () => names.forEach((name) => highlightRegistry.delete(name))
    // Pins and block notes rebuild the rendered blocks, so ranges are restored after them too.
  }, [lensWorkspace.annotations, lensWorkspace.board, lensWorkspace.notes, markdownContent, mineruBlockById, mineruBlocks, blockTranslations])

  const applyLoadedDocuments = useCallback((items: PaperReaderDocumentItem[], authoritative: boolean) => {
    const nextDocuments = sortPapersInManualOrder(items.map(toPaperDocument))
    const runningDocumentIds = new Set(listPaperReaderTranslationRunDocumentIds())
    setDocuments(nextDocuments)
    const requested = requestedPaperRef.current
    if (requested) {
      const hit = nextDocuments.find((document) => document.taskId === requested)
      if (hit) {
        // The requested paper landed: select it and retire the pending request.
        requestedPaperRef.current = null
        setRequestedPaperMissing(false)
        setSelectedDocumentId(hit.id)
        return
      }
      if (authoritative) {
        // The authoritative list came back and the requested paper is gone from it:
        // surface the miss and keep the main area empty instead of opening another paper.
        requestedPaperRef.current = null
        setRequestedPaperMissing(true)
        setSelectedDocumentId(null)
        return
      }
      // A stale cached list without the target keeps the request pending for the refresh.
    }
    setSelectedDocumentId((current) => {
      if (current && nextDocuments.some((document) => document.id === current)) return current
      const runningDocument = nextDocuments.find((document) => runningDocumentIds.has(document.id))
      return runningDocument?.id ?? nextDocuments[0]?.id ?? null
    })
  }, [])

  const loadDocuments = useCallback(
    async (options: { force?: boolean } = {}) => {
      setLoadingDocuments(true)
      setDocumentFailure(null)
      const placementSequence = placementSequenceRef.current
      try {
        // A pending paper request always reads the authoritative list so the jump
        // cannot land on a stale cache; plain browsing still uses the session cache.
        const force = options.force || !!requestedPaperRef.current
        const fromCache = !force && hasPaperReaderDocumentListCache()
        const items = await apiService.listPaperReaderDocuments({
          force,
          onBackgroundRefresh: (items) => {
            // A move that landed while this refresh was in flight outranks its placements.
            if (placementSequence !== placementSequenceRef.current) return
            applyLoadedDocuments(items, true)
          },
        })
        applyLoadedDocuments(items, !fromCache)
        setDocumentsLoadFailed(false)
      } catch (cause) {
        setDocumentsLoadFailed(true)
        setDocumentFailure({ action: 'Failed to load papers.', cause })
        setDocuments([])
        setSelectedDocumentId(null)
      } finally {
        setLoadingDocuments(false)
        setDocumentsLoaded(true)
      }
    },
    [applyLoadedDocuments],
  )

  useEffect(() => {
    void loadDocuments()
  }, [loadDocuments])

  const loadCourses = useCallback(async () => {
    try {
      setCourses(await apiService.listCourses())
    } catch {
      // Courses only label and filter the library, so a failed load keeps the names already shown.
    }
  }, [])

  useEffect(() => {
    void loadCourses()
  }, [loadCourses])

  const reloadDocumentsKeepingSelection = useCallback(async (taskId: string) => {
    const items = await apiService.listPaperReaderDocuments({ force: true })
    const nextDocuments = sortPapersInManualOrder(items.map(toPaperDocument))
    setDocuments(nextDocuments)
    // Keep the selected paper when the refreshed list changes its document id.
    setSelectedDocumentId((current) => {
      if (current && nextDocuments.some((document) => document.id === current)) return current
      return nextDocuments.find((document) => document.taskId === taskId)?.id ?? nextDocuments[0]?.id ?? null
    })
  }, [])

  const folderManager = usePaperFolders({
    onRestored: () => reloadDocumentsKeepingSelection(selectedDocumentRef.current?.taskId ?? ''),
  })
  const {
    folders: paperFolders,
    ready: foldersReady,
    error: foldersError,
    refresh: refreshPaperFolders,
    create: createPaperFolder,
    rename: renamePaperFolder,
    remove: deletePaperFolder,
    toggle: togglePaperFolder,
    reorder: reorderPaperFolders,
  } = folderManager
  const paperFoldersRef = useRef(paperFolders)
  paperFoldersRef.current = paperFolders

  const refreshLibrary = useCallback(() => {
    void loadDocuments({ force: true })
    void refreshPaperFolders().catch(() => undefined)
    void loadCourses()
  }, [loadCourses, loadDocuments, refreshPaperFolders])

  const revealPaperFolder = useCallback(
    (folderId: string): boolean => {
      const folder = paperFolders.find((entry) => entry.id === folderId)
      if (!folder) {
        notifyError(t('Search'), t('The target folder no longer exists.'))
        return false
      }
      if (folder.is_collapsed) void togglePaperFolder(folder.id)
      setFilterResetToken((value) => value + 1)
      setHighlightFolderId(folder.id)
      showPanel('files')
      return true
    },
    [notifyError, paperFolders, showPanel, t, togglePaperFolder],
  )

  const clearRequestedFolderParam = useCallback(() => {
    const params = new URLSearchParams(window.location.search)
    if (!params.has('folder')) return
    params.delete('folder')
    const search = params.toString()
    navigate({ search: search ? `?${search}` : '' }, { replace: true })
  }, [navigate])

  useEffect(() => {
    const requestedFolder = requestedFolderRef.current
    if (!requestedFolder || !documentsLoaded || !foldersReady) return
    requestedFolderRef.current = null
    revealPaperFolder(requestedFolder)
    clearRequestedFolderParam()
  }, [clearRequestedFolderParam, documentsLoaded, foldersReady, revealPaperFolder])

  useEffect(() => {
    const previousPreparing = preparingTranslationRef.current
    if (previousPreparing && previousPreparing.documentId !== paperId) {
      previousPreparing.cancelled = true
      preparingTranslationRef.current = null
      stopPaperReaderTranslationRun(previousPreparing.documentId, previousPreparing.runId)
    }
    const cachedTranslations = paperId
      ? {
          ...paperReaderTranslationRunner.getSnapshot(paperId).translations,
          ...(documentTranslationsRef.current[paperId] ?? {}),
        }
      : {}
    if (paperId) documentTranslationsRef.current[paperId] = cachedTranslations
    setMarkdownResult(null)
    setActivePdfHash('')
    setPdfJumpRequest(null)
    setBlockTranslations(cachedTranslations)
    blockTranslationsRef.current = cachedTranslations
    setIsTranslating(false)
    setIsTranslatingBlocks(false)
    setIsTranslatingBlocksElsewhere(paperId ? isPaperReaderBlockQueueActiveElsewhere(paperId) : false)
    setObservedTranslationRun(paperId ? currentTranslationRun(paperId) : null)
    if (!previousPreparing || previousPreparing.documentId !== paperId) {
      setPreparingDocumentId(null)
      preparingTranslationRef.current = null
    }
    setBusyTranslationBlockIds([])
    setFailedTranslationBlocks({})
    // Page state only: the runner keeps the reason of a failure that happened in the background.
    setTranslationError(null)
    setPaperActionError(null)
    setQuotedContext(null)
    setAutoConfirmQuotedContext(false)
    setSelectionNoteDraft(null)
    setSelectedPaperTarget(null)
    setPaperPreviewImage(null)

    if (!paperId || !selectedTaskId || !selectedFileName) return
    if (selectedParseStatus !== 'completed') return

    let cancelled = false
    const deletions = translationDeletionsRef.current[paperId] ?? 0

    void Promise.all([
      apiService.getPaperReaderMarkdownContent(selectedTaskId, selectedFileName),
      apiService
        .getPaperReaderTranslations(selectedTaskId, selectedFileName)
        .then((response) => ({ saved: response.translations ?? {} }), () => null),
    ])
      .then(([content, translationRead]) => {
        if (cancelled) return
        // Translations changed or trashed on this page during the read keep their local result.
        const current = documentTranslationsRef.current[paperId] ?? {}
        const nextTranslations =
          translationRead === null || deletions !== (translationDeletionsRef.current[paperId] ?? 0)
            ? current
            : reconcilePaperTranslations(translationRead.saved, cachedTranslations, current)
        documentTranslationsRef.current[paperId] = nextTranslations
        setBlockTranslations(nextTranslations)
        blockTranslationsRef.current = nextTranslations
        paperReaderTranslationRunner.replaceTranslations(paperId, nextTranslations)
        setMarkdownResult({ paperId, content })
      })
      .catch((cause) => {
        if (!cancelled) setMarkdownResult({ paperId, content: '', failure: { cause } })
      })

    return () => {
      cancelled = true
    }
  }, [paperId, selectedTaskId, selectedFileName, selectedParseStatus, markdownLoadAttempt])

  useEffect(() => {
    if (!pdfUrl) return
    const controller = new AbortController()
    authFetch(pdfUrl, { signal: controller.signal, cache: 'force-cache' }).catch(() => undefined)
    return () => controller.abort()
  }, [pdfUrl])

  // A click translates only a text block that still lacks a translation; its label follows the same rule.
  const canClickTranslate = useCallback(
    (blockId: string) =>
      resolvePaperBlockTarget(blockId, mineruBlockById)?.kind === 'block' &&
      (translationUnitIdsBySourceBlockId.get(blockId) ?? []).some((id) => !blockTranslations[id]?.trim()),
    [blockTranslations, mineruBlockById, translationUnitIdsBySourceBlockId],
  )
  const clickTranslateBlockIds = useMemo(
    () =>
      activePaperTool === 'translate-selection' && !selectedPaperTarget
        ? [...translationUnitIdsBySourceBlockId.keys()].filter(canClickTranslate)
        : [],
    [activePaperTool, canClickTranslate, selectedPaperTarget, translationUnitIdsBySourceBlockId],
  )

  const showTranslations = useCallback((visible: boolean) => {
    setTranslationsVisible(visible)
    savePaperReaderTranslationsVisible(visible)
  }, [])

  useEffect(() => {
    for (const element of selectedContextElementsRef.current) {
      element.classList.remove('reading-contextual-selected')
    }
    const root = markdownBodyRef.current
    const elements =
      selectedPaperTarget && root ? paperBlockElements(root, selectedPaperTarget.blockId) : []
    for (const element of elements) element.classList.add('reading-contextual-selected')
    selectedContextElementsRef.current = elements
    return () => {
      for (const element of elements) element.classList.remove('reading-contextual-selected')
    }
  }, [selectedPaperTarget, lensWorkspace.board, lensWorkspace.notes, markdownContent, mineruBlocks])

  useEffect(() => {
    if (selectedPaperTarget && !mineruBlockById.has(selectedPaperTarget.blockId)) setSelectedPaperTarget(null)
  }, [mineruBlockById, selectedPaperTarget])

  const scrollNoteBlockIntoView = useCallback((blockId: string) => {
    requestAnimationFrame(() => {
      const scrollRoot = markdownScrollRef.current
      const markdownRoot = scrollRoot?.querySelector<HTMLElement>('.markdown-renderer')
      const noteBlock = markdownRoot?.querySelector<HTMLElement>(mineruBlockSelector(blockId))
      if (scrollRoot && noteBlock) centerElementInScrollContainer(scrollRoot, noteBlock)
      if (markdownRoot) {
        flashMineruBlockClick(markdownRoot, blockId)
        requestAnimationFrame(() => flashMineruBlockClick(markdownRoot, blockId))
      }
    })
  }, [])

  // The workspace of the open paper lives on the server; edits are saved debounced against its version.
  useEffect(() => {
    if (!paperId || !selectedTaskId) {
      lensSessionRef.current = null
      setLensSession(null)
      return
    }
    const session = paperReaderLensStore.open(
      selectedTaskId,
      paperId,
      selectedDocumentRef.current?.createdAt ?? '',
    )
    lensSessionRef.current = session
    setLensSession(session)
    return () => {
      paperReaderLensStore.close(session)
      if (lensSessionRef.current === session) lensSessionRef.current = null
    }
  }, [paperId, selectedTaskId])

  // Workspaces a browser kept before they moved to the server are uploaded once per paper; the open paper migrates in its own session.
  useEffect(() => {
    if (documents.length === 0) return
    let cancelled = false
    void (async () => {
      for (const document of documents) {
        if (cancelled) return
        if (document.id === selectedDocumentRef.current?.id || !hasLegacyPaperReaderLensWorkspace(document.id)) continue
        try {
          await migrateLegacyPaperReaderLensWorkspace(
            apiService,
            document.taskId,
            document.id,
            document.createdAt,
          )
        } catch {
          // The browser copy stays until the next visit succeeds.
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [documents])

  const persistLensWorkspace = useCallback(
    (updater: (current: PaperReaderLensWorkspace) => PaperReaderLensWorkspace) => {
      lensSessionRef.current?.edit(updater)
    },
    [],
  )

  const handleRetryLensSave = useCallback(() => {
    void paperReaderLensStore.retryAll()
  }, [])

  const saveLensEdits = useCallback(
    (taskId?: string) => (taskId ? paperReaderLensStore.flush(taskId) : paperReaderLensStore.flushAll()),
    [],
  )

  const handleLensJumpToBlock = useCallback(
    (blockId: string) => {
      const block = mineruBlockById.get(blockId)
      setMobilePanel(null)
      emitMineruBlockSelect(blockId, 'note')
      scrollNoteBlockIntoView(blockId)
      if (!block) return
      pdfJumpRequestIdRef.current += 1
      setPdfJumpRequest({
        page: block.pageIndex + 1,
        blockId,
        requestId: pdfJumpRequestIdRef.current,
      })
    },
    [mineruBlockById, scrollNoteBlockIntoView],
  )

  const handleOpenAnnotation = useCallback(
    (taskId: string, blockId: string | null) => {
      const target = documents.find((document) => document.taskId === taskId)
      if (!target) return
      setPendingBlockJump(blockId ? { taskId, blockId } : null)
      setSelectedDocumentId(target.id)
      setMobilePanel(null)
    },
    [documents],
  )

  // A jump requested from the all-papers list waits until the target paper's layout has loaded.
  useEffect(() => {
    if (!pendingBlockJump || !currentLayout) return
    if (selectedTaskId === pendingBlockJump.taskId && mineruBlockById.has(pendingBlockJump.blockId)) {
      handleLensJumpToBlock(pendingBlockJump.blockId)
    }
    setPendingBlockJump(null)
  }, [currentLayout, handleLensJumpToBlock, mineruBlockById, pendingBlockJump, selectedTaskId])

  const handleRemoveAnnotation = useCallback(
    (annotationId: string) => {
      const removed = lensWorkspace.annotations.find((annotation) => annotation.id === annotationId)
      if (!removed) return
      const { groupId } = editLensHighlights((current) => ({
        ...current,
        annotations: current.annotations.filter((annotation) => annotation.id !== annotationId),
      }))
      if (groupId) track('removed', removed.selectedText, Promise.resolve(groupId))
    },
    [editLensHighlights, lensWorkspace.annotations, track],
  )

  const handleSaveBlockNote = useCallback(
    (blockId: string, text: string) => {
      const previous = lensSessionRef.current?.getSnapshot().workspace.notes[blockId]
      persistLensWorkspace((current) => {
        const notes = { ...current.notes }
        if (text.trim()) {
          notes[blockId] = text
        } else {
          delete notes[blockId]
        }
        return { ...current, notes }
      })
      if (text.trim() || !previous?.trim()) return
      const id = `note-removed-${Date.now()}-${Math.random().toString(36).slice(2)}`
      removedBlockNotesRef.current.set(id, { blockId, text: previous })
      track('note-removed', previous, Promise.resolve(id))
    },
    [persistLensWorkspace, track],
  )

  const handleAddBlockToBoard = useCallback(
    (blockId: string, noteText?: string) => {
      const block = mineruBlockById.get(blockId)
      if (!block) return
      persistLensWorkspace((current) => {
        if (current.board.some((item) => item.blockId === blockId)) return current
        return {
          ...current,
          board: [...current.board, createPaperReaderBoardItem(block, noteText ?? current.notes[blockId])],
        }
      })
    },
    [mineruBlockById, persistLensWorkspace],
  )

  const handleRemoveBoardItem = useCallback(
    (itemId: string) => {
      persistLensWorkspace((current) => ({
        ...current,
        board: current.board.filter((item) => item.id !== itemId),
      }))
    },
    [persistLensWorkspace],
  )

  const handleUnpinBlock = useCallback(
    (blockId: string) => {
      persistLensWorkspace((current) => ({
        ...current,
        board: current.board.filter((item) => item.blockId !== blockId),
      }))
    },
    [persistLensWorkspace],
  )

  const handleMoveBoardItem = useCallback(
    (itemId: string, direction: -1 | 1) => {
      persistLensWorkspace((current) => {
        const index = current.board.findIndex((item) => item.id === itemId)
        const nextIndex = index + direction
        if (index < 0 || nextIndex < 0 || nextIndex >= current.board.length) return current
        const board = [...current.board]
        const [item] = board.splice(index, 1)
        board.splice(nextIndex, 0, item)
        return { ...current, board }
      })
    },
    [persistLensWorkspace],
  )

  const handleUpdateHandoffCard = useCallback(
    (handoff: PaperReaderHandoffCard) => {
      persistLensWorkspace((current) => ({ ...current, handoff }))
    },
    [persistLensWorkspace],
  )

  const handleSaveSelectionNote = useCallback(
    (pinToBoard: boolean) => {
      if (!selectionNoteDraft) return
      setPaperActionError(null)
      const noteText = selectionNoteDraft.noteText.trim()
      let limit: PaperReaderLensLimitKind | null = null
      persistLensWorkspace((current) => {
        // Save into the record the popover opened; the page may have gained translations since.
        const index = selectionNoteDraft.recordId
          ? current.annotations.findIndex((annotation) => annotation.id === selectionNoteDraft.recordId)
          : findPassageIndex(current.annotations, selectionNoteDraft.anchor)
        let next: PaperReaderLensWorkspace
        if (index < 0) {
          const annotation: PaperReaderSelectionAnnotation = {
            id: `selection-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            anchor: selectionNoteDraft.anchor,
            blockIds: selectionNoteDraft.blockIds,
            selectedText: selectionNoteDraft.selectedText,
            selectedHtml: selectionNoteDraft.selectedHtml,
            noteText,
            createdAt: Date.now(),
          }
          next = { ...current, annotations: [...current.annotations, annotation] }
        } else {
          const annotations = [...current.annotations]
          annotations[index] = { ...annotations[index], noteText }
          next = { ...current, annotations }
        }
        limit = paperReaderLensLimitKind(next)
        return limit ? current : next
      })
      if (limit) {
        setPaperActionError(t(LIMIT_MESSAGES[limit]))
        return
      }
      const firstBlockId = selectionNoteDraft.blockIds[0]
      if (pinToBoard && firstBlockId) handleAddBlockToBoard(firstBlockId, noteText)
      setSelectionNoteDraft(null)
      selectionToolbar.clearSelection()
      window.getSelection()?.removeAllRanges()
    },
    [handleAddBlockToBoard, persistLensWorkspace, selectionNoteDraft, selectionToolbar, t],
  )

  // One surface serves one operation: it reads the page as rendered at that moment.
  const readPaperSurface = useCallback((): PaperSelectionSurface | null => {
    const root = markdownBodyRef.current?.querySelector<HTMLElement>('.markdown-renderer')
    if (!root) return null
    return {
      root,
      index: createPaperAnchorIndex(root, mineruBlocks, blockTranslationsRef.current),
      blocksById: mineruBlockById,
    }
  }, [mineruBlockById, mineruBlocks])

  const reportTextOutsideParseResult = useCallback(() => {
    setPaperActionError(t('This text is not part of the parse result, so it cannot be annotated.'))
  }, [t])

  /** Returns whether the selection held text that can carry a highlight. */
  const applyHighlightToSelection = useCallback(
    ({ surface, range, context }: PaperReaderSelectionActionDraft, color: HighlightColor): boolean => {
      clearActionErrors()
      const parts = visibleSelectionRanges(surface, range)
      if (parts.length === 0) {
        reportTextOutsideParseResult()
        return false
      }
      let shouldToggleOff = false
      const { groupId, rejected } = editLensHighlights((current) => {
        const sameColor = current.annotations
          .filter((annotation) => annotation.color === color)
          .map((annotation) => annotation.anchor && surface.index.rangeFromAnchor(annotation.anchor))
          .filter((highlight): highlight is Range => Boolean(highlight))
        shouldToggleOff = parts.every((part) => selectionIsFullyCovered(surface, part, sameColor))
        const annotations = cutHighlights(surface, current.annotations, parts)
        if (shouldToggleOff) return { ...current, annotations }
        for (const part of parts) {
          const highlight = createSelectionAnnotationFromRange(surface, part, { color, createdAt: Date.now() })
          if (!highlight) continue
          const noteIndex = findPassageIndex(
            annotations,
            highlight.anchor,
            surface,
            (annotation) => !annotation.color,
          )
          if (noteIndex < 0) {
            annotations.push(highlight)
            continue
          }
          const { id, noteText, createdAt } = annotations[noteIndex]
          annotations[noteIndex] = { ...highlight, id, noteText, createdAt }
        }
        return { ...current, annotations }
      })
      if (rejected) return false
      if (groupId) track(shouldToggleOff ? 'removed' : 'added', context.text, Promise.resolve(groupId))
      return true
    },
    [clearActionErrors, editLensHighlights, reportTextOutsideParseResult, track],
  )

  const handleMineruBlockClick = useCallback(
    (blockId: string, source: MineruBlockEventSource) => {
      if (ignoreMineruBlockClickRef.current) {
        ignoreMineruBlockClickRef.current = false
        return
      }
      const block = mineruBlockById.get(blockId)
      emitMineruBlockSelect(blockId, source)
      if (!block) return

      if (source === 'note') {
        pdfJumpRequestIdRef.current += 1
        showPanel('pdf')
        setPdfJumpRequest({
          page: block.pageIndex + 1,
          blockId,
          requestId: pdfJumpRequestIdRef.current,
        })
        return
      }

      setMobilePanel(null)
      scrollNoteBlockIntoView(blockId)
    },
    [mineruBlockById, scrollNoteBlockIntoView, showPanel],
  )

  useEffect(() => {
    setReadingPage(undefined)
  }, [selectedDocument?.taskId])

  // Chat citation pills jump the PDF panel to the cited page.
  useEffect(() => {
    const handleCitationJump = (event: Event) => {
      const detail = (event as CustomEvent<{ hash?: string; page?: number }>).detail
      const page = Number(detail?.page)
      if (!page) return
      if (detail?.hash && pdfEntries.some((entry) => entry.hash === detail.hash)) setActivePdfHash(detail.hash)
      pdfJumpRequestIdRef.current += 1
      showPanel('pdf')
      setPdfJumpRequest({ page, requestId: pdfJumpRequestIdRef.current })
    }
    window.addEventListener('citation-jump', handleCitationJump)
    return () => window.removeEventListener('citation-jump', handleCitationJump)
  }, [pdfEntries, showPanel])

  const eraseHighlightRange = useCallback(
    ({ surface, range, context }: PaperReaderSelectionActionDraft): boolean => {
      const parts = visibleSelectionRanges(surface, range)
      const { groupId, rejected } = editLensHighlights((current) => ({
        ...current,
        annotations: cutHighlights(surface, current.annotations, parts),
      }))
      if (rejected) return false
      if (groupId) track('removed', context.text, Promise.resolve(groupId))
      return true
    },
    [editLensHighlights, track],
  )

  const translateSourceBlocks = useCallback(
    (blockIds: string[]) => {
      const document = selectedDocumentRef.current
      if (!document || blockIds.length === 0) return
      showTranslations(true)
      clearActionErrors()
      if (!translationModel) {
        explainMissingTranslationModel()
        return
      }
      const units = translatableMineruBlocks.filter(
        (unit) => blockIds.includes(unit.sourceBlockId) || blockIds.includes(unit.id),
      )
      if (units.length === 0) {
        setTranslationError(t('No translatable text in this block.'))
        return
      }
      paperReaderTranslationRunner.translateBlocks(
        document.id,
        units.map((unit) => unit.id),
        { model: translationModel, provider: translationProvider },
      )
    },
    [
      clearActionErrors,
      explainMissingTranslationModel,
      showTranslations,
      t,
      translatableMineruBlocks,
      translationModel,
      translationProvider,
    ],
  )

  const handleTranslateBlock = useCallback(
    (blockId: string) => translateSourceBlocks([blockId]),
    [translateSourceBlocks],
  )

  const clearPaperSelection = useCallback(() => {
    selectionToolbar.clearSelection()
    window.getSelection()?.removeAllRanges()
  }, [selectionToolbar])

  const closeSelectionNotePopover = useCallback(() => {
    setSelectionNoteDraft(null)
    clearPaperSelection()
  }, [clearPaperSelection])

  const selectionNoteAnnotation = selectionNoteDraft?.recordId
    ? lensWorkspace.annotations.find((annotation) => annotation.id === selectionNoteDraft.recordId)
    : undefined

  const handleDeleteSelectionAnnotation = useCallback(() => {
    if (!selectionNoteAnnotation) return
    handleRemoveAnnotation(selectionNoteAnnotation.id)
    closeSelectionNotePopover()
  }, [closeSelectionNotePopover, handleRemoveAnnotation, selectionNoteAnnotation])

  useEffect(() => {
    const picked = selectionToolbar.selection
    if (!picked) return
    const position = getSelectionNotePosition(picked.range, document.body)
    setSelectionNoteDraft((current) => {
      if (!current || (current.top === position.top && current.left === position.left)) return current
      return { ...current, top: position.top, left: position.left }
    })
  }, [selectionToolbar.selection])

  const selectionDraftFromState = useCallback((): PaperReaderSelectionActionDraft | null => {
    const picked = selectionToolbar.selection
    const surface = picked && readPaperSurface()
    return surface ? buildPaperSelectionDraft(surface, picked.range) : null
  }, [readPaperSurface, selectionToolbar.selection])

  const openSelectionNoteDraft = useCallback(
    (draft: PaperReaderSelectionActionDraft) => {
      clearActionErrors()
      if (!draft.anchor) {
        reportTextOutsideParseResult()
        return
      }
      const existing =
        lensWorkspace.annotations[findPassageIndex(lensWorkspace.annotations, draft.anchor, draft.surface)]
      setSelectionNoteDraft({
        anchor: draft.anchor,
        recordId: existing?.id,
        blockIds: draft.blockIds,
        selectedHtml: draft.selectedHtml,
        selectedText: draft.context.text,
        noteText: existing?.noteText ?? '',
        top: draft.notePosition.top,
        left: draft.notePosition.left,
      })
    },
    [clearActionErrors, lensWorkspace.annotations, reportTextOutsideParseResult],
  )

  const attachContextToChat = useCallback(
    (context: QuotedContext) => {
      setAutoConfirmQuotedContext(true)
      setQuotedContext(context)
      setQuotedContextVersion((version) => version + 1)
      showPanel('chat')
    },
    [showPanel],
  )

  const addSelectionToChat = useCallback(
    (draft: PaperReaderSelectionActionDraft) => {
      attachContextToChat(draft.context)
      clearPaperSelection()
    },
    [attachContextToChat, clearPaperSelection],
  )

  const blockContext = useCallback((target: PaperBlockTarget): QuotedContext => {
    if (target.kind === 'table') {
      const text = target.block.text.replace(/\s+/g, ' ').trim() || `Table on page ${target.block.pageIndex + 1}`
      return { html: target.block.html?.trim() || `<p>${text}</p>`, text }
    }
    if (target.kind === 'figure') {
      const text =
        target.block.text.replace(/\s+/g, ' ').trim() ||
        target.block.imagePath ||
        `Figure on page ${target.block.pageIndex + 1}`
      return { html: `<p>${text}</p>`, text }
    }
    const text = target.block.text.replace(/\s+/g, ' ').trim()
    return { html: target.block.html?.trim() || `<p>${text}</p>`, text }
  }, [])

  const figureImageForBlock = useCallback(
    (blockId: string): ImagePreviewSource | null => {
      const root = markdownBodyRef.current?.querySelector<HTMLElement>('.markdown-renderer')
      const block = mineruBlockById.get(blockId)
      if (!root) return null
      const element = paperBlockElements(root, blockId)[0]
      const image = element?.querySelector<HTMLImageElement>('img')
      const sourceUrl = block?.imagePath
        ? `${paperReaderBaseImagePath}${block.imagePath.replace(/^\/?(?:\.\/)?/, '')}`
        : image?.dataset.authImageSrc || undefined
      const src = image?.currentSrc || image?.src || sourceUrl || ''
      if (!src) return null
      return {
        src,
        alt: image?.alt || block?.text || undefined,
        blockId,
        opener: image ?? null,
        sourceUrl: sourceUrl || undefined,
      }
    },
    [mineruBlockById, paperReaderBaseImagePath],
  )

  const openFigurePreview = useCallback(
    (blockId: string) => {
      const preview = figureImageForBlock(blockId)
      if (preview) setPaperPreviewImage(preview)
    },
    [figureImageForBlock],
  )

  const openPaperImagePreview = useCallback((image: ImagePreviewSource) => {
    setPaperPreviewImage(image)
  }, [])

  const resolvePaperPreviewOpener = useCallback((image: ImagePreviewSource): HTMLElement | null => {
    const markdownRoot = markdownBodyRef.current
    if (image.blockId) {
      const blockRoot = markdownRoot ? paperBlockElements(markdownRoot, image.blockId)[0] : null
      const blockImage = blockRoot?.querySelector<HTMLImageElement>('img')
      if (blockImage) return blockImage
      for (const button of Array.from(document.querySelectorAll<HTMLElement>('[data-image-preview-block]'))) {
        if (button.dataset.imagePreviewBlock === image.blockId) return button
      }
    }
    const inMarkdown = findPreviewImageInRoot(markdownRoot, image)
    if (inMarkdown) return inMarkdown
    for (const root of Array.from(document.querySelectorAll<HTMLElement>('[data-paper-lens-image-root]'))) {
      const lensImage = findPreviewImageInRoot(root, image)
      if (lensImage) return lensImage
    }
    return null
  }, [])

  const handleMarkdownMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    pointerDownRef.current = { x: event.clientX, y: event.clientY }
  }, [])

  const handleMarkdownMouseUp = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    const pressed = pointerDownRef.current
    pointerDownRef.current = null
    // A click on already-selected text still reports a selection here, so a drag also has to have moved.
    const dragged =
      pressed !== null && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > DRAG_THRESHOLD_PX
    const root = markdownBodyRef.current?.querySelector<HTMLElement>('.markdown-renderer')
    if (!root) return
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || !selection.rangeCount) return
    const range = selection.getRangeAt(0)
    // The browser still sends `click` after a drag. The selection owns the gesture, whatever the tool.
    if (dragged && selection.toString().trim() && range.intersectsNode(root)) {
      dragSelectedRef.current = true
      window.setTimeout(() => {
        dragSelectedRef.current = false
      }, 0)
    }
    // Translate acts on clicks; a dragged selection stays for the floating bar.
    if (activePaperTool === 'select' || activePaperTool === 'translate-selection') return
    const surface = readPaperSurface()
    const draft = surface && buildPaperSelectionDraft(surface, range)
    if (!draft) return
    if (activePaperTool === 'highlight') {
      const applied =
        highlightChoice === 'eraser'
          ? eraseHighlightRange(draft)
          : applyHighlightToSelection(draft, highlightChoice)
      // A selection that cannot be highlighted stays, ready to copy or quote.
      if (!applied) return
      clearPaperSelection()
      return
    }
    if (activePaperTool === 'annotate') {
      openSelectionNoteDraft(draft)
      return
    }
    if (activePaperTool === 'add-to-chat') {
      addSelectionToChat(draft)
    }
  }, [
    activePaperTool,
    addSelectionToChat,
    applyHighlightToSelection,
    clearPaperSelection,
    eraseHighlightRange,
    highlightChoice,
    openSelectionNoteDraft,
    readPaperSurface,
  ])

  const handleMarkdownClickCapture = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const root = markdownBodyRef.current?.querySelector<HTMLElement>('.markdown-renderer')
      if (!root) return
      const target = event.target instanceof Element ? event.target : null
      if (!target || !root.contains(target)) return
      if (dragSelectedRef.current && !target.closest('button, a, textarea, input, select')) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      const modelTarget = resolvePaperTargetFromEvent(target, root, mineruBlockById)
      if (!modelTarget) {
        if (selectedPaperTarget) setSelectedPaperTarget(null)
        return
      }
      if (modelTarget.kind === 'figure' || modelTarget.kind === 'table') {
        if (target.closest('button, a, textarea, input, select')) return
        ignoreMineruBlockClickRef.current = true
        window.setTimeout(() => {
          ignoreMineruBlockClickRef.current = false
        }, 0)
        window.setTimeout(() => setSelectedPaperTarget(modelTarget), 0)
        return
      }
      if (selectedPaperTarget) setSelectedPaperTarget(null)
      if (activePaperTool === 'select') return
      if (target.closest('button, a, textarea, input, select')) return
      // Text that is already translated (or never translatable) keeps the jump to the PDF.
      if (activePaperTool === 'translate-selection' && !canClickTranslate(modelTarget.blockId)) return
      event.preventDefault()
      event.stopPropagation()
      ignoreMineruBlockClickRef.current = true
      window.setTimeout(() => {
        ignoreMineruBlockClickRef.current = false
      }, 0)
      if (activePaperTool === 'translate-selection') {
        translateSourceBlocks([modelTarget.blockId])
        return
      }
      const rendered = renderedBlockRange(root, modelTarget.blockId)
      if (!rendered) return
      const surface = readPaperSurface()
      if (!surface) return
      const parts = visibleSelectionRanges(surface, rendered)
      const draft = buildPaperSelectionDraft(surface, parts.length === 1 ? parts[0] : rendered)
      if (!draft) return
      if (activePaperTool === 'highlight') {
        const applied =
          highlightChoice === 'eraser' ? eraseHighlightRange(draft) : applyHighlightToSelection(draft, highlightChoice)
        if (applied) clearPaperSelection()
        return
      }
      if (activePaperTool === 'annotate') {
        openSelectionNoteDraft(draft)
        return
      }
      if (activePaperTool === 'add-to-chat') {
        addSelectionToChat(draft)
      }
    },
    [
      activePaperTool,
      addSelectionToChat,
      applyHighlightToSelection,
      canClickTranslate,
      clearPaperSelection,
      eraseHighlightRange,
      highlightChoice,
      mineruBlockById,
      openSelectionNoteDraft,
      readPaperSurface,
      selectedPaperTarget,
      translateSourceBlocks,
    ],
  )

  const getVisibleTranslationBlockIds = useCallback((): string[] => {
    const scrollRoot = markdownScrollRef.current
    const markdownRoot = scrollRoot?.querySelector<HTMLElement>('.markdown-renderer')
    if (!scrollRoot || !markdownRoot) return []

    const rootRect = scrollRoot.getBoundingClientRect()
    const visibleIds = new Set<string>()
    markdownRoot.querySelectorAll<HTMLElement>('[data-mineru-block-id]').forEach((element) => {
      const blockId = element.dataset.mineruBlockId
      const translationIds = blockId ? translationUnitIdsBySourceBlockId.get(blockId) : null
      if (!translationIds?.length) return
      const rect = element.getBoundingClientRect()
      if (rect.bottom >= rootRect.top && rect.top <= rootRect.bottom) {
        translationIds.forEach((translationId) => visibleIds.add(translationId))
      }
    })

    return translatableBlockIds.filter((blockId) => visibleIds.has(blockId))
  }, [translatableBlockIds, translationUnitIdsBySourceBlockId])

  const addTranslationPrefetchBlocks = useCallback(
    (blockIds: string[]): string[] => {
      const next = new Set(blockIds)
      const lastVisibleIndex = Math.max(...blockIds.map((blockId) => translatableBlockIds.indexOf(blockId)), -1)
      const startIndex = lastVisibleIndex >= 0 ? lastVisibleIndex + 1 : 0
      for (const blockId of translatableBlockIds.slice(startIndex, startIndex + TRANSLATION_PREFETCH_BLOCKS)) {
        next.add(blockId)
      }
      return translatableBlockIds.filter((blockId) => next.has(blockId))
    },
    [translatableBlockIds],
  )

  const queueViewportTranslations = useCallback(() => {
    const documentId = selectedDocumentRef.current?.id
    if (!documentId) return
    const visibleIds = getVisibleTranslationBlockIds()
    paperReaderTranslationRunner.enqueuePriority(addTranslationPrefetchBlocks(visibleIds), documentId)
  }, [addTranslationPrefetchBlocks, getVisibleTranslationBlockIds])

  useEffect(() => {
    if (!isTranslating) return
    const scrollRoot = markdownScrollRef.current
    if (!scrollRoot) return

    let frameId = 0
    const scheduleQueue = () => {
      cancelAnimationFrame(frameId)
      frameId = requestAnimationFrame(queueViewportTranslations)
    }

    scheduleQueue()
    scrollRoot.addEventListener('scroll', scheduleQueue, { passive: true })
    window.addEventListener('resize', scheduleQueue)
    return () => {
      cancelAnimationFrame(frameId)
      scrollRoot.removeEventListener('scroll', scheduleQueue)
      window.removeEventListener('resize', scheduleQueue)
    }
  }, [isTranslating, queueViewportTranslations, markdownContent, selectedDocument?.id])

  useEffect(() => {
    if (!selectedDocument || translatableMineruBlocks.length === 0) return
    const translations = documentTranslationsRef.current[selectedDocument.id] ?? blockTranslationsRef.current
    paperReaderTranslationRunner.setDocumentContext(selectedDocument, translatableMineruBlocks, translations)
  }, [selectedDocument, translatableMineruBlocks])

  // The one way a later read of saved translations reaches the page: it applies only while its request
  // is still wanted and the translations were not trashed meanwhile, and blocks that changed here
  // during the read keep their newer value.
  const refreshPaperTranslations = useCallback(
    async (document: PaperDocumentView, isWanted: () => boolean = () => true): Promise<void> => {
      const deletions = translationDeletionsRef.current[document.id] ?? 0
      const before = documentTranslationsRef.current[document.id] ?? {}
      const response = await apiService.getPaperReaderTranslations(document.taskId, document.fileName)
      if (!isWanted() || deletions !== (translationDeletionsRef.current[document.id] ?? 0)) return
      const current = documentTranslationsRef.current[document.id] ?? {}
      const next = reconcilePaperTranslations(response.translations ?? {}, before, current)
      documentTranslationsRef.current[document.id] = next
      if (selectedDocumentRef.current?.id === document.id) {
        blockTranslationsRef.current = next
        setBlockTranslations(next)
      }
      paperReaderTranslationRunner.replaceTranslations(document.id, next)
    },
    [],
  )

  const handleTranslationRunHostChange = useCallback(
    (documentId: string, run: PaperReaderTranslationRun | null) => {
      const preparing = preparingTranslationRef.current
      if (preparing?.documentId === documentId && (!run || run.runId !== preparing.runId)) {
        preparing.cancelled = true
        preparingTranslationRef.current = null
        if (translationReaderMountedRef.current) {
          setPreparingDocumentId((current) => (current === documentId ? null : current))
        }
      }
      if (!translationReaderMountedRef.current) return
      if (selectedDocumentRef.current?.id !== documentId) return
      setObservedTranslationRun(run)
    },
    [],
  )

  useEffect(() => {
    translationReaderMountedRef.current = true
    return () => {
      translationReaderMountedRef.current = false
      for (const waiting of waitingTranslationRunsRef.current.values()) waiting.controller.abort()
      waitingTranslationRunsRef.current.clear()
      const preparing = preparingTranslationRef.current
      if (preparing) {
        preparing.cancelled = true
        preparingTranslationRef.current = null
        stopPaperReaderTranslationRun(preparing.documentId, preparing.runId)
      }
    }
  }, [])

  // Stops, finishes, retries and model changes on another page reach this paper's state.
  useEffect(() => {
    const documentId = selectedDocumentId
    if (!documentId) return
    const unsubscribeHost = subscribePaperReaderTranslationRunHost(documentId, (run) => {
      handleTranslationRunHostChange(documentId, run)
    })
    const unsubscribeBlockQueues = subscribePaperReaderBlockQueues(() => {
      setIsTranslatingBlocksElsewhere(isPaperReaderBlockQueueActiveElsewhere(documentId))
    })
    const unsubscribeStorage = subscribePaperReaderTranslationRun(documentId, (run) => {
      handleTranslationRunHostChange(documentId, run)
      const document = selectedDocumentRef.current
      if (document?.id !== documentId) return
      if (run) {
        // A retry on another page can resolve a local failure before the full-text run ends.
        if (!hasPaperReaderTranslationRun(documentId)) return
        const { blockFailures } = paperReaderTranslationRunner.getSnapshot(documentId)
        if (Object.keys(blockFailures).every((blockId) => run.failures[blockId])) return
      }
      void refreshPaperTranslations(document).catch(() => undefined)
    })
    return () => {
      unsubscribeHost()
      unsubscribeBlockQueues()
      unsubscribeStorage()
    }
  }, [handleTranslationRunHostChange, selectedDocumentId, refreshPaperTranslations])

  const followTranslationRun = useCallback(
    async (
      document: PaperDocumentView,
      run: PaperReaderTranslationRun,
      blocks: PaperReaderTranslationUnit[],
      blockIds: string[],
    ): Promise<void> => {
      const documentId = document.id
      if (hasPaperReaderTranslationRun(documentId) || waitingTranslationRunsRef.current.has(documentId)) return
      const controller = new AbortController()
      const waiting = { runId: run.runId, controller }
      waitingTranslationRunsRef.current.set(documentId, waiting)
      const unsubscribeRecord = subscribePaperReaderTranslationRun(documentId, (current) => {
        if (!current || current.runId !== run.runId) controller.abort()
      })
      let lock: PaperReaderTranslationRunLock | null = null
      try {
        lock = await waitForPaperReaderTranslationRunLock(documentId, controller.signal)
      } finally {
        unsubscribeRecord()
        if (waitingTranslationRunsRef.current.get(documentId) === waiting) {
          waitingTranslationRunsRef.current.delete(documentId)
        }
      }
      if (controller.signal.aborted || !lock) {
        lock?.release()
        return
      }
      if (hasPaperReaderTranslationRun(documentId)) {
        lock.release()
        return
      }
      const current = readPaperReaderTranslationRun(documentId)
      if (!current || current.runId !== run.runId) {
        lock.release()
        if (selectedDocumentRef.current?.id === documentId) {
          setObservedTranslationRun(current)
          void refreshPaperTranslations(document).catch(() => undefined)
        }
        return
      }
      const held = holdPaperReaderTranslationRun(documentId, current, lock)
      if (selectedDocumentRef.current?.id === documentId) setObservedTranslationRun(current)
      // A page taking over rereads what is stored before continuing the missing blocks.
      await refreshPaperTranslations(document, () => isHeldPaperReaderTranslationRun(documentId, current.runId)).catch(
        () => undefined,
      )
      if (!isHeldPaperReaderTranslationRun(documentId, current.runId)) return
      const still = readPaperReaderTranslationRun(documentId)
      if (!still || still.runId !== current.runId) {
        stopPaperReaderTranslationRun(documentId, current.runId)
        return
      }
      const initialTranslations = documentTranslationsRef.current[documentId] ?? {}
      const missingBlockIds = blockIds.filter((blockId) => !initialTranslations[blockId]?.trim())
      if (missingBlockIds.length === 0) {
        held.stop()
        return
      }
      const priorityBlockIds =
        selectedDocumentRef.current?.id === documentId
          ? addTranslationPrefetchBlocks(getVisibleTranslationBlockIds())
          : undefined
      held.markStarted()
      paperReaderTranslationRunner.start({
        document,
        blocks,
        initialTranslations,
        model: still.model,
        provider: still.provider,
        priorityBlockIds,
        failures: still.failures,
        mayDispatch: () => readPaperReaderTranslationRun(documentId)?.runId === current.runId,
      })
    },
    [addTranslationPrefetchBlocks, getVisibleTranslationBlockIds, refreshPaperTranslations],
  )

  // Translation anchors are placed against the latest saved translations: the reader waits for this
  // page's translation work, then rereads the saved translations before judging the anchors.
  const handleExportPaperAnnotations = useCallback(() => {
    if (!selectedDocument || exportingAnnotationsRef.current) return
    const taskId = selectedDocument.taskId
    const title = selectedDocument.title
    exportingAnnotationsRef.current = true
    clearActionErrors()
    void (async () => {
      try {
        if (!(await paperReaderLensStore.flush(taskId))) {
          setPaperActionError(
            t('Some annotations are not saved yet, so nothing was exported. Retry saving, then export again.'),
          )
          return
        }
        const stored = await apiService.getPaperReaderLensWorkspace(taskId)
        const workspace = normalizePaperReaderLensWorkspace(stored.workspace)
        if (hasTranslationAnchor(workspace.annotations)) {
          await paperReaderTranslationRunner.whenSettled(selectedDocument.id)
          try {
            await refreshPaperTranslations(selectedDocument)
          } catch (failure) {
            reportActionFailure(
              failure,
              t(
                'Could not read the translations these annotations belong to, so nothing was exported. Please try again.',
              ),
            )
            return
          }
        }
        const pageByBlockId = Object.fromEntries(mineruBlocks.map((block) => [block.id, block.pageIndex + 1]))
        downloadPaperAnnotationsMarkdown(
          [
            {
              title,
              annotations: workspace.annotations,
              notes: workspace.notes,
              pageByBlockId,
              lostAnnotationIds: lostAnnotationIdsFor(
                workspace.annotations,
                Boolean(currentLayout),
                mineruBlockById,
                documentTranslationsRef.current[selectedDocument.id] ?? {},
              ),
            },
          ],
          title,
        )
      } catch (failure) {
        reportActionFailure(
          failure,
          t('Could not read the saved annotations, so nothing was exported. Please try again.'),
        )
      } finally {
        exportingAnnotationsRef.current = false
      }
    })()
  }, [
    clearActionErrors,
    currentLayout,
    mineruBlockById,
    mineruBlocks,
    refreshPaperTranslations,
    reportActionFailure,
    selectedDocument,
    t,
  ])

  const notifyTrash = useTrashUndo()

  const retranslateBlockLabel = useCallback((blockId: string) => t('Retranslate block {{id}}', { id: blockId }), [t])

  const handleRetranslateBlock = useCallback(
    (blockId: string) => {
      const document = selectedDocumentRef.current
      if (!document) return
      showTranslations(true)
      clearActionErrors()
      if (!translationModel) {
        explainMissingTranslationModel()
        return
      }
      paperReaderTranslationRunner.retranslateBlock(document.id, blockId, {
        model: translationModel,
        provider: translationProvider,
      })
    },
    [
      clearActionErrors,
      explainMissingTranslationModel,
      showTranslations,
      translationModel,
      translationProvider,
    ],
  )

  const cancelTranslationRun = useCallback((documentId: string) => {
    const preparing = preparingTranslationRef.current
    if (preparing?.documentId === documentId) {
      preparing.cancelled = true
      preparingTranslationRef.current = null
      setPreparingDocumentId(null)
    }
    const waiting = waitingTranslationRunsRef.current.get(documentId)
    if (waiting) {
      waiting.controller.abort()
      waitingTranslationRunsRef.current.delete(documentId)
    }
    stopAllPaperReaderTranslation(documentId)
    // Storage events reach only the other pages.
    if (selectedDocumentRef.current?.id === documentId) {
      setIsTranslatingBlocksElsewhere(isPaperReaderBlockQueueActiveElsewhere(documentId))
    }
  }, [])

  const handleDeleteTranslations = async () => {
    const document = translationToDelete
    if (!document || isDeletingTranslations) return
    setIsDeletingTranslations(true)
    clearActionErrors()
    try {
      const { trash_id } = await apiService.deletePaperReaderTranslations(document.taskId, document.fileName)
      translationDeletionsRef.current[document.id] = (translationDeletionsRef.current[document.id] ?? 0) + 1
      documentTranslationsRef.current[document.id] = {}
      cancelTranslationRun(document.id)
      paperReaderTranslationRunner.clearTranslations(document.id)
      if (selectedDocumentRef.current?.id === document.id) {
        blockTranslationsRef.current = {}
        setBlockTranslations({})
        setBusyTranslationBlockIds([])
        setFailedTranslationBlocks({})
        setIsTranslating(false)
        setObservedTranslationRun(null)
      }
      notifyTrash('translation', trash_id, t('Translations of "{{title}}"', { title: document.title }), () =>
        refreshPaperTranslations(document),
      )
      setTranslationToDelete(null)
    } catch (failure) {
      setTranslationError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setIsDeletingTranslations(false)
    }
  }

  const handleStartTranslation = useCallback(() => {
    const document = selectedDocument
    if (
      !document ||
      !translationModel ||
      translatableMineruBlocks.length === 0 ||
      isFullTextRunning ||
      preparingTranslationRef.current?.documentId === document.id
    ) {
      return
    }
    const documentId = document.id
    const sharedRun = isPaperReaderTranslationRunShared()
    if (sharedRun && readPaperReaderTranslationRun(documentId)) return

    const run = createPaperReaderTranslationRun(translationModel, translationProvider)
    // Progress and Stop show from the click; reading the saved translations takes a round trip.
    const preparing = { documentId, runId: run.runId, cancelled: false }
    preparingTranslationRef.current = preparing
    setPreparingDocumentId(documentId)
    clearActionErrors()
    // Without a shared record the run stays tracked in this page's memory.
    const shared = sharedRun && writePaperReaderTranslationRun(documentId, run)
    if (selectedDocumentRef.current?.id === documentId) setObservedTranslationRun(run)
    const clearPreparing = () => {
      if (preparingTranslationRef.current !== preparing) return
      preparing.cancelled = true
      preparingTranslationRef.current = null
      if (translationReaderMountedRef.current) {
        setPreparingDocumentId((current) => (current === documentId ? null : current))
      }
    }
    const stopHeld = (held: HeldPaperReaderTranslationRun) => {
      if (!isHeldPaperReaderTranslationRun(documentId, held.runId)) return
      held.stop()
    }

    void (async () => {
      const lock = shared ? await acquirePaperReaderTranslationRunLock(documentId) : null
      if (preparing.cancelled || preparingTranslationRef.current !== preparing) {
        lock?.release()
        clearPreparing()
        return
      }
      if (shared && !lock) {
        endPaperReaderTranslationRun(documentId, run.runId)
        clearPreparing()
        if (selectedDocumentRef.current?.id === documentId) {
          setObservedTranslationRun(currentTranslationRun(documentId))
        }
        return
      }
      if (shared && readPaperReaderTranslationRun(documentId)?.runId !== run.runId) {
        lock?.release()
        clearPreparing()
        if (selectedDocumentRef.current?.id === documentId) {
          setObservedTranslationRun(currentTranslationRun(documentId))
        }
        return
      }
      const held = holdPaperReaderTranslationRun(documentId, run, lock)
      // Local translations are enough to start from when the saved ones cannot be read.
      await refreshPaperTranslations(document, () => isHeldPaperReaderTranslationRun(documentId, run.runId)).catch(
        () => undefined,
      )
      if (
        preparing.cancelled ||
        preparingTranslationRef.current !== preparing ||
        !isHeldPaperReaderTranslationRun(documentId, run.runId)
      ) {
        clearPreparing()
        stopHeld(held)
        return
      }
      let source = run
      if (shared) {
        const still = readPaperReaderTranslationRun(documentId)
        if (!still || still.runId !== run.runId) {
          clearPreparing()
          stopHeld(held)
          if (selectedDocumentRef.current?.id === documentId) setObservedTranslationRun(still)
          return
        }
        source = still
      }
      clearPreparing()
      if (selectedDocumentRef.current?.id !== documentId) {
        stopHeld(held)
        return
      }

      const initialTranslations = documentTranslationsRef.current[documentId] ?? {}
      const missingBlockIds = translatableBlockIds.filter((blockId) => !initialTranslations[blockId]?.trim())
      if (missingBlockIds.length === 0) {
        held.stop()
        return
      }

      const priorityBlockIds = addTranslationPrefetchBlocks(getVisibleTranslationBlockIds())
      held.markStarted()
      paperReaderTranslationRunner.start({
        document,
        blocks: translatableMineruBlocks,
        initialTranslations,
        model: source.model,
        provider: source.provider,
        priorityBlockIds,
        failures: source.failures,
        mayDispatch: shared
          ? () => readPaperReaderTranslationRun(documentId)?.runId === run.runId
          : () => isHeldPaperReaderTranslationRun(documentId, run.runId),
      })
    })()
  }, [
    addTranslationPrefetchBlocks,
    clearActionErrors,
    getVisibleTranslationBlockIds,
    isFullTextRunning,
    refreshPaperTranslations,
    selectedDocument,
    translationModel,
    translationProvider,
    translatableBlockIds,
    translatableMineruBlocks,
  ])

  const handleStopTranslation = useCallback(() => {
    const document = selectedDocumentRef.current
    if (!document) return
    cancelTranslationRun(document.id)
    if (selectedDocumentRef.current?.id === document.id) {
      setObservedTranslationRun(currentTranslationRun(document.id))
    }
  }, [cancelTranslationRun])

  const handleSelectTranslationModel = useCallback(
    (modelId: string, provider: string) => {
      translationSelection.select(modelId, provider)
      const document = selectedDocumentRef.current
      if (!document) return
      paperReaderTranslationRunner.updateExecutionConfig(document.id, { model: modelId, provider })
      if (updateHeldPaperReaderTranslationRunSource(document.id, modelId, provider)) return
      const current = readPaperReaderTranslationRun(document.id)
      if (!current) return
      const next = { ...current, model: modelId, provider }
      writePaperReaderTranslationRun(document.id, next)
      if (selectedDocumentRef.current?.id === document.id) setObservedTranslationRun(next)
    },
    [translationSelection.select],
  )

  useEffect(() => {
    if (!selectedDocument || translatableMineruBlocks.length === 0) return
    const run = observedTranslationRun
    if (!run) return
    const resumeKey = `${selectedDocument.id}:${run.runId}`
    if (autoResumedTranslationDocumentIdsRef.current.has(resumeKey)) return
    if (isTranslating || paperReaderTranslationRunner.getSnapshot(selectedDocument.id).isTranslating) return
    if (hasPaperReaderTranslationRun(selectedDocument.id)) return
    if (waitingTranslationRunsRef.current.has(selectedDocument.id)) return
    if (preparingTranslationRef.current?.documentId === selectedDocument.id) return
    // While the catalog loads, or after a failed read, the record waits for a later refresh.
    if (catalog.status !== 'ready') return
    autoResumedTranslationDocumentIdsRef.current.add(resumeKey)
    if (!isTranslationRunSourceAvailable(run)) {
      endPaperReaderTranslationRun(selectedDocument.id, run.runId)
      setObservedTranslationRun(null)
      return
    }
    void followTranslationRun(selectedDocument, run, translatableMineruBlocks, translatableBlockIds)
  }, [
    catalog.status,
    followTranslationRun,
    isTranslating,
    isTranslationRunSourceAvailable,
    observedTranslationRun,
    selectedDocument,
    translatableBlockIds,
    translatableMineruBlocks,
  ])

  const handlePaperUploaded = useCallback(
    (item: PaperReaderUploadResponse, target: PaperUploadTarget) => {
      const document = toPaperDocument(item)
      setDocuments((current) => [document, ...current.filter((existing) => existing.id !== document.id)])
      setSelectedDocumentId(document.id)
      showPdfAfterSelection()
      setParseProgressByTaskId({})
      setParseRetryError(null)

      const targetFolderId = target.folderId ?? null
      const landedFolderId = document.folderId
      // Show the folder the paper actually landed in, so a collapsed destination opens as well.
      if (landedFolderId) {
        const folder = paperFoldersRef.current.find((entry) => entry.id === landedFolderId)
        if (folder?.is_collapsed) {
          // A batch of dropped files lands together; remember the requested expand so the next
          // file in the same render sees it and does not toggle the folder back.
          paperFoldersRef.current = paperFoldersRef.current.map((entry) =>
            entry.id === folder.id ? { ...entry, is_collapsed: false } : entry,
          )
          void togglePaperFolder(folder.id)
        }
      }
      if (landedFolderId === targetFolderId) return
      // The target may have been deleted in another tab, so the notice follows the saved folder list.
      void refreshPaperFolders()
        .catch(() => paperFoldersRef.current)
        .then((saved) => {
          const targetExists = targetFolderId === null || saved.some((entry) => entry.id === targetFolderId)
          notifyInfo(
            t('Upload PDF'),
            targetExists
              ? t('This paper is already in your library and stays where it was.')
              : t('The selected folder is no longer available, so the paper was added to the top level.'),
          )
        })
    },
    [notifyInfo, refreshPaperFolders, showPdfAfterSelection, t, togglePaperFolder],
  )

  const handleDropPaperFiles = useCallback(
    async (files: File[], target: PaperUploadTarget) => {
      const pdfFiles = files.filter((file) => file.name.toLowerCase().endsWith('.pdf'))
      if (pdfFiles.length === 0) return
      setDocumentFailure(null)
      let failure: unknown
      for (const pdfFile of pdfFiles) {
        try {
          const response = await apiService.uploadPaperReaderDocument({
            pdfFile,
            displayName: pdfFile.name.replace(/\.pdf$/i, ''),
            target,
          })
          handlePaperUploaded(response, target)
        } catch (cause) {
          failure = cause
        }
      }
      if (failure !== undefined) setDocumentFailure({ action: 'Failed to upload PDF.', cause: failure })
    },
    [handlePaperUploaded],
  )

  const handleRetryPaperParse = useCallback(async (document: PaperDocumentView) => {
    const attemptId = ++retryParseSequenceRef.current
    retryParseAttemptsRef.current.set(document.id, attemptId)
    setRetryingParseDocumentIds((current) =>
      current.includes(document.id) ? current : [...current, document.id],
    )
    if (selectedDocumentIdRef.current === document.id) {
      setParseRetryError(null)
    }
    try {
      const response = await apiService.retryPaperReaderParse(document.taskId)
      if (retryParseAttemptsRef.current.get(document.id) !== attemptId) return
      setDocuments((current) =>
        current.map((item) =>
          item.id === document.id
            ? { ...item, parseStatus: 'parsing', parseError: null, parseTaskId: response.task_id }
            : item,
        ),
      )
      setParseProgressByTaskId((current) => {
        const next = { ...current }
        if (document.parseTaskId) delete next[document.parseTaskId]
        next[response.task_id] = { taskId: response.task_id, step: 'uploading', progress: 0 }
        return next
      })
      if (selectedDocumentIdRef.current === document.id) {
        showPdfAfterSelection()
      }
    } catch (error) {
      if (retryParseAttemptsRef.current.get(document.id) !== attemptId) return
      if (selectedDocumentIdRef.current === document.id) {
        const message = error instanceof Error ? error.message : error
        setParseRetryError(typeof message === 'string' && message ? message : 'Failed to retry parsing.')
      }
    } finally {
      if (retryParseAttemptsRef.current.get(document.id) === attemptId) {
        retryParseAttemptsRef.current.delete(document.id)
        setRetryingParseDocumentIds((current) => current.filter((id) => id !== document.id))
      }
    }
  }, [showPdfAfterSelection])

  useEffect(() => {
    if (parsingTargets.length === 0) return
    let cancelled = false
    const controllers: AbortController[] = []
    const timers = new Set<ReturnType<typeof setTimeout>>()

    const clearProgress = (taskId: string) => {
      setParseProgressByTaskId((current) => {
        if (!(taskId in current)) return current
        const next = { ...current }
        delete next[taskId]
        return next
      })
    }

    const updateDocument = (documentId: string, parseTaskId: string, patch: Partial<PaperDocumentView>) => {
      setDocuments((current) =>
        current.map((document) =>
          document.id === documentId && document.parseTaskId === parseTaskId
            ? { ...document, ...patch }
            : document,
        ),
      )
    }

    for (const target of parsingTargets) {
      if (!target.parseTaskId) {
        setDocuments((current) =>
          current.map((document) =>
            document.id === target.documentId && document.parseStatus === 'parsing'
              ? { ...document, parseStatus: 'failed', parseError: MISSING_PARSE_TASK_ERROR }
              : document,
          ),
        )
        continue
      }
      const documentId = target.documentId
      const parseTaskId = target.parseTaskId
      const controller = new AbortController()
      controllers.push(controller)

      const markFailed = (message: string) => {
        updateDocument(documentId, parseTaskId, { parseStatus: 'failed', parseError: message, parseTaskId })
        clearProgress(parseTaskId)
      }

      let pollDelayMs = PARSE_POLL_INITIAL_INTERVAL_MS
      let lastProgressKey: string | null = null
      const scheduleNextPoll = (progressChanged: boolean) => {
        if (progressChanged) pollDelayMs = PARSE_POLL_INITIAL_INTERVAL_MS
        const delay = pollDelayMs
        pollDelayMs = Math.min(pollDelayMs * 2, PARSE_POLL_MAX_INTERVAL_MS)
        const timer = setTimeout(() => {
          timers.delete(timer)
          void poll()
        }, delay)
        timers.add(timer)
      }

      const poll = async (): Promise<void> => {
        if (cancelled) return
        try {
          const status = await apiService.getTaskStatus(parseTaskId, controller.signal)
          if (cancelled) return
          const progressKey = `${status.current_step ?? ''}:${status.progress}`
          const progressChanged = progressKey !== lastProgressKey
          lastProgressKey = progressKey
          setParseProgressByTaskId((current) => ({
            ...current,
            [parseTaskId]: {
              taskId: parseTaskId,
              step: status.current_step ?? null,
              progress: status.progress,
            },
          }))
          if (status.status === 'completed') {
            updateDocument(documentId, parseTaskId, { parseStatus: 'completed', parseError: null, parseTaskId })
            clearProgress(parseTaskId)
            return
          }
          if (status.status === 'failed' || status.status === 'cancelled' || status.status === 'timed_out') {
            markFailed(status.error_message || 'Paper parsing failed.')
            return
          }
          scheduleNextPoll(progressChanged)
        } catch (error) {
          if (cancelled) return
          if (error instanceof Error && error.name === 'AbortError') return
          if (isPermanentParsePollError(error)) {
            const message =
              error instanceof Error && error.message ? error.message : MISSING_PARSE_TASK_ERROR
            markFailed(message)
            return
          }
          // Transient status-check failures keep the task active and back off like an unchanged progress poll.
          scheduleNextPoll(false)
        }
      }

      void poll()
    }

    return () => {
      cancelled = true
      controllers.forEach((controller) => controller.abort())
      timers.forEach((timer) => clearTimeout(timer))
    }
  }, [parsingTargetsKey])

  const handleRenamePaper = useCallback(
    async (paper: { taskId: string }, newTitle: string) => {
      await apiService.renamePaperReaderDocument(paper.taskId, newTitle)
      await reloadDocumentsKeepingSelection(paper.taskId)
    },
    [reloadDocumentsKeepingSelection],
  )

  const handleMovePapers = useCallback(
    (moves: PaperMove[]): Promise<PaperMoveResult[]> => apiService.movePapers(moves),
    [],
  )

  const readPlacements = useCallback(async (): Promise<PaperPlacement[]> => {
    const items = await apiService.listPaperReaderDocuments({ force: true })
    return sortPapersInManualOrder(items.map(toPaperDocument)).map((document) => ({
      taskId: document.taskId,
      folderId: document.folderId,
      courseId: document.courseId,
      placementVersion: document.placementVersion,
    }))
  }, [])

  const handlePlacementsChange = useCallback((changes: PaperPlacement[]) => {
    if (changes.length === 0) return
    placementSequenceRef.current += 1
    const byTaskId = new Map(changes.map((change) => [change.taskId, change]))
    setDocuments((current) =>
      current.map((document) => {
        const change = byTaskId.get(document.taskId)
        if (!change) return document
        return {
          ...document,
          folderId: change.folderId,
          courseId: change.courseId,
          placementVersion: change.placementVersion,
        }
      }),
    )
  }, [])

  const handleReorderPapers = useCallback(async (taskIds: string[]) => {
    await apiService.reorderPapers(taskIds)
  }, [])

  const handleReorderPaperDocuments = useCallback((ids: string[]) => {
    setDocuments((current) =>
      orderPaperDocuments(current, ids).map((document, index) =>
        document.sortOrder === index ? document : { ...document, sortOrder: index },
      ),
    )
  }, [])

  const deletePaperDocument = useCallback(async (deletedPaper: PaperDocumentView): Promise<void> => {
    if (!(await paperReaderLensStore.flush(deletedPaper.taskId))) {
      throw new Error('The latest notes could not be saved, so the paper was not deleted.')
    }
    try {
      await migrateLegacyPaperReaderLensWorkspace(
        apiService,
        deletedPaper.taskId,
        deletedPaper.id,
        deletedPaper.createdAt,
      )
    } catch (migrationError) {
      // The delete still goes through; the browser copy stays for the next visit.
      captureError(migrationError, 'paper-reader-lens-migrate')
    }
    await flushBeforeDelete(deletedPaper.taskId, deletedPaper.createdAt)
    await apiService.deletePaperReaderDocument(deletedPaper.taskId)
    pauseAfterDelete(deletedPaper.taskId, deletedPaper.createdAt)
    cancelTranslationRun(deletedPaper.id)
    paperReaderTranslationRunner.clearTranslations(deletedPaper.id)
    delete documentTranslationsRef.current[deletedPaper.id]
    paperReaderLensStore.discard(deletedPaper.taskId)
    if (selectedDocumentRef.current?.id === deletedPaper.id) setObservedTranslationRun(null)
  }, [cancelTranslationRun, flushBeforeDelete, pauseAfterDelete])

  const handleDeletePaper = useCallback(async () => {
    if (!paperToDelete) return
    const deletedPaper = paperToDelete
    setIsDeletingPaper(true)
    setDocumentFailure(null)
    try {
      await deletePaperDocument(deletedPaper)
      const deletedIndex = documents.findIndex((document) => document.id === deletedPaper.id)
      const nextDocuments = documents.filter((document) => document.id !== deletedPaper.id)
      setDocuments(nextDocuments)
      if (selectedDocumentId === deletedPaper.id) {
        setSelectedDocumentId(nextDocuments[Math.min(Math.max(deletedIndex, 0), nextDocuments.length - 1)]?.id ?? null)
      }
      setPaperToDelete(null)
      notifyTrash('paper', deletedPaper.taskId, deletedPaper.title, () =>
        reloadDocumentsKeepingSelection(deletedPaper.taskId),
      )
    } catch (cause) {
      if (cause instanceof Error && cause.message === 'The latest notes could not be saved, so the paper was not deleted.') {
        setDocumentFailure(cause.message)
      } else {
        setDocumentFailure({ action: 'Failed to delete this paper.', cause })
      }
    } finally {
      setIsDeletingPaper(false)
    }
  }, [deletePaperDocument, documents, notifyTrash, paperToDelete, reloadDocumentsKeepingSelection, selectedDocumentId])

  const handleDeleteSelectedPapers = useCallback(
    async (targets: PaperDocumentView[]): Promise<string[]> => {
      const failed: string[] = []
      const deleted: PaperDocumentView[] = []
      for (const target of targets) {
        try {
          await deletePaperDocument(target)
          deleted.push(target)
        } catch {
          failed.push(target.id)
        }
      }
      if (deleted.length === 0) return failed
      const deletedIds = new Set(deleted.map((document) => document.id))
      const nextDocuments = documents.filter((document) => !deletedIds.has(document.id))
      setDocuments(nextDocuments)
      setSelectedDocumentId((current) => {
        if (!current || !deletedIds.has(current)) return current
        const oldIndex = documents.findIndex((document) => document.id === current)
        return nextDocuments[Math.min(Math.max(oldIndex, 0), nextDocuments.length - 1)]?.id ?? null
      })
      notifyTrash(
        'paper',
        deleted.map((document) => document.taskId),
        deleted.length === 1 ? deleted[0].title : t('{{count}} selected', { count: deleted.length }),
        () => reloadDocumentsKeepingSelection(selectedDocumentRef.current?.taskId ?? ''),
      )
      return failed
    },
    [deletePaperDocument, documents, notifyTrash, reloadDocumentsKeepingSelection, t],
  )

  const handleTrashRestored = useCallback(
    async (kind: TrashKind) => {
      if (kind === 'paper') {
        await reloadDocumentsKeepingSelection(selectedDocumentRef.current?.taskId ?? '')
        return
      }
      if (kind === 'paper_folder') {
        await Promise.all([
          refreshPaperFolders(),
          reloadDocumentsKeepingSelection(selectedDocumentRef.current?.taskId ?? ''),
        ])
        return
      }
      if (kind === 'course') {
        await Promise.all([
          loadCourses(),
          refreshPaperFolders(),
          reloadDocumentsKeepingSelection(selectedDocumentRef.current?.taskId ?? ''),
        ])
        return
      }
      if (kind === 'translation' && selectedDocumentRef.current) {
        await refreshPaperTranslations(selectedDocumentRef.current)
      }
    },
    [loadCourses, refreshPaperFolders, refreshPaperTranslations, reloadDocumentsKeepingSelection],
  )

  const handleDownloadPaper = useCallback(
    (options: PaperReaderDownloadDialogOptions) => {
      if (!selectedDocument) return
      void (async () => {
        clearActionErrors()
        setIsExportingPaper(true)
        setPaperExportError(null)
        try {
          if (options.languageMode !== 'source') {
            await paperReaderTranslationRunner.whenSettled(selectedDocument.id)
            try {
              await refreshPaperTranslations(selectedDocument)
            } catch {
              setPaperExportError(
                t('Could not read the latest translations. Try again, or download only the original language.'),
              )
              return
            }
          }
          const translations =
            options.languageMode === 'source' ? {} : (documentTranslationsRef.current[selectedDocument.id] ?? {})
          const figures = options.formats.includes('markdown')
            ? await collectPaperReaderExportFigures({
                blocks: mineruBlocks,
                pageSizes: mineruPageSizes,
                cropper: pdfFigureCropper,
                baseImagePath: paperReaderBaseImagePath,
              })
            : []
          const failedFigures = figures.filter((figure) => !figure.path).length
          const files = await createPaperReaderExportFiles({
            title: selectedDocument.title,
            taskId: selectedDocument.taskId,
            blocks: mineruBlocks,
            pageSizes: mineruPageSizes,
            translations,
            baseImagePath: paperReaderBaseImagePath,
            languageMode: options.languageMode,
            formats: options.formats,
            figures,
            renderHtml: (html) =>
              apiService.exportPaperReaderHtml({
                title: selectedDocument.title,
                task_id: selectedDocument.taskId,
                html,
              }),
            renderPdf: (html) =>
              apiService.exportPaperReaderPdf({
                title: selectedDocument.title,
                task_id: selectedDocument.taskId,
                html,
              }),
          })
          const exportFile =
            files.length === 1 ? files[0] : await createPaperReaderExportArchive(files, selectedDocument.title)
          downloadPaperReaderExportFile(exportFile)
          setIsDownloadDialogOpen(false)
          if (failedFigures > 0) {
            setPaperActionError(
              t(
                '{{count}} figures could not be added to the Markdown file. Their places are marked in the text; download again to retry.',
                { count: failedFigures },
              ),
            )
          }
        } catch (error) {
          setPaperExportError(error instanceof Error ? error.message : String(error ?? ''))
        } finally {
          setIsExportingPaper(false)
        }
      })()
    },
    [
      clearActionErrors,
      mineruBlocks,
      mineruPageSizes,
      paperReaderBaseImagePath,
      pdfFigureCropper,
      refreshPaperTranslations,
      selectedDocument,
      t,
    ],
  )

  const leaveWithLensSave = useCallback(async (action: () => void) => {
    const session = lensSessionRef.current
    try {
      await session?.flush()
    } catch {
      return
    }
    if (lensSessionRef.current !== session) return
    if (session && session.status !== 'idle' && session.status !== 'saved') return
    action()
  }, [])
  useRegisterWorkspaceExit(leaveWithLensSave)

  const handleOpenTranslationSettings = useCallback(() => {
    void leaveWithLensSave(() => navigate(settingsSectionUrl('reading', 'translation')))
  }, [leaveWithLensSave, navigate])

  const openGlobalSearchResult = useCallback(
    (result: GlobalSearchResult) => {
      if (result.kind === 'note') {
        leaveWithLensSave(() =>
          navigate(`/html-notes?note=${encodeURIComponent(result.note.taskId)}`),
        )
        return
      }
      if (result.kind === 'navigate') {
        leaveWithLensSave(() => navigate(result.path))
        return
      }
      const { item, query } = result
      switch (item.type) {
        case 'note':
          if (item.task_id && item.file_name) {
            leaveWithLensSave(() =>
              navigate(`/html-notes?note=${encodeURIComponent(item.task_id!)}`, {
                state: { searchResult: { item, query } } satisfies HandedSearchResult,
              }),
            )
          }
          return
        case 'paper': {
          const target = documents.find((document) => document.taskId === item.id)
          setPendingPaperSearch({ taskId: item.id, query, snippet: item.snippet })
          if (target) {
            if (target.id !== selectedDocumentId) {
              setSelectedDocumentId(target.id)
              showPdfAfterSelection()
            }
          } else {
            requestedPaperRef.current = item.id
            void loadDocuments({ force: true })
          }
          return
        }
        case 'knowledge':
          leaveWithLensSave(() => navigate(`/knowledge?q=${encodeURIComponent(item.title)}`))
          return
        case 'conversation': {
          if (item.note_kind === 'paper' && item.note_id) {
            const target = documents.find((document) => document.taskId === item.note_id)
            if (target) {
              if (target.id !== selectedDocumentId) {
                setSelectedDocumentId(target.id)
                showPdfAfterSelection()
              }
              setOpenConversationRequest({
                sessionId: item.id,
                paperTaskId: item.note_id,
                nonce: ++openConversationNonceRef.current,
              })
              showPanel('chat')
            } else {
              leaveWithLensSave(() =>
                navigate(
                  `/paper-reader?paper=${encodeURIComponent(item.note_id!)}&conversation=${encodeURIComponent(item.id)}`,
                ),
              )
            }
          } else if (item.note_id) {
            leaveWithLensSave(() =>
              navigate(
                `/html-notes?note=${encodeURIComponent(item.note_id!)}&panel=chat&conversation=${encodeURIComponent(item.id)}`,
              ),
            )
          } else {
            leaveWithLensSave(() =>
              navigate(`/html-notes?panel=chat&conversation=${encodeURIComponent(item.id)}`),
            )
          }
          return
        }
        case 'folder':
          if (item.folder_kind === 'paper') {
            leaveWithLensSave(() => {
              revealPaperFolder(item.id)
            })
            return
          }
          leaveWithLensSave(() =>
            navigate('/html-notes', { state: { searchResult: { item, query } } satisfies HandedSearchResult }),
          )
          return
        case 'course':
          leaveWithLensSave(() => navigate(`/courses/${encodeURIComponent(item.id)}`))
          return
      }
    },
    [
      leaveWithLensSave,
      navigate,
      documents,
      selectedDocumentId,
      showPdfAfterSelection,
      loadDocuments,
      showPanel,
      revealPaperFolder,
    ],
  )

  const handleOpenChatNote = useCallback(
    (note: SavedChatNote) => {
      void leaveWithLensSave(() => navigate(`/html-notes?note=${encodeURIComponent(note.taskId)}`))
    },
    [leaveWithLensSave, navigate],
  )

  const paperCapabilities = useMemo(
    () =>
      new Set<ReadingActionId>([
        'select',
        'highlight',
        'erase-highlight',
        'translate-selection',
        'full-text-translation',
        'copy',
        'annotate',
        'add-to-chat',
        'translate-table',
        'export-csv',
        'explain',
        'explain-image',
        'add-to-board',
        'copy-image',
        'download-image',
        'zoom-in',
        'zoom-out',
        'close-image',
      ]),
    [],
  )

  const explainPaperImage = useCallback(
    (preview: ImagePreviewSource) => {
      const block = preview.blockId ? mineruBlockById.get(preview.blockId) : null
      const target = block ? resolvePaperBlockTarget(block.id, mineruBlockById) : null
      if (target) {
        attachContextToChat(blockContext(target))
      } else {
        const text = preview.alt?.trim() || t('Figure')
        attachContextToChat({ text, html: `<p>${text}</p>` })
      }
      setPaperPreviewImage(null)
      setLensOverlayDismissSignal((signal) => signal + 1)
    },
    [attachContextToChat, blockContext, mineruBlockById, t],
  )

  const paperCommands: ReadingActionCommands = {
    select: () => setActivePaperTool('select'),
    highlight: (color) => {
      const draft = selectionDraftFromState()
      if (draft) {
        if (applyHighlightToSelection(draft, color)) clearPaperSelection()
      } else {
        setHighlightChoice(color)
      }
    },
    eraseHighlight: () => {
      const draft = selectionDraftFromState()
      if (draft) {
        if (eraseHighlightRange(draft)) clearPaperSelection()
      } else {
        setHighlightChoice('eraser')
      }
    },
    translateSelection: () => {
      const draft = selectionDraftFromState()
      if (draft) {
        translateSourceBlocks(draft.blockIds)
        clearPaperSelection()
        return
      }
      if (selectedPaperTarget) translateSourceBlocks([selectedPaperTarget.blockId])
    },
    fullTextTranslation: () => {
      showTranslations(true)
      handleStartTranslation()
    },
    copy: () => {
      const draft = selectionDraftFromState()
      const text = draft?.context.text ?? selectedPaperTarget?.block.text ?? ''
      if (!text.trim()) return
      clearActionErrors()
      void copyText(text).catch((failure: unknown) => reportActionFailure(failure, t('Copy failed')))
    },
    annotate: () => {
      const draft = selectionDraftFromState()
      if (draft) {
        openSelectionNoteDraft(draft)
        return
      }
      const surface = selectedPaperTarget && readPaperSurface()
      if (!surface) return
      const range = renderedBlockRange(surface.root, selectedPaperTarget.blockId)
      const blockDraft = range && buildPaperSelectionDraft(surface, range)
      if (blockDraft) openSelectionNoteDraft(blockDraft)
    },
    addToChat: () => {
      const draft = selectionDraftFromState()
      if (draft) {
        addSelectionToChat(draft)
        return
      }
      if (selectedPaperTarget) attachContextToChat(blockContext(selectedPaperTarget))
    },
    translateTable: () => {
      if (selectedPaperTarget) translateSourceBlocks([selectedPaperTarget.blockId])
    },
    exportCsv: () => {
      const block = selectedPaperTarget?.block
      if (!block) return
      const csv = tableHtmlToCsv(block.html ?? block.text)
      if (!csv.trim()) return
      clearActionErrors()
      try {
        downloadTextFile(csv, `${block.id}.csv`, 'text/csv;charset=utf-8')
      } catch (failure) {
        reportActionFailure(failure, t('Export CSV failed'))
      }
    },
    explain: () => {
      if (!selectedPaperTarget) return
      attachContextToChat(blockContext(selectedPaperTarget))
    },
    explainImage: () => {
      if (!selectedPaperTarget) return
      if (selectedPaperTarget.contextualKind === 'figure') {
        const preview = figureImageForBlock(selectedPaperTarget.blockId)
        if (preview) {
          explainPaperImage(preview)
          return
        }
      }
      attachContextToChat(blockContext(selectedPaperTarget))
    },
    addToBoard: () => {
      if (selectedPaperTarget) handleAddBlockToBoard(selectedPaperTarget.blockId)
    },
    copyImage: () => {
      const preview = selectedPaperTarget ? figureImageForBlock(selectedPaperTarget.blockId) : null
      if (!preview) return
      clearActionErrors()
      void runImageSourceAction(preview.src, preview.sourceUrl, copyImageSource).catch((failure: unknown) => {
        reportActionFailure(failure, imageActionErrorMessage(failure, t))
      })
    },
    zoomIn: () => {
      if (selectedPaperTarget?.kind === 'figure') openFigurePreview(selectedPaperTarget.blockId)
    },
  }

  useReadingShortcuts({
    enabled: true,
    panel: 'paper',
    activeTool: activePaperTool,
    onToolChange: setActivePaperTool,
    capabilities: paperCapabilities,
    commands: paperCommands,
    preferences: toolbarPreferences,
  })

  const paperPreviewCommands = useMemo<Partial<ReadingActionCommands>>(
    () => ({
      copyImage: () => {
        if (!paperPreviewImage) return undefined
        clearActionErrors()
        return runImageSourceAction(paperPreviewImage.src, paperPreviewImage.sourceUrl, copyImageSource)
      },
      downloadImage: () => {
        if (!paperPreviewImage) return undefined
        clearActionErrors()
        return runImageSourceAction(paperPreviewImage.src, paperPreviewImage.sourceUrl, (source) =>
          downloadImageSource(source, paperPreviewImage.alt?.trim() || 'image'),
        )
      },
      addToBoard: () => {
        const blockId = paperPreviewImage?.blockId
        if (blockId && mineruBlockById.has(blockId)) handleAddBlockToBoard(blockId)
      },
      explainImage: () => {
        if (paperPreviewImage) explainPaperImage(paperPreviewImage)
      },
      closeImage: () => setPaperPreviewImage(null),
    }),
    [clearActionErrors, explainPaperImage, handleAddBlockToBoard, mineruBlockById, paperPreviewImage],
  )

  const paperLightboxCapabilities = useMemo(() => {
    const capabilities = new Set<ReadingActionId>(['explain-image'])
    if (paperPreviewImage?.blockId && mineruBlockById.has(paperPreviewImage.blockId)) capabilities.add('add-to-board')
    return capabilities
  }, [mineruBlockById, paperPreviewImage?.blockId])

  const downloadDisabled = !currentLayout
  const translateDisabled = !selectedDocument || !hasTranslatableBlocks || !translationModel
  const deleteTranslationDisabled =
    !selectedDocument || isFullTextRunning || isDeletingTranslations || busyTranslationBlockIds.length > 0
  const showFullTextCommand =
    toolbarPreferences.top.includes('full-text-translation') &&
    !toolbarPreferences.hidden.includes('full-text-translation')
  const translateToolAvailable =
    toolbarPreferences.top.includes('translate-selection') &&
    !toolbarPreferences.hidden.includes('translate-selection')
  const translateToolDisabled =
    !selectedDocument || selectedParseStatus !== 'completed' || !hasTranslatableBlocks
  const translateToolActive = activePaperTool === 'translate-selection'
  const isTranslationPartial = !isTranslationComplete && translatedBlockCount > 0
  const translationFailureMessage = useMemo(() => {
    const failedBlockId = Object.keys(failedTranslationBlocks)[0]
    const failure = failedBlockId ? failedTranslationBlocks[failedBlockId] : null
    if (failure) return localizeTranslationFailure(failure)
    if (translationError) {
      return typeof translationError === 'string'
        ? explainError(translationError, t)
        : localizeTranslationFailure(translationError)
    }
    return null
  }, [failedTranslationBlocks, localizeTranslationFailure, t, translationError])
  const retryTranslationDisabled = !selectedDocument || isFullTextRunning
  const handleRetryTranslation = () => {
    if (!selectedDocument || isFullTextRunning) return
    if (!translationModel) {
      explainMissingTranslationModel()
      return
    }
    const failedBlockIds = Object.keys(failedTranslationBlocks)
    if (failedBlockIds.length > 0) {
      translateSourceBlocks(failedBlockIds)
      return
    }
    handleStartTranslation()
  }
  const paperInfo = selectedDocument
    ? {
        title: selectedDocument.title,
        fileName: selectedDocument.fileName,
        uploadedAt: selectedDocument.createdAt,
        courseName: courses.find((course) => course.id === selectedDocument.courseId)?.name ?? null,
      }
    : null

  const clearQuotedContext = () => {
    setQuotedContext(null)
    setAutoConfirmQuotedContext(false)
    setSelectionNoteDraft(null)
  }
  const uploadFolders = useMemo(() => {
    const nameCounts = new Map<string, number>()
    for (const folder of paperFolders) nameCounts.set(folder.name, (nameCounts.get(folder.name) ?? 0) + 1)
    return paperFolders.map((folder) => {
      const shared = (nameCounts.get(folder.name) ?? 0) > 1
      const course = shared ? courses.find((entry) => entry.id === folder.course_id) : undefined
      return { id: folder.id, label: course ? `${folder.name} · ${course.name}` : folder.name }
    })
  }, [courses, paperFolders])

  const retryDocumentList = () => void loadDocuments({ force: true })
  const chatOpening: ChatOpening | null = selectedDocument
    ? null
    : !documentsLoaded || (loadingDocuments && documents.length === 0)
      ? { failed: false, retry: retryDocumentList }
      : documentsLoadFailed
        ? { failed: true, retry: retryDocumentList }
        : null

  const owner: PaperPanelOwner = {
    library: {
      documents,
      courses,
      selectedDocumentId,
      loading: loadingDocuments,
      error: documentError,
      folders: paperFolders,
      foldersReady,
      foldersError,
      onSelect: (document) => {
        setSelectedDocumentId(document.id)
        showPdfAfterSelection()
      },
      onUpload: (target) => {
        setUploadTarget(target)
        setIsUploadDialogOpen(true)
      },
      onRefresh: refreshLibrary,
      onRename: handleRenamePaper,
      onCreateFolder: createPaperFolder,
      onRenameFolder: renamePaperFolder,
      onDeleteFolder: deletePaperFolder,
      onToggleFolder: togglePaperFolder,
      onReorderFolders: reorderPaperFolders,
      readPlacements,
      onMovePapers: handleMovePapers,
      onPlacementsChange: handlePlacementsChange,
      onDelete: (document) => setPaperToDelete(documents.find((item) => item.id === document.id) ?? null),
      onDeleteSelected: (targets) =>
        handleDeleteSelectedPapers(
          targets
            .map((target) => documents.find((document) => document.id === target.id))
            .filter((document): document is PaperDocumentView => document !== undefined),
        ),
      onRetryParse: (document) => {
        const target = documents.find((item) => item.id === document.id)
        if (target) void handleRetryPaperParse(target)
      },
      onOpenTrash: () => setIsTrashOpen(true),
      onReorder: handleReorderPapers,
      onReorderDocuments: handleReorderPaperDocuments,
      onUploadFiles: handleDropPaperFiles,
      highlightFolderId,
      filterResetToken,
      retryingDocumentIds: retryingParseDocumentIds,
    },
    pdf: {
      url: pdfUrl,
      jumpRequest: pdfJumpRequest,
      onPageChange: setReadingPage,
      mineruPages: mineruLayoutPages,
      onBlockHover: emitMineruBlockHover,
      onBlockClick: handleMineruBlockClick,
    },
    lens: {
      outlineItems: paperReaderOutline,
      artifacts: paperReaderArtifacts,
      blocks: mineruBlocks,
      notes: lensWorkspace.notes,
      annotations: lensWorkspace.annotations,
      lostAnnotationIds,
      onRemoveAnnotation: handleRemoveAnnotation,
      boardItems: lensWorkspace.board,
      handoffCard: lensWorkspace.handoff,
      baseImagePath: paperReaderBaseImagePath,
      pdfFigureCropper,
      mineruPageSizes,
      pdfPending: loadingMarkdown,
      onJumpToBlock: handleLensJumpToBlock,
      onSaveNote: handleSaveBlockNote,
      onAddToBoard: handleAddBlockToBoard,
      onPreviewImage: openPaperImagePreview,
      dismissOverlaySignal: lensOverlayDismissSignal,
      onRemoveFromBoard: handleRemoveBoardItem,
      onMoveBoardItem: handleMoveBoardItem,
      onUpdateHandoffCard: handleUpdateHandoffCard,
    },
    notes: {
      scope: notesScope,
      onScopeChange: setNotesScope,
      exportDisabled:
        !selectedDocument ||
        (lensWorkspace.annotations.length === 0 && Object.keys(lensWorkspace.notes).length === 0),
      onExport: handleExportPaperAnnotations,
      overview: { saveEdits: saveLensEdits, onOpen: handleOpenAnnotation },
    },
    chat: {
      selection: chatModelSelection,
      noteId: chatNoteId,
      surface: 'paper',
      opening: chatOpening,
      documentMarkdown: markdownContent,
      openSession: conversationRequestReady
        ? { sessionId: openConversationRequest.sessionId, nonce: openConversationRequest.nonce }
        : null,
      resourceScope: selectedDocument
        ? {
            kind: 'paper_reader',
            task_id: selectedDocument.taskId,
            file_name: selectedDocument.fileName,
            current_page: readingPage,
            current_hash: effectivePdfHash || undefined,
          }
        : undefined,
      onOpenNote: handleOpenChatNote,
      quotedContext,
      quotedContextVersion,
      autoConfirmQuotedContext,
      onUpdateQuotedContext: setQuotedContext,
      onClearQuotedContext: clearQuotedContext,
      onConfirmQuotedContext: clearQuotedContext,
    },
  }
  const panelDefinitions: PanelDefinition[] = panels.map((panel) => ({
    id: panel.id,
    label: t(panel.labelKey),
    icon: panel.icon,
    placement: panel.defaultSlot,
    keepAlive: panel.keepAlive,
    ownHeader: panel.ownHeader,
    render: () => (renderSlot ? renderSlot('paper.panel', owner, { only: panel.id }) : null),
    disabled: panel.disabled?.(owner),
    disabledReason: panel.disabledReason?.(owner),
  }))

  const centerContent = (
    <main className="paper-reader-markdown flex min-w-0 flex-1 flex-col overflow-hidden bg-background [container-type:inline-size]">
      <div
        data-testid="paper-reader-markdown-statusbar"
        data-panel-header
        className={cn(
          panelBand,
          'relative min-w-0 gap-0.5 px-1 sm:px-1.5',
          '[@media(pointer:coarse)]:[&_button]:min-h-10 [@media(pointer:coarse)]:[&_button]:min-w-10',
          isMobile && '[&_button]:min-h-10 [&_button]:min-w-10',
        )}
      >
        <h1 {...contentLabel(selectedDocument?.title)} className="sr-only">
          {selectedDocument?.title ?? t('Paper Reader')}
        </h1>
        {isMobile && (
          <Tooltip>
            <button
              type="button"
              onClick={() => showPanel(lastMobilePanel.current)}
              aria-label={t('Open panels')}
              className={controlBandButton}
            >
              <Menu aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        <PanelToolbar
          ariaLabel={t('Paper tools')}
          panel="paper"
          activeTool={activePaperTool}
          onToolChange={setActivePaperTool}
          highlightChoice={highlightChoice}
          onHighlightChoiceChange={setHighlightChoice}
          commands={paperCommands}
          capabilities={paperCapabilities}
          preferences={toolbarPreferences}
        />
        {selectedPaperTarget?.contextualKind && (
          <ReadingContextualGroup
            kind={selectedPaperTarget.contextualKind}
            panel="paper"
            capabilities={paperCapabilities}
            commands={paperCommands}
            preferences={toolbarPreferences}
            targetBlockId={selectedPaperTarget.blockId}
            className="shrink-0"
          />
        )}
        <PaperToolbar
          isMobile={isMobile}
          hasSelectedDocument={Boolean(selectedDocument)}
          translation={{
            model: translationSelection.model,
            provider: translationProvider,
            onSelectModel: handleSelectTranslationModel,
            translateToolActive,
            translateToolAvailable,
            translateToolDisabled,
            onToggleTranslateTool: () => setActivePaperTool(translateToolActive ? 'select' : 'translate-selection'),
            showFullTextCommand,
            canStartTranslation: !translateDisabled,
            running: isFullTextRunning,
            canStop: canStopTranslation,
            complete: isTranslationComplete,
            partial: isTranslationPartial,
            translatedCount: translatedBlockCount,
            totalCount: translatableBlockIds.length,
            percent: translationPercent,
            hasSavedTranslations,
            translationsVisible,
            onStartTranslation: handleStartTranslation,
            onStopTranslation: handleStopTranslation,
            onRetryTranslation: handleRetryTranslation,
            onToggleTranslations: () => showTranslations(!translationsVisible),
            onDeleteTranslation: () => selectedDocument && setTranslationToDelete(selectedDocument),
            deleteDisabled: deleteTranslationDisabled,
            onOpenSettings: () => void handleOpenTranslationSettings(),
            failureMessage: translationFailureMessage,
            retryDisabled: retryTranslationDisabled,
          }}
          searchOpen={globalSearch.open}
          onOpenSearch={() => globalSearch.openSearch()}
          readingFontSize={readingFontSize}
          onDecreaseReadingFontSize={handleDecreaseReadingFontSize}
          onIncreaseReadingFontSize={handleIncreaseReadingFontSize}
          onResetReadingFontSize={handleResetReadingFontSize}
          markdownLayoutMode={markdownLayoutMode}
          onMarkdownLayoutModeChange={setMarkdownLayoutMode}
          downloadDisabled={downloadDisabled}
          onOpenDownload={() => {
            setPaperExportError(null)
            setIsDownloadDialogOpen(true)
          }}
          canReparse={Boolean(selectedDocument && selectedDocument.parseStatus === 'failed')}
          onReparse={() => {
            if (selectedDocument) void handleRetryPaperParse(selectedDocument)
          }}
          paperInfo={paperInfo}
          onOpenChat={() => showPanel('chat')}
        />
      </div>
      {paperProgressReady && <ReadingBar position={position} />}
      <DefaultModelNotice model={translationModel} className="mx-4 mt-2" />
      {(translationError || paperActionError) && (
        <p role="alert" className="break-words px-4 py-1 text-xs text-destructive">
          {typeof translationError === 'string'
            ? explainError(translationError, t)
            : translationError
              ? localizeTranslationFailure(translationError)
              : explainError(paperActionError, t)}
        </p>
      )}
      <PaperReaderLensStatus
        unsaved={lensStatus === 'error'}
        loadFailed={lensLoadFailed}
        otherUnsavedTitles={otherUnsavedTitles}
        onRetry={handleRetryLensSave}
      />
      {!loadingMarkdown && !markdownLoadFailure && sourcesFailure && (
        <ReadingSourceNotice failure={sourcesFailure} />
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {selectedDocument && (
          <DocumentFind
            key={selectedDocument.id}
            kind="paper"
            request={findRequest && findRequest.taskId === selectedTaskId ? findRequest.request : undefined}
            body={markdownBodyRef}
            content={markdownScrollRef}
            recomputeKey={`${readingFontSize}:${translationsVisible}`}
            onSearchAll={globalSearch.openSearch}
          />
        )}
        <div
          ref={markdownScrollRef}
          data-testid="paper-reader-markdown-scroll"
          tabIndex={-1}
          className={`min-h-0 flex-1 overflow-auto py-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-foreground/40 ${markdownLayoutMode === 'contained' ? 'px-8' : 'px-0'}`}
        >
        {selectedDocument && (
          <div
            data-testid="paper-reader-markdown-content"
            data-layout={markdownLayoutMode}
            data-font-size={readingFontSize}
            style={{ '--paper-reader-font-size': `${readingFontSize}px` } as CSSProperties}
            className={`paper-reader-reading-surface w-full ${markdownLayoutMode === 'contained' ? 'mx-auto max-w-4xl' : 'max-w-none'}`}
          >
            {!hasMarkdownHeading && (
              <h2 {...contentLabel(selectedDocument.title)} className="mb-5 break-words font-serif text-xl font-medium">
                {selectedDocument.title}
              </h2>
            )}
            {pdfEntries.length > 1 && (
              <div className="mb-5 flex flex-wrap gap-2">
                {pdfEntries.map((entry) => (
                  <button
                    {...contentLabel(entry.originalName)}
                    key={entry.hash}
                    type="button"
                    onClick={() => setActivePdfHash(entry.hash)}
                    aria-pressed={effectivePdfHash === entry.hash}
                    className={cn(
                      controlButton,
                      'font-sans h-7 text-xs',
                      effectivePdfHash === entry.hash && 'bg-foreground/10 text-foreground ring-foreground/30',
                    )}
                  >
                    {entry.originalName}
                  </button>
                ))}
              </div>
            )}
            {selectedParseStatus === 'parsing' ? (
              <div className="space-y-4">
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                  {t('Parsing…')}
                </p>
                <PaperParseProgress
                  currentStep={selectedParseProgress?.step ?? 'uploading'}
                  progress={selectedParseProgress?.progress ?? 0}
                />
              </div>
            ) : selectedParseStatus === 'failed' ? (
              <PaperParseFailure
                error={selectedDocument.parseError}
                retryError={parseRetryError}
                isRetrying={retryingParseDocumentIds.includes(selectedDocument.id)}
                onRetry={() => void handleRetryPaperParse(selectedDocument)}
              />
            ) : loadingMarkdown ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                {t('Loading markdown')}
              </div>
            ) : markdownLoadFailure ? (
              <div role="alert" className="flex flex-col items-start gap-3 text-sm">
                <p className="text-destructive">
                  {explainFailure('Failed to load paper content.', markdownLoadFailure.cause, t)}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setMarkdownLoadAttempt((attempt) => attempt + 1)
                    sourcesFailure?.retry()
                  }}
                  className={cn(controlButton, 'h-8 text-xs')}
                >
                  {t('Retry')}
                </button>
              </div>
            ) : (
              <div
                ref={markdownBodyRef}
                data-translations={translationsVisible ? 'shown' : 'hidden'}
                className="relative"
                onMouseDown={handleMarkdownMouseDown}
                onMouseUp={handleMarkdownMouseUp}
                onClickCapture={handleMarkdownClickCapture}
              >
                <MarkdownRenderer
                  content={markdownContent}
                  baseImagePath={paperReaderBaseImagePath}
                  className="text-[15px] leading-7"
                  blockPerLine
                  mineruBlocks={mineruBlocks}
                  pdfFigureCropper={pdfFigureCropper}
                  mineruPageSizes={mineruPageSizes}
                  blockTranslations={blockTranslations}
                  blockNotes={lensWorkspace.notes}
                  boardBlockIds={boardBlockIds}
                  activeTranslationBlockIds={activeTranslationRenderBlockIds}
                  onRetranslateBlock={handleRetranslateBlock}
                  translationFailures={translationFailures}
                  clickTranslateBlockIds={clickTranslateBlockIds}
                  onTranslateBlock={handleTranslateBlock}
                  retranslateBlockLabel={retranslateBlockLabel}
                  retranslatableBlockIds={translatableBlockIds}
                  retranslateUnavailableHint={t('Your translation settings skip this block')}
                  retranslateBlockHint={t('Translate this block again with the current model')}
                  onMineruBlockHover={emitMineruBlockHover}
                  onMineruBlockClick={handleMineruBlockClick}
                  onBlockNoteChange={handleSaveBlockNote}
                  onUnpinBlock={handleUnpinBlock}
                  onPreviewImage={openPaperImagePreview}
                />
              </div>
            )}
          </div>
        )}
        {!selectedDocument && !loadingDocuments && (
          (requestedPaperMissing || documentError) ? (
            // The library drawer can be closed on mobile, so the miss and load
            // failure also surface here where the reader is actually looking.
            <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm">
              <p className="text-destructive">{documentError ?? t('The requested paper is no longer available.')}</p>
              {documentError && (
                <button type="button" onClick={owner.library.onRefresh} className={cn(controlButton, 'h-8 text-xs')}>
                  {t('Retry')}
                </button>
              )}
            </div>
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              {t('Select a paper to start reading.')}
            </div>
          )
        )}
        </div>
      </div>
    </main>
  )

  return (
    <div className="flex h-full min-h-0 w-full max-w-full overflow-hidden bg-background text-foreground">
      <Workbench
        compact={isMobile}
        layout={layout}
        onAction={dispatchLayout}
        panels={panelDefinitions}
        panelMeta={layoutMeta}
      >
        {centerContent}
      </Workbench>
      {isMobile && (
        <MobilePanelDrawer
          panels={panelDefinitions}
          activePanel={mobilePanel}
          onSelect={showPanel}
          onClose={() => setMobilePanel(null)}
        />
      )}
      <GlobalSearch
        open={globalSearch.open}
        initialQuery={globalSearch.initialQuery}
        notes={searchNotes}
        courses={courses}
        folders={searchFolders}
        selectedNote={null}
        revision={`${selectedDocument?.id ?? ''}:${loadingMarkdown ? 0 : 1}:${markdownContent.length}:${readingFontSize}:${translationsVisible}`}
        thisDocument={paperSearchDocument}
        onOpen={globalSearch.openSearch}
        onClose={globalSearch.closeSearch}
        onOpenResult={openGlobalSearchResult}
      />
      <ReadingSelectionToolbar
        selection={selectionNoteDraft || paperPreviewImage ? null : selectionToolbar.selection}
        panel="paper"
        capabilities={paperCapabilities}
        commands={paperCommands}
        preferences={toolbarPreferences}
        highlightColor={highlightChoice === 'eraser' ? 'yellow' : highlightChoice}
        onDismiss={selectionToolbar.clearSelection}
      />
      <ImagePreviewDialog
        image={paperPreviewImage}
        onClose={() => setPaperPreviewImage(null)}
        panel="paper"
        capabilities={paperLightboxCapabilities}
        commands={paperPreviewCommands}
        preferences={toolbarPreferences}
        resolveOpener={resolvePaperPreviewOpener}
      />
      {selectionNoteDraft && (
        <PaperReaderSelectionNotePopover
          top={selectionNoteDraft.top}
          left={selectionNoteDraft.left}
          selectedText={selectionNoteDraft.selectedText}
          noteText={selectionNoteDraft.noteText}
          onNoteTextChange={(noteText) =>
            setSelectionNoteDraft((current) => (current ? { ...current, noteText } : current))
          }
          onClose={closeSelectionNotePopover}
          onDelete={selectionNoteAnnotation ? handleDeleteSelectionAnnotation : undefined}
          deleteRemovesHighlight={Boolean(selectionNoteAnnotation?.color)}
          onSave={() => handleSaveSelectionNote(false)}
          onPin={() => handleSaveSelectionNote(true)}
        />
      )}
      <PaperReaderUploadDialog
        isOpen={isUploadDialogOpen}
        onClose={() => setIsUploadDialogOpen(false)}
        onUploaded={handlePaperUploaded}
        folders={uploadFolders}
        target={uploadTarget}
        parseState={
          selectedDocument
            ? {
                documentId: selectedDocument.taskId,
                status: selectedParseStatus,
                step: selectedParseProgress?.step ?? null,
                progress: selectedParseProgress?.progress ?? 0,
                error: selectedDocument.parseError,
                taskId: selectedParseTaskId,
              }
            : null
        }
        onRetryParse={(documentId) => {
          const target = documents.find((item) => item.taskId === documentId)
          if (target) void handleRetryPaperParse(target)
        }}
        isRetryingParse={selectedDocumentId !== null && retryingParseDocumentIds.includes(selectedDocumentId)}
        parseRetryError={parseRetryError}
      />
      <PaperReaderDownloadDialog
        isOpen={isDownloadDialogOpen}
        title={selectedDocument?.title ?? t('Paper')}
        isExporting={isExportingPaper}
        error={paperExportError}
        onClose={() => {
          if (!isExportingPaper) setIsDownloadDialogOpen(false)
        }}
        onDownload={handleDownloadPaper}
      />
      <DeleteConfirmDialog
        isOpen={Boolean(paperToDelete)}
        noteTitle={paperToDelete?.title ?? ''}
        dialogTitle="Delete Paper"
        recovery="trash"
        isDeleting={isDeletingPaper}
        onCancel={() => {
          if (isDeletingPaper) return
          setPaperToDelete(null)
          // The error takes the place of the paper rows, so closing the dialog brings them back.
          setDocumentFailure(null)
        }}
        onConfirm={() => void handleDeletePaper()}
      />
      <DeleteConfirmDialog
        isOpen={Boolean(translationToDelete)}
        noteTitle={translationToDelete?.title ?? ''}
        dialogTitle={t('Delete translation')}
        recovery="trash"
        isDeleting={isDeletingTranslations}
        onCancel={() => {
          if (!isDeletingTranslations) setTranslationToDelete(null)
        }}
        onConfirm={() => void handleDeleteTranslations()}
      />
      {isTrashOpen && <TrashDialog onClose={() => setIsTrashOpen(false)} onRestored={handleTrashRestored} />}
    </div>
  )
}
