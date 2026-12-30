import { getAuthHeaders } from '../services/api'
import { PDF_WORKER_URL } from './pdfWorker'

export interface PdfFigurePageSize {
  width: number
  height: number
}

interface PdfFigureCropRequest {
  pageIndex: number
  bbox: [number, number, number, number]
  pageSize?: PdfFigurePageSize
}

export interface PdfFigureCropper {
  cropFigure(request: PdfFigureCropRequest): Promise<string>
  destroy(): void
}

interface PdfViewportLike {
  width: number
  height: number
  scale: number
}

interface PdfRenderTaskLike {
  promise: Promise<void>
  cancel?: () => void
}

interface PdfPageLike {
  getViewport(params: { scale: number }): PdfViewportLike
  render(params: {
    canvasContext: CanvasRenderingContext2D
    viewport: PdfViewportLike
    transform?: number[]
  }): PdfRenderTaskLike
}

interface PdfDocumentLike {
  numPages?: number
  getPage(pageNumber: number): Promise<PdfPageLike>
  destroy?: () => Promise<void> | void
}

interface PdfLoadingTaskLike {
  promise: Promise<PdfDocumentLike>
  destroy?: () => Promise<void> | void
}

interface PdfJsModuleLike {
  GlobalWorkerOptions?: { workerSrc: string }
  getDocument(params: {
    url: string
    withCredentials: boolean
    isEvalSupported: boolean
    httpHeaders: Record<string, string>
  }): PdfLoadingTaskLike
}

export interface PdfFigureCropperDeps {
  loadPdfJs?: () => Promise<PdfJsModuleLike>
  getAuthHeaders?: () => Record<string, string>
  createCanvas?: () => HTMLCanvasElement
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
  maxConcurrency?: number
}

const TARGET_DPI = 200
const PDF_POINTS_PER_INCH = 72
const MAX_OUTPUT_SIDE_PX = 2400
const JPEG_QUALITY = 0.9
const DEFAULT_MAX_CONCURRENCY = 2

function hasValidPageSize(pageSize?: PdfFigurePageSize): pageSize is PdfFigurePageSize {
  return Boolean(
    pageSize &&
      Number.isFinite(pageSize.width) &&
      Number.isFinite(pageSize.height) &&
      pageSize.width > 0 &&
      pageSize.height > 0,
  )
}

function validateCropRequest(request: PdfFigureCropRequest): void {
  if (!Number.isInteger(request.pageIndex) || request.pageIndex < 0) {
    throw new Error(`Invalid pageIndex for PDF figure crop: ${String(request.pageIndex)}`)
  }
  const { bbox } = request
  if (
    !Array.isArray(bbox) ||
    bbox.length !== 4 ||
    !bbox.every((coord) => typeof coord === 'number' && Number.isFinite(coord)) ||
    bbox[2] <= bbox[0] ||
    bbox[3] <= bbox[1]
  ) {
    throw new Error(`Invalid bbox for PDF figure crop: ${JSON.stringify(bbox)}`)
  }
}

function buildCacheKey(request: PdfFigureCropRequest): string {
  return `${request.pageIndex}:${request.bbox.join(',')}:${request.pageSize?.width ?? ''}x${request.pageSize?.height ?? ''}`
}

async function exportCanvasAsJpegUrl(
  canvas: HTMLCanvasElement,
  createObjectURL: (blob: Blob) => string,
): Promise<string> {
  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((result) => resolve(result), 'image/jpeg', JPEG_QUALITY)
      } catch {
        resolve(null)
      }
    })
    if (blob) {
      return createObjectURL(blob)
    }
  }
  return canvas.toDataURL('image/jpeg', JPEG_QUALITY)
}

export function createPdfFigureCropper(pdfUrl: string, deps: PdfFigureCropperDeps = {}): PdfFigureCropper {
  const loadPdfJs = deps.loadPdfJs ?? (() => import('./pdfjsCompat') as Promise<PdfJsModuleLike>)
  const resolveAuthHeaders = deps.getAuthHeaders ?? getAuthHeaders
  const createCanvas = deps.createCanvas ?? (() => document.createElement('canvas'))
  const createObjectURL = deps.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob))
  const revokeObjectURL =
    deps.revokeObjectURL ??
    ((url: string) => {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(url)
      }
    })
  const maxConcurrency = Math.max(1, deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY)

  let disposed = false
  let loadingTask: PdfLoadingTaskLike | null = null
  let pdfDocument: PdfDocumentLike | null = null
  let pdfDocumentPromise: Promise<PdfDocumentLike> | null = null

  const cache = new Map<string, Promise<string>>()
  const createdBlobUrls = new Set<string>()
  const activeRenderTasks = new Set<PdfRenderTaskLike>()

  let activeRenders = 0
  const renderQueue: Array<{ resolve: () => void; reject: (error: Error) => void }> = []

  const acquireRenderSlot = async (): Promise<void> => {
    if (disposed) {
      throw new Error('PDF figure cropper has been destroyed')
    }
    if (activeRenders < maxConcurrency) {
      activeRenders += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      renderQueue.push({ resolve, reject })
    })
  }

  const releaseRenderSlot = (): void => {
    activeRenders = Math.max(0, activeRenders - 1)
    while (activeRenders < maxConcurrency && renderQueue.length > 0) {
      const next = renderQueue.shift()
      if (!next) break
      if (disposed) {
        next.reject(new Error('PDF figure cropper has been destroyed'))
        continue
      }
      activeRenders += 1
      next.resolve()
      break
    }
  }

  const getPdfDocument = (): Promise<PdfDocumentLike> => {
    if (disposed) {
      return Promise.reject(new Error('PDF figure cropper has been destroyed'))
    }
    if (pdfDocumentPromise) {
      return pdfDocumentPromise
    }

    const loadPromise = (async () => {
      const pdfjs = await loadPdfJs()
      if (disposed) {
        throw new Error('PDF figure cropper has been destroyed')
      }
      if (pdfjs.GlobalWorkerOptions) {
        pdfjs.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL
      }
      const task = pdfjs.getDocument({
        url: pdfUrl,
        withCredentials: true,
        isEvalSupported: false,
        httpHeaders: resolveAuthHeaders(),
      })
      loadingTask = task
      const doc = await task.promise
      if (disposed) {
        void Promise.resolve(doc.destroy?.()).catch(() => undefined)
        throw new Error('PDF figure cropper has been destroyed')
      }
      pdfDocument = doc
      return doc
    })()

    pdfDocumentPromise = loadPromise
    void loadPromise.catch(() => {
      if (!disposed && pdfDocumentPromise === loadPromise) {
        pdfDocumentPromise = null
        loadingTask = null
      }
    })
    return loadPromise
  }

  const renderCrop = async (request: PdfFigureCropRequest): Promise<string> => {
    const doc = await getPdfDocument()
    if (disposed) {
      throw new Error('PDF figure cropper has been destroyed')
    }
    if (typeof doc.numPages === 'number' && request.pageIndex >= doc.numPages) {
      throw new Error(`pageIndex ${request.pageIndex} out of range for ${doc.numPages}-page PDF`)
    }

    const page = await doc.getPage(request.pageIndex + 1)
    if (disposed) {
      throw new Error('PDF figure cropper has been destroyed')
    }

    await acquireRenderSlot()
    let canvas: HTMLCanvasElement | null = null
    try {
      if (disposed) {
        throw new Error('PDF figure cropper has been destroyed')
      }

      const [x1, y1, x2, y2] = request.bbox
      const baseViewport = page.getViewport({ scale: 1 })
      const pageSize = hasValidPageSize(request.pageSize) ? request.pageSize : null

      const cropPtsW = pageSize ? ((x2 - x1) / pageSize.width) * baseViewport.width : x2 - x1
      const cropPtsH = pageSize ? ((y2 - y1) / pageSize.height) * baseViewport.height : y2 - y1
      const maxCropSidePts = Math.max(cropPtsW, cropPtsH)
      const rawScale =
        maxCropSidePts > 0
          ? Math.min(TARGET_DPI / PDF_POINTS_PER_INCH, MAX_OUTPUT_SIDE_PX / maxCropSidePts)
          : 1
      const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1

      const viewport = page.getViewport({ scale })
      const cropX = pageSize ? (x1 / pageSize.width) * viewport.width : x1 * viewport.scale
      const cropY = pageSize ? (y1 / pageSize.height) * viewport.height : y1 * viewport.scale
      const cropW = pageSize ? ((x2 - x1) / pageSize.width) * viewport.width : (x2 - x1) * viewport.scale
      const cropH = pageSize ? ((y2 - y1) / pageSize.height) * viewport.height : (y2 - y1) * viewport.scale

      const canvasWidth = Math.max(1, Math.round(cropW))
      const canvasHeight = Math.max(1, Math.round(cropH))

      canvas = createCanvas()
      canvas.width = canvasWidth
      canvas.height = canvasHeight

      const ctx = canvas.getContext('2d')
      if (!ctx) {
        throw new Error('Failed to acquire 2D canvas context for PDF figure crop')
      }

      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvasWidth, canvasHeight)

      const renderTask = page.render({
        canvasContext: ctx,
        viewport,
        transform: [1, 0, 0, 1, -cropX, -cropY],
      })
      activeRenderTasks.add(renderTask)
      try {
        await renderTask.promise
      } finally {
        activeRenderTasks.delete(renderTask)
      }

      if (disposed) {
        throw new Error('PDF figure cropper has been destroyed')
      }

      const url = await exportCanvasAsJpegUrl(canvas, createObjectURL)
      if (disposed) {
        if (url.startsWith('blob:')) {
          revokeObjectURL(url)
        }
        throw new Error('PDF figure cropper has been destroyed')
      }

      if (url.startsWith('blob:')) {
        createdBlobUrls.add(url)
      }
      return url
    } finally {
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
      releaseRenderSlot()
    }
  }

  return {
    cropFigure(request: PdfFigureCropRequest): Promise<string> {
      if (disposed) {
        return Promise.reject(new Error('PDF figure cropper has been destroyed'))
      }
      try {
        validateCropRequest(request)
      } catch (error) {
        return Promise.reject(error)
      }

      const key = buildCacheKey(request)
      const cached = cache.get(key)
      if (cached) {
        return cached
      }

      const promise = renderCrop(request)
      cache.set(key, promise)
      void promise.catch(() => {
        if (!disposed && cache.get(key) === promise) {
          cache.delete(key)
        }
      })
      return promise
    },

    destroy(): void {
      if (disposed) return
      disposed = true

      while (renderQueue.length > 0) {
        renderQueue.shift()?.reject(new Error('PDF figure cropper has been destroyed'))
      }

      for (const renderTask of activeRenderTasks) {
        try {
          renderTask.cancel?.()
        } catch {
          // Ignore cancellation errors during teardown.
        }
      }
      activeRenderTasks.clear()

      for (const url of createdBlobUrls) {
        revokeObjectURL(url)
      }
      createdBlobUrls.clear()
      cache.clear()

      const taskToDestroy = loadingTask
      const docToDestroy = pdfDocument
      loadingTask = null
      pdfDocument = null
      pdfDocumentPromise = null

      if (taskToDestroy) {
        void Promise.resolve(taskToDestroy.destroy?.()).catch(() => undefined)
      }
      if (docToDestroy) {
        void Promise.resolve(docToDestroy.destroy?.()).catch(() => undefined)
      }
    },
  }
}
