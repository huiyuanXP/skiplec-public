import type { Editor } from '@tiptap/core'
import { DOMSerializer, type Node as ProseNode } from '@tiptap/pm/model'
import type { Mapping } from '@tiptap/pm/transform'
import { htmlToMarkdown, markdownToEditorHtml } from '../../../utils/markdownConverter'
import type { ReadingAnchor } from '../../../types/noteWriteback'
import { resolveCitationPdfEntry, type CitationPdfEntry } from '../extensions/CitationNode'

/** Where Chat content lands: at the user's selection when there is one, else by reading position. */
export interface InsertPlacement {
  /** The user chose a place in the note (non-empty selection or a cursor they placed). */
  selected: boolean
  anchor?: ReadingAnchor
}

const FRAME_SRC = /frames\/frame_(\d+)_(\d{2})\.jpg/

/** End of the top-level block that contains `pos`. */
function endOfTopLevelBlock(editor: Editor, pos: number): number {
  const $pos = editor.state.doc.resolve(pos)
  return $pos.depth === 0 ? pos : $pos.after(1)
}

function citationHashMatches(anchorHash: string, nodeHash: string, pdfEntries?: CitationPdfEntry[]): boolean {
  if (!anchorHash) return true
  const wanted = anchorHash.toLowerCase()
  const actual = String(nodeHash ?? '').toLowerCase()
  if (!actual) return false
  if (actual === wanted) return true
  if (!pdfEntries?.length) return false
  const anchorEntry = resolveCitationPdfEntry(anchorHash, pdfEntries)
  const nodeEntry = resolveCitationPdfEntry(String(nodeHash ?? ''), pdfEntries)
  return Boolean(anchorEntry && nodeEntry && anchorEntry.hash.toLowerCase() === nodeEntry.hash.toLowerCase())
}

function endOfBlockAtReadingAnchor(
  editor: Editor,
  anchor: ReadingAnchor,
  pdfEntries?: CitationPdfEntry[],
): number | null {
  let found: number | null = null
  editor.state.doc.descendants((node, pos) => {
    if (found !== null) return false
    if (anchor.page !== undefined && node.type.name === 'citation') {
      if (Number(node.attrs.page) === anchor.page && citationHashMatches(anchor.hash ?? '', String(node.attrs.hash ?? ''), pdfEntries))
        found = pos
    } else if (anchor.page === undefined && anchor.time !== undefined && node.type.name === 'image') {
      const frame = String(node.attrs.src ?? '').match(FRAME_SRC)
      if (frame && Number(frame[1]) * 60 + Number(frame[2]) === anchor.time) found = pos
    }
    return true
  })
  return found === null ? null : endOfTopLevelBlock(editor, found)
}

/** Document position of the gap where Chat content is inserted. */
export function findInsertPos(
  editor: Editor,
  placement: InsertPlacement,
  pdfEntries?: CitationPdfEntry[],
): number {
  const { selection, doc } = editor.state
  if (placement.selected) return endOfTopLevelBlock(editor, selection.to)
  if (placement.anchor) {
    const anchored = endOfBlockAtReadingAnchor(editor, placement.anchor, pdfEntries)
    if (anchored !== null) return anchored
  }
  return doc.content.size
}

/** Insert note-markdown as a labelled, collapsible Chat block; returns whether the editor accepted it. */
export function applyInsertBelow(
  editor: Editor,
  placement: InsertPlacement,
  markdown: string,
  label: string,
  imageBaseUrl = '',
  pdfEntries?: CitationPdfEntry[],
): boolean {
  const body = markdownToEditorHtml(markdown, imageBaseUrl)
  if (!body.trim()) return false
  const block = document.createElement('details')
  block.setAttribute('data-chat-insert', '')
  block.setAttribute('open', '')
  const summary = block.appendChild(document.createElement('summary'))
  summary.textContent = label
  const content = document.createElement('div')
  content.innerHTML = body
  block.append(...Array.from(content.childNodes))
  return editor
    .chain()
    .insertContentAt(findInsertPos(editor, placement, pdfEntries), block.outerHTML)
    .scrollIntoView()
    .run()
}

function nodeMarkdown(editor: Editor, node: ProseNode, imageBaseUrl: string): string {
  const holder = document.createElement('div')
  holder.appendChild(DOMSerializer.fromSchema(editor.schema).serializeNode(node))
  return htmlToMarkdown(holder.innerHTML, { imageBaseUrl })
}

/** The text paragraph around the selection with its document range. */
export interface ParagraphSelection {
  markdown: string
  from: number
  to: number
}

/** Range of the text paragraph holding the selection, or null when the selection is not in one. */
export function selectedParagraphAt(editor: Editor, imageBaseUrl = ''): ParagraphSelection | null {
  const { $from } = editor.state.selection
  if (!$from.parent.isTextblock || $from.parent.content.size === 0) return null
  const markdown = nodeMarkdown(editor, $from.parent, imageBaseUrl)
  if (!markdown) return null
  const from = $from.before($from.depth)
  return { markdown, from, to: from + $from.parent.nodeSize }
}

/** Markdown of the text paragraph holding the selection, or null when the selection is not in one. */
export function selectedParagraphMarkdown(editor: Editor, imageBaseUrl = ''): string | null {
  return selectedParagraphAt(editor, imageBaseUrl)?.markdown ?? null
}

/** Document range registered for a paragraph when the selection was made. */
export interface ParagraphTarget {
  from: number
  to: number
  deleted: boolean
}

/** Follow a registered paragraph through one transaction mapping. */
export function mapParagraphTarget(mapping: Mapping, target: ParagraphTarget): ParagraphTarget {
  if (target.deleted) return target
  const from = mapping.mapResult(target.from, 1)
  const to = mapping.mapResult(target.to, -1)
  return {
    from: from.pos,
    to: to.pos,
    deleted: from.deleted || to.deleted || from.deletedAcross || to.deletedAcross || from.pos >= to.pos,
  }
}

function textblockAt(editor: Editor, from: number, to: number): ProseNode | null {
  const { doc } = editor.state
  if (from < 0 || to > doc.content.size || from >= to) return null
  const node = doc.resolve(from).nodeAfter
  if (!node || !node.isTextblock || from + node.nodeSize !== to) return null
  return node
}

function trackedParagraphMatches(
  editor: Editor,
  target: ParagraphTarget,
  original: string,
  imageBaseUrl: string,
): boolean {
  if (target.deleted) return false
  const node = textblockAt(editor, target.from, target.to)
  return Boolean(node && nodeMarkdown(editor, node, imageBaseUrl).trim() === original.trim())
}

export type ParagraphReplacement = 'applied' | 'changed' | 'unlocated' | 'unavailable'

/**
 * Replace the paragraph at `target`, only while the tracked range still holds the text paragraph
 * with markdown `original`. Without a known target, only the paragraph holding the selection
 * qualifies when its markdown equals `original`; other paragraphs are never searched.
 */
export function applyParagraphReplacement(
  editor: Editor,
  original: string,
  replacement: string,
  target?: ParagraphTarget | null,
  imageBaseUrl = '',
): ParagraphReplacement {
  let range: { from: number; to: number }
  if (target) {
    if (!trackedParagraphMatches(editor, target, original, imageBaseUrl)) return 'changed'
    range = { from: target.from, to: target.to }
  } else {
    const selected = selectedParagraphAt(editor, imageBaseUrl)
    if (!selected || selected.markdown.trim() !== original.trim()) return 'unlocated'
    range = { from: selected.from, to: selected.to }
  }
  const html = markdownToEditorHtml(replacement, imageBaseUrl)
  if (!html.trim()) return 'unavailable'
  return editor.chain().insertContentAt(range, html).scrollIntoView().run() ? 'applied' : 'unavailable'
}
