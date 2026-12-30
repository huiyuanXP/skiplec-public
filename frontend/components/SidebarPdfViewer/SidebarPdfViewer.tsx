import { memo, useCallback, useEffect, useId, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight, Maximize2, Move, ZoomIn, ZoomOut } from 'lucide-react'
import { controlBandButton, controlButton, controlField, controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { PanelHeader } from '@/components/Workbench/PanelHeader'
import { cn } from '@/lib/utils'
import type { MineruLayoutPage } from '../../services/api/types'
import {
  flashMineruBlockClick,
  getCurrentMineruBlockSelection,
  MINERU_BLOCK_HOVER_CLASS,
  MINERU_BLOCK_HOVER_EVENT,
  MINERU_BLOCK_SELECT_EVENT,
  MINERU_BLOCK_SELECTED_CLASS,
  syncMineruBlockClass,
  type MineruBlockEventDetail,
  type MineruBlockEventSource,
} from '../../lib/mineruBlockEvents'
import { PdfBlockLayer } from './PdfBlockLayer'
import { MAX_PDF_SCALE, MIN_PDF_SCALE, usePdfViewer, type PdfErrorKind } from './usePdfViewer'

const PDF_ZOOM_STEP = 1.2
const EMPTY_MINERU_PAGES: MineruLayoutPage[] = []

const PDF_ERROR_MESSAGES: Record<PdfErrorKind, string> = {
  missing: 'This PDF is no longer available. It may have been replaced or deleted.',
  damaged: 'This PDF file is damaged and cannot be opened.',
  network: 'Could not load the PDF file. Check your connection and retry.',
}

export interface SidebarPdfViewerProps {
  pdfUrl: string
  jumpRequest: {
    page: number
    blockId?: string
    requestId: number
  } | null
  mineruPages?: MineruLayoutPage[]
  onBlockHover?: (blockId: string | null, source: MineruBlockEventSource) => void
  onBlockClick?: (blockId: string, source: MineruBlockEventSource) => void
  /** The page on screen changed (1-based); feeds the chat Agent's reading position. */
  onPageChange?: (page: number) => void
  /**
   * Called with the page to reopen when Retry follows a missing PDF.
   * Lets the host re-read its file list so a replaced file can resolve to a new URL.
   */
  onMissingRetry?: (page: number) => void
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target instanceof HTMLElement && target.isContentEditable) return true
  if (target.closest('input, textarea, select')) return true
  const editable = target.closest('[contenteditable]')
  return editable !== null && editable.getAttribute('contenteditable') !== 'false'
}

function PdfErrorNotice({ kind, strip, onRetry }: { kind: PdfErrorKind; strip: boolean; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      className={
        strip
          ? 'absolute inset-x-0 top-0 z-[4] flex items-center justify-between gap-3 border-b border-border bg-card px-3 py-2'
          : 'absolute inset-0 z-[4] flex flex-col items-center justify-center gap-3 p-6 text-center'
      }
    >
      <p className="text-sm text-destructive">{t(PDF_ERROR_MESSAGES[kind])}</p>
      <button type="button" className={controlButton} onClick={onRetry}>
        {t('Retry')}
      </button>
    </div>
  )
}

function PdfPasswordForm({ wrong, onSubmit }: { wrong: boolean; onSubmit: (value: string) => void }) {
  const { t } = useTranslation()
  const inputId = useId()
  const [value, setValue] = useState('')
  return (
    <form
      className="absolute inset-0 z-[4] flex items-center justify-center p-4"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit(value)
        setValue('')
      }}
    >
      <div className="flex w-full max-w-xs flex-col gap-2 rounded-lg border border-border bg-card p-4 shadow-sm">
        <p className="text-sm text-foreground">{t('This PDF is password protected.')}</p>
        {wrong && (
          <p role="alert" className="text-sm text-destructive">
            {t('Wrong password. Try again.')}
          </p>
        )}
        <label htmlFor={inputId} className="mt-1 text-xs text-muted-foreground">
          {t('Password')}
        </label>
        <input
          id={inputId}
          type="password"
          autoComplete="off"
          className={cn(controlField, 'h-9')}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <button type="submit" className={cn(controlButton, 'self-end')}>
          {t('Open')}
        </button>
      </div>
    </form>
  )
}

/**
 * SidebarPdfViewer - Inline PDF viewer that fills the sidebar space.
 *
 * Renders the PDF through the usePdfViewer hook and provides page navigation,
 * zoom, drag panning and MinerU block overlays.
 */
function SidebarPdfViewerComponent({
  pdfUrl,
  jumpRequest,
  mineruPages = EMPTY_MINERU_PAGES,
  onBlockHover,
  onBlockClick,
  onPageChange,
  onMissingRetry,
}: SidebarPdfViewerProps) {
  const { t } = useTranslation()
  const {
    containerRef,
    viewerRef,
    loaded,
    error,
    password,
    page,
    pageCount,
    scale,
    isFitWidth,
    pageElements,
    goToPage,
    zoomTo,
    fitWidth,
    retry,
  } = usePdfViewer({ pdfUrl, jumpRequest, mineruPages, onPageChange, onMissingRetry })
  const [isPanning, setIsPanning] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const suppressClickRef = useRef(false)
  const panStateRef = useRef<{
    container: HTMLElement
    startX: number
    startY: number
    scrollLeft: number
    scrollTop: number
    moved: boolean
  } | null>(null)

  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    const handleHover = (event: Event) => {
      const blockId = (event as CustomEvent<MineruBlockEventDetail>).detail?.blockId ?? null
      syncMineruBlockClass(root, MINERU_BLOCK_HOVER_CLASS, blockId)
    }
    const handleSelect = (event: Event) => {
      const blockId = (event as CustomEvent<MineruBlockEventDetail>).detail?.blockId ?? null
      syncMineruBlockClass(root, MINERU_BLOCK_SELECTED_CLASS, blockId)
      flashMineruBlockClick(root, blockId)
      requestAnimationFrame(() => flashMineruBlockClick(root, blockId))
    }

    syncMineruBlockClass(root, MINERU_BLOCK_SELECTED_CLASS, getCurrentMineruBlockSelection())
    window.addEventListener(MINERU_BLOCK_HOVER_EVENT, handleHover)
    window.addEventListener(MINERU_BLOCK_SELECT_EVENT, handleSelect)
    return () => {
      window.removeEventListener(MINERU_BLOCK_HOVER_EVENT, handleHover)
      window.removeEventListener(MINERU_BLOCK_SELECT_EVENT, handleSelect)
    }
  }, [mineruPages])

  const zoomOut = useCallback(() => {
    zoomTo(scale / PDF_ZOOM_STEP)
  }, [scale, zoomTo])

  const zoomIn = useCallback(() => {
    zoomTo(scale * PDF_ZOOM_STEP)
  }, [scale, zoomTo])

  const zoomWithWheelRef = useRef<(deltaY: number) => void>(() => undefined)
  zoomWithWheelRef.current = (deltaY: number) => {
    if (deltaY < 0) zoomIn()
    else if (deltaY > 0) zoomOut()
  }

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const handleWheel = (event: WheelEvent) => {
      if (!event.metaKey && !event.ctrlKey) return
      event.preventDefault()
      zoomWithWheelRef.current(event.deltaY)
    }
    // React attaches wheel listeners as passive, so preventDefault needs a native listener.
    viewport.addEventListener('wheel', handleWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', handleWheel)
  }, [])

  const goToPreviousPage = useCallback(() => {
    if (page > 1) goToPage(page - 1)
  }, [goToPage, page])

  const goToNextPage = useCallback(() => {
    if (page < pageCount) goToPage(page + 1)
  }, [goToPage, page, pageCount])

  const isHoveringViewportRef = useRef(false)

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const handleMouseEnter = () => {
      isHoveringViewportRef.current = true
    }
    const handleMouseLeave = () => {
      isHoveringViewportRef.current = false
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      const activeElement = document.activeElement
      const focusInside = activeElement instanceof Node && viewport.contains(activeElement)
      if (!isHoveringViewportRef.current && !focusInside) return
      if (event.defaultPrevented) return
      if (event.ctrlKey || event.metaKey || event.shiftKey) return
      if (isEditableTarget(event.target)) return
      const next = (event.altKey && event.key === 'ArrowDown') || (!event.altKey && event.key === 'PageDown')
      const previous = (event.altKey && event.key === 'ArrowUp') || (!event.altKey && event.key === 'PageUp')
      if (!next && !previous) return
      // The scroller captures and releases a jump landing before this bubble listener sets the new one.
      event.preventDefault()
      if (next) goToNextPage()
      else goToPreviousPage()
    }

    viewport.addEventListener('mouseenter', handleMouseEnter)
    viewport.addEventListener('mouseleave', handleMouseLeave)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      viewport.removeEventListener('mouseenter', handleMouseEnter)
      viewport.removeEventListener('mouseleave', handleMouseLeave)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [goToNextPage, goToPreviousPage])

  const handlePanMove = useCallback((event: globalThis.MouseEvent) => {
    const panState = panStateRef.current
    if (!panState) return
    event.preventDefault()
    const deltaX = event.clientX - panState.startX
    const deltaY = event.clientY - panState.startY
    if (Math.abs(deltaX) > 3 || Math.abs(deltaY) > 3) {
      panState.moved = true
    }
    panState.container.scrollLeft = panState.scrollLeft - deltaX
    panState.container.scrollTop = panState.scrollTop - deltaY
  }, [])

  const endPan: () => void = useCallback(() => {
    if (panStateRef.current?.moved) {
      suppressClickRef.current = true
      window.setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
    }
    panStateRef.current = null
    setIsPanning(false)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    document.removeEventListener('mousemove', handlePanMove)
    document.removeEventListener('mouseup', endPan)
  }, [handlePanMove])

  const startPan = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      const target = event.target
      if (!(target instanceof Element)) return
      // Text and links stay with the browser for selecting and following.
      if (target.closest('a')) return
      if (
        target.closest('[data-mineru-block-id]') === null &&
        target.closest('button, input, textarea, select, form, [role="alert"]')
      ) {
        return
      }
      const textSpan = target.closest('.textLayer span')
      if (textSpan && (textSpan.textContent ?? '').trim().length > 0) return

      const container = containerRef.current
      if (!container) return

      event.preventDefault()
      window.getSelection()?.removeAllRanges()
      panStateRef.current = {
        container,
        startX: event.clientX,
        startY: event.clientY,
        scrollLeft: container.scrollLeft,
        scrollTop: container.scrollTop,
        moved: false,
      }
      setIsPanning(true)
      document.body.style.cursor = 'grabbing'
      document.body.style.userSelect = 'none'
      document.addEventListener('mousemove', handlePanMove)
      document.addEventListener('mouseup', endPan)
    },
    [containerRef, endPan, handlePanMove],
  )

  useEffect(() => {
    return () => {
      document.removeEventListener('mousemove', handlePanMove)
      document.removeEventListener('mouseup', endPan)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
  }, [endPan, handlePanMove])

  const showPager = loaded && pageCount > 0

  return (
    <div ref={rootRef} className="sidebar-pdf-viewer flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {/* Custom page navigation bar */}
      <PanelHeader className="justify-between gap-2 px-2">
        <div className="flex shrink-0 items-center gap-2">
          {showPager ? (
            <>
              <Tooltip>
                <button
                  onClick={goToPreviousPage}
                  disabled={page <= 1}
                  className={cn(controlIconButton, 'size-7')}
                  type="button"
                  aria-label={t('Previous page')}
                >
                  <ChevronLeft />
                </button>
              </Tooltip>
              <span className="min-w-12 text-center text-xs text-muted-foreground">
                {page} / {pageCount}
              </span>
              <Tooltip>
                <button
                  onClick={goToNextPage}
                  disabled={page >= pageCount}
                  className={cn(controlIconButton, 'size-7')}
                  type="button"
                  aria-label={t('Next page')}
                >
                  <ChevronRight />
                </button>
              </Tooltip>
            </>
          ) : error ? null : (
            <span className="px-1 text-xs text-muted-foreground">{t('Loading...')}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <div className="flex items-center gap-0.5 rounded-lg bg-background p-0.5 ring-1 ring-inset ring-foreground/15">
            <Tooltip>
              <button
                type="button"
                onClick={zoomOut}
                disabled={scale <= MIN_PDF_SCALE + 0.01}
                className={cn(controlBandButton, 'size-7')}
                aria-label={t('Zoom out')}
              >
                <ZoomOut />
              </button>
            </Tooltip>
            <span className="min-w-10 text-center text-[11px] tabular-nums text-muted-foreground">
              {isFitWidth ? t('Fit') : `${Math.round(scale * 100)}%`}
            </span>
            <Tooltip>
              <button
                type="button"
                onClick={zoomIn}
                disabled={scale >= MAX_PDF_SCALE - 0.01}
                className={cn(controlBandButton, 'size-7')}
                aria-label={t('Zoom in')}
              >
                <ZoomIn />
              </button>
            </Tooltip>
            <Tooltip>
              <button
                type="button"
                onClick={fitWidth}
                disabled={isFitWidth}
                className={cn(controlBandButton, 'size-7')}
                aria-label={t('Fit PDF to width')}
              >
                <Maximize2 />
              </button>
            </Tooltip>
          </div>
          <div className="hidden items-center gap-1 text-[11px] text-muted-foreground xl:flex" aria-hidden="true">
            <Move className="size-3" />
            <span>{t('Drag')}</span>
          </div>
        </div>
      </PanelHeader>

      {/* The viewport keeps a fixed flex slot; the scroller inside it owns scrolling and panning. */}
      <div
        ref={viewportRef}
        data-testid="sidebar-pdf-viewer-viewport"
        className={cn(
          'sidebar-pdf-viewer__viewport relative h-0 min-h-0 flex-1 overflow-hidden',
          isPanning ? 'cursor-grabbing' : 'cursor-grab',
        )}
        onMouseDown={startPan}
      >
        <div
          ref={containerRef}
          className="sidebar-pdf-viewer__scroller absolute inset-0 overflow-auto overscroll-contain"
          tabIndex={0}
        >
          <div ref={viewerRef} className="pdfViewer" />
        </div>
        {error && <PdfErrorNotice kind={error} strip={loaded} onRetry={retry} />}
        {password && <PdfPasswordForm wrong={password.wrong} onSubmit={password.submit} />}
      </div>

      <PdfBlockLayer
        pageElements={pageElements}
        mineruPages={mineruPages}
        currentPage={page}
        onBlockHover={onBlockHover}
        onBlockClick={onBlockClick}
        suppressClickRef={suppressClickRef}
      />
    </div>
  )
}

export const SidebarPdfViewer = memo(SidebarPdfViewerComponent)
