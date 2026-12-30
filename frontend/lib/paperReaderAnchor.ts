import type { MineruLayoutBlock } from '../services/api/types'

/** Which text of a block an offset counts in: the parsed text or its translation. */
export type PaperReaderAnchorPart = 'source' | 'translation'

export interface PaperReaderAnchorPoint {
  /** Layout block id; for a translation, the id of the translated entry (a paragraph block or a table cell). */
  blockId: string
  part: PaperReaderAnchorPart
  /** UTF-16 index into the block's text; inclusive for a start point, exclusive for an end point. */
  offset: number
  /** The selected-side text next to the offset, which reveals a replaced parse result or translation. */
  text: string
}

export interface PaperReaderSelectionAnchor {
  start: PaperReaderAnchorPoint
  end: PaperReaderAnchorPoint
}

const ANCHOR_TEXT_LENGTH = 24
/** Stands for the picture of a figure block, so a selection can include it before the caption. */
const FIGURE_CHARACTER = '\uFFFC'

export function isPaperReaderFigureBlock(block: MineruLayoutBlock): boolean {
  const type = block.type.toLowerCase()
  return type === 'image' || type === 'chart' || type === 'figure' || type === 'fig'
}

/** The text that source offsets count in. The backend builds the same string, so both sides share test cases. */
export function paperBlockSourceText(block: MineruLayoutBlock): string {
  if (block.type === 'table' && block.html) {
    const text = new DOMParser().parseFromString(block.html, 'text/html').body.textContent ?? ''
    // Whitespace between cells depends on how the table is laid out, so cell offsets count visible characters only.
    return block.text + text.replace(/\s+/g, '')
  }
  return isPaperReaderFigureBlock(block) ? FIGURE_CHARACTER + block.text : block.text
}

function anchorTextAt(source: string, offset: number, side: 'start' | 'end'): string {
  // Counting code points keeps surrogate pairs (math letters, emoji) whole.
  return side === 'start'
    ? Array.from(source.slice(offset)).slice(0, ANCHOR_TEXT_LENGTH).join('')
    : Array.from(source.slice(0, offset)).slice(-ANCHOR_TEXT_LENGTH).join('')
}

export function createAnchorPoint(
  blockId: string,
  part: PaperReaderAnchorPart,
  source: string,
  offset: number,
  side: 'start' | 'end',
): PaperReaderAnchorPoint {
  return { blockId, part, offset, text: anchorTextAt(source, offset, side) }
}

/** Whether `source` still holds the point's text at its offset. */
export function anchorPointMatches(point: PaperReaderAnchorPoint, source: string, side: 'start' | 'end'): boolean {
  return point.offset <= source.length && anchorTextAt(source, point.offset, side) === point.text
}

/** A stable comparison key made of the block ids, parts and offsets. */
export function paperAnchorKey(anchor: PaperReaderSelectionAnchor): string {
  return JSON.stringify([anchor.start, anchor.end].map(({ blockId, part, offset }) => [blockId, part, offset]))
}

/**
 * Whether the annotation lost its place in the paper: it has no anchor, a source block is gone, or the text at an
 * offset changed. A translation that is currently absent keeps the anchor valid, because it may load later.
 */
export function isPaperAnchorLost(
  anchor: PaperReaderSelectionAnchor | null,
  blocksById: ReadonlyMap<string, MineruLayoutBlock>,
  translations: Record<string, string>,
): boolean {
  if (!anchor) return true
  return (['start', 'end'] as const).some((side) => {
    const point = anchor[side]
    if (point.part === 'translation') {
      const translation = translations[point.blockId]?.trim()
      return Boolean(translation) && !anchorPointMatches(point, translation, side)
    }
    const block = blocksById.get(point.blockId)
    return !block || !anchorPointMatches(point, paperBlockSourceText(block), side)
  })
}

export function isPaperAnchor(value: unknown): value is PaperReaderSelectionAnchor {
  const anchor = value as Partial<PaperReaderSelectionAnchor> | null | undefined
  return isAnchorPoint(anchor?.start) && isAnchorPoint(anchor?.end)
}

function isAnchorPoint(value: unknown): value is PaperReaderAnchorPoint {
  const point = value as Partial<PaperReaderAnchorPoint> | null | undefined
  return (
    typeof point?.blockId === 'string' &&
    point.blockId !== '' &&
    (point.part === 'source' || point.part === 'translation') &&
    Number.isInteger(point.offset) &&
    Number(point.offset) >= 0 &&
    typeof point.text === 'string'
  )
}
