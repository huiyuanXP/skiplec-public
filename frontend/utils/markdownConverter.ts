import { Marked, type Token } from 'marked'
import markedCjkFriendly from 'marked-cjk-friendly'
import DOMPurify from 'dompurify'
import { FORBIDDEN_TAGS, MATHML_ATTRIBUTES, MATHML_TAGS } from '../lib/richHtmlPolicy'
import {
  isRenderableLatex,
  MATH_PLACEHOLDER,
  NOTE_URL,
  protectMath,
  readFormulaSource,
  readInlineFormula,
  type ProtectedMath,
} from './noteMath'
import { LITERAL_DOLLAR, writeLiteralDollars } from './literalDollars'

// CJK-friendly emphasis lets `**粗体：**正文` close after full-width punctuation.
// The editor remembers a `\$` escape as a dollar span so saving writes the
// escape back; image alt text uses the plain text renderer and keeps `$`.
const noteMarked = new Marked(markedCjkFriendly(), {
  // Keep a loose item's checkbox with its label when the editor wraps inline content in paragraphs.
  walkTokens(token) {
    if (token.type !== 'list_item' || !token.task || !token.tokens) return
    const [checkbox, first] = token.tokens
    if (checkbox?.type === 'checkbox' && first?.type === 'paragraph' && first.tokens) {
      token.tokens.shift()
      first.tokens.unshift(checkbox)
    }
  },
  renderer: {
    text(token) {
      if (token.type === 'escape' && token.raw === '\\$') return '<span data-escaped-dollar="">$</span>'
      return false
    },
  },
})

// A dollar drawn from a `[data-escaped-dollar]` span, resolved after adjacent
// text has been joined so its backslash parity can be preserved.
const ESCAPED_DOLLAR = '\uE005'
const NOTE_URL_PATTERN = new RegExp(NOTE_URL, 'gi')
const FULL_NOTE_URL = new RegExp(`^(?:${NOTE_URL})$`, 'i')

type LatexSegment = { type: 'text' | 'inline' | 'display'; value: string }

function splitPlaceholders(text: string, math: ProtectedMath[]): LatexSegment[] {
  const segments: LatexSegment[] = []
  let cursor = 0
  for (const match of text.matchAll(MATH_PLACEHOLDER)) {
    const index = match.index ?? 0
    if (index > cursor) segments.push({ type: 'text', value: text.slice(cursor, index) })
    const held = math[Number(match[1])]
    segments.push(held ? { type: held.type, value: held.value } : { type: 'text', value: match[0] })
    cursor = index + match[0].length
  }
  if (cursor < text.length) segments.push({ type: 'text', value: text.slice(cursor) })
  return segments
}

function restorePlaceholderSource(text: string, math: ProtectedMath[]): string {
  return text.replace(MATH_PLACEHOLDER, (placeholder, index: string) => math[Number(index)]?.source ?? placeholder)
}

const LEGACY_LATEX_COMMAND_HINT =
  /\\(?:alpha|beta|gamma|delta|lambda|mu|sigma|theta|omega|Delta|Gamma|Sigma|Theta|Omega|frac|left|right|sum|prod|int|cdot|times|mathbb|mathcal|mathbf|mathrm|text|in|notin|le|ge|leq|geq|neq|ne|equiv|iff|implies|to|mapsto|dots|ldots|cdots|sqrt|overline|underline|vec|hat|bar|tilde|mid|subset|supset|cup|cap|forall|exists|langle|rangle|infty)\b/
// `$` is a delimiter or literal text, so a bare LaTeX chunk ends before it.
const LEGACY_LATEX_CHUNK_REGEX = /[^\s$，。；;：:（）()]*\\[a-zA-Z]+[^\s$，。；;：:（）()]*/g

function isLikelyLegacyLatexChunk(chunk: string): boolean {
  if (!chunk || chunk.length < 3) return false
  if (!chunk.includes('\\')) return false
  if (/https?:\/\//i.test(chunk)) return false
  if (/[\u4E00-\u9FFF]/.test(chunk)) return false

  const hasLatexCommand = /\\[a-zA-Z]+/.test(chunk)
  const hasMathStructure = /[_^{}]/.test(chunk)
  return hasLatexCommand && (hasMathStructure || LEGACY_LATEX_COMMAND_HINT.test(chunk)) && isRenderableLatex(chunk)
}

function parseLegacyLatexSegments(text: string): LatexSegment[] {
  const segments: LatexSegment[] = []
  let cursor = 0

  for (const match of text.matchAll(LEGACY_LATEX_CHUNK_REGEX)) {
    const raw = match[0]
    const index = match.index ?? -1
    if (index < 0) continue

    const candidate = raw.trim()
    if (!isLikelyLegacyLatexChunk(candidate)) continue

    const before = text.slice(cursor, index)
    if (before) {
      segments.push({ type: 'text', value: before })
    }

    const nextCursor = index + raw.length

    segments.push({
      type: /\\(?:sum|prod|int|begin|end)\b/.test(candidate) ? 'display' : 'inline',
      value: candidate,
    })

    cursor = nextCursor
  }

  if (cursor < text.length) {
    segments.push({ type: 'text', value: text.slice(cursor) })
  }

  return segments
}

function applyLegacyParsingToSegments(segments: LatexSegment[]): LatexSegment[] {
  return segments.flatMap((segment) => (segment.type === 'text' ? parseLegacyLatexSegments(segment.value) : [segment]))
}

function createMathNode(doc: Document, segment: LatexSegment): HTMLSpanElement {
  const node = doc.createElement('span')
  node.setAttribute('data-type', 'inlineMath')
  node.setAttribute('data-latex', segment.value)
  node.setAttribute('data-evaluate', 'no')
  node.setAttribute('data-display', segment.type === 'display' ? 'yes' : 'no')
  // Keep delimiters in text content for better fallback behavior when
  // the math extension is unavailable in read-only render paths.
  node.textContent = segment.type === 'display' ? `$$${segment.value}$$` : `$${segment.value}$`
  return node
}

function renderMathNodesInHtml(html: string, math: ProtectedMath[]): string {
  // Parse in an inert document: it has no browsing context, so untrusted
  // markup (e.g. `<img onerror>`) stays inactive until DOMPurify runs.
  const doc = document.implementation.createHTMLDocument('')
  const container = doc.createElement('div')
  container.innerHTML = html

  // Placeholders that marked moved into attributes (alt, title, percent-encoded href) return to source text.
  for (const element of Array.from(container.querySelectorAll('*'))) {
    for (const attribute of Array.from(element.attributes)) {
      const restored = restorePlaceholderSource(attribute.value, math)
      if (restored !== attribute.value) element.setAttribute(attribute.name, restored)
    }
  }

  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const textNodes: Text[] = []
  while (walker.nextNode()) {
    textNodes.push(walker.currentNode as Text)
  }

  for (const textNode of textNodes) {
    const source = textNode.textContent || ''
    const tag = textNode.parentElement?.tagName.toLowerCase()
    if (tag === 'code' || tag === 'pre' || tag === 'script' || tag === 'style') {
      if (source.includes('\uE000')) textNode.textContent = restorePlaceholderSource(source, math)
      continue
    }
    if (!source.includes('\uE000') && !/\\[a-zA-Z]+/.test(source)) continue

    const segments = applyLegacyParsingToSegments(splitPlaceholders(source, math))
    const fragment = doc.createDocumentFragment()
    for (const segment of segments) {
      // TipTap drops a text node that is only a line break, which would join the formulas around it.
      const text = segment.value.trim() ? segment.value : segment.value.replace(/\s+/, ' ')
      fragment.appendChild(segment.type === 'text' ? doc.createTextNode(text) : createMathNode(doc, segment))
    }
    textNode.replaceWith(fragment)
  }

  return container.innerHTML
}

function flattenFormulaLines(latex: string): string {
  return latex.replace(/\s*\n\s*/g, ' ')
}

/**
 * A display formula gets its own lines when a paragraph holds nothing else. Reading state
 * treats a line starting with `$$` as a fence opener, so any other multi-line formula is
 * flattened onto one line.
 */
function formatDisplayFormula(latex: string, el: HTMLElement): string {
  if (!latex.includes('\n')) return `$$${latex}$$`
  if (isStandaloneFormula(el)) return `$$\n${latex}\n$$`
  return `$$${flattenFormulaLines(latex)}$$`
}

// List indentation and table line breaks would become part of the formula on reload.
// Following text can make `$2x$5` read as currency or a CJK formula as prose; an empty
// group keeps the saved source recognizable as a formula without rendering anything.
function formatInlineFormula(latex: string, el: HTMLElement): string {
  const next = el.nextSibling
  const after = next?.nodeType === Node.TEXT_NODE ? next.textContent || '' : ''
  const source = readInlineFormula(latex, after) === null ? `{}${latex}` : latex
  return `$${el.closest('li, td, th') ? flattenFormulaLines(source) : source}$`
}

function isStandaloneFormula(el: HTMLElement): boolean {
  const parent = el.parentElement
  if (!parent || parent.tagName.toLowerCase() !== 'p' || el.closest('li, td, th')) return false
  return Array.from(parent.childNodes).every(
    (child) => child === el || (child.nodeType === Node.TEXT_NODE && !(child.textContent || '').trim()),
  )
}

function extractKatexMath(el: HTMLElement): string | null {
  if (el.classList.contains('katex-display')) {
    const annotation = el.querySelector('annotation[encoding="application/x-tex"]')
    const tex = annotation?.textContent?.trim()
    if (!tex) return null
    const formula = formatDisplayFormula(tex, el)
    const block = el.parentElement?.matches('div, section, article, blockquote') && !el.closest('li, td, th')
    return block ? formula + '\n\n' : formula
  }

  if (el.classList.contains('katex') && !el.parentElement?.classList.contains('katex-display')) {
    const annotation = el.querySelector('annotation[encoding="application/x-tex"]')
    const tex = annotation?.textContent?.trim()
    return tex ? formatInlineFormula(tex, el) : null
  }

  return null
}

function extractInlineMath(el: HTMLElement): string | null {
  if (el.tagName.toLowerCase() !== 'span') return null
  if (el.getAttribute('data-type') !== 'inlineMath') return null

  const latex = el.getAttribute('data-latex')?.trim()
  if (!latex) return null

  const formula =
    el.getAttribute('data-display') === 'yes' ? formatDisplayFormula(latex, el) : formatInlineFormula(latex, el)
  // Touching delimiters (`$x$$y$`) read as one run, so neighbouring formulas keep a space between them.
  const previous = el.previousSibling as Element | null
  return previous?.nodeType === Node.ELEMENT_NODE && previous.matches('[data-type="inlineMath"]')
    ? ` ${formula}`
    : formula
}

const DOMPURIFY_KATEX_OPTIONS: Parameters<typeof DOMPurify.sanitize>[1] = {
  ADD_TAGS: [...MATHML_TAGS],
  ADD_ATTR: [...MATHML_ATTRIBUTES],
  FORBID_TAGS: [...FORBIDDEN_TAGS],
}

export function sanitizeRichHtml(html: string): string {
  return DOMPurify.sanitize(html, DOMPURIFY_KATEX_OPTIONS)
}

/**
 * Convert markdown content to sanitized HTML for TiptapEditor.
 * Uses `marked` for conversion and DOMPurify for XSS protection.
 */
export function markdownToHtml(markdown: string): string {
  const { text, math } = protectMath(markdown)
  const rawHtml = noteMarked.parse(text, { async: false }) as string
  return sanitizeRichHtml(renderMathNodesInHtml(rawHtml, math))
}

function applyEditorHtmlPostprocess(html: string, imageBaseUrl: string): string {
  const document = new DOMParser().parseFromString(html, 'text/html')
  // ProseMirror turns opening line breaks into spaces, including those marked
  // inserts between a block and unwrapped paragraph text in a list item.
  const trimOpeningBreak = (node: Node | null) => {
    if (node instanceof Text) node.data = node.data.replace(/^\n+/, '')
  }
  document.body.querySelectorAll(':scope > div').forEach((block) => {
    if (!block.hasAttributes()) trimOpeningBreak(block.firstChild)
  })
  document.body.querySelectorAll('li > *').forEach((child) => {
    if (isBlockElement(child)) trimOpeningBreak(child.nextSibling)
    // A neutral block separates lazy inline images and lets block images load without an empty paragraph.
    if (child.localName === 'p' && child.childNodes.length === 1 && child.firstElementChild?.localName === 'img') {
      const block = document.createElement('div')
      block.append(child.firstElementChild)
      child.replaceWith(block)
    }
  })
  document.querySelectorAll('img[src]').forEach((image) => {
    const src = image.getAttribute('src') || ''
    if (src && !/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(src)) image.setAttribute('src', `${imageBaseUrl}${src}`)
  })
  return document.body.innerHTML
}

/**
 * Convert note markdown to the HTML the note editor loads: `markdownToHtml`, with relative
 * image paths prefixed by `imageBaseUrl` (the task file route).
 */
export function markdownToEditorHtml(markdown: string, imageBaseUrl = ''): string {
  return applyEditorHtmlPostprocess(markdownToHtml(markdown), imageBaseUrl)
}

function restorePlaceholderRaw(text: string, math: ProtectedMath[]): string {
  return text.replace(MATH_PLACEHOLDER, (placeholder, index: string) => math[Number(index)]?.raw ?? placeholder)
}

interface SourceCursor {
  index: number
}

function normalizedCharAt(markdown: string, index: number): { char: string; next: number } {
  const ch = markdown[index]
  if (ch === '\r') return { char: '\n', next: markdown[index + 1] === '\n' ? index + 2 : index + 1 }
  return { char: ch, next: index + 1 }
}

function consumeSource(markdown: string, cursor: SourceCursor, normalized: string): string | null {
  const start = cursor.index
  let index = start
  for (let position = 0; position < normalized.length; position += 1) {
    if (index >= markdown.length) return null
    const { char, next } = normalizedCharAt(markdown, index)
    if (char !== normalized[position]) return null
    index = next
  }
  cursor.index = index
  return markdown.slice(start, index)
}

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
])
const HTML_TAG = /<(\/?)([A-Za-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^"'<>])*)>/g

function htmlTagBalance(raw: string): number {
  const withoutComments = raw.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
  let balance = 0
  for (const match of withoutComments.matchAll(HTML_TAG)) {
    const closing = match[1] === '/'
    const name = match[2].toLowerCase()
    if (VOID_HTML_TAGS.has(name)) continue
    if (!closing && /\/\s*$/.test(match[3])) continue
    balance += closing ? -1 : 1
  }
  return balance
}

interface SourceGroup {
  tokens: Token[]
  source: string
  sourceStart: number
  leadingLength: number
  openHtml: boolean
  htmlBalance: number
}

function buildSourceGroups(entries: Array<{ token: Token; source: string; start: number }>): SourceGroup[] {
  const groups: SourceGroup[] = []
  let leadingSource = ''
  let leadingStart = 0
  for (const { token, source, start } of entries) {
    const current = groups[groups.length - 1]
    if (current?.openHtml) {
      current.tokens.push(token)
      current.source += source
      if (token.type === 'html') {
        current.htmlBalance += htmlTagBalance(token.raw)
        if (current.htmlBalance <= 0) current.openHtml = false
      }
      continue
    }
    if (token.type === 'space') {
      if (groups.length) groups[groups.length - 1].source += source
      else {
        if (!leadingSource) leadingStart = start
        leadingSource += source
      }
      continue
    }
    const group: SourceGroup = {
      tokens: [token],
      source: leadingSource + source,
      sourceStart: leadingSource ? leadingStart : start,
      leadingLength: leadingSource.length,
      openHtml: false,
      htmlBalance: 0,
    }
    leadingSource = ''
    if (token.type === 'html') {
      group.htmlBalance = htmlTagBalance(token.raw)
      group.openHtml = group.htmlBalance > 0
    }
    groups.push(group)
  }
  return groups
}

function listItemSources(
  markdown: string,
  group: SourceGroup,
  items: Token[],
  math: ProtectedMath[],
): string[] | undefined {
  const cursor: SourceCursor = { index: group.sourceStart + group.leadingLength }
  const sources: string[] = []
  for (const item of items) {
    const normalized = restorePlaceholderRaw(item.raw, math).replace(/\r\n|\r/g, '\n')
    const source = consumeSource(markdown, cursor, normalized)
    if (source === null) return undefined
    sources.push(source)
  }
  if (!sources.length) return undefined
  if (group.leadingLength > 0) sources[0] = group.source.slice(0, group.leadingLength) + sources[0]
  return sources.join('') === group.source.trimEnd() ? sources : undefined
}

export interface NoteSourceBlock {
  /** The block as written in the note, with the blank space after it; all blocks joined equal the note. */
  source: string
  /** The HTML the editor loads for this block; empty for link definitions, comments and blank space. */
  html: string
  /** For a single list: each top-level item as written; joined they equal `source` without trailing space. */
  items?: string[]
}

/** Split a note into its top-level blocks, each with the HTML it opens as, so a save can keep unedited blocks as written. */
export function markdownToEditorBlocks(markdown: string, imageBaseUrl = ''): NoteSourceBlock[] {
  return createEditorBlockReader(imageBaseUrl)(markdown).blocks
}

type BlockReader = (markdown: string) => { blocks: NoteSourceBlock[]; independent: boolean; read: BlockReader }

export function createEditorBlockReader(imageBaseUrl = ''): BlockReader {
  const reader =
    (previous: Map<string, string>): BlockReader =>
    (markdown) => {
      const next = new Map<string, string>()
      return { ...readBlocks(markdown, imageBaseUrl, previous, next), read: reader(next) }
    }
  return reader(new Map())
}

// The editor schema admits these roots directly under its block+ document. Images may
// split a paragraph, and raw HTML can span roots. Empty data spans stay inline.
function independentBlock(tokens: Token[]): boolean {
  if (tokens.length !== 1 || !/^(paragraph|heading|list|blockquote|code|hr|table|def)$/.test(tokens[0].type))
    return false
  let open = false
  let safe = true
  noteMarked.walkTokens(tokens, (token) => {
    if (open) {
      if (token.type !== 'html' || token.raw !== '</span>') safe = false
      open = false
    } else if (token.type === 'html') {
      if (/^<span(?: data-[\w-]+="[^"<>]*")*>$/.test(token.raw)) open = true
      else safe = false
    } else if (token.type === 'image') safe = false
  })
  return safe && !open
}

// The rendered HTML includes resolved reference links. Placeholder indices are local to
// this parse, and character references can hide them until the browser decodes the text.
function renderKey(raw: string, math: ProtectedMath[]) {
  if (/&#|&percnt;|\0/.test(raw)) return null
  const held = Array.from(raw.matchAll(MATH_PLACEHOLDER), (match) => math[Number(match[1])])
  return JSON.stringify([raw, held])
}

function readBlocks(markdown: string, imageBaseUrl: string, previous: Map<string, string>, next: Map<string, string>) {
  if (!markdown) return { blocks: [], independent: true }
  const whole = () => {
    const html = markdownToEditorHtml(markdown, imageBaseUrl)
    return { blocks: [{ source: markdown, html }], independent: true }
  }
  const { text, math } = protectMath(markdown)
  const tokens = noteMarked.lexer(text)
  const walkTokens = noteMarked.defaults.walkTokens
  if (walkTokens) noteMarked.walkTokens(tokens, walkTokens)
  const cursor: SourceCursor = { index: 0 }
  const entries: Array<{ token: Token; source: string; start: number }> = []
  for (const token of tokens) {
    const normalized = restorePlaceholderRaw(token.raw, math).replace(/\r\n|\r/g, '\n')
    const start = cursor.index
    const source = consumeSource(markdown, cursor, normalized)
    if (source === null) return whole()
    entries.push({ token, source, start })
  }
  const groups = buildSourceGroups(entries)
  if (!groups.length) return { blocks: [{ source: markdown, html: '' }], independent: true }
  if (groups.map((group) => group.source).join('') !== markdown) return whole()
  const clean = (raw: string) =>
    applyEditorHtmlPostprocess(sanitizeRichHtml(renderMathNodesInHtml(raw, math)), imageBaseUrl)
  const batch: Array<{ block: NoteSourceBlock; raw: string; key: string | null }> = []
  const rendered = groups.map(({ tokens }) => noteMarked.parser(tokens) as string)
  let independent = true
  const blocks = groups.map((group, index) => {
    const block: NoteSourceBlock = { source: group.source, html: '' }
    const [token] = group.tokens
    if (group.tokens.length === 1 && token.type === 'list' && token.items.length) {
      const items = listItemSources(markdown, group, token.items, math)
      if (items) block.items = items
    }
    const raw = rendered[index]
    if (!independentBlock(group.tokens)) {
      independent = false
      block.html = clean(raw)
      return block
    }
    const key = renderKey(raw, math)
    const cached = key === null ? undefined : previous.get(key)
    if (key === null || cached === undefined) batch.push({ block, raw, key })
    else {
      block.html = cached
      next.set(key, cached)
    }
    return block
  })
  if (batch.length) {
    const separator = '<hr data-block-boundary="">'
    const parts = clean(batch.map(({ raw }) => raw).join(separator)).split(separator)
    batch.forEach(({ block, raw, key }, i) => {
      block.html = parts.length === batch.length ? parts[i] : clean(raw)
      if (key !== null) next.set(key, block.html)
    })
  }
  return { blocks, independent: independent && rendered.join('') === noteMarked.parser(tokens) }
}

export interface HtmlToMarkdownOptions {
  /** Base URL prefix to strip from image src attributes */
  imageBaseUrl?: string
  /**
   * Escape line-start text in paragraphs that would read as a list, heading or quote,
   * and keep hard line breaks as two trailing spaces. Block translation caches the
   * default output, so only whole-note saves turn this on.
   */
  literalText?: boolean
}

const LITERAL_LINE_START = /^( {0,3})(?:(\d{1,9})([.)])(?=[ \t]|$)|([-*+])(?=[ \t]|$)|(#{1,6})(?=[ \t]|$)|(>))/
const LITERAL_RULE_LINE = /^( {0,3})([-*_]+|=+)$/

function isTableDelimiterLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return false
  const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|')
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell.trim()))
}

// Literal tags in prose would reopen as HTML; escape only `<` that starts one, and keep
// backslashes typed before it literal.
const LITERAL_TAG_START = /(\\*)<(?=[A-Za-z/!?])/g

function escapeLiteralText(text: string): string {
  const source = text.replace(/\\(?=\$)/g, '\\\\')
  return source.replace(LITERAL_TAG_START, (_match, slashes: string) => `${'\\'.repeat(slashes.length * 2 + 1)}<`)
}

// A code span containing backticks needs a longer fence; padding spaces keep content
// that starts or ends with a backtick (or space) intact.
function inlineCodeToMarkdown(content: string): string {
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length))
  const fence = '`'.repeat(Math.max(1, longest + 1))
  const padded =
    content.startsWith('`') ||
    content.endsWith('`') ||
    (content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '')
  return padded ? `${fence} ${content} ${fence}` : `${fence}${content}${fence}`
}

function escapeLiteralLines(markdown: string): string {
  // Formula source is restored unchanged so lines inside a formula never take escapes.
  const { text, math } = protectMath(markdown)
  const escaped = text
    .split('\n')
    .map((original) => {
      let line = original
      // Four leading spaces or a tab open an indented code block; one entity keeps the line in a paragraph.
      if (/^(?: {4,}|\t)/.test(line)) line = line.replace(/^ /, '&#32;').replace(/^\t/, '&#9;')
      if (isTableDelimiterLine(line)) line = line.replace(/-/, '\\-')
      line = line.replace(LITERAL_LINE_START, (_match, indent, digits, delimiter, bullet, heading, quote) => {
        if (digits) return `${indent}${digits}\\${delimiter}`
        if (bullet) return `${indent}\\${bullet}`
        if (heading) return `${indent}\\${heading}`
        if (quote) return `${indent}\\>`
        return _match
      })
      line = line.replace(LITERAL_RULE_LINE, (_match, indent, marks) => `${indent}\\${marks}`)
      if (/^ {0,3}(?:`{3,}[^`]*$|~{3,})/.test(line)) line = line.replace(/^( {0,3})/, '$1\\')
      return line
    })
    .join('\n')
  return restorePlaceholderSource(escaped, math)
}

/** Resolve editor dollar markers once the whole Markdown document is assembled. */
export function finishMarkdown(markdown: string): string {
  return writeLiteralDollars(resolveEscapedDollars(markdown))
}

/** Convert HTML to Markdown while leaving dollar markers for a whole-document `finishMarkdown` pass. */
export function htmlToMarkdownUnresolved(html: string, options: HtmlToMarkdownOptions = {}): string {
  const tempDiv = document.createElement('div')
  tempDiv.innerHTML = sanitizeRichHtml(html)
  return nodeListToMarkdown(tempDiv.childNodes, options).trim()
}

/**
 * Convert HTML content back to markdown for saving.
 *
 * This is a best-effort conversion that handles common elements.
 * Pass imageBaseUrl to strip API base paths from image src attributes,
 * converting them back to relative paths.
 */
export function htmlToMarkdown(html: string, options: HtmlToMarkdownOptions = {}): string {
  return finishMarkdown(htmlToMarkdownUnresolved(html, options))
}

/** Mark literal dollars in text that can hold formulas, such as image alt text. */
function literalDollarTextOutsideMath(text: string): string {
  const { text: protectedText, math } = protectMath(text)
  let result = ''
  let cursor = 0
  for (const match of protectedText.matchAll(MATH_PLACEHOLDER)) {
    const at = match.index ?? 0
    result += protectedText.slice(cursor, at).replace(/\$/g, LITERAL_DOLLAR)
    result += math[Number(match[1])]?.source ?? match[0]
    cursor = at + match[0].length
  }
  return result + protectedText.slice(cursor).replace(/\$/g, LITERAL_DOLLAR)
}

/** Write literal dollars as placeholder characters; URLs keep their `$` as written. */
function literalDollarText(text: string): string {
  let out = ''
  let start = 0
  for (const url of text.matchAll(NOTE_URL_PATTERN)) {
    const at = url.index ?? 0
    out += text.slice(start, at).replace(/\$/g, LITERAL_DOLLAR) + url[0]
    start = at + url[0].length
  }
  return out + text.slice(start).replace(/\$/g, LITERAL_DOLLAR)
}

/**
 * Turn escaped-dollar markers back into `\$`. Text backslashes right before the
 * dollar need one added when they are odd, so `\\\$` parses to a backslash and
 * an escaped dollar again.
 */
function resolveEscapedDollars(markdown: string): string {
  return markdown.replace(/(?<!\\)(\\*)\uE005/g, (_match, run: string) =>
    run.length % 2 === 1 ? `${run}\\\\$` : `${run}\\$`,
  )
}

// Whitespace-only text between block elements is formatting, not note content.
const BLOCK_ELEMENT =
  /^(?:p|div|h[1-6]|ul|ol|li|blockquote|pre|hr|table|thead|tbody|tr|th|td|details|summary|section|article)$/i

function isBlockElement(node: Node | null): boolean {
  return node?.nodeType === Node.ELEMENT_NODE && BLOCK_ELEMENT.test((node as Element).tagName)
}

function alternateList(previousKind: string | null | undefined, previousAlternate: boolean, kind: string): boolean {
  return previousKind === kind && !previousAlternate
}

function listToMarkdown(list: Element, options: HtmlToMarkdownOptions, alternate = false): string {
  const bullet = alternate ? '* ' : '- '
  const delimiter = alternate ? ') ' : '. '
  return Array.from(list.children, (item, i) => {
    const marker = list instanceof HTMLOListElement ? `${list.start + i}${delimiter}` : bullet
    return listItemToMarkdown(item, marker, options)
  }).join('\n')
}

function nodeListToMarkdown(nodes: Iterable<Node>, options: HtmlToMarkdownOptions): string {
  let markdown = ''
  let previousList = { tag: '', alternate: false }
  for (const node of nodes) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const tag = (node as Element).tagName.toLowerCase()
      if (tag === 'ul' || tag === 'ol') {
        const alternate = options.literalText ? alternateList(previousList.tag, previousList.alternate, tag) : false
        markdown += listToMarkdown(node as Element, options, alternate) + '\n\n'
        previousList = { tag, alternate }
        continue
      }
    }
    const text = nodeToMarkdown(node, options)
    markdown += text
    if (text.trim()) previousList = { tag: '', alternate: false }
  }
  return markdown
}

const LIST_MEDIA = 'img, [data-type="inlineMath"][data-display="yes"], .katex-display'

export function listItemToMarkdown(item: Element, marker: string, options: HtmlToMarkdownOptions): string {
  const blocks: Array<{ kind: string; text: string; alternate?: boolean }> = []
  let inline = ''
  const flushInline = () => {
    const text = inline.trim()
    if (text) blocks.push({ kind: 'p', text })
    inline = ''
  }

  for (const child of item.childNodes) {
    if (!(child instanceof Element) || (!isBlockElement(child) && !child.matches(LIST_MEDIA))) {
      inline += nodeToMarkdown(child, options)
      continue
    }
    flushInline()
    const tag = child.localName
    if (tag === 'ul' || tag === 'ol') {
      // Markdown merges lists with the same marker even across a blank line.
      const previous = blocks[blocks.length - 1]
      const alternate = alternateList(previous?.kind, Boolean(previous?.alternate), tag)
      const text = listToMarkdown(child, options, alternate).trim()
      if (text) blocks.push({ kind: tag, text, alternate })
    } else {
      const media = tag === 'p' && child.childNodes.length === 1 && child.firstElementChild?.matches(LIST_MEDIA)
      const text = tag === 'hr' ? '***' : nodeToMarkdown(child, options).trim()
      if (text) blocks.push({ kind: media ? 'media' : tag, text })
    }
  }
  flushInline()

  const content = blocks
    .map(({ kind, text }, i) => {
      if (!i) return text
      // Only nonempty bullets and lists starting at 1 can interrupt a paragraph.
      // A bare "-" would turn the preceding text into a Setext heading.
      const compact = blocks[i - 1].kind === 'p' && (kind === 'ul' || kind === 'ol') && /^(?:-|1\.) \S/.test(text)
      return (compact ? '\n' : '\n\n') + text
    })
    .join('')
  const indent = ' '.repeat(marker.length)
  // A star bullet on the same line as a star rule is itself part of the rule.
  if (!content) return options.literalText ? marker.trimEnd() : marker
  const prefix = marker === '* ' && /^\*\*\*(?:\n|$)/.test(content) ? '*\n' + indent : marker
  return prefix + content.replace(/\n(?=.)/g, '\n' + indent)
}

// White space or an unpaired parenthesis ends a bare target early, so those go in angle brackets.
// Characters that would still end or alter the target take the encoding Marked gives them on load.
function linkTarget(href: string): string {
  let target = href.replace(/[<>\\\r\n]/g, encodeURIComponent)
  // HTML parsing decodes entities in Marked's attributes. Math placeholders are restored afterwards.
  if (target.includes('&') && target.includes(';')) {
    const { text, math } = protectMath(target)
    target = restorePlaceholderSource(text.replace(/&(?=(?:#\d+|#x[\da-f]+|[a-z][a-z\d]+);)/gi, '&amp;'), math)
  }
  let depth = 0
  for (const char of target) {
    if (char === '(') depth += 1
    else if (char === ')' && --depth < 0) break
  }
  return depth || /\s/.test(href) ? `<${target}>` : target
}

function nodeToMarkdown(node: Node, options: HtmlToMarkdownOptions = {}): string {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent || ''
    if (!text.trim() && (isBlockElement(node.previousSibling) || isBlockElement(node.nextSibling))) return ''
    if (node.parentElement?.closest('[data-escaped-dollar]')) {
      return text.replace(/\$/g, () => ESCAPED_DOLLAR)
    }
    const rawText = node.parentElement?.closest('code, pre, [data-type="inlineMath"], [data-math-source], .katex')
    let source = text
    if (options.literalText) {
      source = rawText ? text.replace(/\\(?=\$)/g, '\\\\') : escapeLiteralText(text)
    }
    return literalDollarText(source)
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return ''
  }

  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()

  if (tag === 'input' && el.matches('li input[type="checkbox"]')) {
    return el.hasAttribute('checked') ? '[x]' : '[ ]'
  }

  // Preserve citation spans as raw HTML so the roundtrip is lossless.
  // The export path (useNoteDownload) handles image conversion separately.
  if (tag === 'span' && (el.hasAttribute('data-citation') || el.hasAttribute('data-video-citation'))) {
    return el.outerHTML
  }

  if (tag === 'span' && el.hasAttribute('data-shared-citation-placeholder')) {
    return el.outerHTML
  }

  if (tag === 'div' && el.hasAttribute('data-shared-media-placeholder')) {
    return el.outerHTML + '\n\n'
  }

  if (tag === 'details' && el.hasAttribute('data-chat-insert')) {
    return chatInsertToMarkdown(el, options)
  }

  if (tag === 'span' && el.hasAttribute('data-math-source')) {
    const formula = readFormulaSource(el.textContent || '')
    if (formula) {
      return formula.type === 'display'
        ? formatDisplayFormula(formula.value, el)
        : formatInlineFormula(formula.value, el)
    }
  }

  const inlineMath = extractInlineMath(el)
  if (inlineMath) {
    return inlineMath
  }

  const math = extractKatexMath(el)
  if (math) {
    return math
  }

  if (tag === 'ul' || tag === 'ol') {
    return listToMarkdown(el, options) + '\n\n'
  }

  const children = nodeListToMarkdown(el.childNodes, options)

  switch (tag) {
    case 'h1':
      return `# ${children}\n\n`
    case 'h2':
      return `## ${children}\n\n`
    case 'h3':
      return `### ${children}\n\n`
    case 'h4':
      return `#### ${children}\n\n`
    case 'h5':
      return `##### ${children}\n\n`
    case 'h6':
      return `###### ${children}\n\n`
    case 'p': {
      const content = options.literalText ? escapeLiteralLines(children) : children
      return `${content}\n\n`
    }
    case 'br': {
      if (!options.literalText) return '\n'
      if (el.closest('h1, h2, h3, h4, h5, h6')) return '<br>'
      return el.closest('td, th') ? '\n' : '  \n'
    }
    case 'strong':
    case 'b':
      return `**${children}**`
    case 'em':
    case 'i':
      return `*${children}*`
    case 's':
    case 'strike':
    case 'del':
      return `~~${children}~~`
    case 'u':
      return `<u>${children}</u>`
    case 'code': {
      if (el.parentElement?.tagName.toLowerCase() === 'pre') {
        return el.textContent || ''
      }
      const content = el.textContent || ''
      if (!options.literalText) return `\`${content}\``
      return inlineCodeToMarkdown(content)
    }
    case 'pre': {
      const codeEl = el.querySelector('code')
      // A fenced code block ends with a line break before the fence; marked includes it in the text.
      const content = (codeEl ? codeEl.textContent || '' : children).replace(/\n$/, '')
      const lang = codeEl?.className.match(/(?:^|\s)language-(\S+)/)?.[1] ?? ''
      const fence = options.literalText
        ? '`'.repeat(Math.max(3, Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length)) + 1))
        : '```'
      return `${fence}${lang}\n${content}\n${fence}\n\n`
    }
    case 'blockquote': {
      const lines = children.trim().split('\n')
      return lines.map((line: string) => `> ${line}`).join('\n') + '\n\n'
    }
    case 'a': {
      const href = el.getAttribute('href') || ''
      const bareAutolink = children === href || (/^www\./i.test(children) && href === `http://${children}`)
      if (bareAutolink && children.includes('$') && FULL_NOTE_URL.test(children)) return children
      return `[${children}](${options.literalText ? linkTarget(href) : href})`
    }
    case 'img': {
      let src = el.getAttribute('src') || ''
      const alt = literalDollarTextOutsideMath(el.getAttribute('alt') || '')
      // Strip image base URL to restore relative paths
      if (options.imageBaseUrl && src.startsWith(options.imageBaseUrl)) {
        src = src.slice(options.imageBaseUrl.length)
      }
      const title = el.getAttribute('title')
      const suffix = title ? ` "${title.replace(/["\\]/g, '\\$&')}"` : ''
      return `![${alt}](${options.literalText ? linkTarget(src) : src}${suffix})`
    }
    case 'hr':
      return '---\n\n'
    case 'table':
      return htmlTableToMarkdown(el, options)
    case 'div':
      return children
    default:
      return children
  }
}

/** The Chat source-marker block: raw `<details>` lines around the inserted blocks' own markdown. */
function chatInsertToMarkdown(el: HTMLElement, options: HtmlToMarkdownOptions): string {
  const summary = el.querySelector(':scope > summary')
  const label = (summary?.textContent || '').trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const body = nodeListToMarkdown(
    Array.from(el.childNodes).filter((child) => child !== summary),
    options,
  ).trim()
  const open = el.hasAttribute('open') ? ' open' : ''
  return `<details data-chat-insert${open}>\n<summary>${label}</summary>\n\n${body}\n\n</details>\n\n`
}

export function htmlTableToMarkdown(table: HTMLElement, options: HtmlToMarkdownOptions): string {
  const rows: string[][] = []
  const headerRow = table.querySelector('thead tr')
  const bodyRows = table.querySelectorAll('tbody tr')

  if (headerRow) {
    const cells = Array.from(headerRow.querySelectorAll('th, td')).map((cell) =>
      nodeToMarkdown(cell, options).trim().replace(/\|/g, '\\|').replace(/\n+/g, '<br>'),
    )
    rows.push(cells)
    rows.push(cells.map(() => '---'))
  }

  bodyRows.forEach((row) => {
    const cells = Array.from(row.querySelectorAll('td, th')).map((cell) =>
      nodeToMarkdown(cell, options).trim().replace(/\|/g, '\\|').replace(/\n+/g, '<br>'),
    )
    rows.push(cells)
  })

  if (rows.length === 0) return ''

  return rows.map((row) => `| ${row.join(' | ')} |`).join('\n') + '\n\n'
}
