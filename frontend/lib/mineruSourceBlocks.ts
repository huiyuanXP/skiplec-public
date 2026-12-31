import type { Element, ElementContent, Root, RootContent } from 'hast'
import type { MineruLayoutBlock } from '../services/api/types'
import { prepareMineruMathContent, prepareMineruTranslationContent } from './mineruMath'

export interface MineruSourceLineRange {
  blockId: string
  /** First output line of the block's content, one-based. */
  startLine: number
  /** Last output line of the block's content, one-based. */
  endLine: number
}

export interface MineruSourceBlocksResult {
  markdown: string
  lineRanges: MineruSourceLineRange[]
}

interface PageBlocks {
  blocks: MineruLayoutBlock[]
  indicesByText: Map<string, number[]>
}

const PAGE_MARKER = /^\s*<!--\s*page\s+(\d+)\s*-->\s*$/i
const BLOCK_SEPARATOR = '<!-- mineru-block-end -->'
const SIMPLE_BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3'])

/**
 * Lowercase typesetting tags that MinerU emits and PaperReader renders as HTML. Every other tag
 * in paper text is author text such as `List<T>`.
 */
export const PAPER_TYPESET_HTML_TAGS: ReadonlySet<string> = new Set([
  'sup',
  'sub',
  'br',
  'b',
  'i',
  'em',
  'strong',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
])

const RAW_HTML_TAG = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/
const RAW_HTML_COMMENT = /^\s*<!--[\s\S]*-->\s*$/
const PRESERVED_BLOCK_HTML =
  /^\s*(?:<(?:table|thead|tbody|tfoot|tr|td|th|caption|colgroup|col)(?=[\s>/])|<(?:div|figure)\b[^>]*\bclass="[^"]*\bmineru-artifact\b)/i
const BLOCK_RAW_PARENT_TAGS = new Set([
  'blockquote',
  'li',
  'div',
  'section',
  'article',
  'aside',
  'details',
  'figure',
  'figcaption',
])

export interface PaperHtmlSegment {
  /** Markup that stays HTML for rehypeRaw or marked. */
  raw: boolean
  value: string
}

/** Splits raw HTML into kept typesetting markup and the literal text shown for every other tag. */
export function splitPaperHtmlTags(value: string): PaperHtmlSegment[] {
  const segments: PaperHtmlSegment[] = []
  const pushText = (text: string) => {
    if (!text) return
    const last = segments[segments.length - 1]
    if (last && !last.raw) last.value += text
    else segments.push({ raw: false, value: text })
  }
  let cursor = 0
  let index = 0
  while (index < value.length) {
    if (value.startsWith('<!--', index)) {
      const end = value.indexOf('-->', index + 4)
      const stop = end < 0 ? value.length : end + 3
      pushText(value.slice(cursor, index))
      segments.push({ raw: true, value: value.slice(index, stop) })
      index = stop
      cursor = stop
      continue
    }
    if (value[index] === '<') {
      const match = RAW_HTML_TAG.exec(value.slice(index))
      if (match) {
        const [, , tagName] = match
        pushText(value.slice(cursor, index))
        if (PAPER_TYPESET_HTML_TAGS.has(tagName)) segments.push({ raw: true, value: match[0] })
        else pushText(match[0])
        index += match[0].length
        cursor = index
        continue
      }
    }
    index += 1
  }
  pushText(value.slice(cursor))
  return segments
}

function isBlockRaw(parentTag: string | null, siblings: readonly RootContent[], node: RootContent): boolean {
  if (parentTag === null) return true
  if (!BLOCK_RAW_PARENT_TAGS.has(parentTag)) return false
  // A tight list item holds inline raw HTML between words; a block raw node stands alone.
  return siblings.every((sibling) => sibling === node || (sibling.type === 'text' && !sibling.value.trim()))
}

/** Block-level HTML the reader and the export render as markup: tables, renderer artifacts and comments. */
export function preservesBlockHtml(value: string): boolean {
  return RAW_HTML_COMMENT.test(value) || PRESERVED_BLOCK_HTML.test(value)
}

function segmentNode(segment: PaperHtmlSegment): RootContent {
  return segment.raw
    ? ({ type: 'raw', value: segment.value } as unknown as RootContent)
    : { type: 'text', value: segment.value }
}

function appendNode(output: RootContent[], node: RootContent): void {
  const last = output[output.length - 1]
  if (node.type === 'text' && last?.type === 'text') {
    last.value += node.value
    return
  }
  output.push(node)
}

function convertChildNodes(children: RootContent[], parentTag: string | null): RootContent[] {
  const output: RootContent[] = []
  for (const node of children) {
    if (node.type === 'raw') {
      const raw = node as unknown as { value: string; position?: Element['position'] }
      if (isBlockRaw(parentTag, children, node)) {
        if (preservesBlockHtml(raw.value)) {
          appendNode(output, node)
          continue
        }
        const paragraph: Element = {
          type: 'element',
          tagName: 'p',
          properties: {},
          children: splitPaperHtmlTags(raw.value).map(segmentNode) as ElementContent[],
          ...(raw.position ? { position: raw.position } : {}),
        }
        appendNode(output, paragraph)
        continue
      }
      for (const segment of splitPaperHtmlTags(raw.value)) appendNode(output, segmentNode(segment))
      continue
    }
    if (node.type === 'element') {
      node.children = convertChildNodes(node.children as unknown as RootContent[], node.tagName) as ElementContent[]
    }
    appendNode(output, node)
  }
  return output
}

/**
 * Treats every raw HTML tag except the lowercase typesetting tags as literal text before rehypeRaw
 * parses the tree. Block-level raw HTML that is table markup, a renderer artifact or a comment
 * keeps its markup.
 */
export function rehypeMineruLiteralTags() {
  return (tree: Root) => {
    tree.children = convertChildNodes(tree.children, null)
  }
}

function buildPageBlocks(blocks: readonly MineruLayoutBlock[]): Map<number, PageBlocks> {
  const pages = new Map<number, PageBlocks>()
  for (const block of blocks) {
    if (block.type === 'image' || block.type === 'table') continue
    if (!block.text.trim()) continue
    let page = pages.get(block.pageIndex)
    if (!page) {
      page = { blocks: [], indicesByText: new Map() }
      pages.set(block.pageIndex, page)
    }
    const index = page.blocks.length
    page.blocks.push(block)
    const indices = page.indicesByText.get(block.text)
    if (indices) indices.push(index)
    else page.indicesByText.set(block.text, [index])
  }
  return pages
}

function firstIndexFrom(indices: readonly number[], cursor: number): number | undefined {
  let low = 0
  let high = indices.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (indices[middle] < cursor) low = middle + 1
    else high = middle
  }
  return indices[low]
}

function trimBlankLines(lines: string[]): string[] {
  let start = 0
  let end = lines.length
  while (start < end && !lines[start].trim()) start += 1
  while (end > start && !lines[end - 1].trim()) end -= 1
  return lines.slice(start, end)
}

function preparedBlockLines(block: MineruLayoutBlock, line: string): string[] {
  const prepared =
    block.markdown !== undefined
      ? prepareMineruTranslationContent(block.markdown)
      : prepareMineruMathContent(line, [block])
  return trimBlankLines(prepared.split('\n'))
}

const FENCE_LINE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const TYPE_ONE_HTML = /^( {0,3})<(script|pre|style|textarea)(?=[\s>]|$)/i

function escapeLeading(target: string[], index: number, pattern: RegExp): void {
  target[index] = target[index].replace(
    pattern,
    (_, space: string, token: string) => `${space}${Array.from(token, (char) => `\\${char}`).join('')}`,
  )
}

/**
 * Turns a block opener that would otherwise run past the block's end, swallowing following blocks,
 * into literal text. Balanced formulas and fences stay as they are.
 */
function isolateBlockLines(lines: readonly string[]): string[] {
  const result = [...lines]
  let fence: { char: string; length: number } | null = null
  let fenceLine = -1
  lines.forEach((line, index) => {
    const match = line.match(FENCE_LINE)
    if (!match) return
    const [, , marks, rest] = match
    if (!fence) {
      if (marks[0] === '`' && rest.includes('`')) return
      fence = { char: marks[0], length: marks.length }
      fenceLine = index
      return
    }
    if (marks[0] === fence.char && marks.length >= fence.length && !rest.trim()) {
      fence = null
      fenceLine = -1
    }
  })
  if (fence && fenceLine >= 0) {
    escapeLeading(result, fenceLine, /^( {0,3})(`{3,}|~{3,})/)
  }

  let mathLine = -1
  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (mathLine < 0) {
      if (trimmed.startsWith('$$') && !trimmed.slice(2).includes('$$')) mathLine = index
      return
    }
    if (trimmed === '$$') mathLine = -1
  })
  if (mathLine >= 0) escapeLeading(result, mathLine, /^( {0,3})(\$\$)/)

  lines.forEach((line, index) => {
    const match = line.match(TYPE_ONE_HTML)
    if (!match) return
    const closing = new RegExp(`</${match[2]}\\s*>`, 'i')
    if (lines.slice(index).some((rest) => closing.test(rest))) return
    escapeLeading(result, index, /^( {0,3})(<)/)
  })
  return result
}

/**
 * Aligns the generated paper Markdown source lines to parse blocks by exact whole-line text and
 * reading order. Each aligned block is preprocessed on its own, unclosed fences, display math and
 * script/pre/style/textarea blocks are escaped so they stay inside the block, then an HTML comment
 * keeps adjacent lists and quotes separate.
 * Auto-generated titles, page markers and lines without a block are preprocessed without block
 * formulas and keep no block id.
 */
export function prepareMineruSourceBlocks(
  content: string,
  blocks: readonly MineruLayoutBlock[],
): MineruSourceBlocksResult {
  const pages = buildPageBlocks(blocks)
  const output: string[] = []
  const lineRanges: MineruSourceLineRange[] = []
  let page: PageBlocks | null = null
  let cursor = 0

  for (const line of content.split(/\r\n|\r|\n/)) {
    const marker = line.match(PAGE_MARKER)
    if (marker) {
      output.push(line)
      page = pages.get(Number(marker[1]) - 1) ?? null
      cursor = 0
      continue
    }

    let block: MineruLayoutBlock | undefined
    if (page) {
      const indices = page.indicesByText.get(line)
      const index = indices ? firstIndexFrom(indices, cursor) : undefined
      if (index !== undefined) {
        block = page.blocks[index]
        cursor = index + 1
      }
    }

    const preparedLines = block ? preparedBlockLines(block, line) : prepareMineruMathContent(line, []).split('\n')
    const lines = isolateBlockLines(preparedLines)
    const startLine = output.length + 1
    output.push(...lines)
    const endLine = output.length
    if (block && endLine >= startLine) {
      lineRanges.push({ blockId: block.id, startLine, endLine })
    }
    if (block) {
      output.push('', BLOCK_SEPARATOR, '')
    }
  }

  return { markdown: output.join('\n'), lineRanges }
}

/**
 * Moves line ranges to the lines the enriched Markdown holds after inserted lines. `lineSources`
 * gives the one-based source line of each output line, or 0 for an inserted line.
 */
export function shiftMineruSourceLineRanges(
  lineRanges: readonly MineruSourceLineRange[],
  lineSources: readonly number[],
): MineruSourceLineRange[] {
  const outputBySource = new Map<number, number>()
  lineSources.forEach((sourceLine, index) => {
    if (sourceLine > 0 && !outputBySource.has(sourceLine)) outputBySource.set(sourceLine, index + 1)
  })
  return lineRanges.flatMap(({ blockId, startLine, endLine }) => {
    const start = outputBySource.get(startLine)
    const end = outputBySource.get(endLine)
    return start !== undefined && end !== undefined ? [{ blockId, startLine: start, endLine: end }] : []
  })
}

function containsRaw(node: ElementContent | RootContent): boolean {
  if (node.type === 'raw') return true
  if (node.type !== 'element') return false
  return node.children.some(containsRaw)
}

function isSimpleBlock(node: RootContent): node is Element {
  return node.type === 'element' && SIMPLE_BLOCK_TAGS.has(node.tagName) && !containsRaw(node)
}

function setBlockId(node: Element, blockId: string): void {
  node.properties = { ...(node.properties ?? {}), dataMineruBlockId: blockId }
}

/**
 * Assigns each parsed block's root children their block id before rehypeRaw runs: a single simple
 * paragraph or heading gets the id directly, anything else is wrapped in
 * `<div data-mineru-block-run="blockId">` so the whole block shares one element.
 */
export function rehypeMineruSourceBlocks(lineRanges: readonly MineruSourceLineRange[]) {
  const ranges = [...lineRanges].sort((a, b) => a.startLine - b.startLine)

  return (tree: Root) => {
    if (!ranges.length) return
    const children = tree.children
    const output: RootContent[] = []
    let rangeIndex = 0
    let index = 0

    const rangeForLine = (line: number): MineruSourceLineRange | null => {
      while (rangeIndex < ranges.length && ranges[rangeIndex].endLine < line) rangeIndex += 1
      const range = ranges[rangeIndex]
      return range && range.startLine <= line ? range : null
    }

    while (index < children.length) {
      const node = children[index]
      const line = node.position?.start.line
      const range = line === undefined ? null : rangeForLine(line)
      if (!range) {
        output.push(node)
        index += 1
        continue
      }

      const group: RootContent[] = []
      while (index < children.length) {
        const current = children[index]
        const currentLine = current.position?.start.line
        if (currentLine === undefined) {
          if (current.type === 'text' && !current.value.trim()) {
            group.push(current)
            index += 1
            continue
          }
          break
        }
        if (currentLine < range.startLine || currentLine > range.endLine) break
        group.push(current)
        index += 1
      }

      const content = group.filter((child) => !(child.type === 'text' && !child.value.trim()))
      if (content.length === 1 && isSimpleBlock(content[0])) {
        setBlockId(content[0], range.blockId)
        output.push(...group)
        continue
      }
      if (content.length === 0) {
        output.push(...group)
        continue
      }
      const wrapper: Element = {
        type: 'element',
        tagName: 'div',
        properties: { dataMineruBlockRun: range.blockId },
        children: group as ElementContent[],
      }
      output.push(wrapper)
    }

    tree.children = output
  }
}
