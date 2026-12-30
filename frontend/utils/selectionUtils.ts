/**
 * Shared utilities for text selection and image description processing.
 * Used by both HtmlNotes.tsx (inline selection) and useNoteQuotation hook (TiptapEditor).
 */
import { cleanImageLoadFailures } from '../lib/imagePreviewTrigger'
import { removeRuntimeLanguage } from '../lib/interfaceLanguage'
import { cloneNoteContents, isInNoteOverlay } from '../lib/noteOverlay'
import { htmlToMarkdown } from './markdownConverter'

export function noteSelectionRange(root: HTMLElement): Range | null {
  const selection = root.ownerDocument.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  const ancestor = range.commonAncestorContainer
  return root.contains(ancestor) && !isInNoteOverlay(ancestor) ? range : null
}

function containingElement(node: Node): Element | null {
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
}

function selectionFragment(range: Range): Node {
  let ancestor = containingElement(range.commonAncestorContainer)
  const pre = ancestor?.closest('pre')
  if (pre) {
    const block = pre.cloneNode(false)
    const code = pre.querySelector('code')?.cloneNode(false) ?? document.createElement('code')
    code.textContent = range.toString()
    block.appendChild(code)
    return block
  }

  // cloneContents starts below the common ancestor. Lists and tables need their enclosing tags.
  const fragment = cloneNoteContents(range)
  while (ancestor?.matches('ul, ol, table, thead, tbody, tr')) {
    const wrapper = ancestor.cloneNode(false)
    wrapper.appendChild(fragment)
    fragment.appendChild(wrapper)
    ancestor = ancestor.parentElement
  }

  // GFM uses the header width to decide how many cells to keep in later rows.
  const startRow = containingElement(range.startContainer)?.closest('tr')
  const table = startRow && fragment.querySelector('table')
  if (startRow && table && table.rows.length > 1) {
    const first = table.rows[0]
    const tag = first.cells[0]?.localName ?? startRow.cells[0]?.localName ?? 'td'
    while (first.cells.length < startRow.cells.length) first.prepend(document.createElement(tag))
  }
  return fragment
}

export function noteSelectionHtml(...ranges: Range[]): string {
  const container = document.createElement('div')
  for (const range of ranges) container.appendChild(selectionFragment(range))
  // Markdown tables use the first selected row as the header when the selection starts in the body.
  for (const table of container.querySelectorAll('table')) {
    const first = table.rows[0]
    if (first && !table.tHead) table.createTHead().appendChild(first)
  }
  cleanImageLoadFailures(container)
  removeRuntimeLanguage(container)
  return container.innerHTML
}

/** Combined image descriptions from slides and frames */
export interface ImageDescriptions {
  baseUrl?: string
  slides: Record<string, { brief_summary?: string }> | null
  frames: Record<string, { brief_summary?: string }> | null
}

/** Quoted context containing both HTML and enriched text */
export interface QuotedContext {
  html: string
  text: string
}

function getSlideDescriptionByPage(page: number, descriptions: ImageDescriptions): string | null {
  if (!Number.isFinite(page) || page <= 0 || !descriptions.slides) return null
  const key = `page_${String(page).padStart(3, '0')}`
  return descriptions.slides[key]?.brief_summary || null
}

function extractSelectionDescriptions(html: string, descriptions: ImageDescriptions): string[] {
  const tempDiv = document.createElement('div')
  tempDiv.innerHTML = html

  const descs: string[] = []
  const seen = new Set<string>()

  const images = Array.from(tempDiv.querySelectorAll('img'))
  for (const img of images) {
    const src = img.getAttribute('src') || ''
    const desc = getImageDescription(src, descriptions)
    if (desc && !seen.has(desc)) {
      seen.add(desc)
      descs.push(`[Image: ${desc}]`)
    }
  }

  const citationButtons = Array.from(tempDiv.querySelectorAll('button.citation-pill[data-citation-page]'))
  for (const button of citationButtons) {
    const pageValue = Number(button.getAttribute('data-citation-page') || '')
    const desc = getSlideDescriptionByPage(pageValue, descriptions)
    if (desc && !seen.has(desc)) {
      seen.add(desc)
      descs.push(`[Image: ${desc}]`)
    }
  }

  const citationSpans = Array.from(tempDiv.querySelectorAll('span[data-citation][data-page]'))
  for (const span of citationSpans) {
    const pageValue = Number(span.getAttribute('data-page') || '')
    const desc = getSlideDescriptionByPage(pageValue, descriptions)
    if (desc && !seen.has(desc)) {
      seen.add(desc)
      descs.push(`[Image: ${desc}]`)
    }
  }

  return descs
}

function normalizeSelectionHtmlForMarkdown(html: string): string {
  const tempDiv = document.createElement('div')
  tempDiv.innerHTML = html

  const citationButtons = Array.from(tempDiv.querySelectorAll('button.citation-pill[data-citation-page]'))
  for (const button of citationButtons) {
    const pageValue = Number(button.getAttribute('data-citation-page') || '')
    const label = (button.textContent || '').trim() || `p.${pageValue || 1}`
    button.replaceWith(document.createTextNode(label))
  }

  const citationSpans = Array.from(tempDiv.querySelectorAll('span[data-citation][data-page]'))
  for (const span of citationSpans) {
    const pageValue = Number(span.getAttribute('data-page') || '')
    const labelAttr = span.getAttribute('data-label') || ''
    const label = labelAttr.trim() || `p.${pageValue || 1}`
    span.replaceWith(document.createTextNode(label))
  }

  // As text, because the sanitizer drops attributes that hold a Mermaid arrow (`-->`).
  for (const diagram of Array.from(tempDiv.querySelectorAll('[data-mermaid-source]'))) {
    const code = document.createElement('code')
    code.className = 'language-mermaid'
    code.textContent = diagram.getAttribute('data-mermaid-source')
    const pre = document.createElement('pre')
    pre.appendChild(code)
    diagram.replaceWith(pre)
  }

  return tempDiv.innerHTML
}

function appendDescriptionLines(baseText: string, descriptions: string[]): string {
  if (descriptions.length === 0) return baseText
  if (!baseText) return `\n\n${descriptions.join('\n')}`
  return `${baseText}\n\n${descriptions.join('\n')}`
}

/**
 * Extract image description from all_pages.json based on image src.
 * @param src - Image source path like "slides_img/page_001.png" or "frames/frame_01_30.jpg"
 * @param descriptions - The loaded image descriptions
 * @returns The brief_summary for the image, or null if not found
 */
export function getImageDescription(src: string, descriptions: ImageDescriptions): string | null {
  const path = src.split(/[?#]/, 1)[0]
  const base = descriptions.baseUrl
  const offset = base ? path.indexOf(base) : -1
  const relative = base && offset >= 0 ? path.slice(offset + base.length) : path
  const parts = relative.split('/')
  if (parts.length < 2) return null

  const folder = parts[0]
  const filename = parts[parts.length - 1]
  const key = filename.replace(/\.(png|jpg|jpeg|gif|webp)$/i, '')

  if (folder === 'slides_img' && descriptions.slides) {
    return descriptions.slides[key]?.brief_summary || null
  } else if (folder === 'frames' && descriptions.frames) {
    return descriptions.frames[key]?.brief_summary || null
  }

  return null
}

/**
 * Process selected HTML content to replace images with their descriptions for text output
 * while keeping the original HTML for display.
 * @param html - The selected HTML content
 * @param plainText - The plain text from the selection
 * @param descriptions - The loaded image descriptions
 * @returns Object with html (for display) and text (with image descriptions for LLM)
 */
export function processSelectionWithImages(
  html: string,
  plainText: string,
  descriptions: ImageDescriptions,
): QuotedContext {
  const imageDescs = extractSelectionDescriptions(html, descriptions)

  let text = plainText
  text = appendDescriptionLines(plainText, imageDescs)

  return { html, text }
}

export function noteSelectionMarkdown(range: Range, descriptions: ImageDescriptions, html?: string): string {
  if (containingElement(range.commonAncestorContainer)?.closest('pre')) return range.toString()
  return selectionHtmlToMarkdownWithDescriptions(html ?? noteSelectionHtml(range), descriptions)
}

/**
 * Convert selected HTML to markdown text for clipboard copy,
 * while appending image/citation descriptions for LLM-friendly context.
 */
export function selectionHtmlToMarkdownWithDescriptions(html: string, descriptions: ImageDescriptions): string {
  const normalizedHtml = normalizeSelectionHtmlForMarkdown(html)
  const markdown = htmlToMarkdown(normalizedHtml)
  const imageDescs = extractSelectionDescriptions(html, descriptions)
  return appendDescriptionLines(markdown, imageDescs)
}
