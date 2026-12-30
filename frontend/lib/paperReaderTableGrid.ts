export interface PaperReaderTableGridCell {
  cell: Element
  /** Row and in-row position in the source DOM; translation ids are built from them. */
  rowIndex: number
  columnIndex: number
}

const ROW_GROUP_TAGS = new Set(['thead', 'tbody', 'tfoot', 'table'])
const MAX_COLSPAN = 1000

function cellSpan(cell: Element, attribute: 'rowspan' | 'colspan', allowZero: boolean): number {
  const raw = cell.getAttribute(attribute)?.trim()
  if (!raw) return 1
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return 1
  if (value === 0) return allowZero ? 0 : 1
  return Math.max(1, Math.floor(value))
}

function rowGroupOf(row: Element): Element | null {
  let node = row.parentElement
  while (node) {
    if (ROW_GROUP_TAGS.has(node.tagName.toLowerCase())) return node
    node = node.parentElement
  }
  return null
}

/** Rows of equal width that keep every value in its column. A span's content sits in its top-left slot; the slots it
 * covers and those missing at a row's end are null. */
export function expandPaperReaderTable(root: ParentNode): Array<Array<PaperReaderTableGridCell | null>> {
  const rows = Array.from(root.querySelectorAll('tr'))
  const grid: Array<Array<PaperReaderTableGridCell | null>> = []
  let groupStart = 0
  while (groupStart < rows.length) {
    const group = rowGroupOf(rows[groupStart])
    let groupEnd = groupStart + 1
    while (groupEnd < rows.length && rowGroupOf(rows[groupEnd]) === group) groupEnd += 1
    const groupRows = rows.slice(groupStart, groupEnd)
    const taken: boolean[][] = groupRows.map(() => [])
    groupRows.forEach((row, localRow) => {
      const rowIndex = groupStart + localRow
      grid[rowIndex] ??= []
      let column = 0
      Array.from(row.querySelectorAll('th,td')).forEach((cell, columnIndex) => {
        while (taken[localRow][column]) column += 1
        const attrRowSpan = cellSpan(cell, 'rowspan', true)
        const rowSpan = Math.min(
          attrRowSpan === 0 ? groupRows.length - localRow : attrRowSpan,
          groupRows.length - localRow,
        )
        const columnSpan = Math.min(cellSpan(cell, 'colspan', false), MAX_COLSPAN)
        for (let rowOffset = 0; rowOffset < rowSpan; rowOffset += 1) {
          const targetLocalRow = localRow + rowOffset
          const targetRow = (grid[rowIndex + rowOffset] ??= [])
          const targetTaken = taken[targetLocalRow]
          for (let columnOffset = 0; columnOffset < columnSpan; columnOffset += 1) {
            targetTaken[column + columnOffset] = true
            targetRow[column + columnOffset] =
              rowOffset === 0 && columnOffset === 0 ? { cell, rowIndex, columnIndex } : null
          }
        }
        column += columnSpan
      })
    })
    groupStart = groupEnd
  }
  const width = grid.reduce((max, row) => Math.max(max, row.length), 0)
  return grid.map((row) => {
    const dense: Array<PaperReaderTableGridCell | null> = []
    for (let column = 0; column < width; column += 1) dense.push(row[column] ?? null)
    return dense
  })
}
