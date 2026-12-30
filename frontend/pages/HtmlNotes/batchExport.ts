import JSZip from 'jszip'
import {
  decodePDFRawStream,
  EncryptedPDFError,
  PDFArray,
  PDFDocument,
  PDFName,
  PDFRawStream,
  StandardFonts,
  UnsupportedEncodingError,
} from 'pdf-lib'
import type { OfflineNoteData, OfflineIndexData } from '../../offline/types'
import { OFFLINE_README } from '../../offline/help'

export class DamagedPdfError extends Error {
  name = 'DamagedPdfError'

  constructor(readonly fileName: string) {
    super(fileName)
  }
}

export class EncryptedPdfError extends Error {
  name = 'EncryptedPdfError'

  constructor(readonly fileName: string) {
    super(fileName)
  }
}

function* contentStreams(document: PDFDocument) {
  for (const page of document.getPages()) {
    const contents = page.node.Contents()
    if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) yield contents.lookup(i)
    } else yield contents
  }
  // Forms can contain other forms and be shared by many pages.
  for (const [, object] of document.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream && object.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Form')) yield object
  }
}

export async function checkPdfContent(document: PDFDocument, name: string, signal?: AbortSignal) {
  let lastYield = performance.now()
  for (const stream of contentStreams(document)) {
    // Give the browser a chance to dispatch cancellation between synchronous decodes.
    if (performance.now() - lastYield >= 16) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      lastYield = performance.now()
    }
    signal?.throwIfAborted()
    if (!(stream instanceof PDFRawStream) || !stream.contents.length) continue
    try {
      decodePDFRawStream(stream).decode()
    } catch (error) {
      // pdf-lib's ES5 build can return plain Error objects for unsupported filters.
      if (
        error instanceof UnsupportedEncodingError ||
        (error instanceof Error && error.message.endsWith(' stream encoding not supported'))
      )
        continue
      throw new DamagedPdfError(name)
    }
  }
}

export interface BatchNoteSource {
  title: string
  baseName: string
  content: string
  images: Record<string, string>
  pdfText?: string
  pdfPageTexts?: string[]
  pdfs: Array<{
    hash: string
    name: string
    pages: number
    aliases?: string[]
    bytes?: Uint8Array
    pageTexts?: string[]
  }>
}
function safeJson(data: unknown): string {
  return JSON.stringify(data).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

export async function createPlaceholderPdf(name: string): Promise<Uint8Array> {
  const instruction = '请将对应的pdf放入文件夹，并重命名为本名称。'
  const family = getComputedStyle(document.documentElement).getPropertyValue('--font-sans').trim() || 'sans-serif'
  const instructionFont = `32px ${family}`
  const nameFont = `24px ${family}`
  // A canvas draws with the faces loaded at that moment, so the slices for these characters are loaded first.
  try {
    await Promise.all([document.fonts?.load(instructionFont, instruction), document.fonts?.load(nameFont, name)])
  } catch (error) {
    console.warn('The placeholder PDF is drawn with system fonts: a bundled font did not load', error)
  }
  const canvas = document.createElement('canvas')
  canvas.width = 1000
  canvas.height = 300
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Cannot render the PDF instructions')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.fillStyle = '#242722'
  context.font = instructionFont
  context.fillText(instruction, 0, 40)
  context.font = nameFont
  const filenameLines = Array.from(name).reduce<string[]>((lines, character, index) => {
    if (index % 38 === 0) lines.push('')
    lines[lines.length - 1] += character
    return lines
  }, [])
  filenameLines.forEach((line, index) => context.fillText(line, 0, 90 + index * 44))
  const pdf = await PDFDocument.create()
  pdf.catalog.set(PDFName.of('SkiplecPlaceholder'), pdf.context.obj(true))
  const page = pdf.addPage([595, 842])
  const image = await pdf.embedPng(canvas.toDataURL('image/png'))
  page.drawImage(image, { x: 48, y: 612, width: 500, height: 150 })
  const english = await pdf.embedFont(StandardFonts.Helvetica)
  page.drawText('Please place the corresponding PDF in this folder\nand rename it to the filename shown above.', {
    x: 48,
    y: 602,
    size: 12,
    lineHeight: 22,
    font: english,
  })
  return pdf.save({ useObjectStreams: false })
}

export async function createBatchBundle(options: {
  template: string
  bundleId: string
  copyright: boolean
  notes: BatchNoteSource[]
  signal?: AbortSignal
  /** Reports the index of the note being bundled, then undefined, so a failure can name its note. */
  onNote?: (index?: number) => void
}): Promise<JSZip> {
  const { signal } = options
  signal?.throwIfAborted()
  if (!options.notes.length) throw new Error('Select notes to export')
  if (!options.template.includes('__SKIPLEC_OFFLINE_DATA__')) throw new Error('Invalid offline reader template')
  const zip = new JSZip()
  const names = new Set(['index'])
  const indexNotes: OfflineIndexData['notes'] = []
  const notes: Array<{ htmlFile: string; pdfFile: string; data: OfflineNoteData; pdfBytes: Uint8Array }> = []
  // Keep parsed sources only until the last alias or note that shares their bytes.
  const sources = new Map<Uint8Array, { remaining: number; document?: PDFDocument }>()
  for (const note of options.notes) {
    for (const { bytes } of note.pdfs) {
      if (bytes) sources.set(bytes, { remaining: (sources.get(bytes)?.remaining ?? 0) + 1 })
    }
  }
  for (const [index, source] of options.notes.entries()) {
    signal?.throwIfAborted()
    options.onNote?.(index)
    signal?.throwIfAborted()
    const safeName =
      source.baseName
        .replace(/[/\\<>:"|?*]/g, '_')
        .split('')
        .filter((char) => char.charCodeAt(0) >= 32)
        .join('')
        .replace(/\.{2,}/g, '_')
        .replace(/[. ]+$/g, '')
        .trim() || 'note'
    const portableName = Array.from(safeName).slice(0, 60).join('')
    const baseName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(portableName) ? `_${portableName}` : portableName
    let name = baseName
    for (let suffix = 2; names.has(name.toLowerCase()); suffix++) name = `${baseName}_${suffix}`
    names.add(name.toLowerCase())
    const htmlFile = `${name}.html`
    const pdfFile = `${name}.pdf`
    const pdfs: OfflineNoteData['pdfs'] = []
    let pdfBytes: Uint8Array
    let pdfPages = 0
    const pageTexts: string[] = []
    if (options.copyright || !source.pdfs.length) {
      pdfBytes = await createPlaceholderPdf(pdfFile)
      signal?.throwIfAborted()
      let offset = 0
      if (source.pdfs.slice(0, -1).some((pdf) => pdf.pages <= 0))
        throw new Error('Missing PDF page metadata for copyright export')
      for (const pdf of source.pdfs) {
        signal?.throwIfAborted()
        pdfs.push({
          hash: pdf.hash,
          name: pdf.name,
          pages: pdf.pages,
          aliases: pdf.aliases,
          file: pdfFile,
          pageOffset: offset,
        })
        offset += pdf.pages
      }
      pdfPages = source.pdfs.some((pdf) => pdf.pages <= 0) ? 0 : offset
    } else {
      const merged = await PDFDocument.create()
      for (const sourcePdf of source.pdfs) {
        signal?.throwIfAborted()
        const { bytes } = sourcePdf
        const input = bytes && sources.get(bytes)
        if (!bytes || !input) throw new DamagedPdfError(sourcePdf.name)
        const offset = merged.getPageCount()
        try {
          if (!input.document) {
            input.document = await PDFDocument.load(bytes)
            signal?.throwIfAborted()
            await checkPdfContent(input.document, sourcePdf.name, signal)
          }
          signal?.throwIfAborted()
          const document = input.document
          if (--input.remaining === 0) sources.delete(bytes)
          const indices = document.getPageIndices()
          if (!indices.length || indices.length < sourcePdf.pages) throw new DamagedPdfError(sourcePdf.name)
          // Copy together so pages sharing fonts and images also share them in the merged PDF.
          const pages = await merged.copyPages(document, indices)
          for (const [index, page] of pages.entries()) {
            signal?.throwIfAborted()
            merged.addPage(page)
            pageTexts.push(sourcePdf.pageTexts?.[index] || source.pdfPageTexts?.[offset + index] || '')
          }
          pdfs.push({
            hash: sourcePdf.hash,
            name: sourcePdf.name,
            pages: pages.length,
            aliases: sourcePdf.aliases,
            file: pdfFile,
            pageOffset: offset,
          })
        } catch (error) {
          signal?.throwIfAborted()
          // pdf-lib's ES5 build can return a plain Error from the EncryptedPDFError constructor.
          if (
            error instanceof EncryptedPDFError ||
            (error instanceof Error && error.message === new EncryptedPDFError().message)
          ) {
            throw new EncryptedPdfError(sourcePdf.name)
          }
          throw new DamagedPdfError(sourcePdf.name)
        }
        signal?.throwIfAborted()
      }
      pdfPages = merged.getPageCount()
      pdfBytes = await merged.save()
      signal?.throwIfAborted()
    }
    if (!pdfs.length) pdfs.push({ hash: '', name: pdfFile, pages: 1, file: pdfFile, pageOffset: 0 })
    const data: OfflineNoteData = {
      title: source.title,
      content: source.content,
      images: source.images,
      pdfs,
      bundleId: options.bundleId,
      indexFile: 'index.html',
    }
    notes.push({ htmlFile, pdfFile, data, pdfBytes })
    indexNotes.push({
      title: source.title,
      htmlFile,
      pdfFile,
      content: source.content,
      pdfPages,
      pdfText: options.copyright ? undefined : pageTexts.join('\n') || source.pdfText,
      pdfPageTexts: options.copyright ? undefined : pageTexts,
    })
    signal?.throwIfAborted()
  }
  options.onNote?.()
  for (const note of notes) {
    signal?.throwIfAborted()
    note.data.catalog = indexNotes
    note.data.htmlFile = note.htmlFile
    zip.file(
      note.htmlFile,
      options.template.replace('__SKIPLEC_OFFLINE_DATA__', () => safeJson(note.data)),
    )
    zip.file(note.pdfFile, note.pdfBytes)
  }
  const index: OfflineIndexData = {
    kind: 'index',
    bundleId: options.bundleId,
    copyright: options.copyright,
    notes: indexNotes,
  }
  zip.file('readme.md', OFFLINE_README)
  zip.file(
    'index.html',
    options.template.replace('__SKIPLEC_OFFLINE_DATA__', () => safeJson(index)),
  )
  signal?.throwIfAborted()
  return zip
}
