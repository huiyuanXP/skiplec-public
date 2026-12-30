import diffSequence from 'diff-sequences'
import {
  createAnchorPoint,
  isPaperAnchorLost,
  isPaperReaderFigureBlock,
  paperBlockSourceText,
  type PaperReaderAnchorPart,
  type PaperReaderSelectionAnchor,
} from '../../lib/paperReaderAnchor'
import type { MineruLayoutBlock } from '../../services/api/types'

/** Links the rendered paper to block offsets. It is a snapshot: create a new one after the DOM changes. */
export interface PaperAnchorIndex {
  /** Moves both ends of the selection inward to aligned characters; null when it holds none. */
  anchorFromRange(range: Range): PaperReaderSelectionAnchor | null
  /** Where the anchor is now; null when its place is lost or its translation is not rendered. */
  rangeFromAnchor(anchor: PaperReaderSelectionAnchor): Range | null
}

interface SourceChar {
  char: string
  blockId: string
  offset: number
}

/** One rendered visible character. A formula or picture is atomic, so its characters all sit at the element. */
interface Glyph {
  char: string
  node: Text | Element
  offset: number
  /** Position in document order. */
  order: number
  segment: Segment
  /** Inside an element of the segment's block, whose source it is compared with first. */
  own: boolean
  at?: SourceChar
}

/** Consecutive rendered text of one block or one translation, or the cells of one rendered table. */
interface Segment {
  part: PaperReaderAnchorPart
  id: string | null
  /** The glyphs are table cells, which are compared with the cells of a table block and never with its caption. */
  cells: boolean
  glyphs: Glyph[]
  /** The earlier segment of the same block, when other blocks render in between. */
  prior?: Segment
  /** Blocks without an element of their own around this one: a rendered paragraph can hold several blocks. */
  before: string[]
  after: string[]
  /** For a table without a block id: the blocks around it that it can show, in reading order. */
  candidates: string[]
  /** Every block or translation these glyphs can belong to. */
  ids: Set<string | null>
  aligned: boolean
}

interface WalkContext {
  part: PaperReaderAnchorPart
  id: string | null
  /** The id as written in the DOM, before repeated blocks are told apart. */
  markedId: string | null
  /** The segment of the table around this node. */
  cells: Segment | null
  /** Inside a reader addition, where only translations hold text of the paper. */
  injected: boolean
}

const SKIPPED = '[data-mineru-note], [data-mineru-transient], button, input, select, textarea'
// The placeholder counts as the picture, so ranges across a figure hold while its crop loads.
const PICTURE = 'img, [data-image-replacement], [data-pdf-figure-placeholder]'
const PICTURE_CHARACTER = '\uFFFC'
/** Source characters that Markdown, inline tags and line-break hyphens add between two rendered neighbors. */
const MARKUP = /^(?:[$\\*_`~#()[\]{}-]|<\/?\w+>)*$/
const MAX_MARKUP = 32
/** Matched characters, less the unmatched ones between them, that rule out a coincidence. */
const MIN_SCORE = 8
/** Characters read from a run of blocks without elements, which bounds the diff of unrelated text. */
const NEIGHBOR_LIMIT = 8000

function visibleChars(text: string, blockId = ''): SourceChar[] {
  const chars: SourceChar[] = []
  let offset = 0
  for (const char of text) {
    if (!/\s/.test(char) && char !== PICTURE_CHARACTER) chars.push({ char, blockId, offset })
    offset += char.length
  }
  return chars
}

/**
 * Pairs rendered characters with source characters. A common subsequence of unrelated texts is made of short
 * scattered runs, so only chains of runs whose matches outweigh their gaps are kept. `whole` marks the block's own
 * text, where a shared beginning or end is evidence enough.
 */
function matchText(glyphs: Glyph[], source: SourceChar[], whole: boolean): Array<[Glyph, SourceChar]> {
  const runs: Array<{ length: number; a: number; b: number }> = []
  diffSequence(
    glyphs.length,
    source.length,
    (a, b) => glyphs[a].char === source[b].char,
    (length, a, b) => runs.push({ length, a, b }),
  )
  const isMarkup = (from: number, to: number) => {
    const between = source.slice(from, Math.min(to, from + MAX_MARKUP + 1)).map(({ char }) => char)
    return between.length <= MAX_MARKUP && MARKUP.test(between.join(''))
  }
  const minScore = Math.min(MIN_SCORE, whole ? glyphs.length : Math.max(glyphs.length, source.length))
  const pairs: Array<[Glyph, SourceChar]> = []
  for (let first = 0; first < runs.length; ) {
    let score = 0
    let best = 0
    let last = first
    for (let index = first; index < runs.length; index++) {
      const { length, a, b } = runs[index]
      const aEnd = index ? runs[index - 1].a + runs[index - 1].length : 0
      const bEnd = index ? runs[index - 1].b + runs[index - 1].length : 0
      const adjacent = a === aEnd && isMarkup(bEnd, b)
      if (index > first && !adjacent) score -= a - aEnd + b - bEnd
      if (index > first && score <= 0) break
      if (whole && index === 0 && adjacent) score += MIN_SCORE
      score += length
      if (whole && a + length === glyphs.length && isMarkup(b + length, source.length)) score += MIN_SCORE
      if (score > best) {
        best = score
        last = index
      }
    }
    if (best >= minScore) {
      for (const { length, a, b } of runs.slice(first, last + 1)) {
        for (let k = 0; k < length; k++) pairs.push([glyphs[a + k], source[b + k]])
      }
    }
    first = last + 1
  }
  return pairs
}

export function createPaperAnchorIndex(
  root: HTMLElement,
  blocks: MineruLayoutBlock[],
  translations: Record<string, string>,
): PaperAnchorIndex {
  const blocksById = new Map(blocks.map((block) => [block.id, block]))
  const blockIndex = new Map(blocks.map((block, index) => [block.id, index]))
  const glyphs: Glyph[] = []
  const segments: Segment[] = []
  const latest = new Map<string, Segment>()
  /** Blocks whose text, which is the caption of a table block, has an element. */
  const rendered = new Set<string>()
  /** Table blocks whose cells have an element. */
  const tabled = new Set<string>()
  /** Tables without a block id, with the block whose text they follow. */
  const unmarkedTables: Array<{ segment: Segment; follows: string | null }> = []
  const pictured = new Set<string>()
  const sources = new Map<string, string>()
  let current: Segment | undefined

  const sourceText = (part: PaperReaderAnchorPart, id: string): string => {
    const key = `${part}:${id}`
    let text = sources.get(key)
    if (text === undefined) {
      const block = blocksById.get(id)
      text = part === 'translation' ? (translations[id]?.trim() ?? '') : block ? paperBlockSourceText(block) : ''
      sources.set(key, text)
    }
    return text
  }
  const figures = new Set(blocks.filter(isPaperReaderFigureBlock).map(({ id }) => id))
  const htmlTables = new Set(blocks.filter(({ type, html }) => type === 'table' && html).map(({ id }) => id))
  const openSegment = (part: PaperReaderAnchorPart, id: string | null, cells = false): Segment => {
    const segment: Segment = {
      part,
      id,
      cells,
      glyphs: [],
      before: [],
      after: [],
      candidates: [],
      ids: new Set([id]),
      aligned: false,
    }
    segments.push(segment)
    if (part === 'source') {
      // Text after a table continues the text before it, so only text becomes the current segment.
      if (!cells) current = segment
      if (id) {
        const key = `${cells}:${id}`
        segment.prior = latest.get(key)
        latest.set(key, segment)
      }
    }
    return segment
  }
  const openTable = (id: string | null): Segment => {
    const segment = openSegment('source', id, true)
    if (id) tabled.add(id)
    else unmarkedTables.push({ segment, follows: current?.id ?? null })
    return segment
  }
  const add = (context: WalkContext, node: Text | Element, chars: SourceChar[]) => {
    if (!chars.length) return
    if (context.part === 'source' && context.injected) return
    const cells = context.part === 'source' ? context.cells : null
    let segment = cells ?? (context.part === 'source' ? current : segments[segments.length - 1])
    // Text outside every marked block, such as the rest of a paragraph after a display formula, continues the segment.
    if (!segment || (!cells && context.id && (segment.part !== context.part || segment.id !== context.id))) {
      segment = openSegment(context.part, context.id)
    }
    if (context.id && context.id !== cells?.id) rendered.add(context.id)
    for (const { char, offset } of chars) {
      const glyph: Glyph = { char, node, offset, order: glyphs.length, segment, own: Boolean(context.id) }
      if (char === PICTURE_CHARACTER && context.id && figures.has(context.id)) {
        glyph.at = { char, blockId: context.id, offset: 0 }
        pictured.add(context.id)
        segment.ids.add(context.id)
      }
      segment.glyphs.push(glyph)
      glyphs.push(glyph)
    }
  }
  const walk = (node: Node, parent: WalkContext) => {
    if (node instanceof Text) return add(parent, node, visibleChars(node.data))
    if (!(node instanceof Element) || node.matches(SKIPPED)) return
    const context = { ...parent }
    const translationId = node.getAttribute('data-mineru-translation-id')
    const markedId = node.getAttribute('data-mineru-block-id')
    if (translationId) Object.assign(context, { part: 'translation', id: translationId })
    else if (node.hasAttribute('data-mineru-injected')) context.injected = true
    // Inside a table only figures are blocks of their own.
    const isBlock = markedId && blocksById.has(markedId) && (!context.cells || figures.has(markedId))
    if (context.part === 'source' && isBlock && markedId !== parent.markedId) {
      Object.assign(context, { id: markedId, markedId })
    }
    if (node.tagName === 'TABLE' && context.part === 'source' && !context.injected && !context.cells) {
      if (!context.id || htmlTables.has(context.id)) context.cells = openTable(context.id)
    }
    if (node.matches(PICTURE)) return add(context, node, [{ char: PICTURE_CHARACTER, blockId: '', offset: 0 }])
    if (node.matches('.katex')) {
      const tex = node.querySelector('annotation[encoding="application/x-tex"]') ?? node
      return add(context, node, visibleChars(tex.textContent ?? ''))
    }
    node.childNodes.forEach((child) => walk(child, context))
  }
  walk(root, { part: 'source', id: null, markedId: null, cells: null, injected: false })

  const neighbors = (from: number, step: 1 | -1): string[] => {
    const ids: string[] = []
    let length = 0
    for (let index = from; blocks[index] && !rendered.has(blocks[index].id) && length < NEIGHBOR_LIMIT; index += step) {
      ids.push(blocks[index].id)
      length += blocks[index].text.length
    }
    return step === 1 ? ids : ids.reverse()
  }
  const textSegments = segments.filter(({ part, cells }) => part === 'source' && !cells)
  textSegments.forEach((segment, position) => {
    const index = segment.id ? blockIndex.get(segment.id)! : -1
    segment.before = neighbors(index - 1, -1)
    segment.after = neighbors(index + 1, 1)
    for (const id of [...segment.before, ...segment.after]) segment.ids.add(id)
    // A picture without an id belongs to the next figure in reading order that has no picture yet.
    const nextId = textSegments[position + 1]?.id
    const reach = nextId ? blockIndex.get(nextId)! + 1 : blocks.length
    for (const glyph of segment.glyphs) {
      if (glyph.char !== PICTURE_CHARACTER || glyph.at) continue
      const figure = blocks.slice(Math.max(index, 0), reach).find(({ id }) => figures.has(id) && !pictured.has(id))
      if (!figure) continue
      glyph.at = { char: PICTURE_CHARACTER, blockId: figure.id, offset: 0 }
      pictured.add(figure.id)
      segment.ids.add(figure.id)
    }
  })

  /** The blocks from `from` to the next one with rendered text, whose own table can still be the one in question. */
  const tableCandidates = (from: number, step: 1 | -1): string[] => {
    const ids: string[] = []
    let length = 0
    for (let index = from; blocks[index] && length < NEIGHBOR_LIMIT; index += step) {
      const { id, text } = blocks[index]
      if (htmlTables.has(id) ? !tabled.has(id) : !rendered.has(id)) ids.push(id)
      if (rendered.has(id)) break
      length += text.length
    }
    return step === 1 ? ids : ids.reverse()
  }
  for (const { segment, follows } of unmarkedTables) {
    const index = follows ? blockIndex.get(follows)! : -1
    const own = follows && htmlTables.has(follows) && !tabled.has(follows) ? [follows] : []
    segment.candidates = [...tableCandidates(index - 1, -1), ...own, ...tableCandidates(index + 1, 1)]
    for (const id of segment.candidates) segment.ids.add(id)
  }

  /** The source a segment is compared with: of a table block, either its cells or its caption. */
  const sourceChars = (part: PaperReaderAnchorPart, id: string, cells: boolean): SourceChar[] => {
    const chars = visibleChars(sourceText(part, id), id)
    if (part === 'translation' || !htmlTables.has(id)) return chars
    const captionEnd = blocksById.get(id)!.text.length
    return chars.filter(({ offset }) => offset >= captionEnd === cells)
  }
  const neighborChars = (ids: string[]) => ids.flatMap((id) => sourceChars('source', id, false))
  const assign = (pairs: Array<[Glyph, SourceChar]>) => pairs.forEach(([glyph, at]) => (glyph.at = at))
  const alignSegment = (segment: Segment) => {
    if (segment.aligned) return
    segment.aligned = true
    const { id, part, prior, cells } = segment
    const text = segment.glyphs.filter(({ char }) => char !== PICTURE_CHARACTER)
    let pairs: Array<[Glyph, SourceChar]> = []
    if (cells && !id) {
      // A rendered table shows one block, so all its cells go to the block that matches most of them.
      for (const candidate of segment.candidates) {
        const matched = matchText(text, sourceChars('source', candidate, true), false)
        if (matched.length > pairs.length) pairs = matched
      }
      return assign(pairs)
    }
    const own = text.filter((glyph) => glyph.own)
    const source = id ? sourceChars(part, id, cells) : []
    if (prior) {
      alignSegment(prior)
      const end = Math.max(-1, ...prior.glyphs.map(({ at }) => (at?.blockId === id ? at.offset : -1)))
      const rest = source.filter(({ offset }) => offset > end)
      pairs = matchText(own, rest, true)
    }
    if (pairs.length < own.length / 2) pairs = matchText(own, source, true)
    assign(pairs)
    if (part === 'translation') return
    // Fill each unaligned stretch from the source between its aligned neighbors. The outer ones also reach the
    // blocks that have no element of their own.
    const aligned = [-1, ...text.flatMap(({ at }, index) => (at ? [index] : [])), text.length]
    aligned.slice(1).forEach((to, position) => {
      const from = aligned[position]
      if (to - from < 2) return
      const low = text[from]?.at?.offset ?? -1
      const high = text[to]?.at?.offset ?? Infinity
      const candidates = [
        ...(from < 0 ? neighborChars(segment.before).slice(-NEIGHBOR_LIMIT) : []),
        ...source.filter(({ offset }) => offset > low && offset < high),
        ...(to === text.length ? neighborChars(segment.after).slice(0, NEIGHBOR_LIMIT) : []),
      ]
      assign(matchText(text.slice(from + 1, to), candidates, false))
    })
  }

  const toRange = (first: Glyph, last: Glyph): Range => {
    const range = root.ownerDocument.createRange()
    if (first.node instanceof Element) range.setStartBefore(first.node)
    else range.setStart(first.node, first.offset)
    if (last.node instanceof Element) range.setEndAfter(last.node)
    else range.setEnd(last.node, last.offset + last.char.length)
    return range
  }
  /** The first glyph in document order that passes a test which stays true from there on. */
  const firstGlyph = (test: (glyphRange: Range) => boolean): number => {
    let low = 0
    let high = glyphs.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (test(toRange(glyphs[middle], glyphs[middle]))) high = middle
      else low = middle + 1
    }
    return low
  }
  const isAligned = (glyph: Glyph): boolean => {
    alignSegment(glyph.segment)
    return Boolean(glyph.at)
  }
  const point = (glyph: Glyph, offset: number, side: 'start' | 'end') => {
    const { part } = glyph.segment
    const { blockId } = glyph.at!
    return createAnchorPoint(blockId, part, sourceText(part, blockId), offset, side)
  }

  const isCaptioned = (id: string) => figures.has(id) || htmlTables.has(id)
  /** The aligned glyphs of one block or translation, in document order. */
  const glyphsOf = (part: PaperReaderAnchorPart, id: string): Glyph[] =>
    segments
      .filter((segment) => segment.part === part && segment.ids.has(id))
      .flatMap((segment) => {
        alignSegment(segment)
        return segment.glyphs.filter(({ at }) => at?.blockId === id)
      })
      .sort((a, b) => a.order - b.order)

  return {
    anchorFromRange(range) {
      if (range.collapsed || !range.intersectsNode(root)) return null
      let low = firstGlyph((glyph) => glyph.compareBoundaryPoints(Range.START_TO_END, range) > 0)
      let high = firstGlyph((glyph) => glyph.compareBoundaryPoints(Range.END_TO_START, range) >= 0) - 1
      while (low <= high && !isAligned(glyphs[low])) low++
      while (low <= high && !isAligned(glyphs[high])) high--
      if (low > high) return null
      const first = glyphs[low]
      const last = glyphs[high]
      const start = point(first, first.at!.offset, 'start')
      const end = point(last, last.at!.offset + last.char.length, 'end')
      if (start.blockId !== end.blockId || start.part !== end.part || start.offset < end.offset) return { start, end }
      if (start.part !== 'source' || !isCaptioned(start.blockId)) return null
      // A caption above its picture or below its table is rendered in the opposite order of the source, so a
      // selection across both covers the block whole.
      const whole = glyphsOf('source', start.blockId)
      const top = whole[0]
      const bottom = whole[whole.length - 1]
      if (top.at!.offset < bottom.at!.offset) {
        return {
          start: point(top, top.at!.offset, 'start'),
          end: point(bottom, bottom.at!.offset + bottom.char.length, 'end'),
        }
      }
      const from = Math.min(...whole.map(({ at }) => at!.offset))
      const to = Math.max(...whole.map(({ at, char }) => at!.offset + char.length))
      return { start: point(top, from, 'start'), end: point(top, to, 'end') }
    },
    rangeFromAnchor(anchor) {
      if (isPaperAnchorLost(anchor, blocksById, translations)) return null
      const { start, end } = anchor
      let first: Glyph | undefined
      for (const glyph of glyphsOf(start.part, start.blockId)) {
        if (glyph.at!.offset >= start.offset && (!first || glyph.at!.offset < first.at!.offset)) first = glyph
      }
      if (!first) return null
      let last: Glyph | undefined
      const ends = glyphsOf(end.part, end.blockId)
      const farthest = Math.max(-1, ...ends.map(({ at }) => (at!.offset < end.offset ? at!.offset : -1)))
      for (const glyph of ends) {
        const { offset } = glyph.at!
        if (glyph.order >= first.order && offset < end.offset && (!last || offset > last.at!.offset)) last = glyph
      }
      // The end is rendered above the start: a caption and its picture or table in the opposite order of the source.
      const isWhole = start.part === 'source' && start.blockId === end.blockId && isCaptioned(start.blockId)
      if (isWhole && farthest >= start.offset && (!last || last.at!.offset < farthest)) {
        return toRange(ends[0], ends[ends.length - 1])
      }
      return last ? toRange(first, last) : null
    },
  }
}
