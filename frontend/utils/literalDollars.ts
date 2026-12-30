import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { protectMath } from './noteMath'

// Serializer placeholder for a literal `$` in note text; `$` itself is reserved for formulas.
export const LITERAL_DOLLAR = '\uE004'

type LiteralDollarState = 'pending' | 'escaped' | 'resolved'

interface LiteralDollarEntry {
  index: number
  state: LiteralDollarState
}

interface TextRange {
  start: number
  end: number
}

interface MarkdownNode {
  type?: string
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
  children?: MarkdownNode[]
}

// Reading views parse notes with GFM and math; one processor keeps their delimiter rules
// identical to what the reader shows.
const markdownProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkMath)
const EDITOR_PLACEHOLDER = /\uE000(\d+)\uE001/g

function readingMathRanges(markdown: string): TextRange[] {
  const tree = markdownProcessor.parse(markdown) as unknown as MarkdownNode
  const ranges: TextRange[] = []
  const stack: MarkdownNode[] = [tree]
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node) continue
    if (node.type === 'inlineMath' || node.type === 'math') {
      const start = node.position?.start?.offset
      const end = node.position?.end?.offset
      if (start !== undefined && end !== undefined) ranges.push({ start, end })
    }
    if (node.children) stack.push(...node.children)
  }
  return ranges
}

function countDollars(text: string): number {
  let count = 0
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '$') count += 1
  }
  return count
}

// The editor only reports protected formulas as placeholders; expanding each placeholder
// back to its source marks the `$` characters inside formulas. protectMath keeps each
// source's dollars, so the ordinals stay aligned with the candidate.
function editorMathDollarOrdinals(candidate: string): Set<number> {
  const { text, math } = protectMath(candidate)
  const inside = new Set<number>()
  let dollarOrdinal = 0
  const scan = (chunk: string, inMath: boolean) => {
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] !== '$') continue
      if (inMath) inside.add(dollarOrdinal)
      dollarOrdinal += 1
    }
  }
  let cursor = 0
  for (const match of text.matchAll(EDITOR_PLACEHOLDER)) {
    const at = match.index ?? 0
    scan(text.slice(cursor, at), false)
    const source = math[Number(match[1])]?.source ?? ''
    scan(source, true)
    cursor = at + match[0].length
  }
  scan(text.slice(cursor), false)
  return inside
}

function hasOddTrailingBackslashes(markdown: string, index: number): boolean {
  let count = 0
  for (let cursor = index - 1; cursor >= 0 && markdown[cursor] === '\\'; cursor -= 1) {
    count += 1
  }
  return count % 2 === 1
}

function renderLiteralDollars(markdown: string, entries: LiteralDollarEntry[]): string {
  let result = ''
  let cursor = 0
  for (const entry of entries) {
    result += markdown.slice(cursor, entry.index)
    result += entry.state === 'escaped' ? '\\$' : '$'
    cursor = entry.index + 1
  }
  return result + markdown.slice(cursor)
}

interface CandidateBuild {
  candidate: string
  pending: { entry: LiteralDollarEntry; offset: number; ordinal: number }[]
}

function buildCandidate(markdown: string, entries: LiteralDollarEntry[]): CandidateBuild {
  let candidate = ''
  let cursor = 0
  let dollarOrdinal = 0
  const pending: CandidateBuild['pending'] = []
  for (const entry of entries) {
    const chunk = markdown.slice(cursor, entry.index)
    candidate += chunk
    dollarOrdinal += countDollars(chunk)
    const offset = candidate.length
    if (entry.state === 'pending') pending.push({ entry, offset, ordinal: dollarOrdinal })
    candidate += entry.state === 'escaped' ? '\\$' : '$'
    dollarOrdinal += 1
    cursor = entry.index + 1
  }
  candidate += markdown.slice(cursor)
  return { candidate, pending }
}

export function writeLiteralDollars(markdown: string): string {
  if (!markdown.includes(LITERAL_DOLLAR)) return markdown

  const entries: LiteralDollarEntry[] = []
  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] === LITERAL_DOLLAR) entries.push({ index, state: 'pending' })
  }

  for (const entry of entries) {
    if (hasOddTrailingBackslashes(markdown, entry.index)) {
      entry.state = 'resolved'
      continue
    }
    const before = markdown[entry.index - 1]
    const after = markdown[entry.index + 1]
    if (before === '$' || before === LITERAL_DOLLAR || after === '$' || after === LITERAL_DOLLAR) {
      entry.state = 'escaped'
    }
  }

  while (entries.some((entry) => entry.state === 'pending')) {
    const { candidate, pending } = buildCandidate(markdown, entries)
    const ranges = readingMathRanges(candidate)
    const editorOrdinals = editorMathDollarOrdinals(candidate)
    let changed = false
    for (const { entry, offset, ordinal } of pending) {
      const inReading = ranges.some((range) => offset >= range.start && offset < range.end)
      const inEditor = editorOrdinals.has(ordinal)
      if (inReading || inEditor) {
        entry.state = 'escaped'
        changed = true
      }
    }
    if (!changed) break
  }

  return renderLiteralDollars(markdown, entries)
}
