import type { MineruLayoutBlock } from '../services/api/types'
import { imageDownloadFileName, readImageBlob } from './imageActions'
import { isPaperReaderFigureBlock } from './paperReaderAnchor'
import type { PdfFigureCropper, PdfFigurePageSize } from './pdfFigureCropper'

export interface PaperReaderExportFigure {
  blockId: string
  /** Path relative to the Markdown file, such as images/figure-1.jpg; null when the image cannot be read. */
  path: string | null
  content: Blob | null
}

/** Keeps absolute, inline and rooted addresses; joins a relative path onto the app's image base. */
export function resolveImageSrc(src: string, baseImagePath: string): string {
  if (/^(https?:)?\/\//.test(src) || src.startsWith('data:') || src.startsWith('blob:') || src.startsWith('/')) {
    return src
  }
  const basePath = baseImagePath.endsWith('/') ? baseImagePath : `${baseImagePath}/`
  return `${basePath}${src.replace(/^\.?\//, '')}`
}

export function hasValidBbox(bbox: MineruLayoutBlock['bbox'] | undefined): bbox is [number, number, number, number] {
  return (
    Array.isArray(bbox) &&
    bbox.length === 4 &&
    bbox.every((value) => typeof value === 'number' && Number.isFinite(value)) &&
    bbox[2] > bbox[0] &&
    bbox[3] > bbox[1]
  )
}

function isImageBlob(blob: Blob): boolean {
  return blob.type.startsWith('image/') && blob.size > 0
}

async function readImageAt(src: string, readImage: (src: string) => Promise<Blob>): Promise<Blob | null> {
  try {
    const blob = await readImage(src)
    return isImageBlob(blob) ? blob : null
  } catch {
    return null
  }
}

interface FigureSourceInput {
  pageSizes?: Record<number, PdfFigurePageSize>
  cropper: PdfFigureCropper | null
  baseImagePath: string
  readImage: (src: string) => Promise<Blob>
}

async function figureBlob(input: FigureSourceInput, block: MineruLayoutBlock): Promise<Blob | null> {
  if (input.cropper && hasValidBbox(block.bbox)) {
    try {
      const src = await input.cropper.cropFigure({
        pageIndex: block.pageIndex,
        bbox: block.bbox,
        pageSize: input.pageSizes?.[block.pageIndex],
      })
      const blob = await readImageAt(src, input.readImage)
      if (blob) return blob
    } catch {
      // A failed crop falls through to the block's own image path.
    }
  }
  if (block.imagePath) {
    return readImageAt(resolveImageSrc(block.imagePath, input.baseImagePath), input.readImage)
  }
  return null
}

export async function collectPaperReaderExportFigures(input: {
  blocks: MineruLayoutBlock[]
  pageSizes?: Record<number, PdfFigurePageSize>
  /** Null when the paper has no PDF to crop from. */
  cropper: PdfFigureCropper | null
  baseImagePath: string
  /** Reads a blob:, data:, in-app or external address into a Blob; defaults to readImageBlob. */
  readImage?: (src: string) => Promise<Blob>
}): Promise<PaperReaderExportFigure[]> {
  const readImage = input.readImage ?? readImageBlob
  const source = {
    pageSizes: input.pageSizes,
    cropper: input.cropper,
    baseImagePath: input.baseImagePath,
    readImage,
  }
  const figures: PaperReaderExportFigure[] = []
  for (const block of input.blocks) {
    if (!isPaperReaderFigureBlock(block)) continue
    const index = figures.length + 1
    const content = await figureBlob(source, block)
    if (!content) {
      figures.push({ blockId: block.id, path: null, content: null })
      continue
    }
    figures.push({
      blockId: block.id,
      path: `images/${imageDownloadFileName(`figure-${index}`, content.type)}`,
      content,
    })
  }
  return figures
}
