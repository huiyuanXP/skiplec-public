import {
  createEditorBlockReader,
  finishMarkdown,
  htmlTableToMarkdown,
  htmlToMarkdown,
  htmlToMarkdownUnresolved,
  listItemToMarkdown,
  markdownToEditorHtml,
  type HtmlToMarkdownOptions,
} from './markdownConverter'
import { createEditorKeyer, keyed, outline, type Keyed, type Outline } from './noteOutline'

export interface NoteMarkdownOptions {
  imageBaseUrl?: string
  toEditorHtml: (html: string) => string
}

type Options = NoteMarkdownOptions

type SourceBlock = { source: string; items?: string[]; els: Keyed[]; trailing: string[] }
type SourceDoc = {
  source: string
  content: SourceBlock[]
  leading: string[]
  independent: boolean
  reopened?: Keyed[]
  read: ReturnType<typeof createEditorBlockReader>
  cache: Map<string, Keyed[]>
}
type Range = { start: number; end: number }
type Kept = Range & { index: number }
type Segment = { text: string; blank: boolean }
type Pairer = (block: SourceBlock, el: Element, options: Options) => string | null

const pairers: Record<string, Pairer | undefined> = {
  ul: pairList,
  ol: pairList,
  blockquote: pairBlockquote,
  table: pairTable,
}

const markdownOptions = (options: Options): HtmlToMarkdownOptions => ({
  imageBaseUrl: options.imageBaseUrl,
  literalText: true,
})

const pairKey = (entry: Outline): string => entry.pair
const elementKey = (el: Element): string => outline(el).pair
const checkKeys = (list: Outline[]): string[] => list.map((entry) => entry.check).filter(Boolean)
const elementsOf = (list: Keyed[]): Element[] => list.map((entry) => entry.el)
const blockKeys = (block: SourceBlock): string[] => block.els.map(pairKey)
const outerHtml = (el: Element): string => el.outerHTML

/** One save without a kept parse. */
export function noteMarkdown(html: string, source: string | undefined, options: Options): string {
  return createNoteWriter(options).markdown(html, source)
}

/**
 * Convert editor HTML to Markdown, keeping unedited source and widening the rewrite until it reopens unchanged.
 * One writer per editor: a saved result is the next save's source, so its parse is reused.
 */
export function createNoteWriter(options: Options) {
  let last: SourceDoc | undefined
  const editorKeys = createEditorKeyer()
  const read = (source: string) => readSource(source, options, last)
  return {
    prepare(source: string) {
      last = read(source)
    },
    keys(source: string) {
      last = read(source)
      return reopenedKeys(last, options).map(({ pair, check }) => ({ pair, check }))
    },
    markdown(html: string, source: string | undefined) {
      if (source === undefined) return htmlToMarkdown(html, markdownOptions(options))
      const currents = editorKeys(parseElements(html))
      last = write(currents, read(source), options)
      return last.source
    },
  }
}

function reopenedKeys(doc: SourceDoc, options: Options): Keyed[] {
  if (!doc.reopened)
    doc.reopened = doc.independent ? doc.content.flatMap((b) => b.els) : markdownKeys(doc.source, options)
  return doc.reopened
}

function write(currents: Keyed[], doc: SourceDoc, options: Options): SourceDoc {
  if (sameKeys(reopenedKeys(doc, options).map(pairKey), currents.map(pairKey))) return doc
  const currentKeys = checkKeys(currents)
  const kept = keptRanges(doc, currents)
  const results: Array<{ doc: SourceDoc; keys: string[] }> = []
  for (let level = 0; level <= 3; level += 1) {
    const text = level === 3 ? rewrite(elementsOf(currents), options) : assemble(doc, currents, kept, level, options)
    const markdown = finishMarkdown(preserveTrailingGap(text, doc.source))
    let result = results.find((entry) => entry.doc.source === markdown)
    if (!result) {
      const candidate = readSource(markdown, options, doc)
      result = { doc: candidate, keys: checkKeys(reopenedKeys(candidate, options)) }
      if (sameKeys(result.keys, currentKeys)) return candidate
    }
    results.push(result)
  }
  const covered = new Set<number>()
  for (const range of kept.values()) {
    for (let index = range.start; index <= range.end; index += 1) covered.add(index)
  }
  const categories = new Set<string>()
  const target = currents.flatMap((current, index) => {
    const expected = checkKeys([current])
    if (covered.has(index)) return expected
    const keys = checkKeys(markdownKeys(finishMarkdown(rewrite([current.el], options)), options))
    if (!sameKeys(keys, expected)) categories.add(current.el.localName)
    return keys
  })
  const match = results.findIndex((result) => sameKeys(result.keys, target))
  const chosen = match < 0 ? 3 : match
  console.warn(
    `noteSource: Markdown cannot store ${Array.from(categories).sort().join(', ') || 'content'}; rewrote at level ${chosen}`,
  )
  return results[chosen].doc
}

const sameKeys = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((key, index) => key === right[index])

function readSource(source: string, options: Options, previous?: SourceDoc): SourceDoc {
  if (previous?.source === source) return previous
  const parse = previous?.read ?? createEditorBlockReader(options.imageBaseUrl)
  const { blocks, read, independent } = parse(source)
  const cache = new Map<string, Keyed[]>()
  const content: SourceBlock[] = []
  const leading: string[] = []
  for (const { html, source, items } of blocks) {
    // Pairing only reads these detached elements. Each document owns its source gaps.
    const els = previous?.cache.get(html) ?? cache.get(html) ?? keyed(parseElements(options.toEditorHtml(html)))
    cache.set(html, els)
    if (!els.length) (content.length ? content[content.length - 1].trailing : leading).push(source)
    else content.push({ source, items, els, trailing: [] })
  }
  return { source, content, leading, independent, cache, read }
}

function splice(source: string, currents: Keyed[], options: Options): string {
  const doc = readSource(source, options)
  if (!doc.content.length && !currents.length) return source
  return preserveTrailingGap(assemble(doc, currents, keptRanges(doc, currents), 0, options), source)
}

function assemble(doc: SourceDoc, els: Keyed[], kept: Map<number, Range>, level: number, opts: Options): string {
  const all = Array.from(kept.entries())
  const survives = (entry: [number, Range], position: number): boolean => {
    const [index, range] = entry
    const previous = all[position - 1]
    const next = all[position + 1]
    const before = previous
      ? index === previous[0] + 1 && range.start === previous[1].end + 1
      : index === 0 && range.start === 0
    const after = next
      ? next[0] === index + 1 && next[1].start === range.end + 1
      : index + 1 === doc.content.length && range.end + 1 === els.length
    return before && after
  }
  const entries = level === 2 ? all.filter((entry, position) => survives(entry, position)) : all
  let output = doc.leading.join('')
  let separated = false
  let previous: Kept | undefined
  const append = (text: string, blank: boolean, range?: Kept) => {
    if (!text) return
    const nonAdjacent = previous && range && (range.index !== previous.index + 1 || range.start !== previous.end + 1)
    if (blank || separated || nonAdjacent) {
      const left = output.replace(/\s+$/, '')
      output = (left ? `${left}\n\n` : '') + text
    } else output += text
    separated = blank
    previous = range
  }
  const interval = (blocks: SourceBlock[], elements: Keyed[]) => {
    const segment = renderInterval(blocks, elements, level, opts)
    if (segment) append(segment.text, segment.blank)
  }
  let sourcePos = 0
  let currentPos = 0
  for (const [index, range] of entries) {
    interval(doc.content.slice(sourcePos, index), els.slice(currentPos, range.start))
    const block = doc.content[index]
    append(block.source + block.trailing.join(''), false, { index, start: range.start, end: range.end })
    sourcePos = index + 1
    currentPos = range.end + 1
  }
  interval(doc.content.slice(sourcePos), els.slice(currentPos))
  return output
}

function renderInterval(blocks: SourceBlock[], currents: Keyed[], level: number, options: Options): Segment | null {
  if (!blocks.length && !currents.length) return null
  const trailing = blocks.flatMap((block) => block.trailing).map((source) => source.trim())
  const separated = (text: string): Segment | null => {
    const joined = [text.trim(), ...trailing].filter(Boolean).join('\n\n')
    return joined ? { text: joined, blank: true } : null
  }
  if (level === 2) return separated(rewrite(elementsOf(currents), options))
  const sourceTags = blocks.flatMap((block) => block.els.map((entry) => entry.el.localName))
  const currentTags = currents.map((current) => current.el.localName)
  const sameTags =
    sourceTags.length === currentTags.length && sourceTags.every((tag, index) => tag === currentTags[index])
  const preserve = level === 0
  const queues = new Map<string, SourceBlock[]>()
  if (preserve && !sameTags) {
    for (const block of blocks) {
      const tag = block.els.length === 1 ? block.els[0].el.localName : ''
      if (pairers[tag]) queues.set(tag, [...(queues.get(tag) ?? []), block])
    }
  }
  const owners = sameTags ? blocks.flatMap((block) => block.els.map(() => block)) : []
  const pieces = currents.map((current, index) => {
    const block = preserve ? (sameTags ? owners[index] : queues.get(current.el.localName)?.shift()) : undefined
    const tag = current.el.localName
    const pairer = block && block.els.length === 1 && block.els[0].el.localName === tag ? pairers[tag] : undefined
    const paired = block && pairer ? pairer(block, current.el, options) : null
    const text = paired ?? rewrite([current.el], options)
    return sameTags ? text : text.trim()
  })
  if (!sameTags) return separated(pieces.filter(Boolean).join('\n\n'))
  let text = ''
  let cursor = 0
  blocks.forEach((block, index) => {
    const { body, gap } = splitGap(block.source)
    const end = cursor + block.els.length
    text +=
      (index === 0 ? leadingBlank(body) : '') + pieces.slice(cursor, end).join('\n\n') + gap + block.trailing.join('')
    cursor = end
  })
  return { text, blank: false }
}

function keptRanges(doc: SourceDoc, currents: Keyed[]): Map<number, Range> {
  const pairs = align(doc.content.flatMap(blockKeys), currents.map(pairKey))
  const kept = new Map<number, Range>()
  let offset = 0
  doc.content.forEach((block, index) => {
    const start = pairs.get(offset)
    const valid = start !== undefined && block.els.every((_, i) => pairs.get(offset + i) === start + i)
    offset += block.els.length
    if (valid && start !== undefined) kept.set(index, { start, end: start + block.els.length - 1 })
  })
  return kept
}

function pairList(block: SourceBlock, list: Element, options: Options): string | null {
  const items = block.items
  const parsed = items?.map(parseItem)
  if (!items?.length || !parsed || parsed.some((meta) => !meta)) return null
  const metas = parsed as ItemMeta[]
  const sourceItems = Array.from(block.els[0].el.children).filter((child) => child.localName === 'li')
  const currentItems = Array.from(list.children).filter((child) => child.localName === 'li')
  if (sourceItems.length !== items.length || !currentItems.length) return null
  const sourceKeys = sourceItems.map(elementKey)
  const currentKeys = currentItems.map(elementKey)
  const mapped = invert(align(sourceKeys, currentKeys, true))
  const ordered = list.localName === 'ol'
  const startAttr = Number(list.getAttribute('start'))
  const start = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : (metas[0].number ?? 1)
  const bullet = metas.find((meta) => meta.bullet)?.bullet ?? '-'
  const delimiter = metas[0].delimiter ?? '.'
  const allOnes = ordered && metas.every((meta) => meta.number === 1)
  return currentItems
    .map((item, index) => {
      const marker = ordered ? `${start + index}${delimiter} ` : `${bullet} `
      const sourceIndex = mapped.get(index)
      const meta = sourceIndex === undefined ? undefined : metas[sourceIndex]
      let text: string
      if (sourceIndex === undefined || !meta) text = listItemToMarkdown(item, marker, markdownOptions(options))
      else {
        let prefix = meta.prefix
        if (ordered && !((allOnes && sourceIndex === index) || (meta.number ?? 1) === start + index)) {
          prefix = meta.prefix.replace(/^([ \t]*)\d+/, `$1${start + index}`)
        }
        const { body, gap } = splitGap(items[sourceIndex])
        if (currentKeys[index] === sourceKeys[sourceIndex]) text = prefix + body.slice(meta.prefix.length) + gap
        else {
          const [firstLine, ...rest] = body.split('\n')
          const stripLine = (line: string) => stripIndent(line, meta.indentWidth)
          const innerSource = [firstLine.slice(meta.prefix.length), ...rest.map(stripLine)].join('\n')
          // Math is protected before list parsing, so its continuation lines still carry the item indent.
          const content = item.cloneNode(true) as Element
          for (const node of Array.from(content.querySelectorAll('[data-latex]'))) {
            const latex = node.getAttribute('data-latex') ?? ''
            node.setAttribute(
              'data-latex',
              latex.replace(/\n([ \t]*)/g, (_, spaces) => '\n' + stripLine(spaces)),
            )
          }
          const inner = splice(innerSource, keyed(Array.from(content.children)), options)
          if (!inner.trim()) text = prefix.trimEnd() + gap
          else {
            const indent = ' '.repeat(indentWidth(prefix))
            text =
              inner
                .split('\n')
                .map((line, lineIndex) => (lineIndex === 0 ? prefix + line : line.trim() ? indent + line : line))
                .join('\n') + gap
          }
        }
      }
      const piece = splitGap(text)
      const tail = index === currentItems.length - 1 ? '' : sourceIndex !== undefined && piece.gap ? piece.gap : '\n'
      return piece.body + tail
    })
    .join('')
}

function pairBlockquote(block: SourceBlock, quote: Element, options: Options): string | null {
  const markerPattern = /^ {0,3}> ?/
  const lines = blockBody(block.source).split('\n')
  const innerSource = lines.map((line) => line.replace(markerPattern, '')).join('\n')
  const inner = splice(innerSource, keyed(Array.from(quote.children)), options)
  const marker = lines.map((line) => line.match(markerPattern)?.[0]).find(Boolean) ?? '> '
  const tight = !marker.endsWith(' ')
  const prefixLine = (line: string): string => {
    if (!line.trim()) return line.endsWith('\r') ? '>\r' : '>'
    return (tight && !/^[ \t]/.test(line) ? '>' : '> ') + line
  }
  return inner.split('\n').map(prefixLine).join('\n')
}

function tableRows(table: Element): Element[] {
  const head = table.querySelector(':scope > thead > tr')
  const selector = head ? ':scope > thead > tr, :scope > tbody > tr' : ':scope > tr'
  return Array.from(table.querySelectorAll(selector))
}

function pairTable(block: SourceBlock, table: Element, options: Options): string | null {
  const sourceRows = tableRows(block.els[0].el)
  const currentRows = tableRows(table)
  const columns = sourceRows[0]?.children.length ?? 0
  const lines = blockBody(block.source).split(/\r?\n/)
  if (!columns || !currentRows.length || lines.length !== sourceRows.length + 1) return null
  if ([...sourceRows, ...currentRows].some((row) => row.children.length !== columns)) return null
  const generated = htmlTableToMarkdown(table as HTMLElement, markdownOptions(options))
    .trimEnd()
    .split(/\r?\n/)
  if (generated.length !== currentRows.length + 1) return null
  const sourceLines = [lines[0], ...lines.slice(2)]
  const inverse = invert(align(sourceRows.map(elementKey), currentRows.map(elementKey)))
  const rowLine = (row: number) => {
    const sourceIndex = inverse.get(row)
    return sourceIndex === undefined ? (generated[row ? row + 1 : 0] ?? '') : (sourceLines[sourceIndex] ?? '')
  }
  return [rowLine(0), lines[1], ...currentRows.slice(1).map((_, index) => rowLine(index + 1))].join('\n')
}

// Match by common prefix, suffix and LCS so unedited blocks stay aligned.
function align(source: string[], current: string[], fillGaps = false): Map<number, number> {
  const pairs = new Map<number, number>()
  let start = 0
  while (start < source.length && start < current.length && source[start] === current[start]) {
    pairs.set(start, start)
    start += 1
  }
  let sourceEnd = source.length
  let currentEnd = current.length
  while (sourceEnd > start && currentEnd > start && source[sourceEnd - 1] === current[currentEnd - 1]) {
    sourceEnd -= 1
    currentEnd -= 1
    pairs.set(sourceEnd, currentEnd)
  }
  const rows = sourceEnd - start
  const cols = currentEnd - start
  if (rows && cols) {
    const lcs = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1))
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        lcs[i][j] =
          source[start + i] === current[start + j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
      }
    }
    for (let i = 0, j = 0; i < rows && j < cols; ) {
      if (source[start + i] === current[start + j]) pairs.set(start + i++, start + j++)
      else if (lcs[i + 1][j] >= lcs[i][j + 1]) i += 1
      else j += 1
    }
  }
  if (!fillGaps) return pairs
  const anchors = [[-1, -1], ...Array.from(pairs).sort((a, b) => a[0] - b[0]), [source.length, current.length]]
  for (let i = 1; i < anchors.length; i += 1) {
    const [previousSource, previousCurrent] = anchors[i - 1]
    const [sourceIndex, currentIndex] = anchors[i]
    if (sourceIndex - previousSource !== currentIndex - previousCurrent) continue
    for (let offset = 1; offset < sourceIndex - previousSource; offset += 1) {
      pairs.set(previousSource + offset, previousCurrent + offset)
    }
  }
  return pairs
}

const invert = (pairs: Map<number, number>): Map<number, number> =>
  new Map(Array.from(pairs, ([sourceIndex, currentIndex]) => [currentIndex, sourceIndex]))

const indentWidth = (text: string): number =>
  Array.from(text).reduce((width, char) => width + (char === '\t' ? 4 - (width % 4) : 1), 0)

function stripIndent(line: string, width: number): string {
  let removed = 0
  let index = 0
  while (index < line.length && removed < width && (line[index] === ' ' || line[index] === '\t')) {
    const step = line[index] === '\t' ? 4 - (removed % 4) : 1
    if (removed + step > width) return ' '.repeat(removed + step - width) + line.slice(index + 1)
    removed += step
    index += 1
  }
  return line.slice(index)
}

type ItemMeta = { number?: number; delimiter?: string; bullet?: string; prefix: string; indentWidth: number }

function parseItem(raw: string): ItemMeta | null {
  const match = raw.match(/^([ \t]*)([-*+]|\d+)([.)])?([ \t]+)/)
  if (!match) return null
  const base = { prefix: match[0], indentWidth: indentWidth(match[0]) }
  return /^\d+$/.test(match[2])
    ? { ...base, number: Number(match[2]), delimiter: match[3] }
    : { ...base, bullet: match[2] }
}

function splitGap(source: string): { body: string; gap: string } {
  const match = source.match(/^([\s\S]*?)(\s*)$/)
  return { body: match?.[1] ?? source, gap: match?.[2] ?? '' }
}

const leadingBlank = (source: string): string => source.match(/^(?:[ \t]*(?:\r\n|\r|\n))*/)?.[0] ?? ''

function blockBody(source: string): string {
  const { body } = splitGap(source)
  return body.slice(leadingBlank(body).length)
}

const preserveTrailingGap = (text: string, source: string): string =>
  text.trim() ? text.replace(/\s+$/, '') + splitGap(source).gap : text

const rewrite = (els: Element[], options: Options): string =>
  htmlToMarkdownUnresolved(els.map(outerHtml).join(''), markdownOptions(options))

function parseElements(html: string): Element[] {
  if (!html.trim()) return []
  const box = document.createElement('div')
  box.innerHTML = html
  return Array.from(box.children)
}

const markdownKeys = (markdown: string, options: Options): Keyed[] =>
  keyed(parseElements(options.toEditorHtml(markdownToEditorHtml(markdown, options.imageBaseUrl))))
