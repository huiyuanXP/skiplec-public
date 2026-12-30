import katex from 'katex'

/**
 * Strip LaTeX % comments from math content.
 * In math mode, unescaped % is never intentional -- it's either:
 *  - A comment artifact from LLM-generated LaTeX source
 *  - A literal percent that should be \%
 * Stripping from % to end-of-line prevents the KaTeX [commentAtEnd] warning
 * where a trailing % would comment out the closing delimiter.
 */
export function stripLatexComments(expr: string): string {
  return expr.replace(/(?<!\\)%[^\n]*/g, '')
}

/**
 * Clean display math content of common LLM artifacts:
 * - Strip nested $ delimiters (e.g. $\dots$ -> \dots) since everything
 *   inside $$...$$ is already in math mode
 * - Strip LaTeX % comments
 */
function cleanDisplayMathContent(expr: string): string {
  const withoutComments = stripLatexComments(expr)
  // Strip $ that are not preceded by \ (escaped dollar signs).
  // Inside display math, $ is never valid -- LLMs add them by mistake.
  return withoutComments.replace(/(?<!\\)\$/g, '')
}

export type ProtectedMath = { type: 'inline' | 'display'; value: string; source: string; raw: string }

// Renderable math is swapped for private-use placeholders before marked runs, so
// markdown emphasis, escapes and table pipes never reach LaTeX source. Other
// `$...$` text (such as currency) stays in the markdown for marked to format.
export const MATH_PLACEHOLDER = /(?:\uE000|%EE%80%80)(\d+)(?:\uE001|%EE%80%81)/gi
// Same characters as backend formula_guard.py URL_CHARS.
const NOTE_URL_CHARS = `A-Za-z0-9\\-._~:/?#@!$&'*+,;=%`
// A URL in `\href{...}` follows `{`, so it stays inside the formula.
export const NOTE_URL = `(?:https?://|(?<![A-Za-z0-9])www\\.)(?:[${NOTE_URL_CHARS}]|\\([${NOTE_URL_CHARS}]*\\))+`
// Code is parked behind its own placeholder while math is found, so `$` inside code stays literal.
const CODE_SPAN = new RegExp('```[\\s\\S]*?```|~~~[\\s\\S]*?~~~|`[^`\\n]+`|(?<!\\{)' + NOTE_URL, 'gi')
const CODE_PLACEHOLDER = /\uE002(\d+)\uE003/g
// A display formula closes inside its own block: a blank line ends the search.
export const DISPLAY_MATH = /(?<!\\)\$\$((?:(?!\n[ \t]*\n)[^\uE002])+?)\$\$/g
// `\[` opens display math only when its backslash is unescaped: `\\[4pt]` is a matrix row break.
const BRACKET_DISPLAY_MATH = /(?<!\\)\\\[([^\uE000\uE002]*?)\\\]/g
const PAREN_INLINE_MATH = /(?<!\\)\\\(([^\uE000\uE002]*?)\\\)/g
// LLMs also emit environments without delimiters; everything still unprotected is outside math.
const BARE_ENVIRONMENT = /\\begin\{([a-zA-Z*]+)\}[^\uE000\uE002]*?\\end\{\1\}/g
const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]?)+/
// An escaped dollar can end a literal `\$` and open a following formula: `\$$x$` is `$` then `$x$`.
// Inline content may carry escaped characters such as `\$` or `\\`; a closing `$`
// that starts a `$$` delimiter never closes math, while currency is rejected by readInlineFormula.
const INLINE_MATH_OPEN = String.raw`(?:(?<![\\$])|(?<=(?<!\\)\\\$))\$(?!\$)`
const INLINE_MATH_CLOSE = String.raw`\$(?!\$)`
const INLINE_MATH_CONTENT = String.raw`(?:\\.|[^\n$\\\uE000-\uE003])`
const TABLE_CELL_INLINE_MATH_CONTENT = String.raw`(?:\\.|[^\n$\\|\uE000-\uE003])`
export const INLINE_MATH = new RegExp(`${INLINE_MATH_OPEN}(${INLINE_MATH_CONTENT}+?)${INLINE_MATH_CLOSE}`, 'g')
// A blank line, list marker, heading or fence starts a new block instead of continuing the formula.
const MULTILINE_BLOCK_BOUNDARY =
  String.raw`\n[ \t]*\n|\n[ \t]*(?:[-*+] |\d+[.)] |#{1,6}[ \t]|` + '```' + String.raw`|~~~)`
const MULTILINE_INLINE_MATH_CHAR = String.raw`(?:\\.|[^$\\\uE000-\uE003])`
const MULTILINE_INLINE_MATH_CONTENT = `(?:(?!${MULTILINE_BLOCK_BOUNDARY})${MULTILINE_INLINE_MATH_CHAR})+?`
const MULTILINE_INLINE_MATH = new RegExp(
  `${INLINE_MATH_OPEN}(${MULTILINE_INLINE_MATH_CONTENT})${INLINE_MATH_CLOSE}`,
  'g',
)
// Inside a GFM table row an unescaped `|` separates cells, so math stays within one cell.
const TABLE_CELL_INLINE_MATH = new RegExp(
  `${INLINE_MATH_OPEN}(${TABLE_CELL_INLINE_MATH_CONTENT}+?)${INLINE_MATH_CLOSE}`,
  'g',
)
const TABLE_DELIMITER_ROW = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
const LATEX_STRUCTURE = /\\[a-zA-Z]|[_^{}]/
const LATEX_TEXT_COMMAND = /\\(?:text|textbf|textit|textrm|mathrm|mbox|operatorname)\{[^{}]*\}/g

/** Flag the lines of every blank-line-separated block that holds a GFM delimiter row. */
function findTableRows(lines: string[]): boolean[] {
  const flags = lines.map(() => false)
  let blockStart = 0
  for (let i = 0; i <= lines.length; i += 1) {
    if (i < lines.length && lines[i].trim()) continue
    const block = lines.slice(blockStart, i)
    if (block.some((line) => line.includes('|') && TABLE_DELIMITER_ROW.test(line))) {
      for (let j = blockStart; j < i; j += 1) flags[j] = lines[j].includes('|')
    }
    blockStart = i + 1
  }
  return flags
}

/** The LaTeX between `$$` delimiters, or null when there is none. */
export function readDisplayFormula(inner: string): string | null {
  return cleanDisplayMathContent(inner).trim() || null
}

// A price or variable ending in punctuation, such as `$10，` or `$PATH，`, is
// prose when another `$` follows (`$10，$x$`), so its closing dollar must not
// swallow the next formula. A tight formula followed only by punctuation or
// the end of text keeps that punctuation inside the formula (`$1,$ 则`).
// A variable name opens with two capitals after optional underscores, or has an
// underscore followed by two capitals (`X_MAX`), so `X_1,` reads as a subscript.
// `|$` is a bar between formulas; an absolute value has content after its bar.
const AMOUNT_WITH_PUNCTUATION =
  /^(?:[0-9][0-9.,]*[kKmMbB]?|_*[A-Z]{2}[A-Z0-9_]+|_*[A-Z][A-Z0-9]*_[A-Z]{2}[A-Z0-9_]*)\s*[，。；：！？、,;:?]$/
const FORMULA_PUNCTUATION_AFTER = /^(?:[\s)）\]】,，.。;；:：!！?？、]|\|\$)/

function isAsciiDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9'
}

/** Mirror of backend formula_guard.py `_is_currency_amount`. */
function isCurrencyAmount(inner: string, after: string): boolean {
  if (!inner) return false
  if (LATEX_STRUCTURE.test(inner)) return false
  const coefficient = /^\d+(?:\.\d+)?([A-Za-z])$/.exec(inner)
  if (coefficient && !/^[kKmMbB]$/.test(coefficient[1])) return false
  const startsWithDigit = /^\s*[0-9]/.test(inner)
  const looksLikeText = !inner.includes('=') && /[A-Za-z]{2}/.test(inner)
  const endsWithSpace = /\s$/.test(inner)
  const next = after[0]
  if (isAsciiDigit(next)) return startsWithDigit || (endsWithSpace && looksLikeText)
  if (next !== ' ' && next !== '\t') return false
  const first = after.search(/[^ \t]/)
  return first !== -1 && isAsciiDigit(after[first]) && endsWithSpace && (startsWithDigit || looksLikeText)
}

/** The LaTeX between `$` delimiters, or null when the text reads as prose. */
export function readInlineFormula(inner: string, after = ''): string | null {
  if (isCurrencyAmount(inner, after)) return null
  const normalized = stripLatexComments(inner).trim()
  if (!normalized) return null
  const tight = !/^\s/.test(inner) && !/\s$/.test(inner)
  if (AMOUNT_WITH_PUNCTUATION.test(normalized)) {
    const belongsToFormula = tight && (after === '' || FORMULA_PUNCTUATION_AFTER.test(after))
    if (!belongsToFormula) return null
  }
  if (/^[，。；：！？、]/.test(normalized) && !LATEX_STRUCTURE.test(normalized)) return null
  if (hasTopLevelCjk(normalized.replace(LATEX_TEXT_COMMAND, ''))) {
    if (!tight) return null
    if (!CJK_MATH_STRUCTURE.test(normalized)) {
      if (/^\d/.test(normalized)) return null
      if (/[，。；：！？、]/.test(normalized)) return null
      if (/^[A-Za-z0-9_]/.test(after)) return null
    }
  }
  return rendersLatex(normalized) ? normalized : null
}

type InlineMatcher = (match: RegExpExecArray, whole: string) => ProtectedMath | null

function afterMatch(match: RegExpExecArray, whole: string): string {
  const end = match.index + match[0].length
  return whole.slice(end, end + 4)
}

// Rejections resume one character after the match start so a rejected closing `$`
// can still open the next formula.
function scanInlineMath(
  text: string,
  pattern: RegExp,
  hold: (segment: ProtectedMath) => string,
  matcher: InlineMatcher,
): string {
  const regex = new RegExp(pattern.source, pattern.flags)
  let position = 0
  let copied = 0
  let result = ''
  for (;;) {
    regex.lastIndex = position
    const match = regex.exec(text)
    if (!match) break
    const segment = matcher(match, text)
    if (segment === null) {
      position = match.index + 1
      continue
    }
    result += text.slice(copied, match.index) + hold(segment)
    copied = match.index + match[0].length
    position = copied
  }
  return result + text.slice(copied)
}

function protectInlineMath(line: string, isTableRow: boolean, hold: (segment: ProtectedMath) => string): string {
  const protect = (text: string, pattern: RegExp, requireLatexStructure: boolean) =>
    scanInlineMath(text, pattern, hold, (match, whole) => {
      const inner = match[1] ?? ''
      // GFM reads `\|` inside a table cell as a literal pipe.
      const source = isTableRow ? match[0].replace(/\\\|/g, '|') : match[0]
      const content = isTableRow ? inner.replace(/\\\|/g, '|') : inner
      // A cell ends at `|`; in prose `|` can open the next formula (`$10，$|x|$`).
      const after = isTableRow ? afterMatch(match, whole).split('|', 1)[0] : afterMatch(match, whole)
      const value = readInlineFormula(content, after)
      if (value === null || (requireLatexStructure && !LATEX_STRUCTURE.test(value))) return null
      return { type: 'inline', value, source, raw: match[0] }
    })
  if (!isTableRow) return protect(line, INLINE_MATH, false)
  // Cell-local formulas first; a formula spanning an unescaped `|`, such as
  // `$\pi(a|s)$`, stays whole only when it reads as LaTeX rather than currency.
  const cellProtected = protect(line, TABLE_CELL_INLINE_MATH, false)
  return protect(cellProtected, INLINE_MATH, true)
}

function protectMultilineInlineMath(
  lines: string[],
  tableRows: boolean[],
  hold: (segment: ProtectedMath) => string,
): string {
  const protect = (text: string) =>
    scanInlineMath(text, MULTILINE_INLINE_MATH, hold, (match, whole) => {
      const inner = match[1] ?? ''
      if (!inner.includes('\n')) return null
      const openingLine = whole.slice(whole.lastIndexOf('\n', match.index - 1) + 1, match.index)
      const inQuote = QUOTE_PREFIX.test(openingLine)
      if (!inQuote && /\n[ \t]*>/.test(inner)) return null
      const content = inQuote ? withoutQuotePrefixes(inner, match.index, whole) : inner
      const value = readInlineFormula(content, afterMatch(match, whole))
      return value === null ? null : { type: 'inline', value, source: match[0], raw: match[0] }
    })

  const segments: string[] = []
  let chunk: string[] = []
  lines.forEach((line, index) => {
    if (!tableRows[index]) {
      chunk.push(line)
      return
    }
    if (chunk.length) {
      segments.push(protect(chunk.join('\n')))
      chunk = []
    }
    // Table cells keep their own single-line formulas, so a table line splits multiline matching.
    segments.push(line)
  })
  if (chunk.length) segments.push(protect(chunk.join('\n')))
  return segments.join('\n')
}

export function protectMath(content: string): { text: string; math: ProtectedMath[] } {
  const math: ProtectedMath[] = []
  const hold = (segment: ProtectedMath) => {
    math.push(segment)
    return `\uE000${math.length - 1}\uE001`
  }
  const code: string[] = []
  const withoutCode = content.replace(CODE_SPAN, (span) => {
    code.push(span)
    return `\uE002${code.length - 1}\uE003`
  })

  const holdDisplay = (source: string, inner: string, offset: number, whole: string) => {
    const value = readDisplayFormula(withoutQuotePrefixes(inner, offset, whole))
    return value ? hold({ type: 'display', value, source, raw: source }) : source
  }

  // Each step only sees text that earlier steps left outside math, so LaTeX
  // inside a formula (`\\[4pt]`, `\begin{...}`) never reads as a new delimiter.
  const lines = withoutCode
    .replace(DISPLAY_MATH, holdDisplay)
    .replace(BRACKET_DISPLAY_MATH, holdDisplay)
    .replace(PAREN_INLINE_MATH, (source: string, inner: string) => {
      const value = stripLatexComments(inner).trim()
      return value ? hold({ type: 'inline', value, source, raw: source }) : source
    })
    .split('\n')
  const tableRows = findTableRows(lines)
  const lineProtected = lines.map((line, index) => protectInlineMath(line, tableRows[index], hold))
  const text = protectMultilineInlineMath(lineProtected, tableRows, hold)
    .replace(BARE_ENVIRONMENT, (source: string, _env: string, offset: number, whole: string) =>
      holdDisplay(source, source, offset, whole),
    )
    .replace(CODE_PLACEHOLDER, (_placeholder, index: string) => code[Number(index)])

  return { text, math }
}

/** The single formula covering the whole text, which editors keep as formula source. */
export function readFormulaSource(text: string): ProtectedMath | null {
  const { text: protectedText, math } = protectMath(text)
  const matches = protectedText.match(MATH_PLACEHOLDER) ?? []
  return matches.length === 1 && matches[0] === protectedText ? (math[0] ?? null) : null
}

/**
 * A formula opened on a blockquote line carries the quote marker on each
 * continuation line; those markers are markdown, not LaTeX.
 */
function withoutQuotePrefixes(inner: string, offset: number, whole: string): string {
  const openingLine = whole.slice(whole.lastIndexOf('\n', offset - 1) + 1, offset)
  if (!QUOTE_PREFIX.test(openingLine)) return inner
  return inner.replace(/\n[ \t]*(?:>[ \t]?)+/g, '\n')
}

function hasBalancedBraces(expr: string): boolean {
  let depth = 0
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    if (ch === '}') {
      depth -= 1
      if (depth < 0) return false
    }
  }
  return depth === 0
}

function hasTopLevelCjk(expr: string): boolean {
  let depth = 0
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
    else if (depth === 0 && /[一-鿿]/.test(ch)) return true
  }
  return false
}

const CJK_MATH_STRUCTURE = /\\[a-zA-Z]|[_^{}]|=/

function rendersLatex(normalized: string): boolean {
  if (!hasBalancedBraces(normalized)) return false
  try {
    // Use throwOnError: false -- accept anything KaTeX can attempt to render,
    // even if it produces warnings. This is more permissive than the previous
    // strict mode which rejected valid LaTeX with minor issues.
    const html = katex.renderToString(normalized, { throwOnError: false, displayMode: false })
    return html.length > 0
  } catch {
    return false
  }
}

export function isRenderableLatex(expr: string, tightInline = false): boolean {
  const normalized = stripLatexComments(expr).trim()
  if (!normalized) return false
  // CJK at the top level is a formula only as a tight inline `$…$` carrying LaTeX
  // structure or `=`; otherwise it is prose between two `$` signs.
  if (hasTopLevelCjk(normalized.replace(LATEX_TEXT_COMMAND, ''))) {
    if (!tightInline || !CJK_MATH_STRUCTURE.test(normalized)) return false
  }
  return rendersLatex(normalized)
}
