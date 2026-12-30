import { ContentText } from '@/components/ContentText'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { explainError, explainFailure } from '../../lib/providerErrors'
import { Selection } from '@tiptap/pm/state'
import { Eraser, RotateCcw, Upload, X } from 'lucide-react'
import { EmptyState } from '@/components/ui/EmptyState'
import { controlBandButton, controlButton, controlPrimaryButton, focusRing } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { TiptapEditor, type RegenerateChapter, type TiptapEditorRef } from '../../components/TiptapEditor'
import { EditorToolbar } from '../../components/TiptapEditor/EditorToolbar'
import { PanelToolbar } from '../../components/PanelToolbar'
import { ReadingSelectionToolbar } from '../../components/ReadingSelectionToolbar'
import type { HighlightToolChoice } from '../../components/HighlightPalette'
import { markdownToEditorHtml } from '../../utils/markdownConverter'
import { MarkdownRenderer } from '../../components/MarkdownRenderer'
import { fetchNoteContent, type NoteContent } from '../../services/noteContentService'
import type { ReloadNote } from '../../components/QuickCheck/quickCheckStore'
import {
  getImageDescription,
  ImageDescriptions,
  noteSelectionHtml,
  noteSelectionMarkdown,
  noteSelectionRange,
  processSelectionWithImages,
} from '../../utils/selectionUtils'
import { QuotedContext } from '../../components/QuotedContextPopup'
import { API_BASE_URL, apiService } from '../../services/api'
import { GeneratingNote } from '../../types'
import type { FailedImage, MineruLayoutBlock, OutlineDoc } from '../../services/api/types'
import { HtmlNoteView, type RetrySelection, type RetryStageName } from './types'
import { GeneratingNotePanel } from './GeneratingNotePanel'
import type { HighlightColor } from '../../lib/highlightColors'
import { useHighlightUndo } from '../../hooks/useHighlightUndo'
import { useReadingSelection } from '../../hooks/useReadingSelection'
import { useReadingShortcuts } from '../../hooks/useReadingShortcuts'
import { useToolMode } from '../../hooks/useToolMode'
import { useToolbarPreferences } from '../../hooks/useToolbarPreferences'
import { topToolIdsFor } from '../../lib/actions/registry'
import type { ReadingActionCommands, ReadingActionId } from '../../lib/actions/types'
import { copyText } from '../../lib/imageActions'
import { openVibeSelection, useVibeSelectionAvailable } from '../../lib/vibeSelectionBridge'
import { NoteHighlightLayer, type NoteHighlightLayerHandle } from './NoteHighlightLayer'
import { useNoteHighlights } from './useNoteHighlights'
import { highlightAnchor, HighlightQuoteTooLongError, highlightsOverlappingRange } from './noteHighlight'
import { collectRenderedText, studyPassageFromRange, type StudyPassage } from './renderedText'
import { isInNoteOverlay } from '../../lib/noteOverlay'
import { NoteBlockMarquee } from './NoteBlockMarquee'
import { rangeForBlocks } from './noteBlockSelection'
import { useNoteToolGesture } from './useNoteToolGesture'
import type { TextPosition } from './noteGestureRange'
import type { PdfEntry } from '../../components/SidebarPdfViewer/PdfSwitcher'
import type { MineruBlockEventSource } from '../../lib/mineruBlockEvents'
import { ImagePreviewDialog, type ImagePreviewSource } from '../../components/ImagePreviewDialog'
import {
  applyImagePreviewTrigger,
  cleanImageLoadFailures,
  clearImageLoadFailure,
  findPreviewImageInRoot,
  hasImageFailed,
  imagePreviewLabel,
  removeImagePreviewTrigger,
  showImageLoadFailure,
  textWithoutAlerts,
} from '../../lib/imagePreviewTrigger'
import type { DecorationOwner, SelectionActionOwner, SlotRender } from '../../platform/slots'

import { DocumentFind } from '../../components/DocumentFind/DocumentFind'
import type { NoteSearchPositionRequest } from '../../components/DocumentFind/documentSearch'
import { ReadingProgressContext } from './readingProgressStore'
import { measureReadingProgress } from './readingProgress'
import { ReadingProgressBar } from './ReadingProgressViews'
import type { ReadingProgress } from './useReadingProgress'
import { contentLabel } from '@/lib/contentLabel'
import { HeadingRail, useDomRailHeadings } from '../../components/TiptapEditor/HeadingRail'
import { QuickCheckContext } from '../../components/QuickCheck/quickCheckContext'
import { useNoteQuickCheck } from '../../components/QuickCheck/useNoteQuickCheck'
import { IS_LOCAL_AUTH_MODE } from '../../contexts/AuthContext'
import { useOptionalEndpointConfig } from '../../contexts/EndpointConfigContext'
import { useOptionalModelDefaults } from '../../contexts/ModelDefaultsContext'
import { hasAvailableModel } from '../../lib/endpointState'
import { ModelSetupLink } from '../../components/ModelSetupLink'
import { watchHtmlNoteFonts } from '@/lib/htmlNoteFonts'
import {
  readNoteReadingPosition,
  restoreReadingPosition,
  trackReadingPosition,
  type NoteReadingPosition,
  type ReadingRestoreRequest,
  type ReadingSurface,
} from './noteReadingPosition'

const noteSurface = `h-full overflow-auto bg-background ${focusRing} focus-visible:ring-inset`
// A failed note action; each view places it so it is seen wherever the reader is.
const noteAlert =
  'z-20 flex w-fit items-center gap-2 rounded-md bg-popover py-1 pl-3 pr-1 text-xs text-destructive shadow-lg ring-1 ring-border'

interface NoteContentPanelProps {
  editorControlsHost?: HTMLElement | null
  /** Header host where the shared top tool group portals its registry toolbar. */
  toolbarHost?: HTMLElement | null
  searchRequest?: NoteSearchPositionRequest | null
  searchTitleRef?: React.RefObject<HTMLElement>
  onSearchAll?: (query: string) => void
  selectedNote: HtmlNoteView | null
  initialNotesError?: { cause: unknown; retry: () => void; loading: boolean } | null
  selectedGeneratingNote: GeneratingNote | undefined
  selectedGeneratingNoteId: string | null
  noteContentData: NoteContent | null
  loadingNoteContent: boolean
  noteContentError: string | null
  isNoteEditEnabled: boolean
  imageDescriptions: ImageDescriptions
  retrySelection: RetrySelection | null
  defaultModel: string
  provider: string
  iframeRef: React.RefObject<HTMLIFrameElement>
  tiptapEditorRef: React.RefObject<TiptapEditorRef>
  onRetryModelSelect: (generatingId: string, stage: RetryStageName, modelId: string, provider: string) => void
  onRetryStage: (generatingId: string, stageName: 'slides' | 'recording' | 'note', overrideModel?: string) => void
  onFailedImagesRetry?: (generatingId: string) => void
  onFailedImagesUpdate: (generatingId: string, failedImages: FailedImage[]) => void
  onSkipFailedAndGenerate: (generatingId: string, noteModel: string, provider: string) => void
  onRetrySlideFile?: (generatingId: string, fileIndex: number) => void
  onSkipSlideFile?: (generatingId: string, fileIndex: number) => void
  onForceContinueSlides?: (generatingId: string) => void
  onSubmitOutlineReview?: (generatingId: string, outline: OutlineDoc) => void
  onRetryOutlineReview?: (generatingId: string, taskId: string) => void
  onOutlineReviewDraftChange?: (generatingId: string, draft: OutlineDoc) => void
  onEditorTextSelect: (context: QuotedContext) => void
  onNoteContentDataChange: (updater: (prev: NoteContent | null) => NoteContent | null) => void
  onClearMarkdownCache: (taskId: string) => void
  /** Bumped after a version restore to remount the editor with the restored text and version. */
  editorReloadKey?: number
  /** Attaches the context to the Chat input and brings Chat on screen. */
  onAddToChat: (context: QuotedContext) => void
  selectedNoteId: string | null
  /** The current course has no notes, so the empty canvas offers uploading materials. */
  courseEmpty?: boolean
  /** Open the new-note dialog, which uploads slides and recordings. */
  onNewNote?: () => void
  onRetryLoadNoteContent: () => void
  pdfEntries: PdfEntry[]
  mineruBlocks: MineruLayoutBlock[]
  onMineruBlockHover: (blockId: string | null, source: MineruBlockEventSource) => void
  onMineruBlockClick: (blockId: string, source: MineruBlockEventSource) => void
  /** Whether the note has a video the workbench can open for citation jumps. */
  hasVideo?: boolean
  /** Position to bring the rendered note body back to. */
  restoreRequest?: ReadingRestoreRequest | null
  /** Reports where the reader is in the body (scroll, section, slide page, video moment). */
  onReadingPositionChange?: (taskId: string, position: NoteReadingPosition) => void
  /** Progress views and reports fed by the same scroll tracker as the reading position (Markdown notes). */
  readingProgress?: ReadingProgress
  /** Slot renderer and generic host navigation for plugin contributions. */
  renderSlot?: SlotRender
  openPanel?: (panelId: string) => void
  isPanelVisible?: (panelId: string) => boolean
  setUrlNode?: (node: string | undefined, panelId?: string) => void
  mobilePanel?: string | null
}

function cssHighlightsSupported(): boolean {
  return typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight === 'function'
}

function resolveIframeImageSrc(image: HTMLImageElement, iframeDoc: Document): string {
  const rawSrc = image.currentSrc || image.getAttribute('src') || image.src
  try {
    return new URL(rawSrc, iframeDoc.baseURI).toString()
  } catch {
    return rawSrc
  }
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtmlText(value).replace(/"/g, '&quot;')
}

export function NoteContentPanel({
  editorControlsHost,
  toolbarHost,
  selectedNote,
  initialNotesError,
  searchRequest,
  searchTitleRef,
  onSearchAll,
  selectedGeneratingNote,
  selectedGeneratingNoteId,
  noteContentData,
  loadingNoteContent,
  noteContentError,
  isNoteEditEnabled,
  tiptapEditorRef,
  onEditorTextSelect,
  onNoteContentDataChange,
  onClearMarkdownCache,
  editorReloadKey = 0,
  imageDescriptions: descriptions,
  retrySelection,
  defaultModel,
  provider,
  iframeRef,
  onRetryModelSelect,
  onRetryStage,
  onFailedImagesRetry,
  onFailedImagesUpdate,
  onSkipFailedAndGenerate,
  onRetrySlideFile,
  onSkipSlideFile,
  onForceContinueSlides,
  onSubmitOutlineReview,
  onRetryOutlineReview,
  onOutlineReviewDraftChange,
  onAddToChat,
  selectedNoteId,
  courseEmpty = false,
  onNewNote,
  onRetryLoadNoteContent,
  mineruBlocks,
  onMineruBlockHover,
  onMineruBlockClick,
  pdfEntries = [],
  hasVideo = false,
  restoreRequest,
  onReadingPositionChange,
  readingProgress,
  renderSlot,
  openPanel,
  isPanelVisible,
  setUrlNode,
  mobilePanel,
}: NoteContentPanelProps): JSX.Element {
  const { t } = useTranslation()
  const endpointConfig = useOptionalEndpointConfig()
  const modelDefaults = useOptionalModelDefaults()
  const needsModelSetup =
    IS_LOCAL_AUTH_MODE &&
    endpointConfig?.configStatus === 'ready' &&
    !hasAvailableModel(endpointConfig.endpoints, modelDefaults?.defaults)
  const [addTerm, setAddTerm] = useState<string | null>(null)
  const closeAddDialog = useCallback(() => setAddTerm(null), [])
  const openTaskId = selectedNote?.taskId
  useEffect(() => setAddTerm(null), [openTaskId])
  const [previewImage, setPreviewImage] = useState<ImagePreviewSource | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const markdownRootRef = useRef<HTMLDivElement>(null)
  const highlightLayerRef = useRef<NoteHighlightLayerHandle>(null)
  const imageBaseUrl = `${API_BASE_URL}/html_notes/task/${selectedNote?.taskId}/file/`
  const imageDescriptions = useMemo(
    () => ({ ...descriptions, baseUrl: imageBaseUrl }),
    [descriptions, imageBaseUrl],
  )
  const selectedTaskId = selectedNote?.taskId
  const selectedNoteType = selectedNote?.noteType
  const shortcutsEnabled =
    Boolean(selectedNote) &&
    !selectedGeneratingNoteId &&
    !loadingNoteContent &&
    !noteContentError &&
    !(selectedNoteType === 'markdown' && isNoteEditEnabled)
  const { preferences: toolbarPreferences } = useToolbarPreferences()
  const [highlightChoice, setHighlightChoice] = useState<HighlightToolChoice>('yellow')
  const [formatOpen, setFormatOpen] = useState(false)
  const [noteActionError, setNoteActionError] = useState<string | null>(null)
  const vibeSelectionAvailable = useVibeSelectionAvailable()
  const selectionToolbar = useReadingSelection({
    root: contentRef,
    iframe: iframeRef,
    enabled:
      Boolean(selectedNote) &&
      !selectedGeneratingNoteId &&
      !loadingNoteContent &&
      !noteContentError &&
      !previewImage,
    resetKey: selectedNoteId,
    allowImageSelection: false,
  })
  const clearToolbarSelection = selectionToolbar.clearSelection
  const markdownBodyReady =
    selectedNoteType === 'markdown' &&
    !selectedGeneratingNoteId &&
    !loadingNoteContent &&
    !noteContentError &&
    noteContentData?.task_id === selectedTaskId
  const noteContentRef = useRef(noteContentData)
  noteContentRef.current = noteContentData
  const measureRef = useRef<(() => void) | null>(null)
  const [bodyReload, setBodyReload] = useState(0)
  const reloadNote: ReloadNote = async (signal) => {
    const taskId = selectedTaskId
    if (!taskId) return false
    const latest = await fetchNoteContent(taskId, { signal })
    const current = noteContentRef.current
    if (signal.aborted || !latest || current?.task_id !== taskId || latest.version < current.version) return false
    // Edits made during the request stay under the editor's normal save and conflict handling.
    if (isNoteEditEnabled && tiptapEditorRef.current?.savedMarkdown() == null) return false
    onNoteContentDataChange((previous) => (previous?.task_id === taskId ? latest : previous))
    onClearMarkdownCache(taskId)
    setBodyReload((value) => value + 1)
    return true
  }
  const saveNote = useCallback(async () => {
    const saved = (await tiptapEditorRef.current?.save()) ?? true
    // A save can finish before React runs the measurement for the new version.
    if (saved) measureRef.current?.()
    return saved
  }, [tiptapEditorRef])
  const focusNote = useCallback(() => {
    if (isNoteEditEnabled) tiptapEditorRef.current?.focus()
    else contentRef.current?.focus({ preventScroll: true })
  }, [isNoteEditEnabled, tiptapEditorRef])
  const quickCheckVersion =
    selectedTaskId && noteContentData?.task_id === selectedTaskId ? noteContentData.version : undefined
  const quickCheck = useNoteQuickCheck({
    taskId: selectedTaskId ?? null,
    active: markdownBodyReady && Boolean(renderSlot),
    scrollerRef: contentRef,
    readingStore: readingProgress?.store,
    noteVersion: quickCheckVersion,
    saveNote,
    reloadNote,
    focusNote,
  })
  const readHeadings = useDomRailHeadings(markdownRootRef, contentRef, markdownBodyReady && !isNoteEditEnabled)
  const highlightsSupported = cssHighlightsSupported()
  const {
    highlights,
    error: highlightsError,
    createHighlight,
    recolorHighlight,
    updateHighlightAnchors,
    deleteHighlights,
    undoHighlights,
    reload: reloadHighlights,
  } = useNoteHighlights(selectedTaskId, {
    enabled: markdownBodyReady && highlightsSupported,
  })
  const { track } = useHighlightUndo({
    taskId: selectedTaskId ?? null,
    enabled: markdownBodyReady && highlightsSupported,
    undo: undoHighlights,
  })
  const [unlocatableIds, setUnlocatableIds] = useState<string[]>([])
  const [unlocatableOpen, setUnlocatableOpen] = useState(false)
  const [unlocatableError, setUnlocatableError] = useState<string | null>(null)
  useEffect(() => {
    setUnlocatableIds([])
    setUnlocatableOpen(false)
    setUnlocatableError(null)
  }, [selectedTaskId])
  useEffect(() => {
    if (!selectionToolbar.selection) setFormatOpen(false)
  }, [selectionToolbar.selection])
  useEffect(() => {
    setFormatOpen(false)
    setPreviewImage(null)
  }, [selectedNoteId])
  const unlocatableHighlights = useMemo(() => {
    if (!unlocatableIds.length) return []
    const ids = new Set(unlocatableIds)
    return highlights.filter((highlight) => ids.has(highlight.id))
  }, [highlights, unlocatableIds])
  const anchorForPassages = useCallback(
    (passages: StudyPassage[]) => {
      try {
        return highlightAnchor(passages)
      } catch (failure) {
        if (failure instanceof HighlightQuoteTooLongError) {
          throw new Error(t('Highlights can cover at most 2000 characters'))
        }
        throw failure
      }
    },
    [t],
  )
  const storeHighlight = useCallback(
    async (passages: StudyPassage[], color: HighlightColor) => {
      const anchors = anchorForPassages(passages)
      if (!anchors?.length) throw new Error(t('Failed to save highlight'))
      const [first, ...more] = anchors
      const save = createHighlight(more.length ? { color, ...first, more } : { color, ...first })
      track(
        'added',
        anchors.map((anchor) => anchor.quote).join(' '),
        save.then((result) => result.undoGroupId),
      )
      await save
    },
    [anchorForPassages, createHighlight, t, track],
  )
  const highlightQuote = useCallback(
    (ids: string[]) => {
      const selected = new Set(ids)
      const groups = new Set(highlights.filter((item) => selected.has(item.id)).map((item) => item.group_id))
      return highlights
        .filter((item) => selected.has(item.id) || (item.group_id != null && groups.has(item.group_id)))
        .map((item) => item.quote)
        .join(' ')
    },
    [highlights],
  )
  const recolor = useCallback(
    async (highlightId: string, color: HighlightColor) => {
      const save = recolorHighlight(highlightId, color)
      track('recolored', highlightQuote([highlightId]), save)
      await save
    },
    [highlightQuote, recolorHighlight, track],
  )
  const removeHighlights = useCallback(
    async (ids: string[]) => {
      if (!ids.length) return
      const save = deleteHighlights(ids)
      track('removed', highlightQuote(ids), save)
      await save
    },
    [deleteHighlights, highlightQuote, track],
  )
  const removeUnlocatable = useCallback(
    async (highlightId: string) => {
      setUnlocatableError(null)
      try {
        await removeHighlights([highlightId])
      } catch (failure) {
        setUnlocatableError(
          failure instanceof Error && failure.message ? failure.message : t('Failed to delete highlight'),
        )
      }
    },
    [removeHighlights, t],
  )
  const eraseRanges = useCallback(
    async (root: HTMLElement, ranges: Range[]) => {
      const ids =
        highlightLayerRef.current?.overlappingHighlightIds(ranges) ??
        highlightsOverlappingRange(root, ranges, highlights).map((item) => item.id)
      await removeHighlights(ids)
    },
    [highlights, removeHighlights],
  )
  const addKnowledgePoint = useCallback((term: string) => {
    setAddTerm(term.replace(/\s+/g, ' ').trim().slice(0, 256))
  }, [])
  const selectionOwnerBase = useMemo<Omit<SelectionActionOwner, 'surface' | 'selectedText' | 'passage'>>(
    () => ({
      t,
      openPanel: openPanel ?? (() => undefined),
      isPanelVisible: isPanelVisible ?? (() => false),
      setUrlNode: setUrlNode ?? (() => undefined),
      mobilePanel: mobilePanel ?? null,
      taskId: selectedNote?.taskId ?? null,
      addKnowledgePoint,
    }),
    [t, openPanel, isPanelVisible, setUrlNode, mobilePanel, selectedNote?.taskId, addKnowledgePoint],
  )
  type NoteDraft = {
    text: string
    passages: StudyPassage[]
    html: string
    ranges: Range[]
    root: HTMLElement
    ownerDocument: Document
  }

  /** `text` is what a selection reads as; ranges computed from a gesture read as their rendered passages. */
  const noteDraftForRange = useCallback(
    (root: HTMLElement, ranges: Range[], ownerDocument: Document, text?: string): NoteDraft | null => {
      const segments = ranges
        .map((range) => ({ range, passage: studyPassageFromRange(root, range) }))
        // A selected formula reads as text of its own while its rendered passage is empty.
        .filter(({ range, passage }) => (text || passage.text) && !isInNoteOverlay(range.commonAncestorContainer))
      if (!segments.length) return null
      const draftText = (text ?? segments.map(({ passage }) => passage.text).join('\n')).trim()
      if (!draftText) return null
      return {
        text: draftText,
        passages: segments.map(({ passage }) => passage),
        html: noteSelectionHtml(...segments.map(({ range }) => range)),
        ranges: segments.map(({ range }) => range.cloneRange()),
        root,
        ownerDocument,
      }
    },
    [],
  )

  const noteDraftFromState = useCallback((): NoteDraft | null => {
    const picked = selectionToolbar.selection
    if (!picked) return null
    const root =
      selectedNoteType === 'markdown'
        ? isNoteEditEnabled
          ? contentRef.current?.querySelector<HTMLElement>('.tiptap') ?? picked.surface
          : markdownRootRef.current ?? picked.surface
        : picked.surface
    return noteDraftForRange(root, [picked.range], picked.ownerDocument, picked.text)
  }, [isNoteEditEnabled, noteDraftForRange, selectedNoteType, selectionToolbar.selection])

  const clearNoteSelection = useCallback(() => {
    const ownerDocument = selectionToolbar.selection?.ownerDocument ?? document
    ownerDocument.getSelection()?.removeAllRanges()
    clearToolbarSelection()
  }, [clearToolbarSelection, selectionToolbar.selection])

  /** Drops a selection that a tool used or the reader dismissed with Escape. */
  const consumeNoteSelection = useCallback(() => {
    const editor =
      selectedNoteType === 'markdown' && isNoteEditEnabled ? tiptapEditorRef.current?.getEditor?.() : null
    // The editor restores its own selection over the DOM one, so it collapses too (no document change).
    if (editor && !editor.state.selection.empty) {
      const { state, view } = editor
      view.dispatch(state.tr.setSelection(Selection.near(state.doc.resolve(state.selection.to), -1)))
    }
    if (editor?.view.hasFocus()) {
      // The collapsed DOM selection is the caret the reader types at, so it stays.
      editor.view.focus()
      clearToolbarSelection()
    } else {
      clearNoteSelection()
    }
  }, [clearNoteSelection, clearToolbarSelection, isNoteEditEnabled, selectedNoteType, tiptapEditorRef])

  const runHighlightDraft = useCallback(
    (draft: NoteDraft, color: HighlightColor) => {
      setNoteActionError(null)
      void storeHighlight(draft.passages, color).catch((failure: unknown) => {
        setNoteActionError(
          failure instanceof Error && failure.message ? failure.message : t('Failed to save highlight'),
        )
      })
      consumeNoteSelection()
    },
    [consumeNoteSelection, storeHighlight, t],
  )

  const runEraseDraft = useCallback(
    (draft: NoteDraft) => {
      setNoteActionError(null)
      void eraseRanges(draft.root, draft.ranges).catch((failure: unknown) => {
        setNoteActionError(
          failure instanceof Error && failure.message ? failure.message : t('Failed to delete highlight'),
        )
      })
      consumeNoteSelection()
    },
    [consumeNoteSelection, eraseRanges, t],
  )

  const askVibe = useCallback(
    (passage: StudyPassage) => {
      if (!openVibeSelection(passage, selectedTaskId ?? '')) return
      openPanel?.('vibe')
      setUrlNode?.(undefined, 'vibe')
    },
    [openPanel, selectedTaskId, setUrlNode],
  )

  const resolvePreviewOpener = useCallback(
    (image: ImagePreviewSource): HTMLElement | null =>
      findPreviewImageInRoot(contentRef.current, image) ??
      findPreviewImageInRoot(iframeRef.current?.contentDocument ?? null, image),
    [iframeRef],
  )

  const noteImageDetails = useCallback(
    (image: ImagePreviewSource) => {
      const source = image.sourceUrl || image.src
      let path = /^(data|blob):/.test(source) ? '' : source.split(/[?#]/, 1)[0]
      try {
        path = decodeURIComponent(path)
      } catch {
        // Keep the raw path for malformed escapes.
      }
      const description = getImageDescription(path, imageDescriptions)
      const fileName = path.split('/').filter(Boolean).pop() ?? ''
      const alt = image.alt?.trim() ?? ''
      return { alt, description, fileName }
    },
    [imageDescriptions],
  )

  const explainPreviewImage = useCallback(
    (image: ImagePreviewSource) => {
      const { alt, description, fileName } = noteImageDetails(image)
      const source = image.sourceUrl || image.src
      const caption = [alt, description].filter(Boolean).join(' — ')
      const html = `<p><img src="${escapeHtmlAttribute(source)}" alt="${escapeHtmlAttribute(alt)}">${
        caption ? `<br>${escapeHtmlText(caption)}` : ''
      }</p>`
      const lines = Array.from(
        new Set(
          [alt, description ? `[Image: ${description}]` : '', fileName].map((line) => line.trim()).filter(Boolean),
        ),
      )
      onAddToChat({ html, text: lines.join('\n') || t('Image') })
      clearToolbarSelection()
      setPreviewImage(null)
    },
    [clearToolbarSelection, noteImageDetails, onAddToChat, t],
  )

  const askVibeAboutImage = useCallback(
    (image: ImagePreviewSource) => {
      const root =
        selectedNote?.noteType === 'markdown'
          ? isNoteEditEnabled
            ? (contentRef.current?.querySelector<HTMLElement>('.ProseMirror') ?? contentRef.current)
            : (markdownRootRef.current ?? contentRef.current)
          : (iframeRef.current?.contentDocument?.body ?? null)
      if (!root) return
      const opener = image.opener && root.contains(image.opener) ? image.opener : resolvePreviewOpener(image)
      const rendered = collectRenderedText(root)
      let start = 0
      if (rendered && opener) {
        let textOffset = 0
        for (const node of rendered.nodes) {
          if (node.node.compareDocumentPosition(opener) & Node.DOCUMENT_POSITION_FOLLOWING) {
            textOffset = node.start + node.node.length
          } else {
            break
          }
        }
        const images = Array.from(root.querySelectorAll('img'))
        const imageIndex = Math.max(0, images.indexOf(opener as HTMLImageElement))
        start = textOffset + imageIndex
      }
      const blockText = textWithoutAlerts(opener?.closest('p, figure, li, td, th, blockquote'))
      const nearby = rendered?.text.slice(Math.max(0, start - 400), start + 400).trim()
      const reference = (blockText || nearby || undefined)?.slice(0, 2000)
      const { alt, description, fileName } = noteImageDetails(image)
      const lines = Array.from(new Set([alt, description ?? '', fileName].map((line) => line.trim()).filter(Boolean)))
      const passage: StudyPassage = {
        text: (lines.join('\n') || t('Image')).slice(0, 2000),
        source: 'diagram',
        start,
        reference,
      }
      if (!openVibeSelection(passage, selectedTaskId ?? '')) return
      clearToolbarSelection()
      setPreviewImage(null)
      openPanel?.('vibe')
      setUrlNode?.(undefined, 'vibe')
    },
    [
      clearToolbarSelection,
      iframeRef,
      isNoteEditEnabled,
      noteImageDetails,
      openPanel,
      resolvePreviewOpener,
      selectedNote?.noteType,
      selectedTaskId,
      setUrlNode,
      t,
    ],
  )

  const notePreviewCommands = useMemo<Partial<ReadingActionCommands>>(
    () => ({
      explainImage: () => {
        if (previewImage) explainPreviewImage(previewImage)
      },
      askVibe: () => {
        if (previewImage) askVibeAboutImage(previewImage)
      },
    }),
    [askVibeAboutImage, explainPreviewImage, previewImage],
  )

  const editorBody = () => contentRef.current?.querySelector<HTMLElement>('.tiptap') ?? null
  /** The element whose children are the note's blocks. */
  const noteBody = () =>
    isNoteEditEnabled
      ? editorBody()
      : (markdownRootRef.current?.querySelector<HTMLElement>('.markdown-renderer') ?? markdownRootRef.current)
  /** The one place a note tool acts on a draft, for both the floating toolbar and the header tools. */
  const runNoteTool = (id: ReadingActionId, draft: NoteDraft, color: HighlightColor = 'yellow') => {
    switch (id) {
      case 'highlight':
        runHighlightDraft(draft, color)
        return
      case 'erase-highlight':
        runEraseDraft(draft)
        return
      case 'ask-vibe':
        consumeNoteSelection()
        askVibe(draft.passages[0])
        return
      case 'save-knowledge':
        addKnowledgePoint(draft.text)
        consumeNoteSelection()
        return
      case 'add-to-chat':
        consumeNoteSelection()
        onAddToChat(processSelectionWithImages(draft.html, draft.text, imageDescriptions))
    }
  }

  const noteCapabilities = useMemo(() => {
    const capabilities = new Set<ReadingActionId>(['select', 'add-to-chat', 'copy', 'explain-image'])
    if (selectedNoteType === 'markdown') capabilities.add('save-knowledge')
    if (vibeSelectionAvailable) capabilities.add('ask-vibe')
    if (isNoteEditEnabled && selectedNoteType === 'markdown') capabilities.add('format')
    if (highlightsSupported && markdownBodyReady) {
      capabilities.add('highlight')
      capabilities.add('erase-highlight')
    }
    return capabilities
  }, [highlightsSupported, isNoteEditEnabled, markdownBodyReady, selectedNoteType, vibeSelectionAvailable])

  const availableNoteTools = useMemo(
    () => topToolIdsFor('note', toolbarPreferences),
    [toolbarPreferences],
  )
  const { activeTool: activeNoteTool, setActiveTool: setActiveNoteTool } = useToolMode(
    'select',
    selectedNoteId ?? null,
    availableNoteTools,
  )
  // A failure notice belongs to the note and tool that raised it.
  useEffect(() => setNoteActionError(null), [selectedNoteId, activeNoteTool])

  const noteImagePreview = (
    <ImagePreviewDialog
      image={previewImage}
      onClose={() => setPreviewImage(null)}
      panel="note"
      capabilities={noteCapabilities}
      commands={notePreviewCommands}
      preferences={toolbarPreferences}
      resolveOpener={resolvePreviewOpener}
    />
  )
  const runSelectionTool = (id: ReadingActionId, color?: HighlightColor) => {
    const draft = noteDraftFromState()
    if (draft) runNoteTool(id, draft, color)
  }

  const noteCommands: ReadingActionCommands = {
    select: () => setActiveNoteTool('select'),
    highlight: (color) => {
      if (noteDraftFromState()) runSelectionTool('highlight', color)
      else setHighlightChoice(color)
    },
    eraseHighlight: () => {
      if (noteDraftFromState()) runSelectionTool('erase-highlight')
      else setHighlightChoice('eraser')
    },
    askVibe: () => runSelectionTool('ask-vibe'),
    saveKnowledge: () => runSelectionTool('save-knowledge'),
    addToChat: () => runSelectionTool('add-to-chat'),
    copy: () => {
      const draft = noteDraftFromState()
      if (!draft) return
      if (selectedNoteType === 'markdown') {
        // Chromium's Clipboard API rewrites relative image URLs in HTML, so use the native copy event.
        if (!document.execCommand('copy')) setNoteActionError(t('Copy failed'))
        return
      }
      void copyText(draft.text).catch((failure: unknown) => {
        setNoteActionError(failure instanceof Error && failure.message ? failure.message : t('Copy failed'))
      })
    },
    format: () => setFormatOpen((open) => !open),
  }

  // An HTML note lives in an iframe that takes no header gesture: Ask Vibe is offered on its selection.
  const headerCapabilities = useMemo(() => {
    if (selectedNoteType === 'markdown') return noteCapabilities
    const capabilities = new Set(noteCapabilities)
    capabilities.delete('ask-vibe')
    return capabilities
  }, [noteCapabilities, selectedNoteType])
  const headerToolsSettled = selectedNoteType !== 'markdown' || markdownBodyReady
  useEffect(() => {
    if (headerToolsSettled && !headerCapabilities.has(activeNoteTool)) setActiveNoteTool('select')
  }, [activeNoteTool, headerCapabilities, headerToolsSettled, setActiveNoteTool])

  // The same root as the floating toolbar, so both anchor a passage at the same offsets.
  const noteTextRoot = () => (isNoteEditEnabled ? editorBody() : markdownRootRef.current)
  const runArmedTool = (draft: NoteDraft) => {
    if (activeNoteTool !== 'highlight') runNoteTool(activeNoteTool, draft)
    else if (highlightChoice === 'eraser') runNoteTool('erase-highlight', draft)
    else runNoteTool('highlight', draft, highlightChoice)
  }
  /** Leaves the editor's caret where a drag ended, so typing carries on from there. */
  const caretTo = ({ node, offset }: TextPosition) => {
    const editor = isNoteEditEnabled ? tiptapEditorRef.current?.getEditor?.() : null
    if (!editor?.view.hasFocus()) return
    const { state, view } = editor
    const at = state.doc.resolve(view.posAtDOM(node, offset))
    view.dispatch(state.tr.setSelection(Selection.near(at, -1)))
  }
  const { marquee, dragging } = useNoteToolGesture({
    surfaceRef: contentRef,
    getBody: noteBody,
    activeTool: activeNoteTool,
    enabled: markdownBodyReady && !previewImage,
    resetKey: selectedTaskId,
    onBoxStart: () => {
      setNoteActionError(null)
      consumeNoteSelection()
    },
    onDrag: (ranges, end) => {
      const root = noteTextRoot()
      const draft = root && noteDraftForRange(root, ranges, root.ownerDocument)
      if (!draft) {
        consumeNoteSelection()
        return
      }
      caretTo(end)
      runArmedTool(draft)
    },
    onSelection: () => {
      const root = noteTextRoot()
      const selection = window.getSelection()
      if (!root || !selection || selection.isCollapsed || !selection.rangeCount) return
      const range = selection.getRangeAt(0).cloneRange()
      // A triple click on the last block ends the selection just past the note, with no text out there.
      if (root.contains(range.startContainer) && !root.contains(range.endContainer)) {
        const past = range.cloneRange()
        past.setStart(root, root.childNodes.length)
        if (!past.toString().trim()) range.setEnd(root, root.childNodes.length)
      }
      // A selection that runs past the note names no passage of it, so the tool leaves it alone.
      if (!root.contains(range.commonAncestorContainer)) return
      const draft = noteDraftForRange(root, [range], root.ownerDocument, selection.toString())
      if (draft) runArmedTool(draft)
    },
    onBlocks: (blocks) => {
      const root = noteTextRoot()
      const range = rangeForBlocks(blocks)
      if (!root || !range) return
      const passage = studyPassageFromRange(root, range)
      if (passage.text) askVibe(passage)
      else setNoteActionError(t('The boxed content has no text to quote'))
    },
    onCancel: consumeNoteSelection,
  })

  useReadingShortcuts({
    enabled: shortcutsEnabled,
    panel: 'note',
    activeTool: activeNoteTool,
    onToolChange: setActiveNoteTool,
    capabilities: headerCapabilities,
    commands: noteCommands,
    preferences: toolbarPreferences,
    iframe: iframeRef,
    frameKey: `${selectedNote?.taskId ?? ''}/${selectedNote?.fileName ?? ''}`,
  })

  const decorationOwner = (surface: DecorationOwner['surface'], editable: boolean): DecorationOwner => ({
    t,
    surface,
    taskId: selectedTaskId ?? '',
    scrollerRef: contentRef,
    rootRef: markdownRootRef,
    iframeRef,
    editable,
    renderSlot: renderSlot ?? (() => null),
    openPanel: openPanel ?? (() => undefined),
    isPanelVisible: isPanelVisible ?? (() => false),
    setUrlNode: setUrlNode ?? (() => undefined),
    mobilePanel: mobilePanel ?? null,
    addTerm,
    onAddClose: closeAddDialog,
    saveNote,
    noteVersion: quickCheckVersion,
  })
  const highlightNotices =
    highlightsSupported && markdownBodyReady ? (
      <div className="mx-auto max-w-4xl space-y-1 px-5 pt-2 text-xs sm:px-8">
        {highlightsError && (
          <div role="alert" className="flex items-center gap-2 text-destructive">
            <span>{explainFailure('Failed to load highlights', highlightsError, t)}</span>
            <button type="button" onClick={reloadHighlights} className={controlButton}>
              <RotateCcw aria-hidden="true" />
              {t('Retry')}
            </button>
          </div>
        )}
        {unlocatableHighlights.length > 0 && (
          <div className="space-y-1 rounded-lg bg-muted/50 p-2">
            <button
              type="button"
              aria-expanded={unlocatableOpen}
              onClick={() => setUnlocatableOpen((open) => !open)}
              className="font-medium text-muted-foreground hover:text-foreground"
            >
              {t('{{count}} highlights could not be located', { count: unlocatableHighlights.length })}
            </button>
            {unlocatableOpen && (
              <ul role="list" className="space-y-1">
                {unlocatableHighlights.map((highlight) => (
                  <li key={highlight.id} className="flex items-center justify-between gap-2">
                    <span {...contentLabel(highlight.quote)} className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                      <ContentText text={highlight.quote} />
                    </span>
                    <Tooltip>
                      <button
                        type="button"
                        aria-label={t('Remove highlight')}
                        onClick={() => void removeUnlocatable(highlight.id)}
                        className="shrink-0 text-destructive hover:underline"
                      >
                        <Eraser aria-hidden="true" className="size-3.5" />
                      </button>
                    </Tooltip>
                  </li>
                ))}
              </ul>
            )}
            {unlocatableError && (
              <p role="alert" className="text-destructive">
                {explainError(unlocatableError, t)}
              </p>
            )}
          </div>
        )}
      </div>
    ) : null
  const noteErrorNotice = (placement: string) =>
    noteActionError && (
      <div role="alert" className={`${noteAlert} ${placement}`}>
        <span>{explainError(noteActionError, t)}</span>
        <Tooltip>
          <button
            type="button"
            aria-label={t('Close')}
            onClick={() => setNoteActionError(null)}
            className={`${controlBandButton} size-6`}
          >
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
    )
  // Floats over a Markdown note from a zero-height anchor: showing or clearing it leaves the block under
  // the pointer where it is, so a press that clears it still quotes that block.
  const floatingNoteError = <div className="sticky top-2 z-20 h-0">{noteErrorNotice('absolute left-4 top-0')}</div>
  const markdownContent = noteContentData?.content
  const editorContent = useMemo(
    () => (markdownContent === undefined ? '' : markdownToEditorHtml(markdownContent, imageBaseUrl)),
    [markdownContent, imageBaseUrl],
  )
  const regenerateChapter = useCallback<RegenerateChapter>(
    (request, onMessage, signal) =>
      apiService.regenerateChapterStream(selectedTaskId ?? '', request, onMessage, signal),
    [selectedTaskId],
  )

  const findRequest = searchRequest?.noteId === selectedNoteId ? searchRequest : undefined
  const searchId = findRequest?.requestId
  const positionedSearch = useRef<number>()
  const restoreRequestRef = useRef(restoreRequest)
  restoreRequestRef.current = restoreRequest
  const restoredTokenRef = useRef<number | null>(null)
  const measuredVersionRef = useRef<string | null>(null)

  /** Restore the pending request (if any) for `taskId`, then report positions as the reader scrolls. */
  const onMeasure = readingProgress?.onMeasure
  const beginReading = useCallback(
    (surface: ReadingSurface, taskId: string, measureProgress = false): (() => void) => {
      let stopTracking: (() => void) | undefined
      let canReport = false
      const measure = () => {
        if (!measureProgress) return
        const noteText =
          selectedNoteType === 'markdown' && isNoteEditEnabled
            ? (tiptapEditorRef.current?.savedMarkdown() ?? null)
            : noteContentRef.current?.task_id === taskId
              ? noteContentRef.current.content
              : null
        const measurement = measureReadingProgress(surface)
        if (isNoteEditEnabled) measurement.doc = tiptapEditorRef.current?.getEditor?.()?.state.doc
        onMeasure?.(taskId, measurement, noteText)
      }
      const remeasure = () => {
        if (canReport) measure()
      }
      const track = (reportNow = true) => {
        canReport = reportNow
        stopTracking = trackReadingPosition(surface, (position) => {
          canReport = true
          onReadingPositionChange?.(taskId, position)
          measure()
        })
        if (reportNow) {
          onReadingPositionChange?.(taskId, readNoteReadingPosition(surface))
          measure()
        }
      }
      const request = restoreRequestRef.current
      // The location hook issues a request for every selected note; one that still names the
      // previous note means the selection has not reached the hook yet, so nothing is read.
      if (request && request.taskId !== taskId) return () => undefined
      if (measureProgress) measureRef.current = remeasure
      // A result takes precedence over the initial reading position, but later map jumps still restore.
      if (request && searchId !== undefined && positionedSearch.current !== searchId) {
        positionedSearch.current = searchId
        restoredTokenRef.current = request.token
      }
      if (!request || request.token === restoredTokenRef.current) {
        track()
        return () => {
          stopTracking?.()
          if (measureRef.current === remeasure) measureRef.current = null
        }
      }
      const { anchor, scrollTop, headingId } = request.position
      const cancelRestore = restoreReadingPosition(surface, { anchor, scrollTop, headingId }, (outcome) => {
        restoredTokenRef.current = request.token
        // A position that was never reached is not where the reader is: report only once they scroll.
        track(outcome !== 'gave-up')
      })
      return () => {
        cancelRestore()
        stopTracking?.()
        if (measureRef.current === remeasure) measureRef.current = null
      }
    },
    [onReadingPositionChange, onMeasure, searchId, selectedNoteType, isNoteEditEnabled, tiptapEditorRef],
  )

  const restoreToken = restoreRequest && restoreRequest.taskId === selectedTaskId ? restoreRequest.token : null

  useEffect(() => {
    const scroller = contentRef.current
    if (!markdownBodyReady || !scroller || !selectedTaskId) return
    measuredVersionRef.current = `${selectedTaskId}:${noteContentRef.current?.version}`
    return beginReading({ root: scroller, scroller, events: scroller }, selectedTaskId, true)
  }, [beginReading, markdownBodyReady, selectedTaskId, isNoteEditEnabled, restoreToken])

  // An edit can move chapters even when the scroll position stays fixed.
  useEffect(() => {
    if (!markdownBodyReady || !isNoteEditEnabled || !onMeasure) return
    const editor = tiptapEditorRef.current?.getEditor?.()
    if (!editor) return
    const measure = () => measureRef.current?.()
    editor.on('update', measure)
    // A rebuilt editor counts as unsaved until its create event sets the saved baseline.
    editor.on('create', measure)
    return () => {
      editor.off('update', measure)
      editor.off('create', measure)
    }
  }, [markdownBodyReady, isNoteEditEnabled, selectedTaskId, editorReloadKey, bodyReload, tiptapEditorRef, onMeasure])

  // A saved, restored or reloaded body has new chapter offsets even while the reader stays still.
  const noteContentVersion = noteContentData?.version
  useEffect(() => {
    if (!markdownBodyReady || !selectedTaskId || noteContentVersion === undefined) return
    const key = `${selectedTaskId}:${noteContentVersion}`
    if (measuredVersionRef.current === key) return
    measuredVersionRef.current = key
    measureRef.current?.()
  }, [markdownBodyReady, noteContentVersion, selectedTaskId])

  const selectedFileName = selectedNote?.fileName
  // Declared before the reading position effect: its load listener runs first, on the fonts the reader sees.
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe || !selectedTaskId || selectedNoteType === 'markdown' || selectedGeneratingNoteId) return
    return watchHtmlNoteFonts(iframe)
  }, [iframeRef, selectedTaskId, selectedFileName, selectedNoteType, selectedGeneratingNoteId])

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe || !selectedTaskId || selectedNoteType === 'markdown' || selectedGeneratingNoteId) return
    let stop: (() => void) | undefined
    const begin = () => {
      stop?.()
      stop = undefined
      try {
        const doc = iframe.contentDocument
        const view = iframe.contentWindow
        if (!doc?.body || !view) return
        const scroller = (doc.scrollingElement ?? doc.documentElement) as HTMLElement
        stop = beginReading({ root: doc.body, scroller, events: view }, selectedTaskId)
      } catch {
        // Reading position needs a same-origin note document.
      }
    }
    iframe.addEventListener('load', begin)
    // A document that finished loading before this effect (re)ran has no further load event.
    const doc = iframe.contentDocument
    if (doc && doc.URL !== 'about:blank' && doc.readyState === 'complete') begin()
    return () => {
      iframe.removeEventListener('load', begin)
      stop?.()
    }
  }, [
    beginReading,
    iframeRef,
    selectedTaskId,
    selectedFileName,
    selectedNoteType,
    selectedGeneratingNoteId,
    restoreToken,
  ])

  // Listen for text selection in iframe and extract context
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return

    let cleanupHandler: (() => void) | undefined

    const handleIframeLoad = (): void => {
      try {
        cleanupHandler?.()
        const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document
        if (!iframeDoc) return

        const openIframeImage = (opener: HTMLElement): void => {
          const image = opener as HTMLImageElement
          const src = resolveIframeImageSrc(image, image.ownerDocument)
          clearToolbarSelection()
          setPreviewImage({
            src,
            alt: image.alt || undefined,
            opener: image,
            sourceUrl: src,
          })
        }

        const handleMouseUp = (): void => {
          const selection = iframeDoc.getSelection()
          if (!selection || selection.isCollapsed || !selection.rangeCount) {
            return
          }

          const range = selection.getRangeAt(0)
          const fragment = range.cloneContents()
          const tempDiv = iframeDoc.createElement('div')
          tempDiv.appendChild(fragment)
          cleanImageLoadFailures(tempDiv)
          const plainText = selection.toString().trim()

          if (!plainText) return

          const html = tempDiv.innerHTML

          if (html && plainText) {
            const processed = processSelectionWithImages(html, plainText, imageDescriptions)
            onEditorTextSelect(processed)
          }
        }

        const imageFromEvent = (event: Event): HTMLImageElement | null => {
          const target = event.target as { tagName?: string } | null
          return target?.tagName === 'IMG' ? (target as HTMLImageElement) : null
        }

        const failureMessage = t('Failed to load image')
        const showImageFailure = (image: HTMLImageElement): void => {
          removeImagePreviewTrigger(image)
          const alert = showImageLoadFailure(image, failureMessage)
          alert.style.display = 'block'
          alert.style.userSelect = 'none'
          alert.style.marginTop = '4px'
          alert.style.padding = '2px 6px'
          alert.style.border = '1px solid #fca5a5'
          alert.style.borderRadius = '4px'
          alert.style.backgroundColor = '#fee2e2'
          alert.style.color = '#991b1b'
          alert.style.fontSize = '12px'
          alert.style.lineHeight = '1.4'
        }

        const handleImageClick = (event: MouseEvent): void => {
          const target = event.target as { closest?: (selector: string) => Element | null } | null
          const image = target?.closest?.('img') as HTMLImageElement | null
          if (!image || image.getAttribute('role') !== 'button') return
          if (!image.src && !image.currentSrc && !image.getAttribute('src')) return
          event.preventDefault()
          event.stopPropagation()
          openIframeImage(image)
        }

        const handleImageLoad = (event: Event): void => {
          const image = imageFromEvent(event)
          if (!image) return
          clearImageLoadFailure(image)
          applyImagePreviewTrigger(image, imagePreviewLabel(image.alt || undefined, t), openIframeImage)
        }

        const handleImageError = (event: Event): void => {
          const image = imageFromEvent(event)
          if (!image) return
          showImageFailure(image)
        }

        for (const image of Array.from(iframeDoc.querySelectorAll<HTMLImageElement>('img'))) {
          if (hasImageFailed(image)) {
            showImageFailure(image)
          } else {
            clearImageLoadFailure(image)
            applyImagePreviewTrigger(image, imagePreviewLabel(image.alt || undefined, t), openIframeImage)
          }
        }

        iframeDoc.addEventListener('load', handleImageLoad, true)
        iframeDoc.addEventListener('error', handleImageError, true)
        iframeDoc.addEventListener('mouseup', handleMouseUp)
        iframeDoc.addEventListener('click', handleImageClick)

        cleanupHandler = () => {
          iframeDoc.removeEventListener('load', handleImageLoad, true)
          iframeDoc.removeEventListener('error', handleImageError, true)
          iframeDoc.removeEventListener('mouseup', handleMouseUp)
          iframeDoc.removeEventListener('click', handleImageClick)
        }
      } catch {
        // Cross-origin iframe access denied — text selection unavailable
      }
    }

    iframe.addEventListener('load', handleIframeLoad)
    handleIframeLoad()

    return () => {
      iframe.removeEventListener('load', handleIframeLoad)
      cleanupHandler?.()
    }
  }, [selectedNoteId, imageDescriptions, iframeRef, clearToolbarSelection, onEditorTextSelect, t])

  // If a generating note is selected, show its streaming content with stage progress
  if (selectedGeneratingNoteId && selectedGeneratingNote) {
    return (
      <GeneratingNotePanel
        generatingNote={selectedGeneratingNote}
        retrySelection={retrySelection}
        defaultModel={defaultModel}
        provider={provider}
        onRetryModelSelect={onRetryModelSelect}
        onRetryStage={onRetryStage}
        onFailedImagesRetry={onFailedImagesRetry}
        onFailedImagesUpdate={onFailedImagesUpdate}
        onSkipFailedAndGenerate={onSkipFailedAndGenerate}
        onRetrySlideFile={onRetrySlideFile}
        onSkipSlideFile={onSkipSlideFile}
        onForceContinueSlides={onForceContinueSlides}
        onSubmitOutlineReview={onSubmitOutlineReview}
        onRetryOutlineReview={onRetryOutlineReview}
        onOutlineReviewDraftChange={onOutlineReviewDraftChange}
      />
    )
  }

  if (!selectedNote) {
    if (initialNotesError) {
      return (
        <div role="alert" className="flex min-h-full flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="max-w-prose break-words text-sm text-destructive">
            {explainFailure('Your notes could not be loaded.', initialNotesError.cause, t)}
          </p>
          <button
            type="button"
            className={controlButton}
            onClick={initialNotesError.retry}
            disabled={initialNotesError.loading}
          >
            {t('Retry')}
          </button>
        </div>
      )
    }
    return (
      <div className="flex min-h-full items-center px-4 text-foreground">
        {courseEmpty ? (
          <EmptyState
            title={t('No notes in this course yet')}
            action={
              <button type="button" onClick={onNewNote} className={controlPrimaryButton}>
                <Upload aria-hidden="true" />
                {t('Upload materials')}
              </button>
            }
          >
            <>
              {t('Upload lecture materials to generate study notes')}
              {needsModelSetup && (
                <p className="mt-tight">
                  {t('Set up a model first: notes, Chat and translation need one.')}
                  <ModelSetupLink className="ml-1" />
                </p>
              )}
            </>
          </EmptyState>
        ) : (
          <EmptyState title={t('Choose a note from the sidebar')} />
        )}
      </div>
    )
  }

  const find = (
    <DocumentFind
      key={`${selectedNote.id}:${searchId}`}
      kind="note"
      request={findRequest}
      title={searchTitleRef}
      content={contentRef}
      markdown={markdownRootRef}
      iframe={iframeRef}
      editor={selectedNote.noteType === 'markdown' && isNoteEditEnabled ? tiptapEditorRef : undefined}
      onSearchAll={onSearchAll}
    />
  )

  const editorInstance = tiptapEditorRef.current?.getEditor?.() ?? null
  const selectionEditing = selectedNote.noteType === 'markdown' && isNoteEditEnabled
  const selectionForToolbar = previewImage ? null : selectionToolbar.selection
  const selectionPassage =
    selectionForToolbar && !selectionEditing
      ? (() => {
          const root =
            selectedNote.noteType === 'markdown' ? (markdownRootRef.current ?? selectionForToolbar.surface) : selectionForToolbar.surface
          try {
            return studyPassageFromRange(root, selectionForToolbar.range)
          } catch {
            return undefined
          }
        })()
      : undefined
  const selectionSlotActions =
    renderSlot && selectionForToolbar
      ? renderSlot('note.selectionAction', {
          ...selectionOwnerBase,
          surface: selectionEditing ? 'editor' : 'body',
          selectedText: selectionForToolbar.text,
          editor: selectionEditing ? (editorInstance ?? undefined) : undefined,
          passage: selectionPassage,
          onDismiss: clearNoteSelection,
        })
      : null
  const toolbarPortal = toolbarHost
    ? createPortal(
        <PanelToolbar
          ariaLabel={t('Note tools')}
          panel="note"
          activeTool={activeNoteTool}
          onToolChange={setActiveNoteTool}
          highlightChoice={highlightChoice}
          onHighlightChoiceChange={setHighlightChoice}
          commands={noteCommands}
          capabilities={headerCapabilities}
          preferences={toolbarPreferences}
          shortcutsEnabled={shortcutsEnabled}
        />,
        toolbarHost,
      )
    : null
  const noteFloating = (
    <>
      <NoteBlockMarquee marquee={marquee} />
      <ReadingSelectionToolbar
        // It floats over the note, where it would cover the text a drag is reaching for.
        selection={dragging ? null : selectionForToolbar}
        panel="note"
        capabilities={noteCapabilities}
        commands={noteCommands}
        preferences={toolbarPreferences}
        highlightColor={highlightChoice === 'eraser' ? 'yellow' : highlightChoice}
        onDismiss={(reason) => (reason === 'escape' ? consumeNoteSelection() : clearNoteSelection())}
        shortcutsEnabled={shortcutsEnabled}
        extraActions={
          selectionSlotActions ? (
            <div
              data-selection-toolbar-keep-open
              className="flex shrink-0 items-center gap-0.5"
              onKeyDown={(event) => event.stopPropagation()}
            >
              {selectionSlotActions}
            </div>
          ) : undefined
        }
      />
      {formatOpen &&
        editorInstance &&
        selectionForToolbar &&
        createPortal(
          <div
            data-testid="note-format-palette"
            className="fixed z-[86] max-w-[calc(100vw-1rem)] rounded-xl bg-popover p-1 shadow-lg ring-1 ring-border"
            style={{
              top: Math.min(
                Math.max(8, selectionForToolbar.rect.bottom + 54),
                Math.max(8, window.innerHeight - 230),
              ),
              left: Math.min(
                Math.max(8, selectionForToolbar.rect.left),
                Math.max(8, window.innerWidth - 360),
              ),
            }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <EditorToolbar editor={editorInstance} manual={false} onDismiss={() => setFormatOpen(false)} />
          </div>,
          document.body,
        )}
    </>
  )

  if (selectedNote.noteType === 'markdown') {
    if (loadingNoteContent) {
      return (
        <p role="status" className="p-block text-sm text-muted-foreground">
          {t('Loading…')}
        </p>
      )
    }

    if (noteContentError || !noteContentData) {
      return (
        <div role="alert" className="flex min-h-full items-center justify-center p-block">
          <div className="max-w-md space-y-row text-center">
            <p className="break-words text-sm text-foreground">
              {explainError(noteContentError || 'Failed to load note content.', t)}
            </p>
            <button type="button" onClick={onRetryLoadNoteContent} className={controlButton}>
              <RotateCcw aria-hidden="true" />
              {t('Retry')}
            </button>
          </div>
        </div>
      )
    }

    if (isNoteEditEnabled) {
      return (
        <div ref={contentRef} tabIndex={-1} className={noteSurface}>
          {readingProgress && <ReadingProgressBar store={readingProgress.store} taskId={selectedNote.taskId} />}
          {toolbarPortal}
          {floatingNoteError}
          {markdownBodyReady && find}
          {highlightNotices}
          <QuickCheckContext.Provider value={quickCheck.value}>
            <ReadingProgressContext.Provider value={readingProgress?.store}>
              {renderSlot?.('note.decoration', decorationOwner('edit', true))}
            </ReadingProgressContext.Provider>
            {highlightsSupported && (
              <NoteHighlightLayer
                ref={highlightLayerRef}
                scrollerRef={contentRef}
                taskId={selectedNote.taskId}
                editable
                allowPlainClick={activeNoteTool === 'highlight'}
                highlights={highlights}
                onRecolor={recolor}
                onDelete={(id) => removeHighlights([id])}
                onAnchorChange={async (updates) => {
                  await updateHighlightAnchors(updates)
                }}
                onUnlocatableChange={setUnlocatableIds}
              />
            )}
            <TiptapEditor
              editorControlsHost={editorControlsHost}
              key={`${selectedNote.taskId}:${editorReloadKey}:${bodyReload}`}
              ref={tiptapEditorRef}
              content={editorContent}
              contentType="html"
              editable
              taskId={selectedNote.taskId}
              initialVersion={noteContentData.version}
              initialMarkdown={noteContentData.content}
              imageBaseUrl={imageBaseUrl}
              citationBasePath={imageBaseUrl}
              citationPdfEntries={pdfEntries}
              enableVideoCitations={hasVideo}
              mineruBlocks={mineruBlocks}
              onMineruBlockHover={onMineruBlockHover}
              onMineruBlockClick={onMineruBlockClick}
              lazyImages
              onPreviewImage={setPreviewImage}
              onTextSelect={onEditorTextSelect}
              imageDescriptions={imageDescriptions}
              regenerateChapter={noteContentData?.chaptered ? regenerateChapter : undefined}
              chapterEnds
              onSaveComplete={(version, markdown) => {
                onNoteContentDataChange((previous) =>
                  previous?.task_id === selectedNote.taskId ? { ...previous, content: markdown, version } : previous,
                )
                onClearMarkdownCache(selectedNote.taskId)
              }}
              contentClassName="mx-auto max-w-4xl pl-2 pt-2 pb-6 text-[15px] leading-7 sm:px-8 sm:pt-4"
              ariaLabel={t('Note editor')}
              chapterProgress={readingProgress && { source: readingProgress.store, taskId: selectedNote.taskId }}
            />
          </QuickCheckContext.Provider>
          {noteImagePreview}
          {noteFloating}
        </div>
      )
    }

    return (
      <div ref={contentRef} tabIndex={-1} className={`${noteSurface} px-5 pb-6 sm:px-8`}>
        {readingProgress && <ReadingProgressBar store={readingProgress.store} taskId={selectedNote.taskId} />}
        {toolbarPortal}
        {floatingNoteError}
        {markdownBodyReady && find}
        {highlightNotices}
        <QuickCheckContext.Provider value={quickCheck.value}>
          <ReadingProgressContext.Provider value={readingProgress?.store}>
            {renderSlot?.('note.decoration', decorationOwner('read', false))}
          </ReadingProgressContext.Provider>
          <HeadingRail
            headings={readHeadings}
            progress={readingProgress && { source: readingProgress.store, taskId: selectedNote.taskId }}
          />
          {highlightsSupported && (
            <NoteHighlightLayer
              ref={highlightLayerRef}
              scrollerRef={contentRef}
              rootRef={markdownRootRef}
              taskId={selectedNote.taskId}
              editable={false}
              allowPlainClick={activeNoteTool === 'highlight'}
              highlights={highlights}
              onRecolor={recolor}
              onDelete={(id) => removeHighlights([id])}
              onAnchorChange={async (updates) => {
                await updateHighlightAnchors(updates)
              }}
              onUnlocatableChange={setUnlocatableIds}
            />
          )}
          <div
            ref={markdownRootRef}
            className="pt-6"
            onCopy={(event) => {
              const range = noteSelectionRange(event.currentTarget)
              if (!range || !event.clipboardData) return
              const html = noteSelectionHtml(range)
              const markdown = noteSelectionMarkdown(range, imageDescriptions, html)
              if (!markdown) return
              event.clipboardData.setData('text/plain', markdown)
              event.clipboardData.setData('text/html', html)
              event.preventDefault()
            }}
          >
            <MarkdownRenderer
              content={noteContentData.content}
              baseImagePath={imageBaseUrl}
              className="mx-auto max-w-4xl text-[15px] leading-7"
              mineruBlocks={mineruBlocks}
              onMineruBlockHover={onMineruBlockHover}
              onMineruBlockClick={onMineruBlockClick}
              pdfEntries={pdfEntries}
              enableVideoCitations={hasVideo}
              chapterEnds
              onPreviewImage={setPreviewImage}
            />
          </div>
        </QuickCheckContext.Provider>
        {noteImagePreview}
        {noteFloating}
      </div>
    )
  }

  return (
    <>
      {toolbarPortal}
      {find}
      {noteErrorNotice('absolute left-4 top-4')}
      <iframe
        key={`${selectedNote.taskId}/${selectedNote.fileName}`}
        ref={iframeRef}
        src={`${API_BASE_URL}/html_notes/task/${selectedNote.taskId}/html/${encodeURIComponent(selectedNote.fileName)}`}
        className="w-full h-full border-none bg-background"
        sandbox="allow-scripts allow-same-origin"
        title="Note Preview"
      />
      {renderSlot?.('note.decoration', decorationOwner('html', false))}
      {noteImagePreview}
      {noteFloating}
    </>
  )
}
