import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Editor, JSONContent } from '@tiptap/core'
import { markdownToEditorBlocks } from './markdownConverter'
import {
  deleteNodeAt,
  destroyEditors,
  documentOutline,
  expectNoPrivateUseCharacters,
  openEditor,
  save,
  topLevelNodes,
} from './noteSourceTestHelpers'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  },
)

afterEach(() => {
  destroyEditors()
  document.body.innerHTML = ''
})

function expectEditedReopens(saved: string, editor: Editor, label: string): void {
  expectNoPrivateUseCharacters(saved, label)
  expect(documentOutline(openEditor(saved)), `${label}\nsaved:\n${saved}`).toBe(documentOutline(editor))
}

function findTextSpan(editor: Editor, needle: string, occurrence = 0): { from: number; to: number } {
  let seen = 0
  let span: { from: number; to: number } | undefined
  editor.state.doc.descendants((node, pos) => {
    if (span || !node.isText || !node.text?.includes(needle)) return
    const index = node.text.indexOf(needle)
    if (seen === occurrence) span = { from: pos + index, to: pos + index + needle.length }
    seen += 1
  })
  expect(span, `missing text ${needle}`).toBeDefined()
  return span as { from: number; to: number }
}

function textblockSpan(editor: Editor, needle: string): { from: number; to: number } {
  let span: { from: number; to: number } | undefined
  editor.state.doc.descendants((node, pos) => {
    if (!span && node.isTextblock && node.textContent.includes(needle)) {
      span = { from: pos + 1, to: pos + 1 + node.content.size }
    }
  })
  expect(span, `missing textblock ${needle}`).toBeDefined()
  return span as { from: number; to: number }
}

function undo(editor: Editor): boolean {
  return pressKey(editor, 'z', { ctrlKey: true })
}

type Rng = () => number

function mulberry32(seed: number): Rng {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(rng: Rng, values: readonly T[]): T {
  return values[Math.floor(rng() * values.length)]
}

const VARIABLES = ['a', 'b', 'c', 'd', 'k', 'm', 'n', 'p', 'q', 'r', 's', 't', 'x', 'y', 'z'] as const
const NUMBERS = ['0', '1', '2', '3', '4', '5', '7', '9', '10', '12'] as const
const OPERATORS = ['+', '-', '\\times', '=', '\\le', '\\approx'] as const
const SUBSCRIPTS = ['t', 'i', 'j', '1', '2', 'n'] as const
const SUPERSCRIPTS = ['2', '3', 'n', 't'] as const
const PAIR_LEFT = ['a', 'b', 'd', 's', 'x', 'y'] as const
const PAIR_RIGHT = ['b', 'c', 't', '1', 'y', 'z'] as const

function baseAtom(rng: Rng): string {
  const roll = rng()
  if (roll < 0.14) return '(d+1)'
  if (roll < 0.26) return '(s_t)'
  if (roll < 0.36) return `[${pick(rng, PAIR_LEFT)},${pick(rng, PAIR_RIGHT)}]`
  if (roll < 0.52) return pick(rng, NUMBERS)
  const variable = pick(rng, VARIABLES)
  if (roll < 0.68) return `${variable}_{${pick(rng, SUBSCRIPTS)}}`
  if (roll < 0.78) return `${variable}^{${pick(rng, SUPERSCRIPTS)}}`
  return variable
}

function formulaGroup(rng: Rng, depth: number): string {
  if (depth <= 0) return baseAtom(rng)
  const roll = rng()
  if (roll < 0.34) return baseAtom(rng)
  if (roll < 0.5) return `(${formulaExpr(rng, depth - 1)})`
  if (roll < 0.6) return `((${formulaExpr(rng, depth - 1)}))`
  if (roll < 0.7) return `[${baseAtom(rng)},${formulaExpr(rng, depth - 1)}]`
  if (roll < 0.8) return `|${formulaExpr(rng, depth - 1)}|`
  if (roll < 0.9) return `\\{${formulaExpr(rng, depth - 1)}\\}`
  return `\\frac{${formulaExpr(rng, depth - 1)}}{${formulaExpr(rng, depth - 1)}}`
}

function formulaExpr(rng: Rng, depth: number): string {
  const count = 1 + Math.floor(rng() * 3)
  const pieces: string[] = []
  for (let index = 0; index < count; index += 1) {
    if (index > 0) pieces.push(pick(rng, OPERATORS))
    pieces.push(formulaGroup(rng, depth))
  }
  return pieces.join(' ')
}

function generatedFormula(rng: Rng): string {
  const roll = rng()
  if (roll < 0.2) {
    const inner = formulaExpr(rng, 1)
    return `(${inner}) ${pick(rng, OPERATORS)} (${inner})`
  }
  if (roll < 0.32) {
    const inner = formulaExpr(rng, 1)
    return `((${inner})) \\times ((${inner}))`
  }
  if (roll < 0.42) {
    const inner = formulaExpr(rng, 1)
    return `(${inner}) ${pick(rng, OPERATORS)} ${inner}`
  }
  return formulaExpr(rng, 2)
}

function normalizeFormula(latex: string): string {
  return latex.replace(/\r\n?/g, '\n').trim()
}

function editorFormulas(editor: Editor): string[] {
  const result: string[] = []
  const visit = (node: JSONContent) => {
    if (node.type === 'inlineMath') result.push(String(node.attrs?.latex ?? ''))
    node.content?.forEach(visit)
  }
  visit(editor.getJSON() as JSONContent)
  return result.map(normalizeFormula)
}

function buildFormulaNote(rng: Rng): { markdown: string; formulas: string[] } {
  const blocks: string[] = []
  const formulas: string[] = []
  const next = () => {
    const formula = generatedFormula(rng)
    formulas.push(formula)
    return formula
  }

  blocks.push(`段落开头 $${next()}$ 段落结尾`)
  blocks.push(`中文，$${next()}$。后文`)
  blocks.push(`word,$${next()}$. next`)
  {
    const left = next()
    const right = next()
    blocks.push(`圆括号 ($${left}$) 和方括号 [$${right}$]`)
  }
  blocks.push(`**加粗 $${next()}$ 结束**`)
  blocks.push(`[链接 $${next()}$](https://example.com/page)`)
  blocks.push(`代码 \`code\` $${next()}$ 之后`)
  blocks.push(`- 列表项 $${next()}$ 结尾`)
  blocks.push(`> 引用 $${next()}$ 结束`)
  {
    const formula = next()
    const escaped = formula.replace(/\|/g, '\\|')
    blocks.push(`| 名称 | 公式 |\n| --- | --- |\n| 甲 | $${escaped}$ |`)
  }
  blocks.push(`## 标题 $${next()}$ 结尾`)
  blocks.push(`$$${next()}$$`)
  {
    const first = generatedFormula(rng)
    const second = generatedFormula(rng)
    blocks.push(`$$\n${first} \\\\\n${second}\n$$`)
    formulas.push(`${first} \\\\\n${second}`)
  }

  return { markdown: blocks.join('\n\n'), formulas }
}

type BlockKind =
  | 'heading'
  | 'paragraph'
  | 'indented'
  | 'stars'
  | 'dashes'
  | 'ordered'
  | 'rich-list'
  | 'escaped'
  | 'table'
  | 'code'
  | 'quote'
  | 'quote-rich'
  | 'formula'

interface NoteBlock {
  kind: BlockKind
  markdown: string
  preserved?: string[]
  definitions?: string[]
  source?: string
  items?: string[]
  rows?: string[]
}

interface ReferenceCounter {
  count: number
}

const REFERENCE_TEXTS = ['文字', '链接', '资料', '参考'] as const

function nextReference(rng: Rng, references: ReferenceCounter): { link: string; definition: string } {
  const index = references.count
  references.count += 1
  const label = index === 0 ? 'ref' : `ref${index + 1}`
  const text = pick(rng, REFERENCE_TEXTS)
  return {
    link: `[${text}][${label}]`,
    definition: `[${label}]: https://example.com/${label}`,
  }
}

function blockContext(kind: BlockKind): 'paragraph' | 'list' | 'quote' | null {
  if (kind === 'paragraph') return 'paragraph'
  if (listGroup(kind) !== null) return 'list'
  if (kind === 'quote' || kind === 'quote-rich') return 'quote'
  return null
}

const BLOCK_KINDS: readonly BlockKind[] = [
  'heading',
  'paragraph',
  'indented',
  'stars',
  'dashes',
  'ordered',
  'rich-list',
  'escaped',
  'table',
  'code',
  'quote',
  'quote-rich',
  'formula',
]
// The generator keeps to notes Markdown can hold: one paragraph per table cell,
// deletions and splits inside one cell, no literal `*` in prose, and no `$5`
// next to `$X_MAX` (noteMath reads those as one formula across lines on load).
const WORDS = [
  '笔记',
  '公式',
  '阅读',
  '整理',
  'study',
  'note',
  'formula',
  'result',
  'value',
  'method',
  'topic',
  'summary',
  '\\$10',
  '$x+1$',
  '📚',
] as const
const COLUMN_NAMES = ['甲', '乙', '丙', '丁'] as const
const ALIGNMENTS = [':---', ':---:', '---:'] as const
const CITATION = '<span data-citation="" data-hash="cc81d06e" data-page="3" data-label="p.3"></span>'
const PARAGRAPH_PREFIXES = ['**粗体**', '*斜体*', '<u>下划线</u>', '`code`'] as const

function words(rng: Rng, count: number): string {
  const parts: string[] = []
  for (let index = 0; index < count; index += 1) parts.push(pick(rng, WORDS))
  return parts.join(' ')
}

function listGroup(kind: BlockKind | null): 'unordered' | 'ordered' | null {
  if (kind === null) return null
  if (kind === 'stars' || kind === 'dashes') return 'unordered'
  if (kind === 'ordered' || kind === 'rich-list') return 'ordered'
  return null
}

function conflictsWithList(left: BlockKind | null, right: BlockKind | null): boolean {
  const leftGroup = listGroup(left)
  return leftGroup !== null && leftGroup === listGroup(right)
}

function kindConflict(left: BlockKind | null, right: BlockKind | null): boolean {
  if (conflictsWithList(left, right)) return true
  return (listGroup(left) !== null && right === 'indented') || (left === 'indented' && listGroup(right) !== null)
}

function makeHeading(rng: Rng): NoteBlock {
  const level = 1 + Math.floor(rng() * 3)
  return { kind: 'heading', markdown: `${'#'.repeat(level)} ${words(rng, 2)}` }
}

function makeParagraph(rng: Rng, references: ReferenceCounter, includeReference: boolean): NoteBlock {
  let text = `笔记 ${words(rng, 2 + Math.floor(rng() * 2))}`
  const definitions: string[] = []
  if (includeReference) {
    const reference = nextReference(rng, references)
    text += ` 见 ${reference.link}`
    definitions.push(reference.definition)
  }
  const shape = rng()
  if (shape < 0.16) {
    text = `${CITATION} ${text}`
  } else if (shape < 0.3) {
    const [head, ...rest] = text.split(' ')
    text = `${head} ${CITATION} ${rest.join(' ')}`
  } else if (shape < 0.42) {
    text = `${pick(rng, PARAGRAPH_PREFIXES)}${text}`
  } else if (shape < 0.52) {
    return {
      kind: 'paragraph',
      markdown: `$x$\\(y\\) ${text}`,
      definitions: definitions.length ? definitions : undefined,
    }
  }
  if (rng() < 0.3) {
    return {
      kind: 'paragraph',
      markdown: `${text} $x+${1 + Math.floor(rng() * 4)}$ 结束`,
      definitions: definitions.length ? definitions : undefined,
    }
  }
  return { kind: 'paragraph', markdown: text, definitions: definitions.length ? definitions : undefined }
}

function makeIndentedParagraph(rng: Rng): NoteBlock {
  const spaces = ' '.repeat(1 + Math.floor(rng() * 3))
  return { kind: 'indented', markdown: `${spaces}${words(rng, 2)}` }
}

function makeRichList(rng: Rng, references: ReferenceCounter, includeReference: boolean): NoteBlock {
  let item = words(rng, 2)
  const definitions: string[] = []
  if (includeReference) {
    const reference = nextReference(rng, references)
    item += ` 见 ${reference.link}`
    definitions.push(reference.definition)
  }
  const first = simpleDisplayExpression(rng)
  const second = simpleDisplayExpression(rng)
  const subitems = [words(rng, 1), words(rng, 1)]
  const intro = words(rng, 2)
  const indent = rng() < 0.5 ? '   ' : '\t'
  const itemLine = `1. ${item}`
  const formulaLines = ['$$', `${first} \\\\`, second, '$$'].map((line) => indent + line)
  const introLine = indent + intro
  const compact = rng() < 0.5
  const subitemLines = subitems.map((subitem) => `${indent}* ${subitem}`)
  const markdownParts = [itemLine, '', ...formulaLines, '', introLine]
  if (!compact) markdownParts.push('')
  markdownParts.push(...subitemLines)
  return {
    kind: 'rich-list',
    markdown: markdownParts.join('\n'),
    definitions: definitions.length ? definitions : undefined,
    preserved: [`${itemLine}\n`],
  }
}

function makeListBlock(
  rng: Rng,
  kind: 'stars' | 'dashes' | 'ordered',
  references: ReferenceCounter,
  includeReference: boolean,
): NoteBlock {
  const count = 2 + Math.floor(rng() * 2)
  const referenceIndex = includeReference ? Math.floor(rng() * count) : -1
  const definitions: string[] = []
  const lines: string[] = []
  for (let index = 0; index < count; index += 1) {
    let content = words(rng, 2)
    if (index === referenceIndex) {
      const reference = nextReference(rng, references)
      content += ` 见 ${reference.link}`
      definitions.push(reference.definition)
    }
    if (kind === 'stars') lines.push(`* ${content}`)
    else if (kind === 'dashes') lines.push(`- ${content}`)
    else lines.push(`${index + 1}) ${content}`)
  }
  return { kind, markdown: lines.join('\n'), items: lines, definitions: definitions.length ? definitions : undefined }
}

function makeTable(rng: Rng): NoteBlock {
  const columnCount = 2 + Math.floor(rng() * 3)
  const headerCells: string[] = []
  const delimiterCells: string[] = []
  for (let index = 0; index < columnCount; index += 1) {
    headerCells.push(`列${COLUMN_NAMES[index % COLUMN_NAMES.length]}`)
    delimiterCells.push(pick(rng, ALIGNMENTS))
  }
  const lines = [`| ${headerCells.join(' | ')} |`, `| ${delimiterCells.join(' | ')} |`]
  const rowCount = 1 + Math.floor(rng() * 2)
  for (let row = 0; row < rowCount; row += 1) {
    const cells = Array.from({ length: columnCount }, () => pick(rng, WORDS))
    lines.push(`| ${cells.join(' | ')} |`)
  }
  return { kind: 'table', markdown: lines.join('\n'), rows: [lines[0], ...lines.slice(2)] }
}

function makeCode(rng: Rng): NoteBlock {
  const language = pick(rng, ['ts', 'js', 'python', 'text', ''])
  const variable = pick(rng, ['x', 'y', 'value', 'total'])
  const lines = [`const ${variable} = ${Math.floor(rng() * 20)}`]
  if (rng() < 0.5) lines.push(`console.log(${variable})`)
  return { kind: 'code', markdown: `\`\`\`${language}\n${lines.join('\n')}\n\`\`\`` }
}

function makeQuote(rng: Rng, references: ReferenceCounter, includeReference: boolean): NoteBlock {
  let line = `引用 ${words(rng, 2)}`
  const definitions: string[] = []
  if (includeReference) {
    const reference = nextReference(rng, references)
    line += ` 见 ${reference.link}`
    definitions.push(reference.definition)
  }
  return {
    kind: 'quote',
    markdown: rng() < 0.5 ? `>${line}` : `> ${line}`,
    definitions: definitions.length ? definitions : undefined,
  }
}

function makeRichQuote(rng: Rng, references: ReferenceCounter, includeReference: boolean): NoteBlock {
  const texts = [words(rng, 2), words(rng, 2), words(rng, 2)]
  const definitions: string[] = []
  if (includeReference) {
    const target = Math.floor(rng() * texts.length)
    const reference = nextReference(rng, references)
    texts[target] += ` 见 ${reference.link}`
    definitions.push(reference.definition)
  }
  const [firstText, secondText, listIntro] = texts
  const firstFormula = simpleDisplayExpression(rng)
  const secondFormula = simpleDisplayExpression(rng)
  const subitems = [words(rng, 1), words(rng, 1)]
  const compact = rng() < 0.5
  const body = [
    firstText,
    '',
    secondText,
    '',
    '$$',
    `${firstFormula} \\\\`,
    secondFormula,
    '$$',
    '',
    listIntro,
    ...(compact ? [] : ['']),
    `* ${subitems[0]}`,
    `* ${subitems[1]}`,
  ]
  const tight = rng() < 0.5
  const lines = body.map((line) => (line ? (tight ? `>${line}` : `> ${line}`) : '>'))
  const subitemStart = body.length - 2
  return {
    kind: 'quote-rich',
    markdown: lines.join('\n'),
    definitions: definitions.length ? definitions : undefined,
    preserved: [
      `${lines[1]}\n${lines[2]}\n${lines[3]}\n`,
      `${lines[4]}\n${lines[5]}\n${lines[6]}\n${lines[7]}\n`,
      `${lines[subitemStart]}\n${lines[subitemStart + 1]}`,
    ],
  }
}

function simpleDisplayExpression(rng: Rng): string {
  const roll = rng()
  if (roll < 0.5) return `${pick(rng, VARIABLES)} = ${pick(rng, VARIABLES)} + ${pick(rng, NUMBERS)}`
  if (roll < 0.75) return `\\frac{${pick(rng, VARIABLES)}}{${pick(rng, VARIABLES)}} \\le ${pick(rng, NUMBERS)}`
  return `(${pick(rng, VARIABLES)} + ${pick(rng, NUMBERS)}) \\times ${pick(rng, VARIABLES)}`
}

function makeFormulaBlock(rng: Rng): NoteBlock {
  const first = simpleDisplayExpression(rng)
  const second = simpleDisplayExpression(rng)
  return { kind: 'formula', markdown: `$$\n${first} \\\\\n${second}\n$$` }
}

function makeBlock(rng: Rng, kind: BlockKind, references: ReferenceCounter, includeReference: boolean): NoteBlock {
  switch (kind) {
    case 'heading':
      return makeHeading(rng)
    case 'paragraph':
      return makeParagraph(rng, references, includeReference)
    case 'indented':
      return makeIndentedParagraph(rng)
    case 'stars':
    case 'dashes':
    case 'ordered':
      return makeListBlock(rng, kind, references, includeReference)
    case 'rich-list':
      return makeRichList(rng, references, includeReference)
    case 'escaped':
      return { kind: 'escaped', markdown: `1\\. ${words(rng, 2)}` }
    case 'table':
      return makeTable(rng)
    case 'code':
      return makeCode(rng)
    case 'quote':
      return makeQuote(rng, references, includeReference)
    case 'quote-rich':
      return makeRichQuote(rng, references, includeReference)
    case 'formula':
      return makeFormulaBlock(rng)
  }
}

function shuffle<T>(rng: Rng, values: T[]): void {
  for (let index = values.length - 1; index > 0; index -= 1) {
    const target = Math.floor(rng() * (index + 1))
    ;[values[index], values[target]] = [values[target], values[index]]
  }
}

function hasAdjacentConflict(kinds: readonly BlockKind[]): boolean {
  for (let index = 1; index < kinds.length; index += 1) {
    if (kindConflict(kinds[index - 1], kinds[index])) return true
  }
  return false
}

function contentDescriptors(markdown: string, definitions: readonly string[]): string[] {
  const suffix = definitions.length ? `\n\n${definitions.join('\n')}` : ''
  return markdownToEditorBlocks(`${markdown}${suffix}`, '/files/')
    .filter((block) => block.html.trim())
    .map((block) => block.html.trim())
}

function makeNote(rng: Rng): { source: string; blocks: NoteBlock[] } {
  const count = 10 + Math.floor(rng() * 4)
  const kinds: BlockKind[] = [
    'heading',
    'indented',
    'paragraph',
    'stars',
    'table',
    'quote-rich',
    'formula',
    'rich-list',
    'code',
    'quote',
  ]
  while (kinds.length < count) {
    let candidate = pick(rng, BLOCK_KINDS)
    while (kindConflict(kinds[kinds.length - 1], candidate)) candidate = pick(rng, BLOCK_KINDS)
    kinds.push(candidate)
  }
  for (let attempt = 0; attempt < 200 && hasAdjacentConflict(kinds); attempt += 1) shuffle(rng, kinds)
  expect(hasAdjacentConflict(kinds)).toBe(false)

  const referenced = new Set<number>()
  for (const context of ['paragraph', 'list', 'quote'] as const) {
    const candidates = kinds.flatMap((kind, index) => (blockContext(kind) === context ? [index] : []))
    if (candidates.length) referenced.add(pick(rng, candidates))
  }

  const references: ReferenceCounter = { count: 0 }
  const blocks = kinds.map((kind, index) =>
    makeBlock(rng, kind, references, referenced.has(index) || (blockContext(kind) !== null && rng() < 0.12)),
  )
  const allDefinitions = blocks.flatMap((block) => block.definitions ?? [])

  const endDefinitions: string[] = []
  for (const block of blocks) {
    if (!block.definitions?.length) continue
    const immediate: string[] = []
    for (const definition of block.definitions) {
      if (rng() < 0.5) endDefinitions.push(definition)
      else immediate.push(definition)
    }
    block.definitions = immediate.length ? immediate : undefined
  }

  const units = blocks.map((block) => {
    const immediate = block.definitions?.length ? `\n\n${block.definitions.join('\n')}` : ''
    const unit = block.markdown + immediate
    block.source = unit
    return unit
  })
  if (endDefinitions.length) {
    units[units.length - 1] += `\n\n${endDefinitions.join('\n')}`
    blocks[blocks.length - 1].source = units[units.length - 1]
  }

  const descriptorCache = new Map<string, string[]>()
  const descriptorsOf = (markdown: string) => {
    let descriptors = descriptorCache.get(markdown)
    if (!descriptors) {
      descriptors = contentDescriptors(markdown, allDefinitions)
      descriptorCache.set(markdown, descriptors)
    }
    return descriptors
  }
  const chooseSeparator = (left: string, right: string): string => {
    if (rng() < 0.5) {
      const combined = contentDescriptors(`${left}\n${right}`, allDefinitions)
      const expected = [...descriptorsOf(left), ...descriptorsOf(right)]
      if (combined.length === expected.length && combined.every((value, index) => value === expected[index])) {
        return '\n'
      }
    }
    return '\n'.repeat(2 + Math.floor(rng() * 3))
  }

  let source = units[0] ?? ''
  for (let index = 1; index < units.length; index += 1) {
    source += chooseSeparator(units[index - 1], units[index]) + units[index]
  }
  source += '\n'.repeat(Math.floor(rng() * 3))
  return { source, blocks }
}

type EditKind =
  | 'insert-text'
  | 'delete-block'
  | 'copy-block'
  | 'edit-list-item'
  | 'edit-table-cell'
  | 'edit-quote-paragraph'
  | 'edit-nested-subitem'
  | 'insert-new'

const EDIT_KINDS: readonly EditKind[] = [
  'insert-text',
  'delete-block',
  'copy-block',
  'edit-list-item',
  'edit-table-cell',
  'edit-quote-paragraph',
  'edit-nested-subitem',
  'insert-new',
]

interface EditOutcome {
  affected: Set<number>
  description: string
  preserved?: string[]
}

function insertTopLevelNode(editor: Editor, slot: number, node: ReturnType<Editor['schema']['nodeFromJSON']>): void {
  const nodes = topLevelNodes(editor)
  const pos = slot < nodes.length ? nodes[slot].pos : editor.state.doc.content.size
  editor.view.dispatch(editor.state.tr.insert(pos, node))
}

function validSlotsForList(blocks: readonly NoteBlock[], group: 'unordered' | 'ordered'): number[] {
  const kind: BlockKind = group === 'unordered' ? 'stars' : 'ordered'
  const slots: number[] = []
  for (let slot = 0; slot <= blocks.length; slot += 1) {
    const before = slot > 0 ? blocks[slot - 1].kind : null
    const after = slot < blocks.length ? blocks[slot].kind : null
    if (kindConflict(kind, before) || kindConflict(kind, after)) continue
    slots.push(slot)
  }
  return slots
}

function appendParagraphBlock(editor: Editor, blocks: readonly NoteBlock[], rng: Rng, index: number): void {
  const text = index >= 0 ? '改' : `新增段落${Math.floor(rng() * 1000)}`
  if (index >= 0) {
    const node = topLevelNodes(editor)[index]
    editor.view.dispatch(editor.state.tr.insertText(text, node.pos + node.size - 1))
    return
  }
  const slot = Math.floor(rng() * (blocks.length + 1))
  const paragraph = editor.schema.nodes.paragraph.create(null, editor.schema.text(text))
  insertTopLevelNode(editor, slot, paragraph)
}

function applyEdit(editor: Editor, blocks: readonly NoteBlock[], rng: Rng, kind: EditKind): EditOutcome {
  if (kind === 'insert-text') {
    const candidates = blocks.flatMap((block, index) => (block.kind === 'paragraph' ? [index] : []))
    const index = pick(rng, candidates)
    appendParagraphBlock(editor, blocks, rng, index)
    return { affected: new Set([index]), description: `insert text in block ${index}` }
  }

  if (kind === 'delete-block') {
    const candidates = blocks.flatMap((_block, index) => {
      const before = index > 0 ? blocks[index - 1].kind : null
      const after = index + 1 < blocks.length ? blocks[index + 1].kind : null
      return kindConflict(before, after) ? [] : [index]
    })
    const index = pick(rng, candidates)
    deleteNodeAt(editor, index)
    return { affected: new Set([index]), description: `delete block ${index} (${blocks[index].kind})` }
  }

  if (kind === 'copy-block') {
    const copyable = blocks.flatMap((block, index) => (block.kind === 'rich-list' ? [] : [index]))
    let sourceIndex = pick(rng, copyable)
    let targetSlots: number[] = []
    const slotsFor = (sourceKind: BlockKind) => {
      const slots: number[] = []
      for (let slot = 0; slot <= blocks.length; slot += 1) {
        const before = slot > 0 ? blocks[slot - 1].kind : null
        const after = slot < blocks.length ? blocks[slot].kind : null
        if (kindConflict(sourceKind, before) || kindConflict(sourceKind, after)) continue
        slots.push(slot)
      }
      return slots
    }
    targetSlots = slotsFor(blocks[sourceIndex].kind)
    if (!targetSlots.length) {
      const nonList = blocks.flatMap((block, index) => (listGroup(block.kind) === null ? [index] : []))
      sourceIndex = pick(rng, nonList)
      targetSlots = slotsFor(blocks[sourceIndex].kind)
    }
    const sourceKind = blocks[sourceIndex].kind
    const slot = pick(rng, targetSlots)
    const sourceNode = topLevelNodes(editor)[sourceIndex].node
    insertTopLevelNode(editor, slot, sourceNode.copy(sourceNode.content))
    return { affected: new Set(), description: `copy block ${sourceIndex} (${sourceKind}) to slot ${slot}` }
  }

  if (kind === 'edit-list-item') {
    const candidates = blocks.flatMap((block, index) => (listGroup(block.kind) !== null ? [index] : []))
    const index = pick(rng, candidates)
    const list = topLevelNodes(editor)[index]
    const targets: Array<{ at: number; item: number }> = []
    let itemIndex = 0
    list.node.forEach((item, offset) => {
      const start = list.pos + 1 + offset
      item.descendants((node, rel) => {
        if (node.isTextblock && node.type.name === 'paragraph' && node.textContent.trim()) {
          targets.push({ at: start + 1 + rel + node.nodeSize - 1, item: itemIndex })
        }
      })
      itemIndex += 1
    })
    if (!targets.length) throw new Error(`list ${index} has no text item`)
    const target = pick(rng, targets)
    editor.view.dispatch(editor.state.tr.insertText('改', target.at))
    const items = blocks[index].items
    return {
      affected: new Set([index]),
      description: `edit list item in block ${index}`,
      preserved: items?.filter((_, position) => position !== target.item),
    }
  }

  if (kind === 'edit-table-cell') {
    const candidates = blocks.flatMap((block, index) => (block.kind === 'table' ? [index] : []))
    const index = pick(rng, candidates)
    const table = topLevelNodes(editor)[index]
    const targets: number[] = []
    editor.state.doc.descendants((node, pos) => {
      if (
        pos > table.pos &&
        pos < table.pos + table.size &&
        node.isTextblock &&
        node.type.name === 'paragraph' &&
        node.textContent.trim()
      ) {
        targets.push(pos + node.nodeSize - 1)
      }
    })
    if (!targets.length) throw new Error(`table ${index} has no text cell`)
    const target = pick(rng, targets)
    const rowRanges: Array<{ start: number; end: number; line: number }> = []
    let bodyLine = 1
    table.node.forEach((section, sectionOffset) => {
      const sectionStart = table.pos + 1 + sectionOffset
      if (section.type.name === 'noteTableHead') {
        section.forEach((row, rowOffset) => {
          const start = sectionStart + 1 + rowOffset
          rowRanges.push({ start, end: start + row.nodeSize, line: 0 })
        })
      } else if (section.type.name === 'noteTableBody') {
        section.forEach((row, rowOffset) => {
          const start = sectionStart + 1 + rowOffset
          rowRanges.push({ start, end: start + row.nodeSize, line: bodyLine })
          bodyLine += 1
        })
      }
    })
    const editedLine = rowRanges.find((range) => target >= range.start && target < range.end)?.line
    editor.view.dispatch(editor.state.tr.insertText('改', target))
    const rows = blocks[index].rows ?? []
    return {
      affected: new Set([index]),
      description: `edit table cell in block ${index}`,
      preserved: editedLine === undefined ? undefined : rows.filter((_, line) => line !== editedLine),
    }
  }

  if (kind === 'edit-quote-paragraph') {
    const candidates = blocks.flatMap((block, index) => (block.kind === 'quote-rich' ? [index] : []))
    const index = pick(rng, candidates)
    const quote = topLevelNodes(editor)[index]
    const targets: number[] = []
    editor.state.doc.descendants((node, pos) => {
      if (
        pos > quote.pos &&
        pos < quote.pos + quote.size &&
        node.type.name === 'paragraph' &&
        node.textContent.trim()
      ) {
        targets.push(pos + node.nodeSize - 1)
      }
    })
    if (!targets.length) throw new Error(`quote ${index} has no text paragraph`)
    editor.view.dispatch(editor.state.tr.insertText('改', targets[0]))
    return {
      affected: new Set([index]),
      description: `edit paragraph in quote block ${index}`,
      preserved: blocks[index].preserved ?? [],
    }
  }

  if (kind === 'edit-nested-subitem') {
    const candidates = blocks.flatMap((block, index) => (block.kind === 'rich-list' ? [index] : []))
    const index = pick(rng, candidates)
    const list = topLevelNodes(editor)[index]
    const targets: number[] = []
    editor.state.doc.descendants((node, pos) => {
      if (pos > list.pos && pos < list.pos + list.size && node.type.name === 'paragraph') {
        targets.push(pos + node.nodeSize - 1)
      }
    })
    if (targets.length < 2) throw new Error(`rich list ${index} has no nested subitem`)
    editor.view.dispatch(editor.state.tr.insertText('改', targets[targets.length - 1]))
    return {
      affected: new Set([index]),
      description: `edit nested subitem in rich list ${index}`,
      preserved: blocks[index].preserved ?? [],
    }
  }

  const wantsList = rng() < 0.5
  if (!wantsList) {
    const text = `新增段落${Math.floor(rng() * 1000)}`
    const slot = Math.floor(rng() * (blocks.length + 1))
    const paragraph = editor.schema.nodes.paragraph.create(null, editor.schema.text(text))
    insertTopLevelNode(editor, slot, paragraph)
    return { affected: new Set(), description: `insert paragraph at slot ${slot}` }
  }

  const group = rng() < 0.5 ? 'unordered' : 'ordered'
  const slots = validSlotsForList(blocks, group)
  if (!slots.length) {
    const text = `新增段落${Math.floor(rng() * 1000)}`
    const slot = Math.floor(rng() * (blocks.length + 1))
    const paragraph = editor.schema.nodes.paragraph.create(null, editor.schema.text(text))
    insertTopLevelNode(editor, slot, paragraph)
    return { affected: new Set(), description: `insert paragraph at slot ${slot}` }
  }
  const slot = pick(rng, slots)
  const first = editor.schema.nodes.listItem.create(
    null,
    editor.schema.nodes.paragraph.create(null, editor.schema.text(`新增列表项${Math.floor(rng() * 1000)}`)),
  )
  const items = [first]
  if (rng() < 0.5) {
    items.push(
      editor.schema.nodes.listItem.create(
        null,
        editor.schema.nodes.paragraph.create(null, editor.schema.text(`第二列表项${Math.floor(rng() * 1000)}`)),
      ),
    )
  }
  const listNode =
    group === 'unordered'
      ? editor.schema.nodes.bulletList.create(null, items)
      : editor.schema.nodes.orderedList.create(null, items)
  insertTopLevelNode(editor, slot, listNode)
  return { affected: new Set(), description: `insert ${group} list at slot ${slot}` }
}

function pressKey(editor: Editor, key: string, options: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key, ...options })
  return editor.view.someProp('handleKeyDown', (handler) => handler(editor.view, event)) ?? false
}

function isTableCellBlock(block: StructuralTextblock): boolean {
  return block.container.startsWith('noteTableCell:') || block.container.startsWith('noteTableHeader:')
}

interface StructuralTextblock {
  pos: number
  start: number
  end: number
  type: string
  container: string
}

function structuralTextblocks(editor: Editor): StructuralTextblock[] {
  const blocks: StructuralTextblock[] = []
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock || node.type.name === 'codeBlock') return
    const $pos = editor.state.doc.resolve(pos + 1)
    let container = 'doc'
    for (let depth = $pos.depth; depth > 0; depth -= 1) {
      const name = $pos.node(depth).type.name
      if (
        name === 'listItem' ||
        name === 'blockquote' ||
        name === 'details' ||
        name === 'noteTableCell' ||
        name === 'noteTableHeader'
      ) {
        container = `${name}:${$pos.start(depth) - 1}`
        break
      }
    }
    blocks.push({ pos, start: pos + 1, end: pos + 1 + node.content.size, type: node.type.name, container })
  })
  return blocks
}

function deleteRandomSelection(editor: Editor, rng: Rng): string | null {
  const groups = new Map<string, StructuralTextblock[]>()
  for (const block of structuralTextblocks(editor)) {
    const blocks = groups.get(block.container) ?? []
    if (blocks.length && isTableCellBlock(block)) continue
    blocks.push(block)
    groups.set(block.container, blocks)
  }
  const allChoices = Array.from(groups.entries()).filter(([, blocks]) =>
    blocks.some((block) => block.end > block.start),
  )
  if (!allChoices.length) return null
  const multiChoices = allChoices.filter(([, blocks]) => blocks.length >= 2)
  const choices = multiChoices.length && rng() < 0.8 ? multiChoices : allChoices
  const [container, blocks] = pick(rng, choices)
  const useTwoBlocks = blocks.length >= 2 && rng() < 0.85
  let from: number
  let to: number
  if (useTwoBlocks) {
    const firstIndex = Math.floor(rng() * (blocks.length - 1))
    const secondIndex = firstIndex + 1 + Math.floor(rng() * (blocks.length - firstIndex - 1))
    const first = blocks[firstIndex]
    const second = blocks[secondIndex]
    const edge = (block: StructuralTextblock): number => {
      const roll = rng()
      if (roll < 0.4) return block.start
      if (roll < 0.8) return block.end
      return block.start + Math.floor(rng() * (block.end - block.start + 1))
    }
    from = edge(first)
    to = edge(second)
    if (from > to) [from, to] = [to, from]
  } else {
    const block = pick(rng, blocks)
    const span = block.end - block.start
    if (span < 1) return null
    const first = block.start + Math.floor(rng() * (span + 1))
    let second = block.start + Math.floor(rng() * (span + 1))
    if (first === second) second = block.start + ((second - block.start + 1) % (span + 1))
    from = Math.min(first, second)
    to = Math.max(first, second)
  }
  if (from === to) return null
  editor.view.dispatch(editor.state.tr.delete(from, to))
  return `delete ${to - from} positions in ${container}`
}

function insertRandomHardBreak(editor: Editor, rng: Rng): string | null {
  const blocks = structuralTextblocks(editor).filter((block) => block.type === 'paragraph' && !isTableCellBlock(block))
  if (!blocks.length) return null
  const block = pick(rng, blocks)
  let at = block.start
  let where = 'start'
  if (block.end - block.start >= 2 && rng() < 0.5) {
    at = block.start + 1 + Math.floor(rng() * (block.end - block.start - 1))
    where = 'middle'
  }
  editor.commands.setTextSelection(at)
  const before = editor.state.doc
  if (!pressKey(editor, 'Enter', { shiftKey: true }) || editor.state.doc.eq(before)) return null
  return `Shift-Enter at ${where} of paragraph ${block.pos}`
}

function splitRandomBlock(editor: Editor, rng: Rng): string | null {
  const blocks = structuralTextblocks(editor).filter((block) => !isTableCellBlock(block))
  if (!blocks.length) return null
  const block = pick(rng, blocks)
  const at = block.start + Math.floor(rng() * (block.end - block.start + 1))
  editor.commands.setTextSelection(at)
  const before = editor.state.doc
  if (!pressKey(editor, 'Enter') || editor.state.doc.eq(before)) return null
  return `Enter in ${block.type} at ${at}`
}

function joinRandomBackward(editor: Editor, rng: Rng): string | null {
  const blocks = structuralTextblocks(editor).filter((block) => block.pos > 0 && !isTableCellBlock(block))
  for (let attempt = 0; attempt < 12 && blocks.length; attempt += 1) {
    const block = pick(rng, blocks)
    editor.commands.setTextSelection(block.start)
    const before = editor.state.doc
    if (pressKey(editor, 'Backspace') && !editor.state.doc.eq(before)) {
      return `Backspace at start of ${block.type} ${block.pos}`
    }
  }
  return null
}

function joinRandomForward(editor: Editor, rng: Rng): string | null {
  const blocks = structuralTextblocks(editor).filter(
    (block) => !isTableCellBlock(block) && block.pos < editor.state.doc.content.size,
  )
  for (let attempt = 0; attempt < 12 && blocks.length; attempt += 1) {
    const block = pick(rng, blocks)
    editor.commands.setTextSelection(block.end)
    const before = editor.state.doc
    if (pressKey(editor, 'Delete') && !editor.state.doc.eq(before)) {
      return `Delete at end of ${block.type} ${block.pos}`
    }
  }
  return null
}

function moveRandomListItem(editor: Editor, rng: Rng, direction: 'sink' | 'lift'): string | null {
  const items: Array<{ pos: number; at: number }> = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'listItem') return
    let at = -1
    node.descendants((child, childPos) => {
      if (at < 0 && child.isTextblock) at = pos + 1 + childPos + 1
    })
    if (at >= 0) items.push({ pos, at })
  })
  for (let attempt = 0; attempt < 12 && items.length; attempt += 1) {
    const item = pick(rng, items)
    editor.commands.setTextSelection(item.at)
    const before = editor.state.doc
    const key = 'Tab'
    const options: KeyboardEventInit = direction === 'lift' ? { shiftKey: true } : {}
    if (pressKey(editor, key, options) && !editor.state.doc.eq(before)) {
      return `${direction === 'lift' ? 'Shift-Tab' : 'Tab'} at list item ${item.pos}`
    }
  }
  return null
}

function topLevelLists(editor: Editor) {
  return topLevelNodes(editor).filter(({ node }) => node.type.name === 'bulletList' || node.type.name === 'orderedList')
}

function firstTextblockInList(editor: Editor, list: { pos: number; size: number }): StructuralTextblock | undefined {
  return structuralTextblocks(editor)
    .filter((block) => block.pos > list.pos && block.pos < list.pos + list.size)
    .sort((left, right) => left.pos - right.pos)[0]
}

function splitFirstListItemStart(editor: Editor, rng: Rng): string | null {
  const lists = topLevelLists(editor)
  if (!lists.length) return null
  const list = pick(rng, lists)
  const first = firstTextblockInList(editor, list)
  if (!first) return null
  editor.commands.setTextSelection(first.start)
  const before = editor.state.doc
  if (!pressKey(editor, 'Enter') || editor.state.doc.eq(before)) return null
  return `Enter at start of first item in list ${list.pos}`
}

function clearFirstListItemText(editor: Editor, rng: Rng): string | null {
  const choices = topLevelLists(editor).flatMap((list) => {
    const first = firstTextblockInList(editor, list)
    return first && first.end > first.start ? [{ list, first }] : []
  })
  if (!choices.length) return null
  const { list, first } = pick(rng, choices)
  editor.commands.setTextSelection({ from: first.start, to: first.end })
  const before = editor.state.doc
  if (!pressKey(editor, 'Backspace') || editor.state.doc.eq(before)) return null
  return `Backspace clears first item in list ${list.pos}`
}

function clearTopLevelParagraphText(editor: Editor, rng: Rng): string | null {
  const paragraphs = topLevelNodes(editor).filter(
    ({ node }) => node.type.name === 'paragraph' && node.textContent.trim().length > 0,
  )
  if (!paragraphs.length) return null
  const target = pick(rng, paragraphs)
  const start = target.pos + 1
  editor.commands.setTextSelection({ from: start, to: start + target.node.content.size })
  const before = editor.state.doc
  if (!pressKey(editor, 'Backspace') || editor.state.doc.eq(before)) return null
  return `Backspace clears paragraph at ${target.pos}`
}

const LITERAL_BLOCK_STARTS = ['- ', '1. ', '# ', '>', '> ', '---', '==='] as const

function insertLiteralAtBlockStart(editor: Editor, rng: Rng): string | null {
  const blocks = structuralTextblocks(editor).filter(
    (block) =>
      (block.type === 'paragraph' || block.type === 'heading') &&
      editor.state.doc.textBetween(block.start, block.end).trim().length > 0,
  )
  if (!blocks.length) return null
  const block = pick(rng, blocks)
  const literal = pick(rng, LITERAL_BLOCK_STARTS)
  editor.view.dispatch(editor.state.tr.insertText(literal, block.start))
  return `insert literal ${JSON.stringify(literal)} at start of ${block.type} block ${block.pos}`
}

const STRUCTURAL_OPS: Array<(editor: Editor, rng: Rng) => string | null> = [
  deleteRandomSelection,
  insertRandomHardBreak,
  splitRandomBlock,
  joinRandomBackward,
  joinRandomForward,
  (editor, rng) => moveRandomListItem(editor, rng, 'sink'),
  (editor, rng) => moveRandomListItem(editor, rng, 'lift'),
  splitFirstListItemStart,
  clearFirstListItemText,
  clearTopLevelParagraphText,
  insertLiteralAtBlockStart,
]

function applyStructuralEdit(editor: Editor, rng: Rng, preferred?: number): string {
  if (preferred !== undefined) {
    const description = STRUCTURAL_OPS[preferred % STRUCTURAL_OPS.length](editor, rng)
    if (description) return description
  }
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const description = pick(rng, STRUCTURAL_OPS)(editor, rng)
    if (description) return description
  }
  throw new Error('no applicable structural edit')
}

function expectFormulaSeed(seed: number): void {
  const rng = mulberry32(seed)
  const { markdown, formulas } = buildFormulaNote(rng)
  const expected = formulas.map(normalizeFormula)
  const label = `seed ${seed}\n${markdown}`

  for (const [mode, source] of [
    ['rewrite', undefined],
    ['source', markdown],
  ] as const) {
    const editor = openEditor(markdown)
    expect(editorFormulas(editor), `editor load ${mode}\n${label}`).toEqual(expected)

    const first = save(editor, source)
    expectNoPrivateUseCharacters(first, `first save ${mode}\n${label}`)
    if (source !== undefined) expect(first, `source save ${mode}\n${label}`).toBe(markdown)
    const reopened = openEditor(first)
    expect(editorFormulas(reopened), `reopen ${mode}\n${label}\nsaved:\n${first}`).toEqual(expected)

    const second = save(reopened, source)
    expect(second, `second save ${mode}\n${label}\nfirst save:\n${first}`).toBe(first)
  }
}

describe('random formula round trips', () => {
  it('keeps formulas through editor load, rewrite save and reopen (seed 1)', () => {
    expectFormulaSeed(1)
  })

  it('keeps formulas through editor load, rewrite save and reopen (seed 2)', () => {
    expectFormulaSeed(2)
  })
})

function expectUnchangedNoteSeeds(seeds: readonly number[]): void {
  for (const seed of seeds) {
    const rng = mulberry32(seed)
    const { source, blocks } = makeNote(rng)
    const editor = openEditor(source)
    expect(topLevelNodes(editor).length, `seed ${seed} block count\n${source}`).toBe(blocks.length)
    const saved = save(editor, source)
    expectNoPrivateUseCharacters(saved, `seed ${seed}\n${source}`)
    expect(saved, `seed ${seed}\n${source}`).toBe(source)
  }
}

describe('random notes saved unchanged', () => {
  it('writes every generated block verbatim (seeds 101-106)', () => {
    expectUnchangedNoteSeeds([101, 102, 103, 104, 105, 106])
  })

  it('writes every generated block verbatim (seeds 107-112)', () => {
    expectUnchangedNoteSeeds([107, 108, 109, 110, 111, 112])
  })
})

function expectSingleEditSeeds(offsets: readonly number[]): void {
  for (const offset of offsets) {
    const seed = 201 + offset
    const editKind = EDIT_KINDS[offset % EDIT_KINDS.length]
    const rng = mulberry32(seed)
    const { source, blocks } = makeNote(rng)
    const editor = openEditor(source)
    const label = `seed ${seed} edit ${editKind}\n${source}`
    expect(topLevelNodes(editor).length, `block count\n${label}`).toBe(blocks.length)

    const outcome = applyEdit(editor, blocks, rng, editKind)
    const saved = save(editor, source)
    const definitions = new Map(
      Array.from(source.matchAll(/^ {0,3}\[([^\]]+)\]:[ \t]*(\S+)/gm), (match) => [match[1], match[2]] as const),
    )
    let cursor = -1
    blocks.forEach((block, index) => {
      if (outcome.affected.has(index)) {
        for (const fragment of outcome.preserved ?? []) {
          let found = fragment
          let at = saved.indexOf(found, cursor + 1)
          if (at <= cursor) {
            const resolved = fragment.replace(/\[([^\]\n]+)\]\[([^\]\n]+)\]/g, (match, text: string, ref: string) => {
              const url = definitions.get(ref)
              return url ? `[${text}](${url})` : match
            })
            if (resolved !== fragment) {
              const resolvedAt = saved.indexOf(resolved, cursor + 1)
              if (resolvedAt > cursor) {
                found = resolved
                at = resolvedAt
              }
            }
          }
          expect(
            at,
            `seed ${seed} ${outcome.description}\nmissing preserved fragment after ${cursor}\nfragment:\n${fragment}\nsource:\n${source}\nsaved:\n${saved}`,
          ).toBeGreaterThan(cursor)
          cursor = at + found.length - 1
        }
        return
      }
      const expected = block.source ?? block.markdown
      const at = saved.indexOf(expected, cursor + 1)
      expect(
        at,
        `seed ${seed} ${outcome.description}\nmissing untouched block ${index} (${block.kind}) after ${cursor}\nsource:\n${source}\nsaved:\n${saved}`,
      ).toBeGreaterThan(cursor)
      cursor = at
    })
    expectEditedReopens(saved, editor, `seed ${seed} ${outcome.description}\nsource:\n${source}`)
  }
}

describe('random single edits', () => {
  it('keeps untouched blocks verbatim and reopens the edited document (seeds 201-204)', () => {
    expectSingleEditSeeds([0, 1, 2, 3])
  })

  it('keeps untouched blocks verbatim and reopens the edited document (seeds 205-208)', () => {
    expectSingleEditSeeds([4, 5, 6, 7])
  })
})

function pressKeyAndExpectChange(editor: Editor, key: string, options: KeyboardEventInit = {}): boolean {
  const before = editor.state.doc
  const handled = pressKey(editor, key, options)
  expect(handled, `key ${key} not handled`).toBe(true)
  expect(editor.state.doc.eq(before), `key ${key} did not change the document`).toBe(false)
  return handled
}

const UNORDERED_LIST = '- 首项 $x$\n- 中项\n- 末项 $y$'
const ORDERED_LIST = '1. 首项 $x$\n2. 中项\n3. 末项 $y$'

const KEY_LIST_CASES: Array<{ name: string; source: string; run: (editor: Editor) => void }> = [
  {
    name: 'Enter at the end of the first item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '首项').to)
      pressKeyAndExpectChange(editor, 'Enter')
    },
  },
  {
    name: 'Enter at the start of the first item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '首项').from)
      pressKeyAndExpectChange(editor, 'Enter')
    },
  },
  {
    name: 'Enter in the middle of the first item first line',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(findTextSpan(editor, '首项').from + 1)
      pressKeyAndExpectChange(editor, 'Enter')
    },
  },
  {
    name: 'Enter at the end of the last item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '末项').to)
      pressKeyAndExpectChange(editor, 'Enter')
    },
  },
  {
    name: 'Enter at the end of the first item in an ordered list',
    source: ORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '首项').to)
      pressKeyAndExpectChange(editor, 'Enter')
    },
  },
  {
    name: 'Backspace at the start of the middle item merges with above',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '中项').from)
      pressKeyAndExpectChange(editor, 'Backspace')
    },
  },
  {
    name: 'Backspace at the start of the first item after a paragraph',
    source: '前文\n\n- 首项\n- 末项',
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '首项').from)
      pressKeyAndExpectChange(editor, 'Backspace')
    },
  },
  {
    name: 'Backspace in the middle of the last item',
    source: ORDERED_LIST,
    run: (editor) => {
      const span = findTextSpan(editor, '末项')
      editor.commands.setTextSelection({ from: span.from + 1, to: span.from + 2 })
      pressKeyAndExpectChange(editor, 'Backspace')
    },
  },
  {
    name: 'Delete at the end of the first item merges with below',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '首项').to)
      pressKeyAndExpectChange(editor, 'Delete')
    },
  },
  {
    name: 'Delete in the middle of the first item first line',
    source: UNORDERED_LIST,
    run: (editor) => {
      const span = findTextSpan(editor, '首项')
      editor.commands.setTextSelection({ from: span.from + 1, to: span.from + 2 })
      pressKeyAndExpectChange(editor, 'Delete')
    },
  },
  {
    name: 'Delete at the end of the last item',
    source: ORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '末项').to)
      pressKeyAndExpectChange(editor, 'Delete')
    },
  },
  {
    name: 'Shift-Enter inside the first item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(findTextSpan(editor, '首项').from + 1)
      pressKeyAndExpectChange(editor, 'Enter', { shiftKey: true })
    },
  },
  {
    name: 'Shift-Enter in the middle of the last item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(findTextSpan(editor, '末项').from + 1)
      pressKeyAndExpectChange(editor, 'Enter', { shiftKey: true })
    },
  },
  {
    name: 'Tab indents the middle item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(findTextSpan(editor, '中项').from)
      pressKeyAndExpectChange(editor, 'Tab')
    },
  },
  {
    name: 'Tab indents the last item',
    source: ORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(findTextSpan(editor, '末项').from)
      pressKeyAndExpectChange(editor, 'Tab')
    },
  },
  {
    name: 'Shift-Tab outdents the first nested item',
    source: '- 首项\n  - 子项一\n  - 子项二\n- 末项',
    run: (editor) => {
      editor.commands.setTextSelection(findTextSpan(editor, '子项一').from)
      pressKeyAndExpectChange(editor, 'Tab', { shiftKey: true })
    },
  },
  {
    name: 'Shift-Tab outdents the last nested item',
    source: '- 首项\n  - 子项一\n  - 子项二\n- 末项',
    run: (editor) => {
      editor.commands.setTextSelection(findTextSpan(editor, '子项二').from)
      pressKeyAndExpectChange(editor, 'Tab', { shiftKey: true })
    },
  },
]

describe('real editor keys on lists', () => {
  it.each(KEY_LIST_CASES)('$name reopens as edited', ({ name, source, run }) => {
    const editor = openEditor(source)
    run(editor)
    const saved = save(editor, source)
    expectEditedReopens(saved, editor, `${name}\nsource:\n${source}`)
  })
})

const PASTE_CASES: Array<{ name: string; source: string; run: (editor: Editor) => void }> = [
  {
    name: 'plain text into the first item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '首项').to)
      editor.view.pasteText('纯文字', new Event('paste') as ClipboardEvent)
    },
  },
  {
    name: 'Markdown fragment with a formula into the last item',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '末项').to)
      editor.view.pasteText('片段 $a+b$ 与 **强调**', new Event('paste') as ClipboardEvent)
    },
  },
  {
    name: 'list HTML replacing a paragraph',
    source: '首段\n\n占位\n\n末段',
    run: (editor) => {
      const span = textblockSpan(editor, '占位')
      editor.commands.setTextSelection({ from: span.from, to: span.to })
      editor.view.pasteHTML(
        '<ul><li><p>首项 $z$</p></li><li><p>末项</p></li></ul>',
        new Event('paste') as ClipboardEvent,
      )
    },
  },
]

describe('real editor paste paths', () => {
  it.each(PASTE_CASES)('$name reopens as edited', ({ name, source, run }) => {
    const editor = openEditor(source)
    const before = documentOutline(editor)
    run(editor)
    expect(documentOutline(editor), name).not.toBe(before)
    const saved = save(editor, source)
    expectEditedReopens(saved, editor, `${name}\nsource:\n${source}`)
  })

  it('parses a pasted Markdown formula into a formula node', () => {
    const editor = openEditor(UNORDERED_LIST)
    editor.commands.setTextSelection(textblockSpan(editor, '末项').to)
    editor.view.pasteText('片段 $a+b$ 与 **强调**', new Event('paste') as ClipboardEvent)
    const formulas: string[] = []
    const marks: string[] = []
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'inlineMath') formulas.push(String(node.attrs.latex))
      if (node.isText) for (const mark of node.marks) marks.push(mark.type.name)
    })
    expect(formulas).toContain('a+b')
    expect(marks).toContain('bold')
  })
})

const UNDO_CASES: Array<{ name: string; source: string; run: (editor: Editor) => void }> = [
  ...KEY_LIST_CASES.map(({ name, source, run }) => ({ name, source, run })),
  ...PASTE_CASES.map(({ name, source, run }) => ({ name, source, run })),
  {
    name: 'typed text',
    source: UNORDERED_LIST,
    run: (editor) => {
      editor.commands.setTextSelection(textblockSpan(editor, '首项').to)
      editor.view.dispatch(editor.state.tr.insertText('改'))
    },
  },
]

describe('undo restores the source', () => {
  it.each(UNDO_CASES)('$name then Ctrl-Z', ({ name, source, run }) => {
    const editor = openEditor(source)
    const before = documentOutline(editor)
    run(editor)
    expect(documentOutline(editor), name).not.toBe(before)
    expect(undo(editor), name).toBe(true)
    expect(documentOutline(editor), name).toBe(before)
    const saved = save(editor, source)
    expect(saved, name).toBe(source)
  })
})

function expectStructuralEditSeeds(seeds: readonly number[]): void {
  for (const seed of seeds) {
    const rng = mulberry32(seed)
    const { source } = makeNote(rng)
    const editor = openEditor(source)
    const description = applyStructuralEdit(editor, rng, seed - 301)
    const saved = save(editor, source)
    expectEditedReopens(saved, editor, `seed ${seed} ${description}\nsource:\n${source}`)
  }
}

describe('random structural edits', () => {
  it('reopens as edited after a key, command or block edit (block edits 1)', () => {
    expectStructuralEditSeeds([301, 302, 304, 305])
  })

  it('reopens as edited after a key, command or block edit (block edits 2)', () => {
    expectStructuralEditSeeds([306, 327, 343])
  })

  it('reopens as edited after a key, command or block edit (list and paragraph edits)', () => {
    expectStructuralEditSeeds([307, 308, 309])
  })

  it('reopens as edited after a key, command or block edit (literal block starts 1)', () => {
    expectStructuralEditSeeds([310, 330, 360, 370])
  })

  it('reopens as edited after a key, command or block edit (literal block starts 2)', () => {
    expectStructuralEditSeeds([380, 440, 590])
  })
})

function expectConsecutiveEditSeeds(seeds: readonly number[]): void {
  for (const seed of seeds) {
    const rng = mulberry32(seed)
    const { source } = makeNote(rng)
    const editor = openEditor(source)
    let currentSource = source
    const editCount = 2 + Math.floor(rng() * 3)
    for (let step = 0; step < editCount; step += 1) {
      const description = applyStructuralEdit(editor, rng)
      const saved = save(editor, currentSource)
      expectEditedReopens(saved, editor, `seed ${seed} step ${step + 1} ${description}\nsource:\n${currentSource}`)
      currentSource = saved
    }
  }
}

describe('random consecutive structural edits', () => {
  it('reopens as edited after each of 2-4 edits, each saving from the previous result (seeds 401-402)', () => {
    expectConsecutiveEditSeeds([401, 402])
  })
})
