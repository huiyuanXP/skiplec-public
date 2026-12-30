import type { Editor } from '@tiptap/core'
import { NOTE_OVERLAY_SELECTOR } from '../../lib/noteOverlay'
import type { VibeAnchorSource } from '../../services/api/vibeStudyApi'

export interface RenderedTextNode {
  node: Text
  start: number
}

export interface RenderedText {
  text: string
  nodes: RenderedTextNode[]
}

/**
 * Visible text of a rendered note, blocks separated by a newline, with the text node behind each
 * offset. Note overlays are not part of it. Offsets into `text` map back to DOM ranges through
 * `rangeForOffsets`, so highlighting never edits the rendered (or editable) document.
 */
export function collectRenderedText(root: HTMLElement, editableOnly = false): RenderedText | null {
  const doc = root.ownerDocument
  const view = doc.defaultView
  if (!view) return null
  const styles = new WeakMap<Element, CSSStyleDeclaration>()
  const styleOf = (element: Element) => {
    let style = styles.get(element)
    if (!style) {
      style = view.getComputedStyle(element)
      styles.set(element, style)
    }
    return style
  }
  let text = ''
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT
      const element = node as Element
      // Overlays leave no character behind, so offsets are the same with and without them.
      if (element.matches(NOTE_OVERLAY_SELECTOR)) return NodeFilter.FILTER_REJECT
      if (editableOnly && element.matches('[contenteditable="false"]')) {
        // Preserve the atom boundary so adjacent prose cannot match across a citation.
        text += '\uFFFC'
        return NodeFilter.FILTER_REJECT
      }
      if (
        element.matches(
          'script, style, noscript, textarea, [hidden], [aria-hidden="true"], [role="alert"], .katex-mathml',
        )
      ) {
        return NodeFilter.FILTER_REJECT
      }
      const style = styleOf(element)
      // TreeWalker prunes the whole subtree on browsers without checkVisibility.
      if (style.display === 'none' || (style.display !== 'contents' && element.checkVisibility?.() === false))
        return NodeFilter.FILTER_REJECT
      return element.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    },
  })
  const nodes: RenderedTextNode[] = []
  let previousBlock: Element | null = null
  while (walker.nextNode()) {
    const current = walker.currentNode
    const parent = current.parentElement
    // A descendant can override inherited visibility even when its parent is hidden.
    if (!parent || styleOf(parent).visibility === 'hidden') continue
    const closed = parent.closest('details:not([open])')
    if (closed && !closed.querySelector(':scope > summary')?.contains(current)) continue
    if (current.nodeType === Node.ELEMENT_NODE) {
      text += '\n'
      continue
    }
    const node = current as Text
    const block = parent.closest('p, h1, h2, h3, h4, h5, h6, li, td, th, pre, blockquote')
    if (nodes.length && block !== previousBlock) text += '\n'
    previousBlock = block
    nodes.push({ node, start: text.length })
    text += node.data
  }
  return { text, nodes }
}

/** The node whose text holds `offset`: the last node starting at or before it, by binary search. */
function nodeAt(nodes: RenderedTextNode[], offset: number): RenderedTextNode | null {
  let low = 0
  let high = nodes.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (nodes[middle].start <= offset) {
      found = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  const candidate = found >= 0 ? nodes[found] : null
  return candidate && offset < candidate.start + candidate.node.length ? candidate : null
}

/** DOM range covering `[start, end)` of the collected text, or null when an end falls outside it. */
export function rangeForOffsets(rendered: RenderedText, start: number, end: number): Range | null {
  const first = nodeAt(rendered.nodes, start)
  const last = nodeAt(rendered.nodes, end - 1)
  if (!first || !last) return null
  const range = first.node.ownerDocument.createRange()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  return range
}

export function escapeSearchText(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** DOM offsets of a range inside the collected rendered text. */
export function offsetsForRange(rendered: RenderedText, range: Range): { start: number; end: number } | null {
  if (range.startContainer.nodeType !== Node.TEXT_NODE || range.endContainer.nodeType !== Node.TEXT_NODE) return null
  const startNode = rendered.nodes.find((entry) => entry.node === range.startContainer)
  const endNode = rendered.nodes.find((entry) => entry.node === range.endContainer)
  if (!startNode || !endNode) return null
  const start = startNode.start + range.startOffset
  const end = endNode.start + range.endOffset
  return end > start ? { start, end } : null
}

export interface LocatePassageOptions {
  start?: number
  prefix?: string
  suffix?: string
}

interface PassageCandidate {
  index: number
  matched: string
  folded: boolean
}

function contextScore(text: string, index: number, matchedLength: number, prefix: string[], suffix: string[]): number {
  let score = 0
  if (prefix.length) {
    const before = Array.from(text.slice(Math.max(0, index - prefix.length * 2), index)).slice(-prefix.length)
    for (let offset = 1; offset <= Math.min(before.length, prefix.length); offset++) {
      if (before[before.length - offset] !== prefix[prefix.length - offset]) break
      score += 1
    }
  }
  if (suffix.length) {
    const after = Array.from(text.slice(index + matchedLength, index + matchedLength + suffix.length * 2)).slice(
      0,
      suffix.length,
    )
    for (let offset = 0; offset < Math.min(after.length, suffix.length); offset++) {
      if (after[offset] !== suffix[offset]) break
      score += 1
    }
  }
  return score
}

/** Excerpts can omit the line breaks that the rendered index inserts and may drift in case. */
export function locatePassage(
  rendered: RenderedText,
  text: string,
  startOrOptions?: number | LocatePassageOptions,
  prefixText = '',
  suffixText = '',
) {
  const options: LocatePassageOptions =
    typeof startOrOptions === 'number' ? { start: startOrOptions } : (startOrOptions ?? {})
  const start = options.start
  const prefix = Array.from(options.prefix ?? prefixText)
  const suffix = Array.from(options.suffix ?? suffixText)
  // A code-unit cut can end the quote in a lone high surrogate, which no rendered text holds;
  // the block space kept before it has to go too, or the pattern swallows the synthesized
  // block newline that no DOM range can cover.
  const quote = text
    .trim()
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd()
  if (!quote) return null
  const pattern = quote
    .split(/\s+/)
    .map((word) => Array.from(word, escapeSearchText).join('\\n*'))
    .join('\\s+')
  const source = `(?=(${pattern}))`
  const candidates: PassageCandidate[] = []
  const maxContextScore = prefix.length + suffix.length
  if (start !== undefined && Number.isInteger(start) && start >= 0 && start <= rendered.text.length) {
    // An explicitly anchored passage folds case at its own offset; an exact match there always
    // folds too, so the sticky attempt covers both and anything else ranks by distance.
    const sticky = new RegExp(source, 'iyu')
    sticky.lastIndex = start
    const stickyMatch = sticky.exec(rendered.text)
    // Only a match reported at the anchor itself counts: a sticky attempt landing inside an
    // astral pair can be degraded onto the preceding occurrence.
    if (stickyMatch?.index === start) {
      const candidate = { index: start, matched: stickyMatch[1], folded: true }
      candidates.push(candidate)
      // An exact match at the stored offset with full surrounding context cannot be beaten by a
      // duplicate elsewhere; skip the whole-note match scan for this highlight.
      if (contextScore(rendered.text, start, candidate.matched.length, prefix, suffix) === maxContextScore) {
        const range = rangeForOffsets(rendered, start, start + candidate.matched.length)
        if (range) return { start, text: candidate.matched, range, pattern, folded: true }
      }
    }
  }
  // Look ahead so a closer occurrence may overlap a previous one.
  for (const candidate of rendered.text.matchAll(new RegExp(source, 'gu'))) {
    const index = candidate.index ?? 0
    if (candidates.some((item) => item.index === index)) continue
    candidates.push({ index, matched: candidate[1], folded: false })
  }
  if (!candidates.length) return null
  let best: { candidate: PassageCandidate; score: number; distance: number } | null = null
  for (const candidate of candidates) {
    const score = contextScore(rendered.text, candidate.index, candidate.matched.length, prefix, suffix)
    const distance = start === undefined ? candidate.index : Math.abs(candidate.index - start)
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      best = { candidate, score, distance }
    }
  }
  if (!best) return null
  const matched = best.candidate.matched
  const range = rangeForOffsets(rendered, best.candidate.index, best.candidate.index + matched.length)
  return range ? { start: best.candidate.index, text: matched, range, pattern, folded: best.candidate.folded } : null
}

export const MAX_STUDY_PASSAGE_QUOTE = 2000
const PASSAGE_CONTEXT_LENGTH = 32

/** Up to 32 rendered-text code points on each side of `[start, end)`. */
export function passageContext(text: string, start: number, end: number): { prefix: string; suffix: string } {
  const before = Array.from(text.slice(Math.max(0, start - PASSAGE_CONTEXT_LENGTH * 2), start))
  const after = Array.from(text.slice(end, end + PASSAGE_CONTEXT_LENGTH * 2))
  return {
    prefix: before.slice(-PASSAGE_CONTEXT_LENGTH).join(''),
    suffix: after.slice(0, PASSAGE_CONTEXT_LENGTH).join(''),
  }
}

export interface StudyPassage {
  text: string
  /** Which surface the passage came from; defaults to the note when opened directly. */
  source?: VibeAnchorSource
  start?: number
  reference?: string
  prefix?: string
  suffix?: string
  /** The selection had more than 2000 code points and `text` is its leading prefix. */
  truncated?: boolean
}

function offsetAtDomPoint(rendered: RenderedText, node: Node, offset: number): number {
  if (node.nodeType === Node.TEXT_NODE) {
    const entry = rendered.nodes.find((item) => item.node === node)
    if (entry) return entry.start + Math.min(offset, node.nodeValue?.length ?? 0)
  }
  const boundary = node.ownerDocument?.createRange()
  if (!boundary) return rendered.text.length
  boundary.setStart(node, offset)
  boundary.collapse(true)
  for (const entry of rendered.nodes) {
    const length = entry.node.data.length
    if (boundary.comparePoint(entry.node, 0) >= 0) return entry.start
    if (boundary.comparePoint(entry.node, length) <= 0) continue
    let low = 0
    let high = length
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (boundary.comparePoint(entry.node, middle) <= 0) low = middle
      else high = middle - 1
    }
    return entry.start + low
  }
  return rendered.text.length
}

function passageFromRenderedOffsets(rendered: RenderedText, startOffset: number, endOffset: number): StudyPassage {
  const raw = rendered.text.slice(startOffset, endOffset)
  const leading = raw.length - raw.trimStart().length
  const start = startOffset + leading
  let text = raw.trim()
  let truncated = false
  const codePoints = Array.from(text)
  if (codePoints.length > MAX_STUDY_PASSAGE_QUOTE) {
    text = codePoints.slice(0, MAX_STUDY_PASSAGE_QUOTE).join('')
    truncated = true
  }
  if (!text) return { text, truncated }
  const { prefix, suffix } = passageContext(rendered.text, start, start + text.length)
  return {
    text,
    start,
    prefix,
    suffix,
    reference: rendered.text.slice(Math.max(0, start - 320), start + text.length + 320),
    truncated,
  }
}

/** Capture a live DOM selection as the exact slice of the rendered text it covers. */
export function studyPassageFromRange(root: HTMLElement, range: Range): StudyPassage {
  const rendered = collectRenderedText(root)
  if (!rendered) return { text: '', truncated: false }
  const start = offsetAtDomPoint(rendered, range.startContainer, range.startOffset)
  const end = offsetAtDomPoint(rendered, range.endContainer, range.endOffset)
  return passageFromRenderedOffsets(rendered, Math.min(start, end), Math.max(start, end))
}

/** DOM range covering the current ProseMirror selection, or null when the selection is empty. */
export function editorSelectionRange(editor: Editor): Range | null {
  const { from, to } = editor.state.selection
  if (from === to) return null
  const start = editor.view.domAtPos(from, 1)
  const end = editor.view.domAtPos(to, -1)
  const range = editor.view.dom.ownerDocument.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset)
  return range
}

/** Capture the current ProseMirror selection as a rendered-text passage. */
export function studyPassageFromEditorSelection(editor: Editor): StudyPassage {
  const range = editorSelectionRange(editor)
  return range ? studyPassageFromRange(editor.view.dom, range) : { text: '', truncated: false }
}
