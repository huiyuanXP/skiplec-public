import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import JSZip from 'jszip'
import { PDFDocument } from 'pdf-lib'
import offlineTemplateUrl from 'virtual:offline-note-template'
import { captureError } from '../../lib/errors'
import { cleanImageLoadFailures } from '../../lib/imagePreviewTrigger'
import { explainError, explainFailure } from '@/lib/providerErrors'
import { fetchNoteContent, type NoteContent } from '../../services/noteContentService'
import { API_BASE_URL, apiService, authFetch, type AllPagesJson } from '../../services/api'
import { useTaskNotifications } from '../../components/NotificationSystem'
import { noteLabel } from '../../components/sidebarNotes'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import {
  resolveCitationPreviewPage,
  type CitationPdfEntry,
} from '../../components/TiptapEditor/extensions/CitationNode'
import { htmlToMarkdown, markdownToHtml } from '../../utils/markdownConverter'
import type { HtmlNoteView } from './types'
import type { OfflinePdf } from '../../offline/types'
import { PDF_WORKER_URL } from '../../lib/pdfWorker'
import {
  checkPdfContent,
  createBatchBundle,
  DamagedPdfError,
  EncryptedPdfError,
  type BatchNoteSource,
} from './batchExport'
import { ExportStalledError, readBlob, transfer, untilAborted } from './exportTransfer'

export type NoteDownloadFormat = 'html' | 'markdown'

export const BATCH_EXPORT_NOTE_LIMIT = 100

function encodeTaskPath(path: string): string {
  let decoded = path
  // Inspect nested encodings before constructing an authenticated resource URL.
  for (let depth = 0; depth < 5; depth++) {
    const next = decodeURIComponent(decoded)
    if (next === decoded) break
    decoded = next
  }
  if (
    !decoded ||
    /[\\%?#:]/.test(decoded) ||
    Array.from(decoded).some((char) => char.charCodeAt(0) < 32) ||
    decoded.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('Invalid note resource path')
  }
  return decoded.split('/').map(encodeURIComponent).join('/')
}

class ExportStepError extends Error {
  constructor(
    readonly action: string,
    readonly cause: unknown,
  ) {
    super(action)
  }
}

function fetchTaskBlob(taskId: string, path: string, signal: AbortSignal): Promise<Blob> {
  const url = `${API_BASE_URL}/html_notes/task/${encodeURIComponent(taskId)}/file/${encodeTaskPath(path)}`
  return transfer(signal, async (request, progress) => readBlob(await authFetch(url, { signal: request }), progress))
}

async function loadTemplate(signal: AbortSignal) {
  const blob = await transfer(signal, async (request, progress) => {
    const response = await fetch(offlineTemplateUrl, { signal: request })
    if (!response.ok) throw new Error('Offline reader unavailable')
    return readBlob(response, progress)
  })
  const template = await blob.text()
  if (!template.includes('__SKIPLEC_OFFLINE_DATA__')) throw new Error('Invalid offline reader template')
  return template
}

async function loadImages(taskId: string, content: string, signal: AbortSignal, copyright = false) {
  const images: Record<string, string> = {}
  for (const path of extractImagePaths(content, true)) {
    signal.throwIfAborted()
    if (copyright && isSlide(path)) continue
    const blob = /^(?:https?:)?\/\//i.test(path)
      ? await transfer(signal, async (request, progress) => {
          const response = await fetch(new URL(path, window.location.href).href, {
            signal: request,
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
          })
          if (!response.ok) throw new Error(`Failed to download external note image (${response.status})`)
          return readBlob(response, progress)
        })
      : await fetchTaskBlob(taskId, path, signal)
    images[path] = await blobDataUrl(blob)
  }
  return images
}

function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error || new Error('Cannot read note resource'))
    reader.readAsDataURL(blob)
  })
}

type ExportPdf = BatchNoteSource['pdfs'][number] & OfflinePdf
type ExportMode = NoteDownloadFormat | 'batch' | 'copyright'

async function inspectPdf(pdf: ExportPdf, bytes: Uint8Array, mode: ExportMode, signal: AbortSignal) {
  // Inspect its streams before PDF.js transfers the buffer to the worker.
  if (mode === 'html') {
    try {
      const source = await PDFDocument.load(bytes)
      signal.throwIfAborted()
      await checkPdfContent(source, pdf.name, signal)
    } catch (error) {
      signal.throwIfAborted()
      // HTML embeds the original file, so PDF.js can still handle encryption and unusual page trees.
      if (error instanceof DamagedPdfError) throw error
    }
  }
  const { getDocument, GlobalWorkerOptions, PDFWorker } = await transfer(signal, () => import('../../lib/pdfjsCompat'))
  signal.throwIfAborted()
  GlobalWorkerOptions.workerSrc = PDF_WORKER_URL
  const worker = new PDFWorker()
  let task: ReturnType<typeof getDocument> | undefined
  try {
    await transfer(signal, () => worker.promise)
    signal.throwIfAborted()
    // PDF.js transfers its buffer to the worker. The merge still needs the source bytes.
    task = getDocument({ data: mode === 'batch' ? bytes.slice() : bytes, isEvalSupported: false, worker })
    const { promise } = task
    const document = await untilAborted(signal, () => promise)
    signal.throwIfAborted()
    if (!Number.isInteger(document.numPages) || document.numPages < 1) throw new DamagedPdfError(pdf.name)
    // A same-name replacement can have fewer pages than the manifest until its slides are regenerated.
    pdf.pages = document.numPages
    if (mode === 'batch') pdf.pageTexts = []
    for (let number = 1; number <= document.numPages; number++) {
      signal.throwIfAborted()
      let page
      try {
        page = await untilAborted(signal, () => document.getPage(number))
      } catch {
        throw new DamagedPdfError(pdf.name)
      }
      signal.throwIfAborted()
      if (pdf.pageTexts) {
        try {
          const text = await untilAborted(signal, () => page.getTextContent())
          pdf.pageTexts.push(text.items.map((item) => ('str' in item ? item.str : '')).join(' '))
        } catch {
          // A readable page can have no searchable text.
          pdf.pageTexts.push('')
        }
        signal.throwIfAborted()
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
    if (name === 'PasswordException' && mode === 'html') return
    if (name === 'PasswordException' && mode === 'batch') throw new EncryptedPdfError(pdf.name)
    if (['InvalidPDFException', 'FormatError', 'UnknownErrorException'].includes(name))
      throw new DamagedPdfError(pdf.name)
    throw error
  } finally {
    try {
      await task?.destroy()
    } finally {
      worker.destroy()
    }
  }
}

async function loadPdfs(taskId: string, mode: ExportMode, signal: AbortSignal, allPages: AllPagesJson = {}) {
  const manifest = await transfer(signal, (request) => apiService.getPdfManifest(taskId, { signal: request })).catch(
    (cause) => {
      throw new ExportStepError('Could not load the PDF list.', cause)
    },
  )
  for (const key of Object.keys(allPages)) {
    const hash = key.match(/^([a-f\d]{8})_\d+$/i)?.[1].toLowerCase()
    if (hash && !manifest[hash]) throw new Error('Missing PDF metadata for slide download')
  }
  const entries = Object.entries(manifest)
  const pdfs: ExportPdf[] = []
  const files = new Map<string, ExportPdf>()
  for (const [hash, info] of entries) {
    signal.throwIfAborted()
    const pdf: ExportPdf = {
      hash,
      name: info.original_name || info.hash_name,
      pages: Math.max(0, Math.floor(Number(info.pages) || 0)),
      aliases: info.aliases,
    }
    pdfs.push(pdf)
    // Only preceding page counts contribute to citation offsets.
    if (mode !== 'html' && mode !== 'batch' && (pdf.pages > 0 || pdfs.length === entries.length)) continue
    const path = info.hash_name || `${hash}.pdf`
    const shared = files.get(path)
    if (shared) {
      pdf.pages = shared.pages
      pdf.bytes = shared.bytes
      pdf.pageTexts = shared.pageTexts
      pdf.data = shared.data
      continue
    }
    let blob: Blob
    try {
      blob = await fetchTaskBlob(taskId, path, signal)
    } catch (cause) {
      throw new ExportStepError('Could not load the PDF file.', cause)
    }
    signal.throwIfAborted()
    const bytes = new Uint8Array(await blob.arrayBuffer())
    await inspectPdf(pdf, bytes, mode, signal)
    signal.throwIfAborted()
    if (mode === 'batch') pdf.bytes = bytes
    if (mode === 'html') pdf.data = (await blobDataUrl(blob)).split(',')[1]
    signal.throwIfAborted()
    files.set(path, pdf)
  }
  return pdfs
}

function isSlide(path: string) {
  return /(?:^|\/)slides_img\//i.test(decodeURIComponent(path))
}

function extractImagePaths(markdown: string, includeExternal = false): string[] {
  const doc = new DOMParser().parseFromString(markdownToHtml(markdown), 'text/html')
  return [
    ...new Set(
      Array.from(doc.querySelectorAll('img'))
        .map((img) => img.getAttribute('src') || '')
        .filter(
          (src) =>
            src && (!/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(src) || (includeExternal && /^(?:https?:)?\/\//i.test(src))),
        ),
    ),
  ]
}

function rewriteApiImagePaths(content: string, taskId: string): string {
  const prefixes = [`${API_BASE_URL}/html_notes/task/${taskId}/file/`, `/api/html_notes/task/${taskId}/file/`]
  for (const prefix of new Set(prefixes)) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    content = content.replace(new RegExp(`(src\\s*=\\s*["']|!\\[[^\\]]*\\]\\(\\s*<?)${escaped}`, 'gi'), '$1')
  }
  return content
}

function citationImages(markdown: string, entries: CitationPdfEntry[]): string {
  return markdown.replace(/<span\b[^>]*\bdata-citation(?:\s|=|>)[\s\S]*?<\/span>/gi, (html) => {
    const span = new DOMParser().parseFromString(html, 'text/html').querySelector('span')
    if (!span) throw new Error('Invalid citation')
    const page = Number(span.getAttribute('data-page') || '1')
    const previewPage = resolveCitationPreviewPage(span.getAttribute('data-hash') || '', page, entries)
    if (!Number.isInteger(previewPage) || previewPage < 1) throw new Error('Invalid citation page')
    return `![Page ${page}](slides_img/page_${String(previewPage).padStart(3, '0')}.png)`
  })
}

function safeJson(data: unknown): string {
  return JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

async function renderHtmlNote(html: string, imageBaseUrl: string, signal: AbortSignal): Promise<string> {
  // Note scripts render the KaTeX annotations needed to recover the original formulas.
  signal.throwIfAborted()
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
  frame.srcdoc = html
  let timer: number | undefined
  try {
    await untilAborted(
      signal,
      () =>
        new Promise<void>((resolve) => {
          frame.onload = () => {
            if (frame.contentDocument?.URL === 'about:srcdoc') resolve()
          }
          timer = window.setTimeout(resolve, 15_000)
          document.body.appendChild(frame)
        }),
    )
    signal.throwIfAborted()
    const doc = frame.contentDocument
    // A script that blocks parsing leaves only the text above it in the frame.
    const { body } =
      doc?.URL === 'about:srcdoc' && doc.readyState !== 'loading'
        ? doc
        : new DOMParser().parseFromString(html, 'text/html')
    cleanImageLoadFailures(body)
    return htmlToMarkdown(body.innerHTML, { imageBaseUrl })
  } finally {
    window.clearTimeout(timer)
    frame.remove()
  }
}

export interface UseNoteDownloadReturn {
  isDownloading: boolean
  handleDownloadNote: (format?: NoteDownloadFormat, signal?: AbortSignal) => Promise<boolean>
  handleDownloadBatch: (
    notes: HtmlNoteView[],
    copyright: boolean,
    signal?: AbortSignal,
    fromServer?: boolean,
  ) => Promise<boolean>
}

export function useNoteDownload(
  selectedNote: HtmlNoteView | null,
  tiptapEditorRef: React.RefObject<TiptapEditorRef | null>,
  openContent: NoteContent | null,
): UseNoteDownloadReturn {
  const { t } = useTranslation()
  const { notifyError } = useTaskNotifications()
  const [isDownloading, setIsDownloading] = useState(false)

  const openContentRef = useRef(openContent)
  openContentRef.current = openContent

  const readNoteMarkdown = useCallback(
    async (note: HtmlNoteView, signal: AbortSignal, fromServer = false): Promise<string> => {
      const { taskId, fileName } = note
      const base = `${API_BASE_URL}/html_notes/task/${taskId}`
      const imageBaseUrl = `${base}/file/`
      const live = () => {
        const current = openContentRef.current
        if (fromServer || current?.task_id !== taskId) return null
        const editor = tiptapEditorRef.current
        return editor?.getEditor() ? editor.markdown() : current.content
      }
      try {
        let content: string | null
        if (note.noteType === 'html') {
          const blob = await transfer(signal, async (request, progress) => {
            const response = await authFetch(`${base}/html/${encodeURIComponent(fileName)}`, { signal: request })
            return readBlob(response, progress)
          })
          content = await renderHtmlNote(await blob.text(), imageBaseUrl, signal)
        } else {
          content = live()
          if (content === null) {
            const saved = await transfer(signal, (request) => fetchNoteContent(taskId, { signal: request }))
            if (!saved) {
              throw new Error(
                t('noteNotFound', 'Note not found. It may be in Trash. Restore it from Trash in the left sidebar or choose another note.'),
              )
            }
            content = live() ?? saved.content
          }
        }
        return rewriteApiImagePaths(content, taskId)
      } catch (cause) {
        throw new ExportStepError('Could not load the note body.', cause)
      }
    },
    [t, tiptapEditorRef],
  )

  const active = useRef<symbol>()
  const runExport = useCallback(
    async (
      signal: AbortSignal,
      context: 'note-download' | 'batch-note-download',
      build: (onNote: (note?: HtmlNoteView) => void) => Promise<{ blob: Blob; filename: string }>,
    ): Promise<boolean> => {
      if (signal.aborted) return false
      const id = Symbol()
      active.current = id
      setIsDownloading(true)
      let exporting: HtmlNoteView | undefined
      try {
        const { blob, filename } = await untilAborted(signal, () =>
          build((note) => {
            exporting = note
          }),
        )
        signal.throwIfAborted()
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        try {
          link.href = url
          link.download = filename
          document.body.appendChild(link)
          signal.throwIfAborted()
          link.click()
        } finally {
          link.remove()
          URL.revokeObjectURL(url)
        }
        return true
      } catch (error) {
        if (signal.aborted) return false
        captureError(error, context)
        let reason: string
        if (error instanceof ExportStepError) reason = explainFailure(error.action, error.cause, t)
        else if (error instanceof ExportStalledError) reason = explainError(error, t)
        else if (error instanceof DamagedPdfError) {
          reason = t(
            'The PDF file "{{name}}" is damaged. Replace it in Resource Management, regenerate the note, then export again.',
            { name: error.fileName },
          )
        } else if (error instanceof EncryptedPdfError) {
          reason = t(
            'The PDF file "{{name}}" is encrypted and cannot be merged into a batch export. Download this note on its own, or use Copyright mode.',
            { name: error.fileName },
          )
        } else reason = t('Failed to download note. Please try again.')
        notifyError(
          t('Download failed'),
          exporting
            ? t('Export stopped at "{{title}}". {{reason}}', { title: noteLabel(exporting) || exporting.fileName, reason })
            : reason,
        )
        return false
      } finally {
        if (active.current === id) setIsDownloading(false)
      }
    },
    [notifyError, t],
  )

  const handleDownloadNote = useCallback(
    async (format: NoteDownloadFormat = 'html', signal = new AbortController().signal): Promise<boolean> => {
      if (!selectedNote) return false
      return runExport(signal, 'note-download', async (onNote) => {
        onNote(selectedNote)
        const { taskId } = selectedNote
        const content = await readNoteMarkdown(selectedNote, signal)
        signal.throwIfAborted()
        const baseName = selectedNote.fileName.replace(/\.(html?|md)$/i, '').replace(/[/\\]/g, '_') || 'note'
        if (format === 'html') {
          const pdfs = await loadPdfs(taskId, format, signal)
          const images = await loadImages(taskId, content, signal)
          const template = await loadTemplate(signal)
          signal.throwIfAborted()
          const html = template.replace('__SKIPLEC_OFFLINE_DATA__', () =>
            safeJson({ title: selectedNote.title, content, pdfs, images }),
          )
          return { blob: new Blob([html], { type: 'text/html;charset=utf-8' }), filename: `${taskId}_${baseName}.html` }
        }
        const allPages = await transfer(signal, (request) =>
          apiService.get<AllPagesJson>(`/html_notes/task/${taskId}/file/slides_img/all_pages.json`, {
            signal: request,
          }),
        )
        const entries = await loadPdfs(taskId, format, signal, allPages)
        const markdown = citationImages(content, entries)
        const paths = new Set(extractImagePaths(markdown))
        for (const key of Object.keys(allPages)) {
          const match = key.match(/^(page|[a-f\d]{8})_(\d+)$/i)
          if (!match) continue
          const hash = match[1].toLowerCase() === 'page' ? '' : match[1].toLowerCase()
          const page = resolveCitationPreviewPage(hash, Number(match[2]), entries)
          paths.add(`slides_img/page_${String(page).padStart(3, '0')}.png`)
        }
        const zip = new JSZip()
        zip.file(`${baseName}.md`, markdown)
        for (const path of paths) zip.file(decodeURIComponent(path), await fetchTaskBlob(taskId, path, signal))
        signal.throwIfAborted()
        const blob = await zip.generateAsync({ type: 'blob' })
        signal.throwIfAborted()
        return { blob, filename: `${taskId}_${baseName}.zip` }
      })
    },
    [selectedNote, readNoteMarkdown, runExport],
  )

  const handleDownloadBatch = useCallback(
    async (
      notes: HtmlNoteView[],
      copyright: boolean,
      signal = new AbortController().signal,
      fromServer = false,
    ): Promise<boolean> => {
      if (!notes.length || signal.aborted) return false
      if (notes.length > BATCH_EXPORT_NOTE_LIMIT) {
        notifyError(
          t('Export too large'),
          t('Export at most {{count}} notes at a time. Export folder by folder instead.', {
            count: BATCH_EXPORT_NOTE_LIMIT,
          }),
        )
        return false
      }
      return runExport(signal, 'batch-note-download', async (onNote) => {
        const template = await loadTemplate(signal)
        const sources: BatchNoteSource[] = []
        const taskPdfs = new Map<string, ExportPdf[]>()
        for (const note of notes) {
          signal.throwIfAborted()
          onNote(note)
          const taskId = note.taskId
          let content = await readNoteMarkdown(note, signal, fromServer)
          signal.throwIfAborted()
          if (copyright) {
            content = content.replace(/!\[[^\]]*\]\(\s*<?([^\s)>]+)>?[^)]*\)/g, (image, path: string) =>
              isSlide(path) ? '' : image,
            )
            content = content.replace(/<img\b[^>]*>/gi, (image) => {
              const src =
                new DOMParser().parseFromString(image, 'text/html').querySelector('img')?.getAttribute('src') || ''
              return isSlide(src) ? '' : image
            })
          }
          const pdfs = taskPdfs.get(taskId) ?? (await loadPdfs(taskId, copyright ? 'copyright' : 'batch', signal))
          taskPdfs.set(taskId, pdfs)
          const images = await loadImages(taskId, content, signal, copyright)
          signal.throwIfAborted()
          sources.push({
            title: note.title,
            baseName: note.title || note.fileName.replace(/\.(html?|md)$/i, ''),
            content,
            images,
            pdfs,
          })
        }
        onNote()
        const zip = await createBatchBundle({
          template,
          bundleId: crypto.randomUUID(),
          copyright,
          notes: sources,
          signal,
          onNote: (index) => onNote(index === undefined ? undefined : notes[index]),
        })
        signal.throwIfAborted()
        const blob = await zip.generateAsync({ type: 'blob', streamFiles: true })
        signal.throwIfAborted()
        return { blob, filename: 'skiplec-notes.zip' }
      })
    },
    [readNoteMarkdown, runExport, t, notifyError],
  )

  return { isDownloading, handleDownloadNote, handleDownloadBatch }
}
