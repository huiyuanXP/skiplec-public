import { describe, expect, it, vi } from 'vitest'
import { PDF_WORKER_URL } from './pdfWorker'
import { createPdfFigureCropper, type PdfFigureCropperDeps } from './pdfFigureCropper'

interface MockCanvasRecord {
  canvas: HTMLCanvasElement
  renderedWidth: number
  renderedHeight: number
  fillStyleAtFillRect: string | null
  fillRect: ReturnType<typeof vi.fn>
  toBlob: ReturnType<typeof vi.fn>
  toDataURL: ReturnType<typeof vi.fn>
  callOrder: string[]
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createMockCanvasFactory(options?: {
  blobResult?: Blob | null
  hasToBlob?: boolean
  dataUrlResult?: string
  onToBlob?: (cb: BlobCallback) => void
}) {
  const records: MockCanvasRecord[] = []
  const createCanvas = () => {
    const callOrder: string[] = []
    let currentFillStyle = ''
    let fillStyleAtFillRect: string | null = null
    let renderedWidth = 0
    let renderedHeight = 0
    const fillRect = vi.fn(() => {
      fillStyleAtFillRect = currentFillStyle
      renderedWidth = canvas.width
      renderedHeight = canvas.height
      callOrder.push('fillRect')
    })
    const ctx = {
      get fillStyle() {
        return currentFillStyle
      },
      set fillStyle(value: string) {
        currentFillStyle = value
      },
      fillRect,
    } as unknown as CanvasRenderingContext2D

    const toBlob = vi.fn((callback: BlobCallback) => {
      callOrder.push('toBlob')
      if (options?.onToBlob) {
        options.onToBlob(callback)
        return
      }
      callback(options && 'blobResult' in options ? (options.blobResult ?? null) : new Blob(['jpeg'], { type: 'image/jpeg' }))
    })
    const toDataURL = vi.fn(() => {
      callOrder.push('toDataURL')
      return options?.dataUrlResult ?? 'data:image/jpeg;base64,fallback'
    })

    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn((kind: string) => (kind === '2d' ? ctx : null)),
      ...(options?.hasToBlob === false ? {} : { toBlob }),
      toDataURL,
    } as unknown as HTMLCanvasElement

    const record: MockCanvasRecord = {
      canvas,
      renderedWidth: 0,
      renderedHeight: 0,
      fillStyleAtFillRect: null,
      fillRect,
      toBlob,
      toDataURL,
      callOrder,
    }
    // Keep snapshots readable after canvas teardown
    Object.defineProperty(record, 'renderedWidth', {
      get: () => renderedWidth,
    })
    Object.defineProperty(record, 'renderedHeight', {
      get: () => renderedHeight,
    })
    Object.defineProperty(record, 'fillStyleAtFillRect', {
      get: () => fillStyleAtFillRect,
    })
    records.push(record)
    return canvas
  }

  return { createCanvas, records }
}

function createMockPdfEnv(options?: {
  baseWidth?: number
  baseHeight?: number
  numPages?: number
  renderImpl?: (params: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number; scale: number }; transform?: number[] }) => {
    promise: Promise<void>
    cancel?: () => void
  }
}) {
  const baseWidth = options?.baseWidth ?? 600
  const baseHeight = options?.baseHeight ?? 800
  const numPages = options?.numPages ?? 3
  const renderCalls: Array<{
    pageNumber: number
    params: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number; scale: number }; transform?: number[] }
  }> = []

  const getPage = vi.fn(async (pageNumber: number) => ({
    getViewport: vi.fn(({ scale }: { scale: number }) => ({
      width: baseWidth * scale,
      height: baseHeight * scale,
      scale,
    })),
    render: vi.fn((params) => {
      renderCalls.push({ pageNumber, params })
      if (options?.renderImpl) {
        return options.renderImpl(params)
      }
      return { promise: Promise.resolve(), cancel: vi.fn() }
    }),
  }))

  const pdfDocument = {
    numPages,
    getPage,
    destroy: vi.fn(async () => undefined),
  }

  const loadingTask = {
    promise: Promise.resolve(pdfDocument),
    destroy: vi.fn(async () => undefined),
  }

  const getDocument = vi.fn(() => loadingTask)
  const GlobalWorkerOptions = { workerSrc: '' }
  const loadPdfJs = vi.fn(async () => ({ getDocument, GlobalWorkerOptions }))

  return {
    baseWidth,
    baseHeight,
    getPage,
    renderCalls,
    pdfDocument,
    loadingTask,
    getDocument,
    GlobalWorkerOptions,
    loadPdfJs,
  }
}

describe('pdfFigureCropper', () => {
  it('lazily loads the PDF once on first crop and passes auth credentials and worker URL', async () => {
    const pdfEnv = createMockPdfEnv()
    const canvasFactory = createMockCanvasFactory()
    let urlCounter = 0
    const createObjectURL = vi.fn(() => `blob:figure-${++urlCounter}`)
    const revokeObjectURL = vi.fn()

    const cropper = createPdfFigureCropper('/api/paper_reader/task/t1/file/paper.pdf', {
      loadPdfJs: pdfEnv.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({ Authorization: 'Bearer secret-token' }),
      createCanvas: canvasFactory.createCanvas,
      createObjectURL,
      revokeObjectURL,
    })

    expect(pdfEnv.loadPdfJs).not.toHaveBeenCalled()
    expect(pdfEnv.getDocument).not.toHaveBeenCalled()

    const firstUrl = await cropper.cropFigure({ pageIndex: 0, bbox: [10, 20, 110, 120] })
    const secondUrl = await cropper.cropFigure({ pageIndex: 1, bbox: [15, 25, 115, 125] })

    expect(firstUrl).toBe('blob:figure-1')
    expect(secondUrl).toBe('blob:figure-2')
    expect(pdfEnv.loadPdfJs).toHaveBeenCalledTimes(1)
    expect(pdfEnv.GlobalWorkerOptions.workerSrc).toBe(PDF_WORKER_URL)
    expect(pdfEnv.getDocument).toHaveBeenCalledTimes(1)
    expect(pdfEnv.getDocument).toHaveBeenCalledWith({
      url: '/api/paper_reader/task/t1/file/paper.pdf',
      withCredentials: true,
      isEvalSupported: false,
      httpHeaders: { Authorization: 'Bearer secret-token' },
    })
    expect(pdfEnv.getPage).toHaveBeenCalledWith(1)
    expect(pdfEnv.getPage).toHaveBeenCalledWith(2)
  })

  it('omits Authorization header when no auth token is available', async () => {
    const pdfEnv = createMockPdfEnv()
    const canvasFactory = createMockCanvasFactory()
    const cropper = createPdfFigureCropper('/api/paper.pdf', {
      loadPdfJs: pdfEnv.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({}),
      createCanvas: canvasFactory.createCanvas,
      createObjectURL: () => 'blob:no-auth',
      revokeObjectURL: vi.fn(),
    })

    await cropper.cropFigure({ pageIndex: 0, bbox: [0, 0, 50, 50] })

    expect(pdfEnv.getDocument).toHaveBeenCalledWith({
      url: '/api/paper.pdf',
      withCredentials: true,
      isEvalSupported: false,
      httpHeaders: {},
    })
  })

  it('deduplicates concurrent and repeated requests for the same figure and evicts failures', async () => {
    let attempt = 0
    const deferred = createDeferred<void>()
    const pdfEnv = createMockPdfEnv({
      renderImpl: () => {
        attempt += 1
        if (attempt === 1) {
          return { promise: Promise.reject(new Error('transient render error')) }
        }
        return { promise: deferred.promise }
      },
    })
    const canvasFactory = createMockCanvasFactory()
    const createObjectURL = vi.fn(() => 'blob:deduped')
    const cropper = createPdfFigureCropper('/api/paper.pdf', {
      loadPdfJs: pdfEnv.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({}),
      createCanvas: canvasFactory.createCanvas,
      createObjectURL,
      revokeObjectURL: vi.fn(),
    })

    const request = { pageIndex: 0, bbox: [10, 20, 210, 220] as [number, number, number, number], pageSize: { width: 600, height: 800 } }

    await expect(cropper.cropFigure(request)).rejects.toThrow('transient render error')

    const firstRetry = cropper.cropFigure(request)
    const secondRetry = cropper.cropFigure(request)
    deferred.resolve()

    const [url1, url2] = await Promise.all([firstRetry, secondRetry])
    const url3 = await cropper.cropFigure(request)

    expect(url1).toBe('blob:deduped')
    expect(url2).toBe('blob:deduped')
    expect(url3).toBe('blob:deduped')
    expect(pdfEnv.renderCalls).toHaveLength(2)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
  })

  it('fills white background and applies normalized pageSize transform crop math capped at 2400px', async () => {
    const renderOrder: string[] = []
    const pdfEnv = createMockPdfEnv({
      baseWidth: 600,
      baseHeight: 800,
      renderImpl: () => {
        renderOrder.push('render')
        return { promise: Promise.resolve() }
      },
    })
    const canvasFactory = createMockCanvasFactory()
    const cropper = createPdfFigureCropper('/api/paper.pdf', {
      loadPdfJs: pdfEnv.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({}),
      createCanvas: canvasFactory.createCanvas,
      createObjectURL: () => 'blob:scaled',
      revokeObjectURL: vi.fn(),
    })

    await cropper.cropFigure({
      pageIndex: 0,
      bbox: [120, 320, 720, 920],
      pageSize: { width: 1200, height: 1600 },
    })

    // Normalized: x1=0.1, y1=0.2, x2=0.6, y2=0.575
    // PDF points: cropPtsW = 300, cropPtsH = 300 -> scale = min(200/72, 2400/300) = 200/72
    const expectedScale = 200 / 72
    const expectedViewportW = 600 * expectedScale
    const expectedViewportH = 800 * expectedScale
    const expectedCropX = 0.1 * expectedViewportW
    const expectedCropY = 0.2 * expectedViewportH
    const expectedCropW = Math.round(0.5 * expectedViewportW)
    const expectedCropH = Math.round(0.375 * expectedViewportH)

    const record = canvasFactory.records[0]
    expect(record.renderedWidth).toBe(expectedCropW)
    expect(record.renderedHeight).toBe(expectedCropH)
    expect(record.fillStyleAtFillRect).toBe('#ffffff')
    expect(record.fillRect).toHaveBeenCalledWith(0, 0, expectedCropW, expectedCropH)
    expect(pdfEnv.renderCalls[0].params.transform).toEqual([1, 0, 0, 1, -expectedCropX, -expectedCropY])
    expect(record.toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/jpeg', 0.9)
    expect(record.callOrder[0]).toBe('fillRect')
    expect(record.canvas.width).toBe(0)
    expect(record.canvas.height).toBe(0)

    // Large crop without pageSize caps max output side to 2400px
    const pdfEnvLarge = createMockPdfEnv({ baseWidth: 2000, baseHeight: 3000 })
    const largeCanvasFactory = createMockCanvasFactory({ blobResult: null, dataUrlResult: 'data:image/jpeg;base64,capped' })
    const largeCropper = createPdfFigureCropper('/api/large.pdf', {
      loadPdfJs: pdfEnvLarge.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({}),
      createCanvas: largeCanvasFactory.createCanvas,
      createObjectURL: vi.fn(),
      revokeObjectURL: vi.fn(),
    })

    const dataUrl = await largeCropper.cropFigure({
      pageIndex: 0,
      bbox: [100, 200, 1700, 2600], // cropPtsW=1600, cropPtsH=2400 -> scale = min(200/72, 2400/2400) = 1
    })

    expect(dataUrl).toBe('data:image/jpeg;base64,capped')
    expect(largeCanvasFactory.records[0].renderedWidth).toBe(1600)
    expect(largeCanvasFactory.records[0].renderedHeight).toBe(2400)
    expect(pdfEnvLarge.renderCalls[0].params.transform).toEqual([1, 0, 0, 1, -100, -200])
    expect(largeCanvasFactory.records[0].toDataURL).toHaveBeenCalledWith('image/jpeg', 0.9)
  })

  it('bounds concurrent page.render() calls to max 2', async () => {
    let activeRenders = 0
    let peakActiveRenders = 0
    const deferreds: Array<ReturnType<typeof createDeferred<void>>> = []
    const pdfEnv = createMockPdfEnv({
      renderImpl: () => {
        activeRenders += 1
        peakActiveRenders = Math.max(peakActiveRenders, activeRenders)
        const deferred = createDeferred<void>()
        deferreds.push(deferred)
        return {
          promise: deferred.promise.finally(() => {
            activeRenders -= 1
          }),
        }
      },
    })
    const canvasFactory = createMockCanvasFactory()
    let counter = 0
    const cropper = createPdfFigureCropper('/api/paper.pdf', {
      loadPdfJs: pdfEnv.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({}),
      createCanvas: canvasFactory.createCanvas,
      createObjectURL: () => `blob:concurrent-${++counter}`,
      revokeObjectURL: vi.fn(),
    })

    const p1 = cropper.cropFigure({ pageIndex: 0, bbox: [0, 0, 50, 50] })
    const p2 = cropper.cropFigure({ pageIndex: 0, bbox: [0, 60, 50, 110] })
    const p3 = cropper.cropFigure({ pageIndex: 0, bbox: [0, 120, 50, 170] })
    const p4 = cropper.cropFigure({ pageIndex: 0, bbox: [0, 180, 50, 230] })

    await vi.waitFor(() => expect(deferreds).toHaveLength(2))
    expect(peakActiveRenders).toBe(2)
    expect(pdfEnv.renderCalls).toHaveLength(2)

    deferreds[0].resolve()
    await vi.waitFor(() => expect(deferreds).toHaveLength(3))
    expect(peakActiveRenders).toBe(2)

    deferreds[1].resolve()
    await vi.waitFor(() => expect(deferreds).toHaveLength(4))
    expect(peakActiveRenders).toBe(2)

    deferreds[2].resolve()
    deferreds[3].resolve()

    const results = await Promise.all([p1, p2, p3, p4])
    expect(results).toEqual(['blob:concurrent-1', 'blob:concurrent-2', 'blob:concurrent-3', 'blob:concurrent-4'])
  })

  it('rejects invalid pageIndex or bbox without loading the PDF', async () => {
    const pdfEnv = createMockPdfEnv({ numPages: 2 })
    const canvasFactory = createMockCanvasFactory()
    const cropper = createPdfFigureCropper('/api/paper.pdf', {
      loadPdfJs: pdfEnv.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({}),
      createCanvas: canvasFactory.createCanvas,
      createObjectURL: () => 'blob:unused',
      revokeObjectURL: vi.fn(),
    })

    await expect(cropper.cropFigure({ pageIndex: -1, bbox: [0, 0, 10, 10] })).rejects.toThrow(/pageIndex/i)
    await expect(cropper.cropFigure({ pageIndex: 1.5, bbox: [0, 0, 10, 10] })).rejects.toThrow(/pageIndex/i)
    await expect(cropper.cropFigure({ pageIndex: 0, bbox: [20, 0, 10, 10] })).rejects.toThrow(/bbox/i)
    await expect(cropper.cropFigure({ pageIndex: 0, bbox: [0, 10, 10, 10] })).rejects.toThrow(/bbox/i)
    await expect(cropper.cropFigure({ pageIndex: 0, bbox: [0, 0, Number.NaN, 10] })).rejects.toThrow(/bbox/i)
    expect(pdfEnv.getDocument).not.toHaveBeenCalled()

    await expect(cropper.cropFigure({ pageIndex: 5, bbox: [0, 0, 10, 10] })).rejects.toThrow(/pageIndex/i)
  })

  it('revokes created and late-finishing blob URLs and destroys the PDF document on destroy()', async () => {
    let blobCallback: BlobCallback | null = null
    let renderCount = 0
    const pdfEnv = createMockPdfEnv({
      renderImpl: () => {
        renderCount += 1
        return { promise: Promise.resolve() }
      },
    })
    const canvasFactory = createMockCanvasFactory({
      onToBlob: (cb) => {
        if (renderCount === 1) {
          cb(new Blob(['first'], { type: 'image/jpeg' }))
        } else {
          blobCallback = cb
        }
      },
    })
    let urlCounter = 0
    const createObjectURL = vi.fn(() => `blob:managed-${++urlCounter}`)
    const revokeObjectURL = vi.fn()

    const cropper = createPdfFigureCropper('/api/paper.pdf', {
      loadPdfJs: pdfEnv.loadPdfJs as unknown as PdfFigureCropperDeps['loadPdfJs'],
      getAuthHeaders: () => ({}),
      createCanvas: canvasFactory.createCanvas,
      createObjectURL,
      revokeObjectURL,
    })

    const firstUrl = await cropper.cropFigure({ pageIndex: 0, bbox: [0, 0, 50, 50] })
    expect(firstUrl).toBe('blob:managed-1')

    const inFlightPromise = cropper.cropFigure({ pageIndex: 0, bbox: [50, 50, 100, 100] })
    await vi.waitFor(() => expect(blobCallback).not.toBeNull())

    cropper.destroy()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:managed-1')
    expect(pdfEnv.loadingTask.destroy).toHaveBeenCalledTimes(1)
    expect(pdfEnv.pdfDocument.destroy).toHaveBeenCalledTimes(1)

    // Complete the in-flight toBlob after destroy(): must reject and never leak a blob URL
    const triggerLateBlob = blobCallback as BlobCallback | null
    if (!triggerLateBlob) throw new Error('Expected in-flight toBlob callback to be registered')
    triggerLateBlob(new Blob(['late'], { type: 'image/jpeg' }))
    await expect(inFlightPromise).rejects.toThrow(/destroyed/i)
    if (createObjectURL.mock.calls.length > 1) {
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:managed-2')
    }

    await expect(cropper.cropFigure({ pageIndex: 0, bbox: [0, 0, 10, 10] })).rejects.toThrow(/destroyed/i)
  })
})
