import { NoteFile } from '../types'
import { PDF_WORKER_URL } from './pdfWorker'

export async function loadNoteFilePreview(noteFile: NoteFile): Promise<string | null> {
  if (noteFile.type === 'recording' && noteFile.file.type.startsWith('video/')) {
    return createVideoPreview(noteFile.file)
  }

  if (noteFile.type === 'slides' && noteFile.name.toLowerCase().endsWith('.pdf')) {
    return createPdfPreview(noteFile.file)
  }

  return null
}

async function createVideoPreview(file: File): Promise<string | null> {
  const objectUrl = URL.createObjectURL(file)

  try {
    const video = document.createElement('video')
    video.preload = 'metadata'
    video.muted = true
    video.playsInline = true
    video.src = objectUrl

    await waitForEvent(video, 'loadedmetadata')

    const seekTarget =
      Number.isFinite(video.duration) && video.duration > 0 ? Math.max(0, Math.min(30, video.duration - 0.1)) : 0
    if (seekTarget > 0) {
      video.currentTime = seekTarget
      await waitForEvent(video, 'seeked')
    }

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, video.videoWidth || 320)
    canvas.height = Math.max(1, video.videoHeight || 180)

    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return null
    }

    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.82)
  } catch {
    return null
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

async function createPdfPreview(file: File): Promise<string | null> {
  try {
    const pdfjs = await import('pdfjs-dist')
    if (typeof window !== 'undefined') {
      pdfjs.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL
    }
    const data = await file.arrayBuffer()
    const pdf = await pdfjs.getDocument({ data }).promise
    const page = await pdf.getPage(1)
    const viewport = page.getViewport({ scale: 0.5 })
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return null
    }

    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))

    await page.render({
      canvasContext: ctx,
      viewport,
    }).promise

    return canvas.toDataURL('image/jpeg', 0.82)
  } catch {
    return null
  }
}

function waitForEvent(target: HTMLMediaElement, eventName: 'loadedmetadata' | 'seeked'): Promise<void> {
  return new Promise((resolve, reject) => {
    const handleResolve = () => {
      cleanup()
      resolve()
    }
    const handleReject = () => {
      cleanup()
      reject(new Error(`Failed to load media for ${eventName}`))
    }
    const cleanup = () => {
      target.removeEventListener(eventName, handleResolve)
      target.removeEventListener('error', handleReject)
    }

    target.addEventListener(eventName, handleResolve, { once: true })
    target.addEventListener('error', handleReject, { once: true })
  })
}
