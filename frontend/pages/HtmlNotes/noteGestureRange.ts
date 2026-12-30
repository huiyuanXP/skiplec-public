/**
 * The text position under a point in the note, read off the layout and the browser's caret when the
 * browser's own answer would name text the pointer never reached.
 */
import { hasSpanningRows, tableRowAt } from './noteDragRanges'

export interface Point {
  x: number
  y: number
}

export interface TextPosition {
  node: Node
  offset: number
  /** The table row at the pointer's height, for a position in a cell; a cell can span several rows. */
  row?: HTMLTableRowElement
}

type CaretDocument = {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
  caretRangeFromPoint?: (x: number, y: number) => Range | null
}

// A point exactly on the edge of a box can hit what lies outside it.
const EDGE_INSET = 1

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high)

/** The browser's caret at a viewport position, wherever on the page it lands. */
function caretAt(doc: Document, x: number, y: number): TextPosition | null {
  const { caretPositionFromPoint, caretRangeFromPoint } = doc as unknown as CaretDocument
  if (caretPositionFromPoint) {
    const caret = caretPositionFromPoint.call(doc, x, y)
    return caret && { node: caret.offsetNode, offset: caret.offset }
  }
  const caret = caretRangeFromPoint?.call(doc, x, y)
  return caret ? { node: caret.startContainer, offset: caret.startOffset } : null
}

/** A box of text: one line of one text node. */
interface Glyphs {
  node: Text
  box: DOMRect
  clip: Clip | null
}

/** The visible horizontal span of a scrolling box, in viewport coordinates. */
interface Clip {
  left: number
  right: number
}

type Clips = Map<Element, Clip | null>

/** The part of the note body the reader can see, in viewport coordinates. */
interface View {
  left: number
  right: number
  top: number
  bottom: number
}

const holds = (box: DOMRect, y: number) => box.top <= y && y < box.bottom
const inViewHeight = (box: DOMRect, view: View) => box.bottom > view.top && box.top < view.bottom
const gapAcross = (box: DOMRect, x: number) => Math.max(box.left - x, x - box.right, 0)
const gapDown = (box: DOMRect, y: number) => Math.max(box.top - y, y - box.bottom, 0)
const middle = (box: DOMRect) => (box.top + box.bottom) / 2
const sameLine = (a: DOMRect, b: DOMRect) => holds(a, middle(b)) || holds(b, middle(a))

function ownClip(element: Element): Clip | null {
  if (getComputedStyle(element).overflowX === 'visible' || element.scrollWidth <= element.clientWidth) return null
  const box = element.getBoundingClientRect()
  const left = box.left + element.clientLeft
  return { left, right: left + element.clientWidth }
}

/** The part of `node`'s ancestors up to `block` that shows it, cached per element for this call. */
function clipOf(node: Text, block: Element, clips: Clips): Clip | null {
  let clip: Clip | null = null
  for (let element = node.parentElement; element; element = element.parentElement) {
    if (!clips.has(element)) clips.set(element, ownClip(element))
    const own = clips.get(element)!
    if (own) clip = clip ? { left: Math.max(clip.left, own.left), right: Math.min(clip.right, own.right) } : own
    if (element === block) break
  }
  return clip
}

/** How far the part of `box` inside `clip` lies across from `x`, or Infinity when nothing of it shows. */
function gapAcrossClip(box: DOMRect, clip: Clip | null, x: number): number {
  if (!clip) return gapAcross(box, x)
  const left = Math.max(box.left, clip.left)
  const right = Math.min(box.right, clip.right)
  if (left >= right) return Infinity
  return gapAcross(new DOMRect(left, box.top, right - left, box.height), clamp(x, clip.left, clip.right))
}

function blockOf(node: Node, body: HTMLElement): Element | null {
  for (let element = node instanceof Element ? node : node.parentElement; element; element = element.parentElement) {
    if (element.parentElement === body) return element
    if (element === body) return null
  }
  return null
}

function cellOf(node: Node): HTMLTableCellElement | null {
  return (node instanceof Element ? node : node.parentElement)?.closest('td, th') ?? null
}

function acceptsCaret(body: HTMLElement, caret: TextPosition, x: number, y: number, clips: Clips): boolean {
  if (caret.node.nodeType !== Node.TEXT_NODE || !body.contains(caret.node)) return false
  const node = caret.node as Text
  const block = blockOf(node, body)
  const clip = block && clipOf(node, block, clips)
  if (clip && (x < clip.left || x > clip.right)) return false
  const cell = cellOf(node)
  // The browser can put the caret on clipped text when the pointer is in the cell's visible padding.
  const range = body.ownerDocument.createRange()
  range.setStart(node, caret.offset)
  range.collapse(true)
  const onLine = Array.from(range.getClientRects()).some(
    (box) => holds(box, y) && (!cell || !clip || (box.right > clip.left && box.left < clip.right)),
  )
  if (!onLine) return false
  const table = cell?.closest('table') as HTMLTableElement | null
  if (!cell || !table || !hasSpanningRows(table)) return true
  const box = cell.getBoundingClientRect()
  return box.left <= x && x <= box.right
}

function withRow(position: TextPosition | null, y: number): TextPosition | null {
  if (!position) return null
  const row = tableRowAt(position.node, y)
  return row ? { ...position, row } : position
}

/** The boundary just after the nearest spanning table holding `node`, if any. */
function afterSpanningTable(node: Text): TextPosition | null {
  let table = node.parentElement?.closest('table') as HTMLTableElement | null
  while (table && !hasSpanningRows(table)) table = table.parentElement?.closest('table') as HTMLTableElement | null
  if (!table) return null
  const parent = table.parentNode!
  return { node: parent, offset: Array.from(parent.childNodes).indexOf(table) + 1 }
}

/** The text under `root` that the reader can see, each node with its line boxes. */
function* shownText(root: Node): Generator<[Text, DOMRect[]]> {
  const doc = root.ownerDocument!
  const range = doc.createRange()
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    // KaTeX lays out a second, unseen copy of each formula for screen readers.
    if (!node.data.trim() || node.parentElement?.closest('.katex-mathml')) continue
    range.selectNodeContents(node)
    const boxes = Array.from(range.getClientRects()).filter((box) => box.width && box.height)
    if (boxes.length) yield [node, boxes]
  }
}

/**
 * The glyphs a spot in a block belongs to. A table row is as many lines as it has cells, so there only
 * the cell at that height, nearest across, counts, its padding included. Elsewhere a line reaches half
 * its height above and below its glyphs: farther off is blank (an image, the padding of a code block).
 */
function glyphsAt(shown: Glyphs[], x: number, y: number, view: View): Glyphs | null {
  const cellAround = ({ node }: Glyphs) => cellOf(node)
  let cell: Element | null = null
  let nearest = Infinity
  for (const glyphs of shown) {
    const candidate = cellAround(glyphs)
    const box = candidate?.getBoundingClientRect()
    if (box && holds(box, y)) {
      const gap = gapAcrossClip(box, glyphs.clip, x)
      if (gap < nearest) [cell, nearest] = [candidate, gap]
    }
  }
  const candidates = shown.filter((glyphs) => cellAround(glyphs) === cell)
  // When only padding shows, the drag meets the boundary of the whole cell, across all its lines.
  if (cell) {
    if (candidates.every(({ box, clip }) => clip && box.right <= clip.left)) return candidates[candidates.length - 1]
    if (candidates.every(({ box, clip }) => clip && box.left >= clip.right)) return candidates[0]
  }
  const visible = candidates.filter(({ box }) => inViewHeight(box, view))
  // A spanning cell can still cover the pointer row after its text scrolls past the panel.
  const scope = cell && !visible.length ? candidates : visible
  // Height alone settles the line, so that both ends of a level drag land on the same one.
  let line: DOMRect | null = null
  for (const { box } of scope) {
    if (!cell && gapDown(box, y) > box.height / 2) continue
    const closer = line ? gapDown(line, y) - gapDown(box, y) : 1
    if (closer > 0 || (closer === 0 && box.height > line!.height)) line = box
  }
  let found: Glyphs | null = null
  let gap = Infinity
  for (const glyphs of scope) {
    if (!line || !sameLine(glyphs.box, line)) continue
    const own = gapAcrossClip(glyphs.box, glyphs.clip, x)
    // A clipped line in a partly visible cell ends at its last node on the left or its first on the right.
    if (!found || own < gap || (cell && gap === Infinity && glyphs.clip && glyphs.box.right <= glyphs.clip.left)) {
      ;[found, gap] = [glyphs, own]
    }
  }
  return found
}

/**
 * The text position for a spot with no text under it (blank beside, above or below a line). The browser
 * answers there with a boundary between elements, or with a place on another line, either of which as a
 * range end takes text the pointer never crossed. So it is read off the layout: the line the spot belongs
 * to, at its end nearest the pointer; off every line, the end of the text above.
 */
function textOnLine(body: HTMLElement, x: number, y: number, view: View, clips: Clips): TextPosition | null {
  // From the block at this height upwards, so a long note is not measured whole on every pointer move.
  for (let block = body.lastElementChild; block; block = block.previousElementSibling) {
    const { top, bottom } = block.getBoundingClientRect()
    if (top > y) continue
    const shown: Glyphs[] = []
    let above: Text | null = null
    for (const [node, boxes] of shownText(block)) {
      if (boxes[boxes.length - 1].bottom <= y) above = node
      const clip = clipOf(node, block, clips)
      for (const box of boxes) shown.push({ node, box, clip })
    }
    const glyphs = y < bottom ? glyphsAt(shown, x, y, view) : null
    if (glyphs) {
      const { node, box, clip } = glyphs
      const left = clip ? Math.max(box.left, clip.left) : box.left
      const right = clip ? Math.min(box.right, clip.right) : box.right
      if (left >= right) return { node, offset: box.right <= clip!.left ? node.length : 0 }
      const boundary = () => ({ node, offset: x < (box.left + box.right) / 2 ? 0 : node.length })
      if (!inViewHeight(box, view)) return boundary()
      const caret = caretAt(
        body.ownerDocument,
        clamp(x, left + EDGE_INSET, right - EDGE_INSET),
        clamp(y, Math.max(box.top + EDGE_INSET, view.top), Math.min(box.bottom - EDGE_INSET, view.bottom)),
      )
      if (!caret || !body.contains(caret.node)) return null
      if (caret.node.nodeType === Node.TEXT_NODE) return caret
      // A formula's glyphs name a boundary even on themselves: take that end of the glyph's own text.
      return boundary()
    }
    if (above) return afterSpanningTable(above) ?? { node: above, offset: above.length }
  }
  for (const [node] of shownText(body)) return { node, offset: 0 }
  return null
}

/**
 * The text position at `point`, first pulled into the part of the note body the reader can see,
 * including what runs past its box sideways (a long formula). Null when nothing of it is visible, or
 * something else covers that spot.
 */
export function textPositionAt(surface: HTMLElement, body: HTMLElement, point: Point): TextPosition | null {
  const content = body.getBoundingClientRect()
  const frame = surface.getBoundingClientRect()
  const frameLeft = frame.left + surface.clientLeft
  const frameTop = frame.top + surface.clientTop
  const reach = content.left + Math.max(content.width, body.scrollWidth)
  const view: View = {
    left: Math.max(content.left, frameLeft) + EDGE_INSET,
    right: Math.min(reach, frameLeft + surface.clientWidth) - EDGE_INSET,
    top: Math.max(content.top, frameTop) + EDGE_INSET,
    bottom: Math.min(content.bottom, frameTop + surface.clientHeight) - EDGE_INSET,
  }
  if (view.left > view.right || view.top > view.bottom) return null

  const x = clamp(point.x, view.left, view.right)
  const y = clamp(point.y, view.top, view.bottom)
  const clips: Clips = new Map()
  const caret = caretAt(body.ownerDocument, x, y)
  if (!caret) return null
  // Past the body's box the blank around the note names an element holding it; anything else covers it.
  if (!body.contains(caret.node) && !caret.node.contains(body)) return null
  const position = acceptsCaret(body, caret, x, y, clips) ? caret : textOnLine(body, x, y, view, clips)
  return withRow(position, y)
}

/** Whether both points lie above the note's first block, or both below its last one. */
export function besideNoteText(body: HTMLElement, from: Point, to: Point): boolean {
  const blocks = Array.from(body.children, (block) => block.getBoundingClientRect()).filter((rect) => rect.height > 0)
  if (!blocks.length) return true
  const top = blocks[0].top
  const bottom = blocks[blocks.length - 1].bottom
  return (from.y < top && to.y < top) || (from.y > bottom && to.y > bottom)
}
