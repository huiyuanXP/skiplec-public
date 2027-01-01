/**
 * Concept maps: the model names boxes and arrows, and this module parses them and lays them
 * out as an SVG. Everything here is pure string and geometry work with no DOM, so the browser
 * and Node acceptance scripts share the same parser and layout.
 */

export interface ConceptBox {
  id: string
  label: string
  page: number
  key: boolean
}

export interface ConceptArrow {
  from: string
  to: string
}

export interface ConceptMap {
  boxes: ConceptBox[]
  arrows: ConceptArrow[]
}

export interface ParsedConceptMap {
  map: ConceptMap | null
  issue: string | null
}

const MAX_BOXES = 12
const MIN_BOXES = 2
const MAX_LABEL_CHARS = 60

export const EXPLAIN_CANVAS_WIDTH = 360
export const BRANCH_CANVAS_WIDTH = 480

const CONTENT_LEFT = 24
const BOX_HEIGHT = 52
const BOX_RX = 8
const DOUBLE_BOX_GAP = 32

const LABEL_FONT_SIZE = 16
const MIN_FONT_SIZE = 11
const LINE_PADDING = 16
const LATIN_CHAR_WIDTH = 8.5
const WIDE_CHAR_WIDTH = 16

const GAP_LEVEL_SPACING = 8
const GAP_LEVEL_TOP_MARGIN = 10
const MIN_GAP_HEIGHT = 36
const EMPTY_TOP_GAP = 12
const BOTTOM_MARGIN = 12

interface CanvasMetrics {
  singleBoxWidth: number
  singleBoxX: number
  doubleBoxWidth: number
  doubleBoxX: readonly [number, number]
  leftChannels: readonly [number, number, number]
  rightChannels: readonly [number, number, number]
}

/** Box spans and side channels for a canvas of the given width; 360 keeps the explanation layout. */
function canvasOf(width: number): CanvasMetrics {
  const doubleBoxWidth = (width - CONTENT_LEFT * 2 - DOUBLE_BOX_GAP) / 2
  const singleBoxWidth = Math.round((doubleBoxWidth * 220) / 140)
  return {
    singleBoxWidth,
    singleBoxX: (width - singleBoxWidth) / 2,
    doubleBoxWidth,
    doubleBoxX: [CONTENT_LEFT, CONTENT_LEFT + doubleBoxWidth + DOUBLE_BOX_GAP],
    leftChannels: [16, 9, 3],
    rightChannels: [width - 16, width - 9, width - 3],
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? entity
  })
}

function attribute(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs)
  if (!match) return null
  return match[1] ?? match[2] ?? ''
}

const INLINE_TAG = /<\/?(?:b|i|em|strong|sub|sup|br|tspan|span)(?=[\s/>])[^>]*>/gi

function parseLabel(content: string): string {
  const withoutTags = content.replace(INLINE_TAG, '')
  const collapsed = decodeEntities(withoutTags).replace(/\s+/g, ' ').trim()
  return Array.from(collapsed).slice(0, MAX_LABEL_CHARS).join('')
}

function parsePage(attrs: string): number {
  const raw = attribute(attrs, 'page')
  if (raw === null) return 1
  const value = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(value) && value >= 1 ? value : 1
}

const OPEN_TAG = /<(box|arrow)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi

/** Reads the `<box>` and `<arrow>` tags inside a `<diagram>` body. */
export function parseConceptMap(source: string): ParsedConceptMap {
  const text = String(source ?? '')
  const boxes: Array<{ id: string; label: string; page: number; key: boolean }> = []
  const arrows: ConceptArrow[] = []

  OPEN_TAG.lastIndex = 0
  for (let match = OPEN_TAG.exec(text); match; match = OPEN_TAG.exec(text)) {
    const tag = (match[1] ?? '').toLowerCase()
    let attrs = match[2] ?? ''
    const openEnd = match.index + match[0].length
    const selfClosing = /\/\s*$/.test(attrs)
    if (selfClosing) attrs = attrs.replace(/\/\s*$/, '')

    if (tag === 'box') {
      let content = ''
      if (!selfClosing) {
        const close = /<\/box\s*>/i.exec(text.slice(openEnd))
        if (close) {
          content = text.slice(openEnd, openEnd + close.index)
          OPEN_TAG.lastIndex = openEnd + close.index + close[0].length
        }
      }
      const id = (attribute(attrs, 'id') ?? '').trim()
      const keyRaw = attribute(attrs, 'key')
      boxes.push({
        id,
        label: parseLabel(content),
        page: parsePage(attrs),
        key: keyRaw !== null && keyRaw.trim().toLowerCase() === 'true',
      })
    } else {
      arrows.push({
        from: (attribute(attrs, 'from') ?? '').trim(),
        to: (attribute(attrs, 'to') ?? '').trim(),
      })
    }
  }

  if (boxes.length < MIN_BOXES) return { map: null, issue: 'The diagram needs at least 2 boxes' }
  if (boxes.length > MAX_BOXES) return { map: null, issue: 'The diagram can have at most 12 boxes' }

  const ids = new Set<string>()
  let keyTaken = false
  const parsedBoxes: ConceptBox[] = []
  for (const box of boxes) {
    if (!box.id) return { map: null, issue: 'A box has no id' }
    if (!box.label) return { map: null, issue: 'A box has no label' }
    if (ids.has(box.id)) return { map: null, issue: `Two boxes share the id "${box.id}"` }
    ids.add(box.id)
    const key = box.key && !keyTaken
    if (key) keyTaken = true
    parsedBoxes.push({ ...box, key })
  }

  if (arrows.length === 0) return { map: null, issue: 'The diagram has no arrows' }

  const seen = new Set<string>()
  const parsedArrows: ConceptArrow[] = []
  for (const arrow of arrows) {
    if (!arrow.from || !arrow.to) return { map: null, issue: 'An arrow is missing an endpoint' }
    if (arrow.from === arrow.to) return { map: null, issue: 'An arrow joins a box to itself' }
    if (!ids.has(arrow.from) || !ids.has(arrow.to)) {
      return { map: null, issue: 'An arrow points to an unknown box' }
    }
    const key = `${arrow.from}\u0000${arrow.to}`
    if (seen.has(key)) continue
    seen.add(key)
    parsedArrows.push(arrow)
  }

  return { map: { boxes: parsedBoxes, arrows: parsedArrows }, issue: null }
}

function normalizeName(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function isLatinLetterOrDigit(char: string): boolean {
  return /[\p{Script=Latin}\p{Nd}]/u.test(char)
}

/** Two adjacent Latin letters or digits continue one word, so only other joins form a boundary. */
function hasTokenBoundary(shorter: string[], longer: string[]): boolean {
  const last = shorter[shorter.length - 1]
  const next = longer[shorter.length]
  if (!last || !next) return false
  return !(isLatinLetterOrDigit(last) && isLatinLetterOrDigit(next))
}

/**
 * Pairs lesson steps with diagram boxes by name, puts each matched box on its step page and
 * renames the step to the box label so the two surfaces use one term.
 */
export function alignMapToSteps(
  map: ConceptMap,
  terms: Array<string | undefined>,
): { map: ConceptMap; terms: Array<string | undefined> } {
  const labels = map.boxes.map((box) => normalizeName(box.label))
  const names = terms.map((term) => (term === undefined ? '' : normalizeName(term)))
  const stepBox = new Array<number>(terms.length).fill(-1)
  const boxStep = new Array<number>(map.boxes.length).fill(-1)

  for (let step = 0; step < names.length; step += 1) {
    const name = names[step]
    if (!name) continue
    for (let box = 0; box < labels.length; box += 1) {
      if (boxStep[box] !== -1 || labels[box] !== name) continue
      stepBox[step] = box
      boxStep[box] = step
      break
    }
  }

  const prefixes: Array<{ step: number; box: number; shared: number; rest: number; tokenStart: boolean }> = []
  for (let step = 0; step < names.length; step += 1) {
    const name = names[step]
    if (!name || stepBox[step] !== -1) continue
    for (let box = 0; box < labels.length; box += 1) {
      const label = labels[box]
      if (!label || boxStep[box] !== -1 || label === name) continue
      const nameChars = Array.from(name)
      const labelChars = Array.from(label)
      const [shorter, longer] = nameChars.length < labelChars.length ? [nameChars, labelChars] : [labelChars, nameChars]
      if (shorter.length === longer.length) continue
      if (!longer.join('').startsWith(shorter.join(''))) continue
      if (!hasTokenBoundary(shorter, longer)) continue
      const next = longer[shorter.length] ?? ''
      prefixes.push({
        step,
        box,
        shared: shorter.length,
        rest: longer.length - shorter.length,
        tokenStart: /[\s\p{P}\p{S}]/u.test(next),
      })
    }
  }
  prefixes.sort(
    (a, b) =>
      b.shared - a.shared ||
      Number(b.tokenStart) - Number(a.tokenStart) ||
      a.rest - b.rest ||
      a.step - b.step ||
      a.box - b.box,
  )
  for (const pair of prefixes) {
    if (stepBox[pair.step] !== -1 || boxStep[pair.box] !== -1) continue
    stepBox[pair.step] = pair.box
    boxStep[pair.box] = pair.step
  }

  const maxPage = Math.max(1, terms.length)
  const boxes = map.boxes.map((box, index) => {
    const step = boxStep[index] ?? -1
    const page = step >= 0 ? step + 1 : Math.min(Math.max(1, box.page), maxPage)
    return { ...box, page }
  })
  if (boxes.length > 0 && !boxes.some((box) => box.page === 1)) {
    let first = 0
    for (let index = 1; index < boxes.length; index += 1) {
      if ((boxes[index]?.page ?? 0) < (boxes[first]?.page ?? 0)) first = index
    }
    const target = boxes[first]
    if (target) boxes[first] = { ...target, page: 1 }
  }
  const alignedTerms = terms.map((term, step) => {
    const box = map.boxes[stepBox[step] ?? -1]
    return box ? box.label : term
  })
  return { map: { ...map, boxes }, terms: alignedTerms }
}

export function describeConceptMap(map: ConceptMap): string {
  const labels = new Map(map.boxes.map((box) => [box.id, box.label]))
  const connected = new Set<string>()
  const parts: string[] = []
  for (const arrow of map.arrows) {
    parts.push(`${labels.get(arrow.from) ?? arrow.from} → ${labels.get(arrow.to) ?? arrow.to}`)
    connected.add(arrow.from)
    connected.add(arrow.to)
  }
  for (const box of map.boxes) {
    if (!connected.has(box.id)) parts.push(box.label)
  }
  return parts.join('; ')
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  )
}

function textWidthOf(text: string): number {
  let width = 0
  for (const char of text) {
    width += isWideCodePoint(char.codePointAt(0) ?? 0) ? WIDE_CHAR_WIDTH : LATIN_CHAR_WIDTH
  }
  return width
}

/** Splits a label into break opportunities: words for Latin text, single characters for CJK. */
function labelUnits(label: string): string[] {
  const units: string[] = []
  let word = ''
  const flush = () => {
    if (word) {
      units.push(word)
      word = ''
    }
  }
  for (const char of label) {
    if (/\s/.test(char)) {
      if (word) {
        units.push(`${word} `)
        word = ''
      } else if (units.length > 0) {
        units[units.length - 1] += ' '
      }
    } else if (isWideCodePoint(char.codePointAt(0) ?? 0)) {
      flush()
      units.push(char)
    } else {
      word += char
    }
  }
  flush()
  return units
}

function wrapInto(units: string[], maxLines: number): { lines: string[]; maxWidth: number } {
  const count = Math.min(maxLines, units.length)
  const prefix = [0]
  for (const unit of units) prefix.push((prefix[prefix.length - 1] ?? 0) + textWidthOf(unit))
  const best: number[][] = Array.from({ length: count + 1 }, () => Array.from({ length: units.length + 1 }, () => Infinity))
  const cut: number[][] = Array.from({ length: count + 1 }, () => Array.from({ length: units.length + 1 }, () => 0))
  const firstRow = best[0]
  if (firstRow) firstRow[0] = 0
  for (let lines = 1; lines <= count; lines += 1) {
    const row = best[lines]
    const previous = best[lines - 1]
    const cutRow = cut[lines]
    if (!row || !previous || !cutRow) continue
    for (let end = lines; end <= units.length; end += 1) {
      for (let start = lines - 1; start < end; start += 1) {
        const lineWidth = (prefix[end] ?? 0) - (prefix[start] ?? 0)
        const candidate = Math.max(previous[start] ?? Infinity, lineWidth)
        if (candidate < (row[end] ?? Infinity)) {
          row[end] = candidate
          cutRow[end] = start
        }
      }
    }
  }
  const lines: string[] = []
  let end = units.length
  for (let countdown = count; countdown >= 1; countdown -= 1) {
    const start = cut[countdown]?.[end] ?? 0
    lines.unshift(units.slice(start, end).join(''))
    end = start
  }
  return { lines, maxWidth: best[count]?.[units.length] ?? 0 }
}

function splitWordPieces(word: string): string[] {
  const chars = Array.from(word)
  const pieces: string[] = []
  let piece = ''
  const flush = () => {
    if (piece) {
      pieces.push(piece)
      piece = ''
    }
  }
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? ''
    const previous = chars[index - 1]
    const boundary =
      piece !== '' &&
      previous !== undefined &&
      !/\s/.test(char) &&
      (/[-/_]/.test(previous) || (/\p{Lu}/u.test(char) && /[\p{Ll}\p{Nd}]/u.test(previous)))
    if (boundary) flush()
    piece += char
  }
  flush()
  return pieces
}

function wrappedUnits(label: string, available: number): string[] {
  const maxRawWidth = (available * LABEL_FONT_SIZE) / MIN_FONT_SIZE
  const units: string[] = []
  for (const unit of labelUnits(label)) {
    for (const piece of splitWordPieces(unit)) {
      if (textWidthOf(piece) <= maxRawWidth) {
        units.push(piece)
        continue
      }
      let chunk = ''
      let width = 0
      for (const char of piece) {
        const charWidth = textWidthOf(char)
        if (chunk && width + charWidth > maxRawWidth) {
          units.push(chunk)
          chunk = ''
          width = 0
        }
        chunk += char
        width += charWidth
      }
      if (chunk) units.push(chunk)
    }
  }
  return units
}

function truncatedLines(label: string, available: number, maxLines: number): string[] {
  const maxRawWidth = (available * LABEL_FONT_SIZE) / MIN_FONT_SIZE
  const lastRawWidth = Math.max(textWidthOf('…'), maxRawWidth - textWidthOf('…'))
  const chars = Array.from(label)
  const lines: string[] = []
  let cursor = 0
  for (let line = 0; line < maxLines; line += 1) {
    const isLast = line === maxLines - 1
    const limit = isLast ? lastRawWidth : maxRawWidth
    let text = ''
    let width = 0
    while (cursor < chars.length) {
      const char = chars[cursor] ?? ''
      const charWidth = textWidthOf(char)
      if (text && width + charWidth > limit) break
      text += char
      width += charWidth
      cursor += 1
    }
    if (isLast && cursor < chars.length) {
      lines.push(`${text.trimEnd()}…`)
      return lines
    }
    lines.push(text)
    if (cursor >= chars.length) return lines
  }
  return lines
}

function formatNumber(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function labelMarkup(label: string, centerX: number, centerY: number, boxWidth: number): string {
  const available = boxWidth - LINE_PADDING
  const fullWidth = textWidthOf(label)
  let fontSize = LABEL_FONT_SIZE
  let lines = [label]

  if (fullWidth > available) {
    const units = wrappedUnits(label, available)
    const two = wrapInto(units, 2)
    if (two.maxWidth <= available) {
      lines = two.lines
    } else {
      const needed = (LABEL_FONT_SIZE * available) / Math.max(two.maxWidth, 1)
      if (needed >= MIN_FONT_SIZE) {
        fontSize = Math.max(MIN_FONT_SIZE, Math.floor(needed * 100) / 100)
        lines = two.lines
      } else {
        fontSize = MIN_FONT_SIZE
        const three = wrapInto(units, 3)
        if ((three.maxWidth * MIN_FONT_SIZE) / LABEL_FONT_SIZE <= available) {
          lines = three.lines
        } else {
          const chars = Array.from(label)
          const charLines = wrapInto(chars, 3)
          lines =
            (charLines.maxWidth * MIN_FONT_SIZE) / LABEL_FONT_SIZE <= available
              ? charLines.lines
              : truncatedLines(label, available, 3)
        }
      }
    }
  }

  const lineHeight = Math.max(1, Math.round(fontSize * 1.2))
  const baseline = centerY + 0.3 * fontSize - ((lines.length - 1) * lineHeight) / 2
  const attrs = `x="${formatNumber(centerX)}" y="${formatNumber(baseline)}" text-anchor="middle" font-size="${formatNumber(fontSize)}"`
  if (lines.length === 1) {
    return `<text ${attrs}>${escapeXml(lines[0] ?? '')}</text>`
  }
  const spans = lines
    .map(
      (line, index) =>
        `<tspan x="${formatNumber(centerX)}" dy="${index === 0 ? 0 : lineHeight}">${escapeXml(line)}</tspan>`,
    )
    .join('')
  return `<text ${attrs}>${spans}</text>`
}

interface ArrowLayout {
  arrow: ConceptArrow
  fromIndex: number
  toIndex: number
  fromRow: number
  toRow: number
  kind: 'same' | 'next' | 'detour'
  channelX: number
}

export function drawConceptMap(
  map: ConceptMap,
  { paged, width = EXPLAIN_CANVAS_WIDTH }: { paged: boolean; width?: number },
): string {
  const canvas = canvasOf(width)
  const boxes = map.boxes
  const count = boxes.length
  const indexById = new Map<string, number>()
  boxes.forEach((box, index) => indexById.set(box.id, index))

  const ranks = new Array<number>(count).fill(0)
  for (let index = 0; index < count; index += 1) {
    let incoming = -1
    for (const arrow of map.arrows) {
      if (arrow.to !== boxes[index]?.id) continue
      const fromIndex = indexById.get(arrow.from)
      if (fromIndex === undefined || fromIndex >= index) continue
      incoming = Math.max(incoming, ranks[fromIndex] ?? 0)
    }
    ranks[index] = incoming >= 0 ? incoming + 1 : index === 0 ? 0 : (ranks[index - 1] ?? 0)
  }

  const rows: number[][] = []
  const maxRank = Math.max(0, ...ranks)
  for (let rank = 0; rank <= maxRank; rank += 1) {
    const members: number[] = []
    for (let index = 0; index < count; index += 1) {
      if (ranks[index] === rank) members.push(index)
    }
    for (let start = 0; start < members.length; start += 2) {
      rows.push(members.slice(start, start + 2))
    }
  }

  const rowOf = new Array<number>(count).fill(0)
  const positionInRow = new Array<number>(count).fill(0)
  const boxX = new Array<number>(count).fill(0)
  const boxWidth = new Array<number>(count).fill(canvas.singleBoxWidth)
  rows.forEach((members, rowIndex) => {
    members.forEach((boxIndex, position) => {
      rowOf[boxIndex] = rowIndex
      positionInRow[boxIndex] = position
      if (members.length === 1) {
        boxX[boxIndex] = canvas.singleBoxX
        boxWidth[boxIndex] = canvas.singleBoxWidth
      } else {
        boxX[boxIndex] = canvas.doubleBoxX[position] ?? canvas.doubleBoxX[0]
        boxWidth[boxIndex] = canvas.doubleBoxWidth
      }
    })
  })

  const arrowLayouts: ArrowLayout[] = []
  const gapSources: number[][] = Array.from({ length: rows.length }, () => [])
  for (const arrow of map.arrows) {
    const fromIndex = indexById.get(arrow.from)
    const toIndex = indexById.get(arrow.to)
    if (fromIndex === undefined || toIndex === undefined) continue
    const fromRow = rowOf[fromIndex] ?? 0
    const toRow = rowOf[toIndex] ?? 0
    const kind: ArrowLayout['kind'] = fromRow === toRow ? 'same' : toRow === fromRow + 1 ? 'next' : 'detour'
    arrowLayouts.push({ arrow, fromIndex, toIndex, fromRow, toRow, kind, channelX: canvas.rightChannels[2] })
    if (kind !== 'same') {
      const sources = gapSources[toRow]
      if (sources && !sources.includes(fromIndex)) sources.push(fromIndex)
    }
  }

  const gapHeights = gapSources.map((sources, gapIndex) => {
    if (gapIndex === 0 && sources.length === 0) return EMPTY_TOP_GAP
    return Math.max(MIN_GAP_HEIGHT, 24 + GAP_LEVEL_SPACING * Math.max(sources.length, 1))
  })
  const rowY: number[] = []
  let cursor = gapHeights[0] ?? EMPTY_TOP_GAP
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    rowY[rowIndex] = cursor
    cursor += BOX_HEIGHT
    if (rowIndex < rows.length - 1) cursor += gapHeights[rowIndex + 1] ?? MIN_GAP_HEIGHT
  }
  const height = cursor + BOTTOM_MARGIN

  const gapLevels = gapSources.map((sources, gapIndex) => {
    const top = gapIndex === 0 ? 0 : (rowY[gapIndex - 1] ?? 0) + BOX_HEIGHT
    const levels = new Map<number, number>()
    sources.forEach((sourceIndex, levelIndex) => {
      levels.set(sourceIndex, top + GAP_LEVEL_TOP_MARGIN + GAP_LEVEL_SPACING * levelIndex)
    })
    return levels
  })

  let leftUsed = 0
  let rightUsed = 0
  // Detours from one box share a channel, so they read as one line that branches.
  const channelBySource = new Map<number, number>()
  for (const layout of arrowLayouts) {
    if (layout.kind !== 'detour') continue
    const shared = channelBySource.get(layout.fromIndex)
    if (shared !== undefined) {
      layout.channelX = shared
      continue
    }
    const leftSide = positionInRow[layout.fromIndex] === 0 && (rows[layout.fromRow]?.length ?? 0) === 2
    if (leftSide) {
      layout.channelX = canvas.leftChannels[Math.min(leftUsed, canvas.leftChannels.length - 1)] ?? canvas.leftChannels[2]
      leftUsed += 1
    } else {
      layout.channelX = canvas.rightChannels[Math.min(rightUsed, canvas.rightChannels.length - 1)] ?? canvas.rightChannels[2]
      rightUsed += 1
    }
    channelBySource.set(layout.fromIndex, layout.channelX)
  }

  const centerXOf = (index: number) => (boxX[index] ?? 0) + (boxWidth[index] ?? 0) / 2
  const centerYOf = (index: number) => (rowY[rowOf[index] ?? 0] ?? 0) + BOX_HEIGHT / 2
  const topOf = (index: number) => rowY[rowOf[index] ?? 0] ?? 0
  const bottomOf = (index: number) => (rowY[rowOf[index] ?? 0] ?? 0) + BOX_HEIGHT

  const pathOf = (layout: ArrowLayout): string => {
    const source = layout.fromIndex
    const target = layout.toIndex
    if (layout.kind === 'same') {
      const targetIsRight = (boxX[source] ?? 0) < (boxX[target] ?? 0)
      const startX = targetIsRight ? (boxX[source] ?? 0) + (boxWidth[source] ?? 0) : (boxX[source] ?? 0)
      const endX = targetIsRight ? (boxX[target] ?? 0) : (boxX[target] ?? 0) + (boxWidth[target] ?? 0)
      const y = centerYOf(source)
      return `M ${formatNumber(startX)} ${formatNumber(y)} L ${formatNumber(endX)} ${formatNumber(y)}`
    }
    const level = gapLevels[layout.toRow]?.get(source) ?? topOf(target)
    const targetX = centerXOf(target)
    const targetTop = topOf(target)
    if (layout.kind === 'next') {
      const sourceX = centerXOf(source)
      const sourceBottom = bottomOf(source)
      if (sourceX === targetX) {
        return `M ${formatNumber(sourceX)} ${formatNumber(sourceBottom)} L ${formatNumber(targetX)} ${formatNumber(targetTop)}`
      }
      return (
        `M ${formatNumber(sourceX)} ${formatNumber(sourceBottom)} L ${formatNumber(sourceX)} ${formatNumber(level)} ` +
        `L ${formatNumber(targetX)} ${formatNumber(level)} L ${formatNumber(targetX)} ${formatNumber(targetTop)}`
      )
    }
    const leftSide = positionInRow[source] === 0 && (rows[layout.fromRow]?.length ?? 0) === 2
    const startX = leftSide ? (boxX[source] ?? 0) : (boxX[source] ?? 0) + (boxWidth[source] ?? 0)
    const startY = centerYOf(source)
    return (
      `M ${formatNumber(startX)} ${formatNumber(startY)} L ${formatNumber(layout.channelX)} ${formatNumber(startY)} ` +
      `L ${formatNumber(layout.channelX)} ${formatNumber(level)} L ${formatNumber(targetX)} ${formatNumber(level)} ` +
      `L ${formatNumber(targetX)} ${formatNumber(targetTop)}`
    )
  }

  const firstKey = boxes.findIndex((box) => box.key)
  const boxMarkup = boxes
    .map((box, index) => {
      const x = boxX[index] ?? 0
      const y = rowY[rowOf[index] ?? 0] ?? 0
      const width = boxWidth[index] ?? canvas.singleBoxWidth
      const style =
        index === firstKey
          ? 'fill:var(--vs-marker);stroke:var(--vs-ink-2)'
          : 'fill:var(--vs-accent-soft);stroke:var(--vs-accent)'
      const step = paged ? ` data-step="${box.page}"` : ''
      const rect = `<rect x="${formatNumber(x)}" y="${formatNumber(y)}" width="${formatNumber(width)}" height="${BOX_HEIGHT}" rx="${BOX_RX}" style="${style}"/>`
      const label = labelMarkup(box.label, x + width / 2, y + BOX_HEIGHT / 2, width)
      return `<g${step}>${rect}${label}</g>`
    })
    .join('')

  const arrowMarkup = arrowLayouts
    .map((layout) => {
      const fromPage = boxes[layout.fromIndex]?.page ?? 1
      const toPage = boxes[layout.toIndex]?.page ?? 1
      const step = paged ? ` data-step="${Math.max(fromPage, toPage)}"` : ''
      const path = `<path d="${pathOf(layout)}" style="fill:none;stroke:var(--vs-ink-2);stroke-width:1.5" marker-end="url(#arrow)"/>`
      return `<g${step}>${path}</g>`
    })
    .join('')

  const defs =
    '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">' +
    '<path d="M0 0 L8 4 L0 8 z" style="fill:var(--vs-ink-2)"/></marker></defs>'

  return `<svg viewBox="0 0 ${width} ${formatNumber(height)}" data-layout="concept-map">${defs}${boxMarkup}${arrowMarkup}</svg>`
}
