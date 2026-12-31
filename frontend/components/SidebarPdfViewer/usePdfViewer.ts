import { useCallback, useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import {
  AnnotationEditorType,
  AnnotationMode,
  GlobalWorkerOptions,
  PasswordResponses,
  PixelsPerInch,
  getDocument,
} from 'pdfjs-dist'
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
// pdf_viewer.mjs reads globalThis.pdfjsLib when it evaluates, so the pdfjs-dist import above stays first.
import { EventBus, LinkTarget, PDFLinkService, PDFViewer, RenderingStates } from 'pdfjs-dist/web/pdf_viewer.mjs'
import { getAuthHeaders } from '../../services/api'
import type { MineruLayoutPage } from '../../services/api/types'
import { flashMineruBlockClick } from '../../lib/mineruBlockEvents'
import { PDF_WORKER_URL } from '../../lib/pdfWorker'

import './pdfViewer.css'

GlobalWorkerOptions.workerSrc = PDF_WORKER_URL

export const MIN_PDF_SCALE = 0.35
export const MAX_PDF_SCALE = 3

const USER_INPUT_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

export type PdfErrorKind = 'missing' | 'damaged' | 'network'

export interface PdfJumpRequest {
  page: number
  blockId?: string
  requestId: number
}

export interface PdfViewerState {
  /** Scroll container; the component positions it absolutely. */
  containerRef: RefObject<HTMLDivElement>
  /** The `.pdfViewer` element inside the container. */
  viewerRef: RefObject<HTMLDivElement>
  loaded: boolean
  /** Remains set when a page fails after the document loaded. */
  error: PdfErrorKind | null
  password: { wrong: boolean; submit(value: string): void } | null
  /** 1-based page on screen. */
  page: number
  pageCount: number
  /** CSS pixels per PDF point, matching the toolbar percentage display. */
  scale: number
  isFitWidth: boolean
  /** `.page` elements, available from `pagesinit`; cleared on unmount. */
  pageElements: HTMLElement[]
  goToPage(page: number): void
  zoomTo(scale: number): void
  fitWidth(): void
  retry(): void
}

interface Landing {
  page: number
  blockId?: string
}

interface PdfEngine {
  viewer: PDFViewer
  linkService: PDFLinkService
  eventBus: EventBus
  loadingTask: PDFDocumentLoadingTask | null
  pdfDocument: PDFDocumentProxy | null
  cancelled: boolean
}

type DocumentTarget = {
  setDocument(pdfDocument: PDFDocumentProxy | null): void
  _pagesCapability?: { promise: Promise<unknown> }
}

function normalizeScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1
  const rounded = Math.round(scale * 100) / 100
  return Math.min(Math.max(rounded, MIN_PDF_SCALE), MAX_PDF_SCALE)
}

function clampPage(page: number, pageCount: number): number {
  const rounded = Number.isFinite(page) ? Math.round(page) : 1
  const atLeastOne = Math.max(rounded, 1)
  return pageCount > 0 ? Math.min(atLeastOne, pageCount) : atLeastOne
}

function toCssScale(viewerScale: number): number {
  return viewerScale * PixelsPerInch.PDF_TO_CSS_UNITS
}

function toViewerScale(cssScale: number): number {
  return cssScale / PixelsPerInch.PDF_TO_CSS_UNITS
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('name' in error)) return undefined
  const name = (error as { name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}

function classifyLoadError(error: unknown): PdfErrorKind {
  const name = errorName(error)
  if (name === 'InvalidPDFException') return 'damaged'
  if (name === 'MissingPDFException') return 'missing'
  if (name === 'UnexpectedResponseException') {
    const status = (error as { status?: unknown }).status
    if (status === 404 || status === 410 || status === 416) return 'missing'
  }
  return 'network'
}

function isDestroyFailure(error: unknown): boolean {
  const name = errorName(error)
  return name === 'AbortException' || name === 'RenderingCancelledException'
}

function findMineruBlock(landing: Landing, pages: MineruLayoutPage[]) {
  if (!landing.blockId) return null
  const mineruPage = pages.find((candidate) => candidate.pageIndex === landing.page - 1)
  const block = mineruPage?.blocks.find((candidate) => candidate.id === landing.blockId)
  if (!mineruPage || !block) return null
  return { mineruPage, block }
}

interface CachedPageView {
  div: HTMLElement
  renderingState: number
  destroy(): void
}

function releaseFarPageViews(container: HTMLElement, viewer: PDFViewer) {
  const containerHeight = container.clientHeight
  if (containerHeight <= 0) return
  const viewportTop = container.getBoundingClientRect().top
  const viewportBottom = viewportTop + containerHeight
  const margin = containerHeight * 2
  // Far rendered pages keep their canvases alive; destroying them bounds memory and scroll-back re-renders them.
  for (const pageView of viewer.getCachedPageViews() as Set<CachedPageView>) {
    if (pageView.renderingState !== RenderingStates.FINISHED) continue
    const rect = pageView.div.getBoundingClientRect()
    const beyondAbove = rect.bottom < viewportTop - margin
    const beyondBelow = rect.top > viewportBottom + margin
    if (beyondAbove || beyondBelow) pageView.destroy()
  }
}

export function usePdfViewer(options: {
  pdfUrl: string
  jumpRequest: PdfJumpRequest | null
  mineruPages: MineruLayoutPage[]
  onPageChange?: (page: number) => void
  /** Called with the target page when Retry follows a missing PDF, so the host can re-read its file list and resolve a replaced file to a new URL. */
  onMissingRetry?: (page: number) => void
}): PdfViewerState {
  const { pdfUrl, jumpRequest, mineruPages, onPageChange, onMissingRetry } = options

  const containerRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<HTMLDivElement>(null)
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState<PdfErrorKind | null>(null)
  const [password, setPassword] = useState<PdfViewerState['password']>(null)
  const [page, setPage] = useState(1)
  const [pageCount, setPageCount] = useState(0)
  const [scale, setScale] = useState(1)
  const [isFitWidth, setIsFitWidth] = useState(true)
  const [pageElements, setPageElements] = useState<HTMLElement[]>([])
  const [retryCount, setRetryCount] = useState(0)

  const engineRef = useRef<PdfEngine | null>(null)
  const landingRef = useRef<Landing | null>(null)
  const pageRef = useRef(1)
  // The reader shown at the start is page 1 before any callback; null means this document has not reported yet.
  const reportedPageRef = useRef<number | null>(null)
  const pageCountRef = useRef(0)
  const pageElementsRef = useRef<HTMLElement[]>([])
  const isFitWidthRef = useRef(true)
  const mineruPagesRef = useRef(mineruPages)
  const lastRequestIdRef = useRef<number | null>(null)
  const onPageChangeRef = useRef(onPageChange)
  const onMissingRetryRef = useRef(onMissingRetry)
  const flashFrameRef = useRef<number | null>(null)
  const landingBlockFoundRef = useRef(false)

  onPageChangeRef.current = onPageChange
  onMissingRetryRef.current = onMissingRetry
  mineruPagesRef.current = mineruPages

  const reportFailure = useCallback((failure: unknown, owner: PdfEngine) => {
    if (owner.cancelled || engineRef.current !== owner || isDestroyFailure(failure)) return
    setError(classifyLoadError(failure))
  }, [])

  const checkPage = useCallback(
    (pageNumber: number) => {
      const owner = engineRef.current
      const documentProxy = owner?.pdfDocument
      if (!owner || !documentProxy) return
      void documentProxy.getPage(pageNumber).catch((failure: unknown) => {
        reportFailure(failure, owner)
      })
    },
    [reportFailure],
  )

  const syncCurrentPage = useCallback(() => {
    const owner = engineRef.current
    const container = containerRef.current
    // Until pagesinit PDFViewer answers page 1, which would overwrite the position being restored.
    if (!owner || pageCountRef.current <= 0) return
    // A hidden panel keeps the reader's position and reports nothing until it is visible again.
    if (container && container.clientHeight === 0) return
    const landing = landingRef.current
    const nextPage = landing ? landing.page : owner.viewer.currentPageNumber
    if (!Number.isFinite(nextPage) || nextPage < 1) return
    if (pageRef.current !== nextPage) {
      pageRef.current = nextPage
      setPage(nextPage)
      checkPage(nextPage)
    }
    if (reportedPageRef.current !== nextPage) {
      reportedPageRef.current = nextPage
      onPageChangeRef.current?.(nextPage)
    }
  }, [checkPage])

  const aim = useCallback(() => {
    const landing = landingRef.current
    const owner = engineRef.current
    const container = containerRef.current
    if (!landing || !owner || !container) return
    if (container.clientHeight === 0) return
    const { viewer } = owner
    const count = viewer.pagesCount
    if (count <= 0) return
    const pageNumber = clampPage(landing.page, count)
    landing.page = pageNumber

    const found = findMineruBlock(landing, mineruPagesRef.current)
    if (found) {
      const pageElement =
        pageElementsRef.current[pageNumber - 1] ??
        container.querySelector<HTMLElement>(`.page[data-page-number="${pageNumber}"]`)
      if (pageElement && found.mineruPage.height > 0) {
        const pageHeight = pageElement.offsetHeight || pageElement.getBoundingClientRect().height
        if (pageHeight > 0) {
          const [, top, , bottom] = found.block.bbox
          const blockCenter = pageElement.offsetTop + ((top + bottom) / 2 / found.mineruPage.height) * pageHeight
          const maxScrollTop = Math.max(container.scrollHeight - container.clientHeight, 0)
          const nextScrollTop = Math.min(Math.max(blockCenter - container.clientHeight / 2, 0), maxScrollTop)
          container.scrollTop = nextScrollTop
          landingBlockFoundRef.current = true
          if (flashFrameRef.current !== null) cancelAnimationFrame(flashFrameRef.current)
          flashFrameRef.current = requestAnimationFrame(() => {
            flashFrameRef.current = null
            flashMineruBlockClick(container, landing.blockId ?? null)
          })
          return
        }
      }
    }

    viewer.scrollPageIntoView({ pageNumber })
  }, [])

  const zoomTo = useCallback((requestedScale: number) => {
    const nextScale = normalizeScale(requestedScale)
    isFitWidthRef.current = false
    setIsFitWidth(false)
    setScale(nextScale)
    const owner = engineRef.current
    if (owner && !owner.cancelled && owner.pdfDocument) {
      owner.viewer.currentScale = toViewerScale(nextScale)
    }
  }, [])

  const fitWidth = useCallback(() => {
    isFitWidthRef.current = true
    setIsFitWidth(true)
    const owner = engineRef.current
    if (owner && !owner.cancelled && owner.pdfDocument) {
      owner.viewer.currentScaleValue = 'page-width'
    }
  }, [])

  const goToPage = useCallback(
    (targetPage: number) => {
      landingRef.current = { page: clampPage(targetPage, pageCountRef.current) }
      landingBlockFoundRef.current = false
      const owner = engineRef.current
      if (!owner || owner.viewer.pagesCount <= 0) return
      syncCurrentPage()
      aim()
    },
    [aim, syncCurrentPage],
  )

  const retry = useCallback(() => {
    const targetPage = landingRef.current?.page ?? pageRef.current
    landingRef.current = { page: targetPage }
    landingBlockFoundRef.current = false
    if (error === 'missing') onMissingRetryRef.current?.(targetPage)
    setRetryCount((count) => count + 1)
  }, [error])

  // A new document starts from its own first page and accepts its jump request again.
  useEffect(() => {
    landingRef.current = null
    landingBlockFoundRef.current = false
    lastRequestIdRef.current = null
  }, [pdfUrl])

  useEffect(() => {
    const container = containerRef.current
    const viewerElement = viewerRef.current
    if (!container || !viewerElement) return

    pageRef.current = 1
    reportedPageRef.current = null
    pageCountRef.current = 0
    pageElementsRef.current = []
    isFitWidthRef.current = true
    setLoaded(false)
    setError(null)
    setPassword(null)
    setPage(1)
    setPageCount(0)
    setScale(1)
    setIsFitWidth(true)
    setPageElements([])

    const abortController = new AbortController()
    const eventBus = new EventBus()
    const linkService = new PDFLinkService({
      eventBus,
      externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: 'noopener noreferrer',
    })
    // pdf_viewer.d.mts omits abortSignal even though PDFViewer 4.10.38 listens on it for teardown.
    const viewerOptions = {
      container,
      viewer: viewerElement,
      eventBus,
      linkService,
      abortSignal: abortController.signal,
      removePageBorders: true,
      annotationMode: AnnotationMode.ENABLE,
      annotationEditorMode: AnnotationEditorType.DISABLE,
      maxCanvasPixels: 2 ** 24,
    } as ConstructorParameters<typeof PDFViewer>[0] & { abortSignal: AbortSignal }
    const viewer = new PDFViewer(viewerOptions)
    linkService.setViewer(viewer)

    const engine: PdfEngine = {
      viewer,
      linkService,
      eventBus,
      loadingTask: null,
      pdfDocument: null,
      cancelled: false,
    }
    engineRef.current = engine

    let pagesReady = false
    const listenerOptions = { signal: abortController.signal }
    const wrappedStructTreePages = new WeakSet<object>()

    const handlePagesInit = () => {
      if (engine.cancelled) return
      viewer.currentScaleValue = 'page-width'
      const pages = Array.from(container.querySelectorAll<HTMLElement>('.page'))
      pageElementsRef.current = pages
      setPageElements(pages)
      const pagesCount = viewer.pagesCount
      pageCountRef.current = pagesCount
      setPageCount(pagesCount)
      const initialScale = toCssScale(viewer.currentScale)
      if (Number.isFinite(initialScale) && initialScale > 0) setScale(initialScale)
      pagesReady = true
      setLoaded(true)
      const landing = landingRef.current
      if (landing) landing.page = clampPage(landing.page, pagesCount)
      syncCurrentPage()
      if (landing) aim()
    }

    const handlePageChanging = () => {
      if (engine.cancelled) return
      syncCurrentPage()
    }

    const handleUpdateViewArea = () => {
      if (engine.cancelled) return
      syncCurrentPage()
      releaseFarPageViews(container, viewer)
    }

    const handleScaleChanging = (event: { scale?: number }) => {
      if (engine.cancelled) return
      if (typeof event?.scale === 'number' && Number.isFinite(event.scale)) {
        setScale(toCssScale(event.scale))
      }
      if (pagesReady && landingRef.current) aim()
    }

    const handlePagesLoaded = () => {
      if (engine.cancelled) return
      if (landingRef.current) aim()
    }

    const handlePageRendered = (event: { error?: unknown; pageNumber?: number }) => {
      if (engine.cancelled) return
      if (event?.error && isDestroyFailure(event.error)) return
      if (event?.error) reportFailure(event.error, engine)
      const pageNumber = event.pageNumber
      if (typeof pageNumber !== 'number' || !Number.isFinite(pageNumber) || pageNumber < 1) return
      const pageElement =
        pageElementsRef.current[pageNumber - 1] ??
        container.querySelector<HTMLElement>(`.page[data-page-number="${pageNumber}"]`)
      // pdf.js leaves a failed page's canvas black, so it stays hidden until the page draws successfully.
      if (event.error) pageElement?.setAttribute('data-render-error', 'true')
      else pageElement?.removeAttribute('data-render-error')
    }

    const handleLayerRendered = (event: { error?: unknown }) => {
      if (engine.cancelled) return
      if (event?.error) reportFailure(event.error, engine)
    }

    const handlePageRender = (event: { source?: { pdfPage?: { getStructTree?: () => Promise<unknown> } } }) => {
      if (engine.cancelled) return
      const pdfPage = event?.source?.pdfPage
      if (!pdfPage || typeof pdfPage.getStructTree !== 'function' || wrappedStructTreePages.has(pdfPage)) return
      const getStructTree = pdfPage.getStructTree
      wrappedStructTreePages.add(pdfPage)
      // PDFPageView awaits getStructTree without catching, so a rejection would escape as an unhandled error.
      pdfPage.getStructTree = async () => {
        try {
          return await getStructTree.call(pdfPage)
        } catch (failure: unknown) {
          reportFailure(failure, engine)
          return null
        }
      }
    }

    eventBus.on('pagesinit', handlePagesInit, listenerOptions)
    eventBus.on('pagesloaded', handlePagesLoaded, listenerOptions)
    eventBus.on('pagechanging', handlePageChanging, listenerOptions)
    eventBus.on('updateviewarea', handleUpdateViewArea, listenerOptions)
    eventBus.on('scalechanging', handleScaleChanging, listenerOptions)
    eventBus.on('pagerendered', handlePageRendered, listenerOptions)
    eventBus.on('pagerender', handlePageRender, listenerOptions)
    eventBus.on('textlayerrendered', handleLayerRendered, listenerOptions)

    let resizeFrame: number | null = null
    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (resizeFrame !== null) return
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = null
          if (engine.cancelled) return
          if (container.clientHeight === 0) return
          syncCurrentPage()
          if (isFitWidthRef.current) viewer.currentScaleValue = 'page-width'
          viewer.update()
          if (landingRef.current) aim()
        })
      })
      resizeObserver.observe(container)
    }

    const loadingTask = getDocument({
      url: pdfUrl,
      httpHeaders: getAuthHeaders(),
      withCredentials: true,
    })
    engine.loadingTask = loadingTask

    loadingTask.onPassword = (updatePassword: (password: string) => void, reason: number) => {
      if (engine.cancelled) return
      setPassword({
        wrong: reason === PasswordResponses.INCORRECT_PASSWORD,
        submit(value: string) {
          if (engine.cancelled) return
          setPassword(null)
          updatePassword(value)
        },
      })
    }

    void loadingTask.promise.then(
      (pdfDocument) => {
        if (engine.cancelled || engineRef.current !== engine) return
        engine.pdfDocument = pdfDocument
        linkService.setDocument(pdfDocument, null)
        viewer.setDocument(pdfDocument)
        checkPage(1)
      },
      (failure: unknown) => {
        reportFailure(failure, engine)
      },
    )

    return () => {
      engine.cancelled = true
      if (engineRef.current === engine) engineRef.current = null
      resizeObserver?.disconnect()
      if (resizeFrame !== null) cancelAnimationFrame(resizeFrame)
      abortController.abort()
      const documentTarget = viewer as unknown as DocumentTarget
      documentTarget.setDocument(null)
      // A first-page read still in flight rejects once the transport is destroyed;
      // PDFViewer 4 records that rejection on its reset pages promise, which has no observer.
      void documentTarget._pagesCapability?.promise.catch(() => undefined)
      linkService.setDocument(null)
      const task = engine.loadingTask
      if (task) void task.destroy().catch(() => undefined)
      pageElementsRef.current = []
      setPageElements([])
    }
  }, [pdfUrl, retryCount, aim, checkPage, reportFailure, syncCurrentPage])

  useEffect(() => {
    if (!jumpRequest) return
    if (lastRequestIdRef.current === jumpRequest.requestId) return
    lastRequestIdRef.current = jumpRequest.requestId
    landingRef.current = {
      page: clampPage(jumpRequest.page, pageCountRef.current),
      blockId: jumpRequest.blockId,
    }
    landingBlockFoundRef.current = false
    const owner = engineRef.current
    if (!owner || owner.viewer.pagesCount <= 0) return
    syncCurrentPage()
    aim()
  }, [pdfUrl, jumpRequest, aim, syncCurrentPage])

  useEffect(() => {
    const landing = landingRef.current
    if (!landing?.blockId || landingBlockFoundRef.current) return
    if (!findMineruBlock(landing, mineruPages)) return
    aim()
  }, [mineruPages, aim])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const releaseLanding = (event: Event) => {
      if (event.type === 'wheel') {
        const wheel = event as WheelEvent
        // Ctrl/Cmd+wheel zooms and keeps the landing target.
        if (wheel.ctrlKey || wheel.metaKey) return
      }
      landingRef.current = null
      landingBlockFoundRef.current = false
    }
    for (const type of USER_INPUT_EVENTS) {
      container.addEventListener(type, releaseLanding, { passive: true, capture: true })
    }
    return () => {
      for (const type of USER_INPUT_EVENTS) {
        container.removeEventListener(type, releaseLanding, { capture: true })
      }
    }
  }, [])

  useEffect(() => {
    return () => {
      if (flashFrameRef.current !== null) {
        cancelAnimationFrame(flashFrameRef.current)
        flashFrameRef.current = null
      }
    }
  }, [])

  return {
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
  }
}
