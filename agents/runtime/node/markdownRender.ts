// Render checks for note markdown. Math delimiters follow the note renderer in
// frontend/utils/markdownConverter.ts (DISPLAY_MATH, INLINE_MATH, TABLE_CELL_INLINE_MATH);
// KaTeX with throwOnError decides whether a formula renders.
import katex from 'katex'

export interface MarkdownBlock {
  /** `b1`, `b2`, … in document order. */
  id: string
  text: string
  /** Newlines and blank lines after the block; `blocks.map(b => b.text + b.gap).join('')` is the document. */
  gap: string
}

type RenderIssueKind =
  | 'katex'
  | 'multiline_display_math'
  | 'odd_dollar'
  | 'leftover_delimiter'
  | 'unclosed_fence'
  | 'table_columns'

export interface RenderIssue {
  kind: RenderIssueKind
  message: string
  /** Exact text the issue refers to; for `katex` and `multiline_display_math` the formula with its delimiters. */
  source: string
}

export interface BlockIssue extends RenderIssue {
  block_id: string
}

export interface FormulaCheck {
  ok: boolean
  error: string
  mathml: string
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const CODE_SPAN = /`[^`\n]+`/g
const DISPLAY_MATH = /\$\$((?:(?!\n[ \t]*\n)[\s\S])+?)\$\$/g
const INLINE_MATH = /(?<![\\$])\$(?!\$)((?:\\.|[^\n$\\])+?)\$(?![$\d])/g
const TABLE_CELL_INLINE_MATH = /(?<![\\$])\$(?!\$)((?:\\.|[^\n$\\|])+?)\$(?![$\d])/g
const TABLE_DELIMITER_ROW = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/
const LEFTOVER_DELIMITER = /\\[()[\]]/
const STRAY_DOLLAR = /(?<!\\)\$(?!\d)/g

const isBlank = (line: string) => line.trim() === ''
const closesFence = (line: string, fence: string) =>
  new RegExp(`^ {0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`).test(line)
const countDisplayDelimiters = (lines: string[]) =>
  lines.reduce((count, line) => count + (line.replace(CODE_SPAN, '').match(/\$\$/g)?.length ?? 0), 0)

/** Split markdown into blank-line-separated blocks; a fence or an open `$$` keeps blank lines inside its block. */
export function splitBlocks(markdown: string): MarkdownBlock[] {
  const lines = markdown.split('\n')
  const blocks: MarkdownBlock[] = []
  let i = 0
  while (i < lines.length) {
    const start = i
    let fence: string | null = null
    while (i < lines.length) {
      const line = lines[i]
      if (fence) {
        const open = fence
        if (closesFence(line, open)) fence = null
        else if (isBlank(line) && !lines.slice(i + 1).some((next) => closesFence(next, open))) break
        i += 1
        continue
      }
      const open = FENCE_OPEN.exec(line)
      if (open) fence = open[1]
      else if (isBlank(line) && i > start && !continuesDisplayMath(lines, start, i)) break
      i += 1
    }
    const end = i
    while (i < lines.length && isBlank(lines[i])) i += 1
    const gap =
      i < lines.length
        ? '\n' +
          lines
            .slice(end, i)
            .map((line) => `${line}\n`)
            .join('')
        : end < lines.length
          ? '\n' + lines.slice(end).join('\n')
          : ''
    blocks.push({ id: `b${blocks.length + 1}`, text: lines.slice(start, end).join('\n'), gap })
  }
  return blocks
}

/** At blank line `i`: the block has an open `$$` and the next paragraph closes it. */
function continuesDisplayMath(lines: string[], start: number, i: number): boolean {
  if (countDisplayDelimiters(lines.slice(start, i)) % 2 === 0) return false
  let next = i
  while (next < lines.length && isBlank(lines[next])) next += 1
  let end = next
  while (end < lines.length && !isBlank(lines[end])) end += 1
  return countDisplayDelimiters(lines.slice(next, end)) % 2 === 1
}

function renderError(latex: string, displayMode: boolean): string {
  try {
    katex.renderToString(latex, { displayMode, throwOnError: true, strict: 'ignore' })
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const stripLatexComments = (latex: string) => latex.replace(/(?<!\\)%[^\n]*/g, '')
const blankOut = (text: string) => text.replace(/[^\n]/g, ' ')

/** Flag the lines of a block that belong to a GFM table. */
function tableRows(lines: string[]): boolean[] {
  const isTable = lines.some((line) => line.includes('|') && TABLE_DELIMITER_ROW.test(line))
  return lines.map((line) => isTable && line.includes('|'))
}

const cellCount = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').length

/** Check one block as the note renderer sees it. */
export function checkBlockText(text: string): RenderIssue[] {
  const issues: RenderIssue[] = []
  const lines = text.split('\n')

  // Fenced code is opaque; an unclosed fence is reported and the rest of the block masked.
  let fence: string | null = null
  let fenceLine = ''
  const prose = lines.map((line) => {
    if (fence) {
      if (closesFence(line, fence)) fence = null
      return blankOut(line)
    }
    const open = FENCE_OPEN.exec(line)
    if (!open) return line
    fence = open[1]
    fenceLine = line
    return blankOut(line)
  })
  if (fence) issues.push({ kind: 'unclosed_fence', message: `Code fence ${fence} is never closed`, source: fenceLine })

  let masked = prose.join('\n').replace(CODE_SPAN, blankOut)
  masked = masked.replace(DISPLAY_MATH, (source, inner: string) => {
    const latex = stripLatexComments(inner)
      .replace(/(?<!\\)\$/g, '')
      .trim()
    if (!latex) return source
    const error = renderError(latex, true)
    if (error) issues.push({ kind: 'katex', message: error, source })
    else if (inner.includes('\n'))
      issues.push({ kind: 'multiline_display_math', message: 'Display math must stay on one line', source })
    return blankOut(source)
  })

  const maskedLines = masked.split('\n')
  const rows = tableRows(maskedLines)
  masked = maskedLines
    .map((line, index) => {
      const check = (source: string, inner: string) => {
        const latex = stripLatexComments(rows[index] ? inner.replace(/\\\|/g, '|') : inner).trim()
        if (!latex) return source
        const error = renderError(latex, false)
        if (error) issues.push({ kind: 'katex', message: error, source })
        return blankOut(source)
      }
      return rows[index]
        ? line.replace(TABLE_CELL_INLINE_MATH, check).replace(INLINE_MATH, check)
        : line.replace(INLINE_MATH, check)
    })
    .join('\n')

  const leftover = LEFTOVER_DELIMITER.exec(masked)
  if (leftover)
    issues.push({
      kind: 'leftover_delimiter',
      message: 'Use $...$ or $$...$$ instead of \\(...\\) or \\[...\\]',
      source: leftover[0],
    })
  if (masked.includes('$$')) issues.push({ kind: 'odd_dollar', message: 'Unmatched $$ delimiter', source: '$$' })
  else if (masked.match(STRAY_DOLLAR))
    issues.push({ kind: 'odd_dollar', message: 'Unmatched $ delimiter (escape a literal dollar as \\$)', source: '$' })

  const tableCells = masked
    .split('\n')
    .filter((_line, index) => rows[index])
    .map((line) => cellCount(line.replace(/\\\|/g, '  ')))
  const mismatch = tableCells.findIndex((count) => count !== tableCells[0])
  if (mismatch > 0)
    issues.push({
      kind: 'table_columns',
      message: `Table row ${mismatch + 1} has ${tableCells[mismatch]} cells; the header has ${tableCells[0]}`,
      source: lines[rows.indexOf(true) + mismatch] ?? '',
    })
  return issues
}

/** Split and check a whole note. */
export function checkMarkdown(markdown: string): { blocks: MarkdownBlock[]; issues: BlockIssue[] } {
  const blocks = splitBlocks(markdown)
  return { blocks, issues: checkBlocks(blocks) }
}

/** Check each block on its own, keeping caller ids. */
export function checkBlocks(blocks: Pick<MarkdownBlock, 'id' | 'text'>[]): BlockIssue[] {
  return blocks.flatMap((block) => checkBlockText(block.text).map((issue) => ({ block_id: block.id, ...issue })))
}

/** Render standalone formulas; `mathml` carries KaTeX's MathML output for successful renders. */
export function checkFormulas(formulas: { latex: string; display: boolean }[]): FormulaCheck[] {
  return formulas.map(({ latex, display }) => {
    try {
      const mathml = katex.renderToString(latex, {
        displayMode: display,
        throwOnError: true,
        strict: 'ignore',
        output: 'mathml',
      })
      return { ok: true, error: '', mathml }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), mathml: '' }
    }
  })
}
