/**
 * Why a finished `<svg>` is not a concept map of boxes connected by arrows, or null when it is.
 * Pure string analysis so the same check runs in the browser and in Node acceptance scripts.
 */

interface Point {
  x: number
  y: number
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface Element {
  name: string
  attrs: string
}

interface Subpath {
  start: Point
  end: Point
}

const TAG = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
const IGNORED_BLOCK = /<(defs|marker|clipPath)\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/\1\s*>/gi
const IGNORED_SELF_CLOSING = /<(defs|marker|clipPath)\b(?:"[^"]*"|'[^']*'|[^>"'])*\/>/gi
const MARKER = /<marker\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi
const FORBIDDEN_SHAPES = new Set(['circle', 'ellipse', 'polygon'])
const CONNECTORS = new Set(['line', 'path', 'polyline'])
const TRANSFORMABLE = new Set(['g', 'rect', 'line', 'path', 'polyline'])
const EDGE_TOLERANCE = 16
const URL_REFERENCE = /^\s*url\(\s*#([^)\s]+)\s*\)\s*$/

/** Reads one attribute without letting `x` match `rx`, `x1` or `data-x`. */
function attr(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs)
  if (!match) return null
  return match[1] ?? match[2] ?? ''
}

function numberAttr(attrs: string, name: string, fallback: number): number {
  const raw = attr(attrs, name)
  if (raw === null) return fallback
  const value = Number(raw.trim())
  return Number.isFinite(value) ? value : Number.NaN
}

function markerIdsOf(svg: string): Set<string> {
  const ids = new Set<string>()
  for (const match of svg.matchAll(MARKER)) {
    const id = attr(match[1], 'id')
    if (id !== null && id.trim()) ids.add(id.trim())
  }
  return ids
}

function visibleMarkup(svg: string): string {
  return svg
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(IGNORED_SELF_CLOSING, ' ')
    .replace(IGNORED_BLOCK, ' ')
}

function elementsOf(markup: string): Element[] {
  const elements: Element[] = []
  for (const match of markup.matchAll(TAG)) {
    elements.push({ name: match[1].toLowerCase(), attrs: match[2] })
  }
  return elements
}

function pathSubpaths(d: string): Subpath[] | null {
  let index = 0
  const length = d.length
  const skipSeparators = () => {
    while (index < length && /[\s,]/.test(d[index])) index += 1
  }
  const readNumber = (): number | null => {
    skipSeparators()
    const match = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(d.slice(index))
    if (!match) return null
    index += match[0].length
    return Number.parseFloat(match[0])
  }
  const readNumbers = (count: number): number[] | null => {
    const values: number[] = []
    for (let i = 0; i < count; i += 1) {
      const value = readNumber()
      if (value === null) return null
      values.push(value)
    }
    return values
  }

  const subpaths: Subpath[] = []
  let cmdX = 0
  let cmdY = 0
  let current: Point | null = null
  let start: Point | null = null
  let seenMove = false
  let lastCommand: string | null = null

  const finish = () => {
    if (current) subpaths.push({ start: current, end: { x: cmdX, y: cmdY } })
    current = null
  }

  for (;;) {
    skipSeparators()
    if (index >= length) break
    const ch = d[index]
    let command: string
    if (/[a-zA-Z]/.test(ch)) {
      if (!/[MmLlHhVvCcSsQqTtAaZz]/.test(ch)) return null
      command = ch
      index += 1
    } else {
      if (!lastCommand || /[Zz]/.test(lastCommand)) return null
      command = lastCommand === 'M' ? 'L' : lastCommand === 'm' ? 'l' : lastCommand
    }
    const relative = command === command.toLowerCase()
    const upper = command.toUpperCase()
    if (upper === 'Z') {
      if (!current || !start) return null
      cmdX = start.x
      cmdY = start.y
      subpaths.push({ start: current, end: { x: start.x, y: start.y } })
      current = null
      lastCommand = command
      continue
    }
    if (upper === 'M') {
      finish()
      const values = readNumbers(2)
      if (!values) return null
      cmdX = relative ? cmdX + values[0] : values[0]
      cmdY = relative ? cmdY + values[1] : values[1]
      start = { x: cmdX, y: cmdY }
      current = { x: cmdX, y: cmdY }
      seenMove = true
      lastCommand = command
      continue
    }
    if (!seenMove) return null
    if (!current) current = { x: cmdX, y: cmdY }
    if (upper === 'H' || upper === 'V') {
      const values = readNumbers(1)
      if (!values) return null
      if (upper === 'H') cmdX = relative ? cmdX + values[0] : values[0]
      else cmdY = relative ? cmdY + values[0] : values[0]
    } else {
      const counts: Record<string, number> = { L: 2, C: 6, S: 4, Q: 4, T: 2, A: 7 }
      const count = counts[upper]
      if (!count) return null
      const values = readNumbers(count)
      if (!values) return null
      const endX = values[count - 2]
      const endY = values[count - 1]
      cmdX = relative ? cmdX + endX : endX
      cmdY = relative ? cmdY + endY : endY
    }
    lastCommand = command
  }
  finish()
  return subpaths.length > 0 ? subpaths : null
}

function borderDistance(point: Point, rect: Rect): number {
  const left = Math.min(rect.x, rect.x + rect.width)
  const right = Math.max(rect.x, rect.x + rect.width)
  const top = Math.min(rect.y, rect.y + rect.height)
  const bottom = Math.max(rect.y, rect.y + rect.height)
  const dx = point.x < left ? left - point.x : point.x > right ? point.x - right : 0
  const dy = point.y < top ? top - point.y : point.y > bottom ? point.y - bottom : 0
  if (dx > 0 || dy > 0) return Math.hypot(dx, dy)
  return Math.min(point.x - left, right - point.x, point.y - top, bottom - point.y)
}

function nearRects(point: Point, rects: Rect[]): number[] {
  const near: number[] = []
  rects.forEach((rect, index) => {
    if (borderDistance(point, rect) <= EDGE_TOLERANCE + 1e-9) near.push(index)
  })
  return near
}

function connectsBoxes(start: Point, end: Point, rects: Rect[]): boolean {
  const startNear = nearRects(start, rects)
  const endNear = nearRects(end, rects)
  if (startNear.length === 0 || endNear.length === 0) return false
  if (startNear.length === 1 && endNear.length === 1 && startNear[0] === endNear[0]) return false
  return true
}

function linePoints(attrs: string): Subpath | null {
  const x1 = numberAttr(attrs, 'x1', 0)
  const y1 = numberAttr(attrs, 'y1', 0)
  const x2 = numberAttr(attrs, 'x2', 0)
  const y2 = numberAttr(attrs, 'y2', 0)
  if ([x1, y1, x2, y2].some((value) => !Number.isFinite(value))) return null
  return { start: { x: x1, y: y1 }, end: { x: x2, y: y2 } }
}

function polylinePoints(attrs: string): Subpath | null {
  const raw = attr(attrs, 'points')
  if (raw === null) return null
  const numbers = raw.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g) ?? []
  if (numbers.length < 4 || numbers.length % 2 !== 0) return null
  const values = numbers.map(Number)
  if (values.some((value) => !Number.isFinite(value))) return null
  return {
    start: { x: values[0], y: values[1] },
    end: { x: values[values.length - 2], y: values[values.length - 1] },
  }
}

/** The reason this drawing is rejected, or null when every rule holds. */
export function diagramIssue(svg: string): string | null {
  const source = String(svg ?? '')
  const markerIds = markerIdsOf(source)
  const markup = visibleMarkup(source)
  const elements = elementsOf(markup)
  const connectors = elements.filter((element) => CONNECTORS.has(element.name))

  for (const element of elements) {
    if (FORBIDDEN_SHAPES.has(element.name)) return `Diagram draws a <${element.name}>`
  }

  for (const element of connectors) {
    const refs = [attr(element.attrs, 'marker-end'), attr(element.attrs, 'marker-start')]
    const hasArrow = refs.some((value) => {
      if (value === null) return false
      const match = URL_REFERENCE.exec(value)
      return Boolean(match && markerIds.has(match[1]))
    })
    if (!hasArrow) return `Diagram has a <${element.name}> without an arrowhead`
  }

  for (const element of elements) {
    if (TRANSFORMABLE.has(element.name) && attr(element.attrs, 'transform') !== null) {
      return 'Diagram uses a transform'
    }
  }

  const rects: Rect[] = elements
    .filter((element) => element.name === 'rect')
    .map((element) => ({
      x: numberAttr(element.attrs, 'x', 0),
      y: numberAttr(element.attrs, 'y', 0),
      width: numberAttr(element.attrs, 'width', 0),
      height: numberAttr(element.attrs, 'height', 0),
    }))
    .filter((rect) => Object.values(rect).every((value) => Number.isFinite(value)))

  for (const element of connectors) {
    const paths: Subpath[] | null =
      element.name === 'line'
        ? (() => {
            const line = linePoints(element.attrs)
            return line ? [line] : null
          })()
        : element.name === 'polyline'
          ? (() => {
              const line = polylinePoints(element.attrs)
              return line ? [line] : null
            })()
          : pathSubpaths(attr(element.attrs, 'd') ?? '')
    if (!paths) return 'Diagram has an arrow that connects no box'
    for (const path of paths) {
      if (!connectsBoxes(path.start, path.end, rects)) return 'Diagram has an arrow that connects no box'
    }
  }

  return null
}
