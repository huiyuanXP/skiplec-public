import type { MineruLayoutBlock } from '../services/api/types'
import { preprocessLatex } from '../components/ChatInterface/markdownComponents'

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, name: string) => {
    const lower = name.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    if (lower === 'nbsp') return ' '
    const codePoint = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10)
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity
  })
}

export function normalizeMineruLatexSource(source: string): string {
  const normalized = decodeHtmlEntities(source)
    .trim()
    .replace(/^\\(?:\(|\[)\s*/, '')
    .replace(/\s*\\(?:\)|\])$/, '')
    .replace(/\\\s+([@|])/g, '$1')
    .replace(/\.\s*\.\s*\./g, (match: string, offset: number, whole: string) =>
      /[A-Za-z]/.test(whole[offset + match.length] ?? '') ? '\\ldots ' : '\\ldots',
    )
    .replace(/\\(mathrm|text)\s*\{\s*([A-Za-z][A-Za-z\s]*?)\s*\}/g, (_, command: string, argument: string) => {
      const content = argument.trim()
      const parts = content.split(/\s+/)
      const normalized = parts.every((part) => part.length === 1) ? parts.join('') : content
      return `\\${command}{${normalized}}`
    })
    .replace(/\\([A-Za-z]+)\s+\{/g, '\\$1{')
    .replace(/\s*([_^])\s*\{\s*/g, '$1{')
    .replace(/\{\s+/g, '{')
    .replace(/\s+\}/g, '}')
    .trim()

  let braceDepth = 0
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]
    const previous = normalized[index - 1]
    if (previous === '\\') continue
    if (char === '{') braceDepth += 1
    if (char === '}') braceDepth = Math.max(0, braceDepth - 1)
  }
  return braceDepth > 0 && braceDepth <= 4 ? `${normalized}${'}'.repeat(braceDepth)}` : normalized
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface MathSegment {
  text: string
  math: boolean
}

function isEscapedAt(value: string, index: number): boolean {
  let backslashes = 0
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor -= 1) {
    backslashes += 1
  }
  return backslashes % 2 === 1
}

function splitMathSegments(value: string): MathSegment[] {
  const segments: MathSegment[] = []
  let textStart = 0
  let index = 0

  const addMath = (start: number, end: number): void => {
    if (start > textStart) segments.push({ text: value.slice(textStart, start), math: false })
    segments.push({ text: value.slice(start, end), math: true })
    textStart = end
    index = end
  }

  while (index < value.length) {
    if (value[index] !== '$' || isEscapedAt(value, index)) {
      index += 1
      continue
    }
    if (value[index + 1] === '$') {
      let cursor = index + 2
      let closed = false
      while (cursor < value.length) {
        if (value[cursor] === '$' && value[cursor + 1] === '$' && !isEscapedAt(value, cursor)) {
          addMath(index, cursor + 2)
          closed = true
          break
        }
        cursor += 1
      }
      if (!closed) index += 2
      continue
    }
    const opensWithSpace = /\s/.test(value[index + 1] ?? '')
    let cursor = index + 1
    let closed = false
    while (cursor < value.length) {
      const char = value[cursor]
      if (char === '\n') {
        let probe = cursor + 1
        while (probe < value.length && (value[probe] === ' ' || value[probe] === '\t' || value[probe] === '\r')) {
          probe += 1
        }
        if (probe < value.length && value[probe] === '\n') break
      }
      if (char === '$' && !isEscapedAt(value, cursor)) {
        const closesAfterNonSpace = !/\s/.test(value[cursor - 1] ?? '')
        const followedByDigit = /\d/.test(value[cursor + 1] ?? '')
        if (cursor > index + 1 && (closesAfterNonSpace || opensWithSpace) && !followedByDigit) {
          addMath(index, cursor + 1)
          closed = true
        }
        break
      }
      cursor += 1
    }
    if (!closed) index += 1
  }

  if (textStart < value.length) segments.push({ text: value.slice(textStart), math: false })
  return segments
}

function isInsideBareEnvironment(value: string, index: number): boolean {
  const stack: string[] = []
  const environmentPattern = /\\(begin|end)\s*\{\s*([A-Za-z*]+)\s*\}/g
  const prefix = value.slice(0, index)
  for (const match of prefix.matchAll(environmentPattern)) {
    const [, kind, name] = match
    if (kind === 'begin') stack.push(name)
    else if (stack[stack.length - 1] === name) stack.pop()
  }
  return stack.length > 0
}

function replaceAllFlexible(
  value: string,
  search: string,
  replacement: string,
  skipInsideEnvironment = false,
): string {
  const tokens = search.trim().split(/\s+/).filter(Boolean)
  if (!tokens.length) return value
  const pattern = new RegExp(tokens.map(escapeRegExp).join('\\s*'), 'g')
  return value.replace(pattern, (match: string, offset: number) =>
    skipInsideEnvironment && isInsideBareEnvironment(value, offset) ? match : replacement,
  )
}

function replaceOutsideExistingMath(
  value: string,
  search: string,
  replacement: string,
  skipInsideEnvironment = false,
): string {
  if (!value.includes('$')) return replaceAllFlexible(value, search, replacement, skipInsideEnvironment)

  return splitMathSegments(value)
    .map((segment) =>
      segment.math ? segment.text : replaceAllFlexible(segment.text, search, replacement, skipInsideEnvironment),
    )
    .join('')
}

function replaceRegexOutsideExistingMath(
  value: string,
  pattern: RegExp,
  replacement: (source: string) => string,
): string {
  return splitMathSegments(value)
    .map((segment) => (segment.math ? segment.text : segment.text.replace(pattern, replacement)))
    .join('')
}

function shouldRenderMineruSpanAsDisplay(span: NonNullable<MineruLayoutBlock['mathSpans']>[number]): boolean {
  return span.type === 'interline_equation' || /\\tag\s*\{/.test(span.text)
}

function shouldApplyMineruMathSpan(span: NonNullable<MineruLayoutBlock['mathSpans']>[number]): boolean {
  const source = span.text.trim()
  if (!source) return false
  if (/^[A-Za-z]$/.test(source)) return false
  if (source.length <= 3 && !/[\\_^{}=+\-*/<>()[\]\d]/.test(source)) return false
  return true
}

function applyMineruMathSpans(content: string, blocks: MineruLayoutBlock[]): string {
  const spans = blocks
    .flatMap((block) => block.mathSpans ?? [])
    .filter(shouldApplyMineruMathSpan)
    .filter((span) => span.text.trim().length > 0)
    .sort((a, b) => b.text.length - a.text.length)

  if (spans.length === 0) return content

  const seen = new Set<string>()
  let result = content
  for (const span of spans) {
    const source = span.text.trim()
    const dedupeKey = `${span.type}:${source}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    const latex = normalizeMineruLatexSource(source)
    const displayMode = shouldRenderMineruSpanAsDisplay(span)
    const replacement = displayMode ? `\n\n$$\n${latex}\n$$\n\n` : `$${latex}$`
    result = replaceOutsideExistingMath(result, source, replacement, true)
  }
  return result
}

function applyBareLatexBlocks(content: string): string {
  const withBlockEnvironments = replaceRegexOutsideExistingMath(
    content,
    /\\begin\s*\{\s*([A-Za-z*]+)\s*\}[\s\S]*?\\end\s*\{\s*\1\s*\}/g,
    (source) => `\n\n$$\n${normalizeMineruLatexSource(source)}\n$$\n\n`,
  )

  const withTaggedInlineMath = withBlockEnvironments.replace(
    /\$([^$\n]*\\tag\s*\{[^}]+\}[^$\n]*)\$/g,
    (_, source: string) => {
      return `\n\n$$\n${normalizeMineruLatexSource(source)}\n$$\n\n`
    },
  )

  let inDisplayMath = false
  const withTaggedLines = withTaggedInlineMath
    .split('\n')
    .map((line) => {
      const trimmed = line.trim()
      if (trimmed === '$$') {
        inDisplayMath = !inDisplayMath
        return line
      }
      if (inDisplayMath) return line
      if (!trimmed || trimmed.includes('$')) return line
      if (/\\tag\s*\{/.test(trimmed) && /\\[A-Za-z]+|[_^]\s*\{/.test(trimmed)) {
        return `$$\n${normalizeMineruLatexSource(trimmed)}\n$$`
      }
      return line
    })
    .join('\n')

  return withTaggedLines
}

function applyBareInlineLatex(content: string): string {
  const inlineCommandPattern =
    /\\(?:mathcal|mathbf|boldsymbol|mathrm|text|textit|textbf)\s*\{(?:[^{}]|\{[^{}]*\})+\}(?:\s*[_^]\s*\{[^}]+\})?|\\(?:sigma|tau)(?:\s*[_^]\s*\{[^}]+\})?/g

  let inDisplayMath = false
  return content
    .split('\n')
    .map((line) => {
      if (line.trim() === '$$') {
        inDisplayMath = !inDisplayMath
        return line
      }
      if (inDisplayMath) return line
      return replaceRegexOutsideExistingMath(
        line,
        inlineCommandPattern,
        (source) => `$${normalizeMineruLatexSource(source)}$`,
      )
    })
    .join('\n')
}

export function prepareMineruMathContent(content: string, blocks: MineruLayoutBlock[]): string {
  const withSpans = applyMineruMathSpans(preprocessLatex(content), blocks)
  return applyBareInlineLatex(applyBareLatexBlocks(withSpans))
}

export function prepareMineruTranslationContent(
  content: string,
  blocks: MineruLayoutBlock[] = [],
): string {
  const normalizedMath = splitMathSegments(content)
    .map((segment) => {
      if (!segment.math) return segment.text
      const raw = segment.text
      const isDisplay = raw.startsWith('$$') && raw.endsWith('$$')
      const inner = isDisplay ? raw.slice(2, -2) : raw.slice(1, -1)
      const latex = normalizeMineruLatexSource(inner)
      if (!latex) return raw
      if (isDisplay || /\\tag\s*\{/.test(latex)) {
        return `\n\n$$\n${latex}\n$$\n\n`
      }
      return `$${latex}$`
    })
    .join('')
  return prepareMineruMathContent(normalizedMath, blocks)
}
