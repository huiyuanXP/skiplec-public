import { authFetch } from '../services/api'
import { isTrustedImageOrigin } from './imageOrigins'
import { explainError, explainFailure, type ProviderErrorTranslate } from './providerErrors'

/** Error whose message is a translation key the preview dialog can render. */
export class ImageActionError extends Error {
  readonly sourceReadFailure: boolean
  readonly cause?: unknown

  constructor(message: string, options?: { sourceReadFailure?: boolean; cause?: unknown }) {
    super(message)
    this.name = 'ImageActionError'
    this.sourceReadFailure = options?.sourceReadFailure ?? false
    this.cause = options?.cause
  }
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/tiff': 'tif',
}

export async function readImageBlob(src: string): Promise<Blob> {
  let response: Response
  try {
    if (src.startsWith('data:') || src.startsWith('blob:')) {
      response = await fetch(src)
    } else if (isTrustedImageOrigin(src)) {
      response = await authFetch(src)
    } else {
      response = await fetch(src, { credentials: 'omit', referrerPolicy: 'no-referrer' })
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.blob()
  } catch (cause) {
    throw new ImageActionError('Image could not be loaded', { sourceReadFailure: true, cause })
  }
}

async function decodeBitmap(
  blob: Blob,
): Promise<{ width: number; height: number; draw: (ctx: CanvasRenderingContext2D) => void; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      return {
        width: bitmap.width,
        height: bitmap.height,
        draw: (ctx) => ctx.drawImage(bitmap, 0, 0),
        close: () => bitmap.close(),
      }
    } catch {
      // Fall through to the HTMLImageElement decoder.
    }
  }
  const url = URL.createObjectURL(blob)
  const image = new Image()
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('decode failed'))
      image.src = url
    })
    const width = image.naturalWidth
    const height = image.naturalHeight
    return {
      width,
      height,
      draw: (ctx) => ctx.drawImage(image, 0, 0, width, height),
      close: () => undefined,
    }
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** Clipboard APIs accept PNG reliably; redraw other formats (for example paper JPEG crops) onto a canvas. */
export async function imageBlobToPng(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png') return blob
  const decoded = await decodeBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = decoded.width
    canvas.height = decoded.height
    const context = canvas.getContext('2d')
    if (!context) throw new ImageActionError('Copy image failed')
    decoded.draw(context)
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
    if (!png) throw new ImageActionError('Copy image failed')
    return png
  } finally {
    decoded.close()
  }
}

function clipboardWriteError(error: unknown): ImageActionError {
  if (error instanceof ImageActionError) return error
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
    return new ImageActionError('Clipboard permission denied')
  }
  return new ImageActionError('Copy image failed')
}

export function imageActionErrorMessage(error: unknown, t: ProviderErrorTranslate): string {
  if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')) {
    return t('Clipboard permission denied')
  }
  if (error instanceof ImageActionError && error.cause != null) return explainFailure(error.message, error.cause, t)
  const reason = typeof error === 'string' || error instanceof Error ? explainError(error, t) : ''
  return reason || t('Image action failed')
}

export async function runImageSourceAction<T>(
  src: string,
  sourceUrl: string | undefined,
  action: (source: string) => Promise<T>,
): Promise<T> {
  try {
    return await action(src)
  } catch (error) {
    const retryableReadFailure =
      src.startsWith('blob:') && error instanceof ImageActionError && error.sourceReadFailure
    if (retryableReadFailure && sourceUrl && sourceUrl !== src) return action(sourceUrl)
    throw error
  }
}

export async function copyImageSource(src: string): Promise<void> {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.clipboard?.write !== 'function' ||
    typeof ClipboardItem === 'undefined'
  ) {
    throw new ImageActionError('Clipboard unavailable')
  }
  const pngPromise = readImageBlob(src)
    .then(imageBlobToPng)
    .catch((error: unknown) => {
      if (error instanceof ImageActionError) throw error
      throw new ImageActionError('Copy image failed')
    })
  void pngPromise.catch(() => undefined)
  let item: ClipboardItem
  try {
    item = new ClipboardItem({ 'image/png': pngPromise })
  } catch {
    throw new ImageActionError('Clipboard unavailable')
  }
  try {
    await navigator.clipboard.write([item])
  } catch (error) {
    throw clipboardWriteError(error)
  }
}

export function sanitizeDownloadName(fileName: string): string {
  const cleaned = fileName
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80)
    .trim()
  return cleaned || 'image'
}

export function imageDownloadFileName(fileName: string, mimeType: string): string {
  const base = sanitizeDownloadName(fileName)
  const extension = IMAGE_EXTENSIONS[mimeType.split(';')[0].trim().toLowerCase()]
  if (!extension) return base
  const knownExtensions = Object.values(IMAGE_EXTENSIONS)
  const lower = base.toLowerCase()
  if (knownExtensions.some((ext) => lower.endsWith(`.${ext}`))) return base
  return `${base}.${extension}`
}

export async function downloadImageSource(src: string, fileName = 'image'): Promise<void> {
  let blob: Blob
  try {
    blob = await readImageBlob(src)
  } catch (error) {
    throw new ImageActionError('Download failed', {
      cause: error instanceof ImageActionError ? error.cause : error,
      sourceReadFailure: error instanceof ImageActionError && error.sourceReadFailure,
    })
  }
  if (!blob.type.startsWith('image/')) throw new ImageActionError('Download failed')
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = imageDownloadFileName(fileName, blob.type)
    link.click()
  } catch {
    throw new ImageActionError('Download failed')
  } finally {
    URL.revokeObjectURL(url)
  }
}

export function downloadTextFile(content: string, fileName: string, mimeType = 'text/plain'): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = fileName
    link.click()
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function copyText(value: string): Promise<void> {
  await navigator.clipboard.writeText(value)
}
