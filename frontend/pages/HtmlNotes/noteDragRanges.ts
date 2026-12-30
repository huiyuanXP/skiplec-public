import type { TextPosition } from './noteGestureRange'

const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement)

/**
 * The row of the innermost cell around `node` at viewport height `y`: among the rows the cell spans, the
 * one holding `y`, else the nearest. Undefined outside a table.
 */
export function tableRowAt(node: Node, y: number): HTMLTableRowElement | undefined {
  const cell = elementOf(node)?.closest('td, th')
  const table = cell?.closest('table') as HTMLTableElement | null
  if (!cell || !table) return undefined
  const { rows, cells } = layout(table)
  const placement = cells.find((own) => own.cell === cell)
  if (!placement) return undefined
  const spanned = rows.slice(placement.row, placement.lastRow + 1)
  let best = spanned[0]
  let distance = Infinity
  for (const row of spanned) {
    const box = row.getBoundingClientRect()
    if (box.top <= y && y < box.bottom) return row
    const gap = Math.max(box.top - y, y - box.bottom, 0)
    if (gap < distance) [best, distance] = [row, gap]
  }
  return best
}

interface Placement {
  cell: HTMLTableCellElement
  row: number
  lastRow: number
  col: number
}

interface Grid {
  rows: HTMLTableRowElement[]
  cells: Placement[]
}

// The grid comes from attributes, not layout, so it stays right off screen and before styles load.
function layout(table: HTMLTableElement): Grid {
  const rows = Array.from(table.querySelectorAll('tr')).filter((row) => row.closest('table') === table)
  const cells: Placement[] = []
  const taken = rows.map(() => new Set<number>())
  const groupEnd = new Map<Element | null, number>()
  rows.forEach((row, index) => groupEnd.set(row.parentElement, index))
  rows.forEach((row, index) => {
    const last = groupEnd.get(row.parentElement)!
    let col = 0
    for (const cell of Array.from(row.cells).filter((own) => own.closest('table') === table)) {
      while (taken[index].has(col)) col++
      const span = cell.rowSpan === 0 ? last - index + 1 : cell.rowSpan
      const lastRow = Math.min(index + span - 1, last)
      for (let r = index; r <= lastRow; r++) for (let c = col; c < col + cell.colSpan; c++) taken[r].add(c)
      cells.push({ cell, row: index, lastRow, col })
      col += cell.colSpan
    }
  })
  return { rows: rows as HTMLTableRowElement[], cells }
}

/** Whether some cell of `table` itself (nested tables aside) spans several rows. */
export function hasSpanningRows(table: HTMLTableElement): boolean {
  return layout(table).cells.some(({ row, lastRow }) => lastRow > row)
}

function cellIn(table: HTMLTableElement, node: Node): HTMLTableCellElement | null {
  for (let element = elementOf(node); element && element !== table; element = element.parentElement) {
    if ((element.tagName === 'TD' || element.tagName === 'TH') && element.closest('table') === table) {
      return element as HTMLTableCellElement
    }
  }
  return null
}

function commonTable(from: Node, to: Node): HTMLTableElement | null {
  for (let element = elementOf(from); element; element = element.parentElement) {
    if (element.tagName !== 'TABLE' || !element.contains(to)) continue
    const table = element as HTMLTableElement
    const a = cellIn(table, from)
    const b = cellIn(table, to)
    if (a && b && a !== b) return table
  }
  return null
}

function spanningTable(node: Node, other: Node): HTMLTableElement | undefined {
  let found: HTMLTableElement | undefined
  for (let element = elementOf(node); element; element = element.parentElement) {
    if (element.tagName === 'TABLE' && !element.contains(other) && hasSpanningRows(element as HTMLTableElement)) {
      found = element as HTMLTableElement
    }
  }
  return found
}

function cellPieces(table: HTMLTableElement, from: TextPosition | null, to: TextPosition | null): Range[] {
  const { rows, cells } = layout(table)
  const placementOf = (position: TextPosition) => {
    const cell = cellIn(table, position.node)!
    return cells.find((placement) => placement.cell === cell)!
  }
  const rowOf = (position: TextPosition, placement: Placement) => {
    const index = position.row ? rows.indexOf(position.row) : -1
    return index >= placement.row && index <= placement.lastRow ? index : placement.row
  }
  let start = from
  let end = to
  let startP = from && placementOf(from)
  let endP = to && placementOf(to)
  let startRow = start && startP ? rowOf(start, startP) : 0
  let endRow = end && endP ? rowOf(end, endP) : 0

  if (startP && endP) {
    const startCovers = startP.row <= endRow && endRow <= startP.lastRow
    const endCovers = endP.row <= startRow && startRow <= endP.lastRow
    if (startCovers && !endCovers) startRow = endRow
    else if (endCovers && !startCovers) endRow = startRow
    const before = startRow < endRow || (startRow === endRow && startP.col <= endP.col)
    if (!before) {
      ;[start, end] = [end, start]
      ;[startP, endP] = [endP, startP]
      ;[startRow, endRow] = [endRow, startRow]
    }
  }

  const colA = startP?.col ?? 0
  const colB = endP?.col ?? 0
  const doc = table.ownerDocument
  const range = (a: Node, ao: number, b: Node, bo: number) => {
    const r = doc.createRange()
    r.setStart(a, ao)
    r.setEnd(b, bo)
    return r
  }
  const pieces: Range[] = []
  for (const placement of cells) {
    if (placement.cell === startP?.cell || placement.cell === endP?.cell) continue
    if (placement.lastRow < startRow) continue
    const keyRow = Math.max(placement.row, startRow)
    if (startP && !(keyRow > startRow || (keyRow === startRow && placement.col > colA))) continue
    if (endP && !(keyRow < endRow || (keyRow === endRow && placement.col < colB))) continue
    const cell = placement.cell
    pieces.push(range(cell, 0, cell, cell.childNodes.length))
  }
  if (start && startP) {
    const cell = startP.cell
    pieces.push(range(start.node, start.offset, cell, cell.childNodes.length))
  }
  if (end && endP) pieces.push(range(endP.cell, 0, end.node, end.offset))
  return pieces
}

function merge(pieces: Range[]): Range[] {
  const sorted = pieces.filter((range) => !range.collapsed)
  sorted.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b))
  const out: Range[] = []
  for (const range of sorted) {
    const previous = out[out.length - 1]
    if (previous) {
      const gap = previous.cloneRange()
      gap.setStart(previous.endContainer, previous.endOffset)
      gap.setEnd(range.startContainer, range.startOffset)
      if (gap.toString().trim() === '') {
        previous.setEnd(range.endContainer, range.endOffset)
        continue
      }
    }
    out.push(range)
  }
  return out.filter((range) => range.toString().trim() !== '')
}

const lengthOf = (node: Node) => (node instanceof CharacterData ? node.length : node.childNodes.length)

/**
 * What a drag between two positions covers, in document order, each piece one contiguous range. Empty
 * when an end left the body or nothing with text lies between.
 */
export function rangesBetween(body: HTMLElement, from: TextPosition, to: TextPosition): Range[] {
  const stale = ({ node, offset }: TextPosition) => !body.contains(node) || offset > lengthOf(node)
  if (stale(from) || stale(to)) return []
  const doc = body.ownerDocument
  const caret = ({ node, offset }: TextPosition) => {
    const range = doc.createRange()
    range.setStart(node, offset)
    range.collapse(true)
    return range
  }
  const order = (a: TextPosition, b: TextPosition) => caret(a).compareBoundaryPoints(Range.START_TO_START, caret(b))
  const direction = order(from, to)
  if (direction === 0) return []

  const common = commonTable(from.node, to.node)
  if (common && hasSpanningRows(common)) return merge(cellPieces(common, from, to))

  const [first, last] = direction < 0 ? [from, to] : [to, from]
  const t1 = spanningTable(first.node, last.node)
  const t2 = spanningTable(last.node, first.node)
  const pieces: Range[] = []
  if (t1) pieces.push(...cellPieces(t1, first, null))
  const middle = doc.createRange()
  if (t1) middle.setStartAfter(t1)
  else middle.setStart(first.node, first.offset)
  if (t2) middle.setEndBefore(t2)
  else middle.setEnd(last.node, last.offset)
  if (!middle.collapsed) pieces.push(middle)
  if (t2) pieces.push(...cellPieces(t2, null, last))
  return merge(pieces)
}
