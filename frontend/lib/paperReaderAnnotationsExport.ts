import type { PaperReaderSelectionAnnotation } from './paperReaderLensWorkspace'
import { downloadPaperReaderExportFile, type PaperReaderExportFile } from './paperReaderExport'

export interface PaperAnnotationsExportEntry {
  title: string
  annotations: PaperReaderSelectionAnnotation[]
  notes: Record<string, string>
  /** 1-based page of each block; known only for the paper open in the reader. */
  pageByBlockId?: Record<string, number>
  /** Annotations whose anchor no longer matches the text; known only for the paper open in the reader. */
  lostAnnotationIds?: ReadonlySet<string>
}

/** A null anchor is lost for every reader; `lostIds` adds the anchors that fail against the open paper. */
export function isAnnotationPositionLost(
  annotation: PaperReaderSelectionAnnotation,
  lostIds?: ReadonlySet<string>,
): boolean {
  return annotation.anchor === null || Boolean(lostIds?.has(annotation.id))
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function quote(value: string): string {
  return value
    .trim()
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join('\n')
}

function pageLabel(blockIds: string[], pageByBlockId: Record<string, number> | undefined): string {
  const page = blockIds.map((id) => pageByBlockId?.[id]).find((value) => typeof value === 'number')
  return page ? `p. ${page}` : ''
}

function renderPaper(entry: PaperAnnotationsExportEntry, headingLevel: number): string[] {
  const hashes = '#'.repeat(headingLevel)
  const lines = [`${hashes} ${oneLine(entry.title) || 'Untitled paper'}`, '']
  const annotations = [...entry.annotations].sort((a, b) => a.createdAt - b.createdAt)
  const blockNotes = Object.entries(entry.notes).filter(([, text]) => text.trim())

  if (annotations.length > 0) {
    lines.push(`${hashes}# Highlights and selection notes`, '')
    for (const annotation of annotations) {
      const position = isAnnotationPositionLost(annotation, entry.lostAnnotationIds)
        ? 'position lost'
        : pageLabel(annotation.blockIds, entry.pageByBlockId)
      const meta = [position, annotation.color ?? ''].filter(Boolean).join(' · ')
      if (meta) lines.push(`*${meta}*`, '')
      lines.push(quote(annotation.selectedText), '')
      if (annotation.noteText.trim()) lines.push(annotation.noteText.trim(), '')
    }
  }
  if (blockNotes.length > 0) {
    lines.push(`${hashes}# Block notes`, '')
    for (const [blockId, text] of blockNotes) {
      const page = pageLabel([blockId], entry.pageByBlockId)
      lines.push(`- ${page ? `${page} · ` : ''}\`${blockId}\`: ${oneLine(text)}`)
    }
    lines.push('')
  }
  return lines
}

/** Markdown of the highlights, selection notes and block notes of one or several papers. */
export function buildPaperAnnotationsMarkdown(entries: PaperAnnotationsExportEntry[]): string {
  const withContent = entries.filter(
    (entry) => entry.annotations.length > 0 || Object.values(entry.notes).some((text) => text.trim()),
  )
  if (withContent.length === 1) return `${renderPaper(withContent[0], 1).join('\n').trim()}\n`
  const lines = ['# Paper annotations', '']
  for (const entry of withContent) lines.push(...renderPaper(entry, 2))
  return `${lines.join('\n').trim()}\n`
}

function fileStem(value: string): string {
  const stem = oneLine(value)
    .replace(/[<>:"/\\|?*]/g, '')
    .replace(/[\s\S]/g, (char) => (char.charCodeAt(0) < 32 ? '' : char))
    .replace(/\s+/g, '_')
    .slice(0, 80)
  return stem || 'paper-annotations'
}

export function downloadPaperAnnotationsMarkdown(entries: PaperAnnotationsExportEntry[], name?: string): void {
  const file: PaperReaderExportFile = {
    fileName: `${fileStem(name ? `${name} annotations` : 'paper-annotations')}.md`,
    mimeType: 'text/markdown;charset=utf-8',
    content: new Blob([buildPaperAnnotationsMarkdown(entries)], { type: 'text/markdown;charset=utf-8' }),
  }
  downloadPaperReaderExportFile(file)
}
