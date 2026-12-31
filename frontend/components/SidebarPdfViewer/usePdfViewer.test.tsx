import { StrictMode } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RenderingStates } from 'pdfjs-dist/web/pdf_viewer.mjs'
import type { MineruLayoutPage } from '../../services/api/types'
import { MAX_PDF_SCALE, MIN_PDF_SCALE, usePdfViewer } from './usePdfViewer'
import type { PdfJumpRequest, PdfViewerState } from './usePdfViewer'

const hoisted = vi.hoisted(() => {
  type Listener = (data: Record<string, unknown>) => void

  class FakeEventBus {
    listeners = new Map<string, Set<Listener>>()

    on(eventName: string, listener: Listener) {
      const set = this.listeners.get(eventName) ?? new Set<Listener>()
      set.add(listener)
      this.listeners.set(eventName, set)
    }

    off(eventName: string, listener: Listener) {
      this.listeners.get(eventName)?.delete(listener)
    }

    dispatch(eventName: string, data: Record<string, unknown> = {}) {
      for (const listener of [...(this.listeners.get(eventName) ?? [])]) {
        listener(data)
      }
    }
  }

  class FakeLinkService {
    options: Record<string, unknown>
    viewer: unknown = null
    document: unknown = null
    documentLog: unknown[] = []

    constructor(options: Record<string, unknown>) {
      this.options = options
    }

    setViewer(viewer: unknown) {
      this.viewer = viewer
    }

    setDocument(document: unknown) {
      this.document = document
      this.documentLog.push(document)
    }
  }

  interface FakeViewerOptions {
    container: HTMLElement
    viewer: HTMLElement
    eventBus: FakeEventBus
    linkService: FakeLinkService
    abortSignal?: AbortSignal
  }

  const viewers: FakeViewer[] = []
  const eventBuses: FakeEventBus[] = []
  const linkServices: FakeLinkService[] = []
  const tasks: TaskEntry[] = []
  const getDocumentCalls: unknown[] = []

  interface FakePageView {
    div: HTMLElement
    renderingState: number
    destroy: ReturnType<typeof vi.fn>
  }

  class FakeViewer {
    options: FakeViewerOptions
    container: HTMLElement
    viewer: HTMLElement
    eventBus: FakeEventBus
    linkService: FakeLinkService
    pagesCount = 0
    currentPageNumber = 1
    fitScale = 1
    pdfDocument: unknown = null
    updateCalls = 0
    scrollCalls: Array<{ pageNumber: number }> = []
    setDocumentLog: unknown[] = []
    cachedPageViews: FakePageView[] = []
    _pagesCapability: ReturnType<typeof Promise.withResolvers<unknown>> = Promise.withResolvers()
    #currentScale = 1
    #currentScaleValue = 'auto'

    constructor(options: FakeViewerOptions) {
      this.options = options
      this.container = options.container
      this.viewer = options.viewer
      this.eventBus = options.eventBus
      this.linkService = options.linkService
      viewers.push(this)
    }

    get currentScale() {
      return this.#currentScale
    }

    set currentScale(value: number) {
      if (this.#currentScale === value) return
      this.#currentScale = value
      this.eventBus.dispatch('scalechanging', { scale: value })
    }

    get currentScaleValue() {
      return this.#currentScaleValue
    }

    set currentScaleValue(value: string) {
      this.#currentScaleValue = value
      if (value === 'page-width') {
        this.currentScale = this.fitScale
      }
    }

    setDocument(document: unknown) {
      this.setDocumentLog.push(document)
      // PDFViewer 4 resets its pages promise when the document changes and observes
      // only the capability created for the document it is showing.
      if (this.pdfDocument) this._pagesCapability = Promise.withResolvers()
      this.pdfDocument = document
      if (document) {
        this.pagesCount = (document as { numPages: number }).numPages
        this._pagesCapability.promise.then(
          () => undefined,
          () => undefined,
        )
        const firstPage = (document as { getPage(page: number): Promise<unknown> }).getPage(1)
        Promise.all([firstPage]).then(
          () => undefined,
          (reason: unknown) => {
            this._pagesCapability.reject(reason)
          },
        )
      } else {
        this.pagesCount = 0
        this.viewer.textContent = ''
      }
    }

    scrollPageIntoView({ pageNumber }: { pageNumber: number }) {
      this.scrollCalls.push({ pageNumber })
      if (this.currentPageNumber !== pageNumber) {
        const previous = this.currentPageNumber
        this.currentPageNumber = pageNumber
        this.eventBus.dispatch('pagechanging', { pageNumber, previous })
      }
    }

    getCachedPageViews() {
      return new Set(this.cachedPageViews)
    }

    update() {
      this.updateCalls += 1
    }
  }

  interface FakeTask {
    params: unknown
    promise: Promise<unknown>
    onPassword: ((update: (value: string) => void, reason: number) => void) | null
    destroy: ReturnType<typeof vi.fn>
  }

  interface TaskEntry {
    task: FakeTask
    resolve: (document: unknown) => void
    reject: (error: unknown) => void
  }

  function getDocument(params: unknown) {
    getDocumentCalls.push(params)
    let resolve!: (document: unknown) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise
      reject = rejectPromise
    })
    const task: FakeTask = {
      params,
      promise,
      onPassword: null,
      destroy: vi.fn(() => Promise.resolve()),
    }
    tasks.push({ task, resolve, reject })
    return task
  }

  return {
    FakeEventBus,
    FakeViewer,
    FakeLinkService,
    viewers,
    eventBuses,
    linkServices,
    tasks,
    getDocumentCalls,
    getDocument,
    flashMineruBlockClick: vi.fn(),
  }
})

vi.mock('pdfjs-dist', () => ({
  getDocument: (params: unknown) => hoisted.getDocument(params),
  GlobalWorkerOptions: { workerSrc: '' },
  PixelsPerInch: { PDF_TO_CSS_UNITS: 96 / 72 },
  AnnotationMode: { DISABLE: 0, ENABLE: 1, ENABLE_FORMS: 2 },
  AnnotationEditorType: { DISABLE: -1, NONE: 0 },
  PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
}))

vi.mock('pdfjs-dist/web/pdf_viewer.mjs', () => ({
  EventBus: class extends hoisted.FakeEventBus {
    constructor() {
      super()
      hoisted.eventBuses.push(this)
    }
  },
  PDFLinkService: class extends hoisted.FakeLinkService {
    constructor(options: Record<string, unknown>) {
      super(options)
      hoisted.linkServices.push(this)
    }
  },
  PDFViewer: class extends hoisted.FakeViewer {
    constructor(options: ConstructorParameters<typeof hoisted.FakeViewer>[0]) {
      super(options)
    }
  },
  LinkTarget: { NONE: 0, SELF: 1, BLANK: 2, PARENT: 3, TOP: 4 },
  RenderingStates: { INITIAL: 0, RUNNING: 1, PAUSED: 2, FINISHED: 3 },
}))

vi.mock('../../services/api', () => ({
  getAuthHeaders: () => ({ Authorization: 'Bearer test-token' }),
}))

vi.mock('../../lib/pdfWorker', () => ({
  PDF_WORKER_URL: 'pdf-worker-url',
}))

vi.mock('../../lib/mineruBlockEvents', () => ({
  flashMineruBlockClick: (...args: unknown[]) => hoisted.flashMineruBlockClick(...args),
}))

type FakeViewerInstance = InstanceType<typeof hoisted.FakeViewer>
type FakeTaskEntry = (typeof hoisted.tasks)[number]

interface HookOptions {
  pdfUrl: string
  jumpRequest: PdfJumpRequest | null
  mineruPages: MineruLayoutPage[]
  onPageChange?: (page: number) => void
  onMissingRetry?: (page: number) => void
}

function latestViewer(): FakeViewerInstance {
  const viewer = hoisted.viewers[hoisted.viewers.length - 1]
  if (!viewer) throw new Error('no PDFViewer instance')
  return viewer
}

function latestTask(): FakeTaskEntry {
  const entry = hoisted.tasks[hoisted.tasks.length - 1]
  if (!entry) throw new Error('no loading task')
  return entry
}

function createDocument(
  numPages: number,
  getPage: (page: number) => Promise<unknown> = (page) => Promise.resolve({ pageNumber: page }),
) {
  return { numPages, getPage: vi.fn(getPage) }
}

function createMineruPage(
  pageIndex: number,
  blockId: string,
  bbox: [number, number, number, number],
  width = 600,
  height = 800,
): MineruLayoutPage {
  return {
    pageIndex,
    width,
    height,
    blocks: [{ id: blockId, pageIndex, type: 'text', bbox, text: '' }],
  }
}

let frames: FrameRequestCallback[] = []

function flushAnimationFrames() {
  const pending = frames
  frames = []
  act(() => {
    for (const callback of pending) callback(16)
  })
}

class MockResizeObserver {
  static instances: MockResizeObserver[] = []
  callback: ResizeObserverCallback
  targets: Element[] = []

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    MockResizeObserver.instances.push(this)
  }

  observe(target: Element) {
    this.targets.push(target)
  }

  unobserve() {}

  disconnect() {}

  trigger() {
    this.callback([], this as unknown as ResizeObserver)
  }
}

function latestResizeObserver(): MockResizeObserver {
  const observer = MockResizeObserver.instances[MockResizeObserver.instances.length - 1]
  if (!observer) throw new Error('no ResizeObserver instance')
  return observer
}

beforeEach(() => {
  hoisted.viewers.length = 0
  hoisted.eventBuses.length = 0
  hoisted.linkServices.length = 0
  hoisted.tasks.length = 0
  hoisted.getDocumentCalls.length = 0
  hoisted.flashMineruBlockClick.mockClear()
  frames = []
  MockResizeObserver.instances = []
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback)
    return frames.length
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    frames[id - 1] = () => undefined
  })
  vi.stubGlobal('ResizeObserver', MockResizeObserver)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

interface RenderResult {
  state(): PdfViewerState
  scroller: HTMLElement
  setClientHeight(value: number): void
  setScrollHeight(value: number): void
  rerenderOptions(options: HookOptions): void
  rerender(nextOptions: Partial<HookOptions>): void
  unmount(): void
}

function renderViewer(options: HookOptions, { strict = false }: { strict?: boolean } = {}): RenderResult {
  const view = { current: null as PdfViewerState | null }
  let currentOptions = options

  function Host() {
    const state = usePdfViewer(currentOptions)
    view.current = state
    return (
      <div ref={state.containerRef} data-testid="scroller" className="sidebar-pdf-viewer__scroller">
        <div ref={state.viewerRef} className="pdfViewer" />
      </div>
    )
  }

  const tree = strict ? (
    <StrictMode>
      <Host />
    </StrictMode>
  ) : (
    <Host />
  )
  const utils = render(tree)
  const scroller = utils.getByTestId('scroller')
  let clientHeight = 400
  let scrollHeight = 2000
  Object.defineProperty(scroller, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  })
  Object.defineProperty(scroller, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })

  const renderHost = (nextStrict: boolean) => {
    const nextTree = nextStrict ? (
      <StrictMode>
        <Host />
      </StrictMode>
    ) : (
      <Host />
    )
    return utils.rerender(nextTree)
  }

  const result: RenderResult = {
    state() {
      if (!view.current) throw new Error('viewer did not render')
      return view.current
    },
    scroller,
    setClientHeight(value: number) {
      clientHeight = value
    },
    setScrollHeight(value: number) {
      scrollHeight = value
    },
    rerenderOptions(nextOptions: HookOptions) {
      currentOptions = nextOptions
      renderHost(strict)
    },
    rerender(nextOptions: Partial<HookOptions>) {
      currentOptions = { ...currentOptions, ...nextOptions }
      renderHost(strict)
    },
    unmount() {
      utils.unmount()
    },
  }
  return result
}

async function resolveTask(index: number, document: unknown) {
  const entry = hoisted.tasks[index]
  if (!entry) throw new Error(`no loading task at ${index}`)
  await act(async () => {
    entry.resolve(document)
    await Promise.resolve()
    await Promise.resolve()
  })
}

async function rejectTask(index: number, error: unknown) {
  const entry = hoisted.tasks[index]
  if (!entry) throw new Error(`no loading task at ${index}`)
  await act(async () => {
    entry.reject(error)
    await Promise.resolve()
    await Promise.resolve()
  })
}

function initPages(viewer: FakeViewerInstance, count: number, layout: { offsets?: number[]; heights?: number[] } = {}) {
  viewer.pagesCount = count
  viewer.viewer.textContent = ''
  for (let pageNumber = 1; pageNumber <= count; pageNumber += 1) {
    const page = document.createElement('div')
    page.className = 'page'
    page.dataset.pageNumber = String(pageNumber)
    Object.defineProperty(page, 'offsetTop', {
      configurable: true,
      value: layout.offsets?.[pageNumber - 1] ?? (pageNumber - 1) * 1000,
    })
    Object.defineProperty(page, 'offsetHeight', {
      configurable: true,
      value: layout.heights?.[pageNumber - 1] ?? 1000,
    })
    viewer.viewer.appendChild(page)
  }
  act(() => {
    viewer.eventBus.dispatch('pagesinit', { source: viewer })
  })
}

function dispatchViewerEvent(viewer: FakeViewerInstance, eventName: string, data: Record<string, unknown> = {}) {
  act(() => {
    viewer.eventBus.dispatch(eventName, { source: viewer, ...data })
  })
}

function createCachedPageView(top: number, renderingState: number) {
  const div = document.createElement('div')
  const rect = { top, bottom: top + 1000, left: 0, right: 300, width: 300, height: 1000, x: 0, y: top }
  Object.defineProperty(div, 'getBoundingClientRect', { configurable: true, value: () => rect as DOMRect })
  return { div, renderingState, destroy: vi.fn() }
}

function namedError(name: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(name), { name, ...extra })
}

describe('usePdfViewer', () => {
  it('loads the document into the PDFViewer and enters fit-width on pagesinit', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/api/pdf/a.pdf',
      jumpRequest: null,
      mineruPages: [],
      onPageChange: onChange,
    })
    const viewer = latestViewer()
    viewer.fitScale = 1.5
    const documentProxy = createDocument(4)
    await resolveTask(0, documentProxy)

    expect(hoisted.getDocumentCalls[0]).toEqual({
      url: '/api/pdf/a.pdf',
      httpHeaders: { Authorization: 'Bearer test-token' },
      withCredentials: true,
    })
    expect(viewer.options).toMatchObject({
      container: result.scroller,
      removePageBorders: true,
      annotationMode: 1,
      annotationEditorMode: -1,
      maxCanvasPixels: 2 ** 24,
    })
    expect(viewer.linkService.options).toMatchObject({
      externalLinkTarget: 2,
      externalLinkRel: 'noopener noreferrer',
    })
    expect(viewer.setDocumentLog).toContain(documentProxy)
    expect(viewer.linkService.documentLog).toContain(documentProxy)
    expect(result.state().loaded).toBe(false)

    initPages(viewer, 4)

    expect(result.state().loaded).toBe(true)
    expect(result.state().pageCount).toBe(4)
    expect(result.state().page).toBe(1)
    expect(result.state().pageElements).toHaveLength(4)
    expect(result.state().scale).toBeCloseTo(2)
    expect(result.state().isFitWidth).toBe(true)
    expect(viewer.options.container).toBe(result.scroller)
    expect(viewer.options.viewer).toBe(viewer.viewer)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(1)
  })

  it('reports page 1 when a jump request lands on the first page', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 1, requestId: 1 },
      mineruPages: [],
      onPageChange: onChange,
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(4))
    initPages(viewer, 4)

    expect(viewer.scrollCalls).toEqual([{ pageNumber: 1 }])
    expect(result.state().page).toBe(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(1)
  })

  it('reports only the landing page while jumping to a later page', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 7, requestId: 1 },
      mineruPages: [],
      onPageChange: onChange,
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(10))
    initPages(viewer, 10)

    expect(viewer.scrollCalls).toEqual([{ pageNumber: 7 }])
    expect(result.state().page).toBe(7)
    expect(onChange.mock.calls.map(([page]) => page)).toEqual([7])
  })

  it('reports no page when the container resizes before the document loads', async () => {
    const onChange = vi.fn()
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [], onPageChange: onChange })
    act(() => {
      latestResizeObserver().trigger()
    })
    flushAnimationFrames()
    expect(onChange).not.toHaveBeenCalled()

    result.rerender({ jumpRequest: { page: 3, requestId: 1 } })
    await resolveTask(0, createDocument(4))
    initPages(latestViewer(), 4)
    expect(onChange.mock.calls).toEqual([[3]])
  })

  it('reports the initial page once the hidden panel becomes visible', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: null,
      mineruPages: [],
      onPageChange: onChange,
    })
    result.setClientHeight(0)
    const viewer = latestViewer()
    await resolveTask(0, createDocument(4))
    initPages(viewer, 4)

    expect(onChange).not.toHaveBeenCalled()

    result.setClientHeight(400)
    act(() => {
      latestResizeObserver().trigger()
    })
    flushAnimationFrames()

    expect(result.state().page).toBe(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(1)
  })

  it('applies each jump request once even when rerendered with new callbacks', async () => {
    const firstOnChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 2, requestId: 1 },
      mineruPages: [],
      onPageChange: firstOnChange,
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(5))
    initPages(viewer, 5)

    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])
    expect(result.state().page).toBe(2)
    expect(firstOnChange).toHaveBeenCalledTimes(1)
    expect(firstOnChange).toHaveBeenCalledWith(2)

    const secondOnChange = vi.fn()
    result.rerender({
      jumpRequest: { page: 2, requestId: 1 },
      onPageChange: secondOnChange,
    })
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])
    expect(firstOnChange).toHaveBeenCalledTimes(1)
    expect(secondOnChange).not.toHaveBeenCalled()

    result.rerender({ jumpRequest: { page: 4, requestId: 2 } })
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }, { pageNumber: 4 }])
    expect(result.state().page).toBe(4)
    expect(secondOnChange).toHaveBeenCalledTimes(1)
    expect(secondOnChange).toHaveBeenCalledWith(4)
  })

  it('keeps the last page visible on a short final page and reports once', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: null,
      mineruPages: [],
      onPageChange: onChange,
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(5))
    initPages(viewer, 5)
    onChange.mockClear()

    act(() => {
      result.state().goToPage(5)
    })
    expect(result.state().page).toBe(5)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(5)

    // The short final page leaves several pages on screen at once.
    viewer.currentPageNumber = 4
    dispatchViewerEvent(viewer, 'pagechanging', { pageNumber: 4, previous: 5 })
    dispatchViewerEvent(viewer, 'updateviewarea')

    expect(result.state().page).toBe(5)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('returns to the landing page after zoom until the reader scrolls', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(5))
    initPages(viewer, 5)

    act(() => {
      result.state().goToPage(3)
    })
    expect(viewer.scrollCalls).toHaveLength(1)

    act(() => {
      result.state().zoomTo(1.5)
    })
    expect(result.state().scale).toBeCloseTo(1.5)
    expect(result.state().isFitWidth).toBe(false)
    expect(viewer.scrollCalls).toHaveLength(2)
    expect(viewer.scrollCalls[1]).toEqual({ pageNumber: 3 })

    // Ctrl+wheel zooms and keeps the landing target.
    act(() => {
      result.scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true }))
    })
    act(() => {
      result.state().zoomTo(1.2)
    })
    expect(viewer.scrollCalls).toHaveLength(3)

    // A plain wheel scroll is the reader taking over.
    act(() => {
      result.scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
    })
    act(() => {
      result.state().zoomTo(1.4)
    })
    expect(viewer.scrollCalls).toHaveLength(3)
  })

  it('rounds and clamps zoomTo to the supported scale range', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(2))
    initPages(viewer, 2)

    act(() => {
      result.state().zoomTo(5)
    })
    expect(result.state().scale).toBeCloseTo(MAX_PDF_SCALE)

    act(() => {
      result.state().zoomTo(0.1)
    })
    expect(result.state().scale).toBeCloseTo(MIN_PDF_SCALE)

    act(() => {
      result.state().zoomTo(1.236)
    })
    expect(result.state().scale).toBeCloseTo(1.24)
  })

  it('defers a jump while hidden and lands once the panel has height again', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 3, requestId: 1 },
      mineruPages: [],
      onPageChange: onChange,
    })
    result.setClientHeight(0)
    const viewer = latestViewer()
    await resolveTask(0, createDocument(5))
    initPages(viewer, 5)

    expect(viewer.scrollCalls).toEqual([])
    expect(result.state().page).toBe(1)
    expect(onChange).not.toHaveBeenCalled()

    result.setClientHeight(400)
    act(() => {
      latestResizeObserver().trigger()
    })
    expect(frames.length).toBeGreaterThan(0)
    flushAnimationFrames()

    expect(viewer.scrollCalls).toEqual([{ pageNumber: 3 }])
    expect(result.state().page).toBe(3)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(3)
  })

  it('refits the width and updates the viewer when the container resizes while visible', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    viewer.fitScale = 1.25
    await resolveTask(0, createDocument(3))
    initPages(viewer, 3)
    expect(result.state().scale).toBeCloseTo(1.25 * (96 / 72))

    viewer.fitScale = 1.5
    const updatesBeforeResize = viewer.updateCalls
    act(() => {
      latestResizeObserver().trigger()
    })
    flushAnimationFrames()

    expect(viewer.updateCalls).toBe(updatesBeforeResize + 1)
    expect(result.state().scale).toBeCloseTo(2)
    expect(result.state().isFitWidth).toBe(true)
  })

  it('centers a block when mineruPages arrive after the page is shown', async () => {
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 2, blockId: 'block-1', requestId: 1 },
      mineruPages: [],
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(2))
    initPages(viewer, 2, { offsets: [0, 1000], heights: [1000, 1000] })

    // Without layout data the page itself is still the landing target.
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])
    expect(result.scroller.scrollTop).toBe(0)

    const mineruPages = [createMineruPage(1, 'block-1', [0, 400, 100, 500])]
    result.rerender({ mineruPages })

    // Block center is 1562.5px from the top of the document; a 400px viewport centers it at 1362.5.
    expect(result.scroller.scrollTop).toBeCloseTo(1362.5)
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])
    flushAnimationFrames()
    expect(hoisted.flashMineruBlockClick).toHaveBeenCalledWith(result.scroller, 'block-1')
  })

  it('aims at the block landing only when the block first arrives', async () => {
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 2, blockId: 'block-1', requestId: 1 },
      mineruPages: [],
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(2))
    initPages(viewer, 2, { offsets: [0, 1000], heights: [1000, 1000] })
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])

    const mineruPages = [createMineruPage(1, 'block-1', [0, 400, 100, 500])]
    result.rerender({ mineruPages })
    expect(result.scroller.scrollTop).toBeCloseTo(1362.5)
    flushAnimationFrames()
    expect(hoisted.flashMineruBlockClick).toHaveBeenCalledTimes(1)

    result.scroller.scrollTop = 42
    result.rerender({ mineruPages: [...mineruPages] })
    expect(result.scroller.scrollTop).toBe(42)
    flushAnimationFrames()
    expect(hoisted.flashMineruBlockClick).toHaveBeenCalledTimes(1)
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])
  })

  it('does not re-aim a page landing when mineruPages changes', async () => {
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 2, requestId: 1 },
      mineruPages: [],
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(2))
    initPages(viewer, 2)
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])

    result.rerender({ mineruPages: [createMineruPage(1, 'block-1', [0, 0, 10, 10])] })
    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])
  })

  it('falls back to the page when the requested block is missing from mineruPages', async () => {
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 2, blockId: 'unknown', requestId: 1 },
      mineruPages: [createMineruPage(1, 'other-block', [0, 0, 10, 10])],
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(2))
    initPages(viewer, 2, { offsets: [0, 1000], heights: [1000, 1000] })

    expect(viewer.scrollCalls).toEqual([{ pageNumber: 2 }])
    expect(result.scroller.scrollTop).toBe(0)
  })

  it.each([
    ['a 404 response', namedError('UnexpectedResponseException', { status: 404 }), 'missing'],
    ['a 410 response', namedError('UnexpectedResponseException', { status: 410 }), 'missing'],
    ['a 416 response', namedError('UnexpectedResponseException', { status: 416 }), 'missing'],
    ['a missing file', namedError('MissingPDFException'), 'missing'],
    ['a damaged file', namedError('InvalidPDFException'), 'damaged'],
    ['a 500 response', namedError('UnexpectedResponseException', { status: 500 }), 'network'],
    ['a network failure', new Error('offline'), 'network'],
  ])('maps %s to the expected error kind', async (_label, failure, expected) => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    await rejectTask(0, failure)
    expect(result.state().error).toBe(expected)
    expect(result.state().loaded).toBe(false)
  })

  it('returns to the page that was on screen when retried after a failure', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: null,
      mineruPages: [],
      onPageChange: onChange,
    })
    const firstViewer = latestViewer()
    const firstTask = latestTask()
    await resolveTask(0, createDocument(5))
    initPages(firstViewer, 5)

    act(() => {
      result.state().goToPage(3)
    })
    expect(onChange).toHaveBeenLastCalledWith(3)

    dispatchViewerEvent(firstViewer, 'pagerendered', { error: namedError('InvalidPDFException') })
    expect(result.state().loaded).toBe(true)
    expect(result.state().error).toBe('damaged')

    act(() => {
      result.state().retry()
    })
    expect(firstViewer.setDocumentLog).toContain(null)
    expect(firstTask.task.destroy).toHaveBeenCalledTimes(1)
    expect(hoisted.viewers).toHaveLength(2)
    expect(hoisted.tasks).toHaveLength(2)
    expect(result.state().error).toBeNull()
    expect(result.state().loaded).toBe(false)
    expect(result.state().page).toBe(1)

    const secondViewer = latestViewer()
    await resolveTask(1, createDocument(5))
    initPages(secondViewer, 5)

    expect(result.state().error).toBeNull()
    expect(result.state().loaded).toBe(true)
    expect(result.state().page).toBe(3)
    expect(onChange).toHaveBeenLastCalledWith(3)
    expect(secondViewer.scrollCalls).toContainEqual({ pageNumber: 3 })
  })

  it('asks the host to reload the file list with the landing page when a missing PDF is retried', async () => {
    const onMissingRetry = vi.fn(() => {
      expect(hoisted.tasks).toHaveLength(1)
    })
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: { page: 4, requestId: 1 },
      mineruPages: [],
      onMissingRetry,
    })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(5))
    initPages(viewer, 5)

    dispatchViewerEvent(viewer, 'pagerendered', {
      pageNumber: 4,
      error: namedError('UnexpectedResponseException', { status: 404 }),
    })
    expect(result.state().error).toBe('missing')

    act(() => {
      result.state().retry()
    })
    expect(onMissingRetry).toHaveBeenCalledTimes(1)
    expect(onMissingRetry).toHaveBeenCalledWith(4)
    expect(hoisted.tasks).toHaveLength(2)
  })

  it('uses the current page for onMissingRetry after the reader scrolled away from a landing', async () => {
    const onMissingRetry = vi.fn()
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [], onMissingRetry })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(5))
    initPages(viewer, 5)

    act(() => {
      result.state().goToPage(3)
    })
    act(() => {
      result.scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
    })
    dispatchViewerEvent(viewer, 'pagerendered', {
      pageNumber: 3,
      error: namedError('MissingPDFException'),
    })
    expect(result.state().error).toBe('missing')

    act(() => {
      result.state().retry()
    })
    expect(onMissingRetry).toHaveBeenCalledWith(3)
  })

  it('reloads without calling onMissingRetry for other error kinds', async () => {
    const onMissingRetry = vi.fn()
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [], onMissingRetry })
    await rejectTask(0, namedError('InvalidPDFException'))
    expect(result.state().error).toBe('damaged')

    act(() => {
      result.state().retry()
    })
    expect(onMissingRetry).not.toHaveBeenCalled()
    expect(hoisted.tasks).toHaveLength(2)
  })

  it('hides the canvas of a page that failed to render and rebuilds it on retry', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(3))
    initPages(viewer, 3)
    const pages = Array.from(result.scroller.querySelectorAll<HTMLElement>('.page'))

    dispatchViewerEvent(viewer, 'pagerendered', {
      pageNumber: 2,
      error: namedError('InvalidPDFException'),
    })
    expect(result.state().error).toBe('damaged')
    expect(pages[0].hasAttribute('data-render-error')).toBe(false)
    expect(pages[1].getAttribute('data-render-error')).toBe('true')
    expect(pages[2].hasAttribute('data-render-error')).toBe(false)

    dispatchViewerEvent(viewer, 'pagerendered', { pageNumber: 2 })
    expect(pages[1].hasAttribute('data-render-error')).toBe(false)

    act(() => {
      result.state().retry()
    })
    const secondViewer = latestViewer()
    await resolveTask(1, createDocument(3))
    initPages(secondViewer, 3)
    const rebuiltPages = Array.from(result.scroller.querySelectorAll<HTMLElement>('.page'))
    expect(rebuiltPages).toHaveLength(3)
    for (const page of rebuiltPages) expect(page.hasAttribute('data-render-error')).toBe(false)
  })

  it('reports a first-page read failure right after the document loads', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const documentProxy = createDocument(3, (page) =>
      page === 1 ? Promise.reject(namedError('MissingPDFException')) : Promise.resolve({ pageNumber: page }),
    )
    await resolveTask(0, documentProxy)
    await act(async () => {
      await Promise.resolve()
    })

    expect(result.state().loaded).toBe(false)
    expect(result.state().error).toBe('missing')
    expect(documentProxy.getPage).toHaveBeenCalledWith(1)
  })

  it('reports a page failure after the document loaded', async () => {
    const pageFailure = namedError('UnexpectedResponseException', { status: 404 })
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    const documentProxy = createDocument(5, (page) =>
      page === 4 ? Promise.reject(pageFailure) : Promise.resolve({ pageNumber: page }),
    )
    await resolveTask(0, documentProxy)
    initPages(viewer, 5)

    await act(async () => {
      viewer.currentPageNumber = 4
      viewer.eventBus.dispatch('updateviewarea', { source: viewer })
      await Promise.resolve()
    })

    expect(result.state().loaded).toBe(true)
    expect(result.state().error).toBe('missing')
    expect(documentProxy.getPage).toHaveBeenCalledWith(4)
  })

  it('releases finished page views far outside the viewport', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(5))
    initPages(viewer, 5)

    const farAbove = createCachedPageView(-3000, RenderingStates.FINISHED)
    const nearAbove = createCachedPageView(-900, RenderingStates.FINISHED)
    const visible = createCachedPageView(0, RenderingStates.FINISHED)
    const farBelow = createCachedPageView(1400, RenderingStates.FINISHED)
    const farRunning = createCachedPageView(-3000, RenderingStates.RUNNING)
    viewer.cachedPageViews = [farAbove, nearAbove, visible, farBelow, farRunning]

    dispatchViewerEvent(viewer, 'updateviewarea')

    expect(farAbove.destroy).toHaveBeenCalledTimes(1)
    expect(farBelow.destroy).toHaveBeenCalledTimes(1)
    expect(nearAbove.destroy).not.toHaveBeenCalled()
    expect(visible.destroy).not.toHaveBeenCalled()
    expect(farRunning.destroy).not.toHaveBeenCalled()
    expect(result.state().loaded).toBe(true)
  })

  it('reports a pagerendered error and ignores failures caused by teardown', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(3))
    initPages(viewer, 3)

    dispatchViewerEvent(viewer, 'pagerendered', { error: namedError('AbortException') })
    expect(result.state().error).toBeNull()

    dispatchViewerEvent(viewer, 'pagerendered', { error: namedError('InvalidPDFException') })
    expect(result.state().error).toBe('damaged')
    expect(result.state().loaded).toBe(true)
  })

  it('reports a text layer failure', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(2))
    initPages(viewer, 2)

    dispatchViewerEvent(viewer, 'textlayerrendered', {
      pageNumber: 1,
      error: namedError('InvalidPDFException'),
    })
    expect(result.state().error).toBe('damaged')
    expect(result.state().loaded).toBe(true)
    expect(result.scroller.querySelector('.page')?.hasAttribute('data-render-error')).toBe(false)
  })

  it('wraps getStructTree so a struct tree failure is reported and resolves to null', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    await resolveTask(0, createDocument(3))
    initPages(viewer, 3)
    const originalGetStructTree = vi.fn((): Promise<unknown> => Promise.reject(namedError('MissingPDFException')))
    const pdfPage: { getStructTree: () => Promise<unknown> } = { getStructTree: originalGetStructTree }
    const pageView = { pdfPage }

    dispatchViewerEvent(viewer, 'pagerender', { source: pageView })
    const wrapped = pdfPage.getStructTree
    dispatchViewerEvent(viewer, 'pagerender', { source: pageView })
    expect(pdfPage.getStructTree).toBe(wrapped)

    let structTreeResult: unknown = 'unset'
    await act(async () => {
      structTreeResult = await pdfPage.getStructTree()
    })
    expect(structTreeResult).toBeNull()
    expect(originalGetStructTree).toHaveBeenCalledTimes(1)
    expect(result.state().error).toBe('missing')
    expect(result.state().loaded).toBe(true)
  })

  it('asks for a password and clears the prompt after submission', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const { task } = latestTask()
    const updatePassword = vi.fn()

    act(() => {
      task.onPassword?.(updatePassword, 1)
    })
    expect(result.state().password?.wrong).toBe(false)

    act(() => {
      result.state().password?.submit('secret')
    })
    expect(updatePassword).toHaveBeenCalledWith('secret')
    expect(result.state().password).toBeNull()

    act(() => {
      task.onPassword?.(updatePassword, 2)
    })
    expect(result.state().password?.wrong).toBe(true)

    act(() => {
      result.state().password?.submit('other')
    })
    expect(updatePassword).toHaveBeenLastCalledWith('other')
    expect(result.state().password).toBeNull()
  })

  it('destroys the viewer, link service and loading task on unmount', async () => {
    const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
    const viewer = latestViewer()
    const entry = latestTask()
    await resolveTask(0, createDocument(2))
    initPages(viewer, 2)
    expect(result.state().pageElements).toHaveLength(2)

    result.unmount()

    expect(viewer.options.abortSignal?.aborted).toBe(true)
    expect(viewer.setDocumentLog).toContain(null)
    expect(viewer.linkService.documentLog).toContain(null)
    expect(entry.task.destroy).toHaveBeenCalledTimes(1)
  })

  it('observes the reset pages promise when the first-page read rejects after unmount', async () => {
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const result = renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] })
      const firstPage = Promise.withResolvers<unknown>()
      await resolveTask(0, { numPages: 4, getPage: vi.fn(() => firstPage.promise) })

      result.unmount()
      firstPage.reject(new Error('Transport destroyed'))
      await new Promise((resolve) => setImmediate(resolve))

      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('ignores a document that resolves after StrictMode cleanup', async () => {
    renderViewer({ pdfUrl: '/a.pdf', jumpRequest: null, mineruPages: [] }, { strict: true })
    expect(hoisted.viewers).toHaveLength(2)
    expect(hoisted.tasks).toHaveLength(2)

    const staleDocument = createDocument(2)
    await resolveTask(0, staleDocument)
    const [firstViewer, secondViewer] = hoisted.viewers
    expect(firstViewer.setDocumentLog).not.toContain(staleDocument)

    const liveDocument = createDocument(2)
    await resolveTask(1, liveDocument)
    expect(secondViewer.setDocumentLog).toContain(liveDocument)
  })

  it('resets document state when the pdfUrl changes', async () => {
    const onChange = vi.fn()
    const result = renderViewer({
      pdfUrl: '/a.pdf',
      jumpRequest: null,
      mineruPages: [],
      onPageChange: onChange,
    })
    const firstViewer = latestViewer()
    await resolveTask(0, createDocument(3))
    initPages(firstViewer, 3)
    act(() => {
      result.state().goToPage(2)
    })
    expect(result.state().page).toBe(2)

    result.rerender({ pdfUrl: '/b.pdf' })
    expect(hoisted.tasks).toHaveLength(2)
    expect(result.state().loaded).toBe(false)
    expect(result.state().page).toBe(1)
    expect(result.state().pageCount).toBe(0)
    expect(result.state().pageElements).toHaveLength(0)

    const secondViewer = latestViewer()
    await resolveTask(1, createDocument(2))
    initPages(secondViewer, 2)
    expect(result.state().loaded).toBe(true)
    expect(result.state().pageCount).toBe(2)
    expect(result.state().page).toBe(1)
  })
})
