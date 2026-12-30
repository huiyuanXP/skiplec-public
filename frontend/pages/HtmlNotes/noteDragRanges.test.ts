import { afterEach, assert, beforeEach, describe, expect, it } from 'vitest'
import { textPositionAt, type TextPosition } from './noteGestureRange'
import { hasSpanningRows, rangesBetween, tableRowAt } from './noteDragRanges'

const TABLE1 =
  '<table><tbody><tr><td rowspan="2">SPANA</td><td>R1B</td><td>R1C</td></tr>' +
  '<tr><td>R2B</td><td>R2C</td></tr><tr><td>R3A</td><td>R3B</td><td>R3C</td></tr></tbody></table>'
const TABLE2 =
  '<table><tbody><tr><td>R1A</td><td>R1B</td><td rowspan="2">SPANC</td></tr>' +
  '<tr><td>R2A</td><td>R2B</td></tr></tbody></table>'

let body: HTMLElement

const nodeOf = (words: string) => {
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.textContent === words) return node as Text
  }
  throw new Error('No such text: ' + words)
}
const at = (words: string, offset: number, row?: HTMLTableRowElement): TextPosition => ({
  node: nodeOf(words),
  offset,
  row,
})
const tableRows = () => Array.from(body.querySelector('table')!.querySelectorAll('tr')) as HTMLTableRowElement[]
const textOf = (ranges: Range[]) => ranges.map((range) => range.toString()).join('')

beforeEach(() => {
  body = document.body.appendChild(document.createElement('div'))
})

afterEach(() => {
  body.remove()
})

describe('tableRowAt', () => {
  beforeEach(() => {
    body.innerHTML = TABLE1
    const rows = tableRows()
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () => new DOMRect(0, 100 + index * 20, 300, 20)
    })
  })

  it('takes the row holding y among those a cell spans, else the nearest of them', () => {
    const rows = tableRows()
    expect(tableRowAt(nodeOf('SPANA'), 105)).toBe(rows[0])
    expect(tableRowAt(nodeOf('SPANA'), 125)).toBe(rows[1])
    expect(tableRowAt(nodeOf('SPANA'), 200)).toBe(rows[1])
    expect(tableRowAt(nodeOf('SPANA'), 0)).toBe(rows[0])
    expect(tableRowAt(nodeOf('R2B'), 125)).toBe(rows[1])
  })

  it('is undefined outside a table', () => {
    expect(tableRowAt(body, 125)).toBeUndefined()
  })

  it('reads the inner table for a cell of a nested table', () => {
    body.innerHTML =
      '<table><tbody><tr><td><table><tbody><tr><td>inner</td></tr>' +
      '<tr><td>next</td></tr></tbody></table></td><td>outer</td></tr></tbody></table>'
    const inner = Array.from(
      nodeOf('inner').parentElement!.closest('table')!.querySelectorAll('tr'),
    ) as HTMLTableRowElement[]
    inner.forEach((row, index) => {
      row.getBoundingClientRect = () => new DOMRect(0, 100 + index * 20, 100, 20)
    })
    expect(tableRowAt(nodeOf('inner'), 105)).toBe(inner[0])
  })
})

describe('hasSpanningRows', () => {
  it('is true for a table with a spanning cell and false for colspan only', () => {
    body.innerHTML = TABLE1
    expect(hasSpanningRows(body.querySelector('table')!)).toBe(true)
    body.innerHTML = TABLE2
    expect(hasSpanningRows(body.querySelector('table')!)).toBe(true)
    body.innerHTML =
      '<table><tbody><tr><td colspan="2">A</td><td>B</td></tr>' +
      '<tr><td>C</td><td colspan="2">D</td></tr></tbody></table>'
    expect(hasSpanningRows(body.querySelector('table')!)).toBe(false)
  })

  it('ignores a spanning cell in a nested table', () => {
    body.innerHTML =
      '<table><tbody><tr><td><table><tbody><tr><td rowspan="2">A</td><td>B</td></tr>' +
      '<tr><td>C</td></tr></tbody></table></td></tr></tbody></table>'
    const [outer, inner] = Array.from(body.querySelectorAll('table'))
    expect(hasSpanningRows(outer)).toBe(false)
    expect(hasSpanningRows(inner)).toBe(true)
  })
})

describe('rangesBetween', () => {
  describe('rows in a table with a cell spanning rows', () => {
    beforeEach(() => {
      body.innerHTML = TABLE1
    })

    it('takes the row under the pointer from a spanning cell to a cell on its right', () => {
      const ranges = rangesBetween(body, at('SPANA', 0, tableRows()[1]), at('R2C', 3))
      expect(textOf(ranges)).toBe('SPANAR2BR2C')
      expect(textOf(ranges)).not.toMatch(/R1B|R1C/)
    })

    it('treats a right-to-left drag the same way', () => {
      const ranges = rangesBetween(body, at('R2C', 3), at('SPANA', 0, tableRows()[1]))
      expect(textOf(ranges)).toBe('SPANAR2BR2C')
      expect(textOf(ranges)).not.toMatch(/R1B|R1C/)
    })

    it('takes just row two in both directions with the spanning text above the panel', ({ onTestFinished }) => {
      const surface = document.createElement('div')
      surface.append(body)
      surface.getBoundingClientRect = () => new DOMRect(0, 100, 400, 100)
      Object.defineProperties(surface, { clientWidth: { value: 400 }, clientHeight: { value: 100 } })
      body.getBoundingClientRect = () => new DOMRect(0, 60, 400, 120)
      body.getElementsByTagName('table')[0].getBoundingClientRect = () => new DOMRect(50, 60, 300, 120)
      tableRows().forEach((row, index) => {
        const top = 60 + index * 40
        row.getBoundingClientRect = () => new DOMRect(50, top, 300, 40)
        Array.from(row.cells).forEach((cell, column) => {
          const left = 50 + (column + (index === 1 ? 1 : 0)) * 100
          cell.getBoundingClientRect = () => new DOMRect(left, top, 100, 40 * cell.rowSpan)
        })
      })
      const layout = (target: object, key: string, value: unknown) => {
        const saved = Object.getOwnPropertyDescriptor(target, key)
        Object.defineProperty(target, key, { configurable: true, value })
        onTestFinished(() => {
          if (saved) Object.defineProperty(target, key, saved)
          else Reflect.deleteProperty(target, key)
        })
      }
      layout(Range.prototype, 'getClientRects', function (this: Range) {
        const cell = this.startContainer.parentElement
        assert(cell)
        const { left, top } = cell.getBoundingClientRect()
        return [new DOMRect(left + 10, top + 10, 80, 18)]
      })
      layout(document, 'caretPositionFromPoint', () => ({ offsetNode: body, offset: 1 }))
      const left = textPositionAt(surface, body, { x: 38, y: 120 })
      const right = textPositionAt(surface, body, { x: 362, y: 120 })
      assert(left && right)
      expect(textOf(rangesBetween(body, left, right))).toBe('SPANAR2BR2C')
      expect(textOf(rangesBetween(body, right, left))).toBe('SPANAR2BR2C')
    })

    it('takes only the two cells when dragging back to the spanning cell', () => {
      const ranges = rangesBetween(body, at('R2B', 3), at('SPANA', 0, tableRows()[1]))
      expect(textOf(ranges)).toBe('SPANAR2B')
      expect(textOf(ranges)).not.toMatch(/R1B|R1C|R2C/)
    })

    it('falls back to the first row of a cell when the position names a row it does not span', () => {
      const ranges = rangesBetween(body, at('SPANA', 0), at('R1C', 3, tableRows()[1]))
      expect(textOf(ranges)).toBe('SPANAR1BR1C')
    })

    it('aligns a spanning end with the row of the other end', () => {
      const ranges = rangesBetween(body, at('SPANA', 0, tableRows()[1]), at('R1C', 3))
      expect(textOf(ranges)).toBe('SPANAR1BR1C')
    })

    it('takes adjacent cells as one piece', () => {
      const ranges = rangesBetween(body, at('R2B', 0), at('R2C', 3))
      expect(ranges).toHaveLength(1)
      expect(textOf(ranges)).toBe('R2BR2C')
      expect(textOf(ranges)).not.toMatch(/R1B|R1C/)
    })
  })

  describe('the second table, where the spanning cell is on the right', () => {
    beforeEach(() => {
      body.innerHTML = TABLE2
    })

    it('reaches into the spanning cell on the pointer row without taking the row above', () => {
      const ranges = rangesBetween(body, at('R2A', 0), at('SPANC', 5, tableRows()[1]))
      expect(textOf(ranges)).toBe('SPANCR2AR2B')
      expect(ranges).toHaveLength(1)
      expect(textOf(ranges)).not.toMatch(/R1A|R1B/)
    })

    it('gives the same pieces for the reverse drag', () => {
      const ranges = rangesBetween(body, at('SPANC', 5, tableRows()[1]), at('R2A', 0))
      expect(textOf(ranges)).toBe('SPANCR2AR2B')
      expect(textOf(ranges)).not.toMatch(/R1A|R1B/)
    })

    it('takes only part of each end cell when the drag ends inside the text', () => {
      const ranges = rangesBetween(body, at('R2A', 1), at('SPANC', 2, tableRows()[1]))
      expect(ranges.map((range) => range.toString())).toEqual(['SP', '2AR2B'])
    })

    it('takes a spanning cell to the right of the start across rows', () => {
      const ranges = rangesBetween(body, at('R1B', 0), at('R2B', 3))
      expect(textOf(ranges)).toBe('R1BSPANCR2AR2B')
      expect(textOf(ranges)).toContain('SPANC')
      expect(textOf(ranges)).not.toContain('R1A')
    })
  })

  it('drags across rows without taking a spanning cell left of the start', () => {
    body.innerHTML = TABLE1
    const ranges = rangesBetween(body, at('R1B', 0), at('R3B', 3))
    expect(textOf(ranges)).toBe('R1BR1CR2BR2CR3AR3B')
    expect(textOf(ranges)).not.toContain('SPANA')
    expect(textOf(ranges)).not.toContain('R3C')
  })

  it('reads a drag from a paragraph above into a spanning cell on the second row', () => {
    body.innerHTML = '<p>above</p>' + TABLE1
    const ranges = rangesBetween(body, at('above', 0), at('SPANA', 5, tableRows()[1]))
    expect(textOf(ranges)).toBe('aboveSPANAR1BR1C')
    expect(textOf(ranges)).not.toMatch(/R2B|R2C/)
  })

  it('reads a drag from a spanning cell on the second row down to a paragraph below', () => {
    body.innerHTML = TABLE1 + '<p>below</p>'
    const ranges = rangesBetween(body, at('SPANA', 0, tableRows()[1]), at('below', 5))
    expect(textOf(ranges)).toBe('SPANAR2BR2CR3AR3BR3Cbelow')
    expect(textOf(ranges)).not.toMatch(/R1B|R1C/)
  })

  it('keeps a drag between paragraphs past a table as one piece', () => {
    body.innerHTML = '<p>above</p>' + TABLE1 + '<p>below</p>'
    const from = at('above', 0)
    const to = at('below', 5)
    const ranges = rangesBetween(body, from, to)
    expect(ranges).toHaveLength(1)
    expect(textOf(ranges)).toBe('aboveSPANAR1BR1CR2BR2CR3AR3BR3Cbelow')
  })

  it('keeps a table without row spans as the continuous range between the positions', () => {
    body.innerHTML =
      '<table><tbody><tr><td colspan="2">A</td><td>B</td></tr>' +
      '<tr><td>C</td><td colspan="2">D</td></tr></tbody></table>'
    const from = at('A', 0)
    const to = at('D', 1)
    const ranges = rangesBetween(body, from, to)
    expect(ranges).toHaveLength(1)
    expect(ranges[0].startContainer).toBe(from.node)
    expect(ranges[0].startOffset).toBe(from.offset)
    expect(ranges[0].endContainer).toBe(to.node)
    expect(ranges[0].endOffset).toBe(to.offset)
  })

  it('counts columns by colspan before placing a row-spanning cell', () => {
    body.innerHTML =
      '<table><tbody><tr><td colspan="2">A</td><td rowspan="2">B</td></tr>' +
      '<tr><td>C</td><td>D</td></tr></tbody></table>'
    const ranges = rangesBetween(body, at('C', 0), at('B', 1, tableRows()[1]))
    expect(textOf(ranges)).toBe('BCD')
    expect(textOf(ranges)).not.toContain('A')
  })

  it('stops a row span at the end of its row group', () => {
    body.innerHTML =
      '<table><tbody><tr><td rowspan="5">A</td><td>B</td></tr><tr><td>C</td></tr></tbody>' +
      '<tbody><tr><td>D</td><td>E</td></tr><tr><td>F</td><td>G</td></tr></tbody></table>'
    const rows = tableRows()
    rows.forEach((row, index) => {
      row.getBoundingClientRect = () => new DOMRect(0, 100 + index * 20, 300, 20)
    })
    expect(tableRowAt(nodeOf('A'), 145)).toBe(rows[1])
    const ranges = rangesBetween(body, at('B', 0), at('E', 1))
    expect(textOf(ranges)).toBe('BCDE')
    expect(textOf(ranges)).not.toContain('A')
  })

  it('is empty when a re-render replaced or shortened a node under the pointer', () => {
    body.innerHTML = TABLE1
    const from = at('SPANA', 0, tableRows()[1])
    const to = at('R2C', 3)
    body.innerHTML = '<p>replaced</p>'
    expect(rangesBetween(body, from, to)).toEqual([])
    body.innerHTML = TABLE1
    const nearEnd = at('SPANA', 5, tableRows()[1])
    const end = at('R2C', 3)
    nodeOf('SPANA').data = 'SPA'
    expect(rangesBetween(body, nearEnd, end)).toEqual([])
  })

  it('is empty when both ends meet', () => {
    body.innerHTML = TABLE1
    const position = at('SPANA', 2, tableRows()[1])
    expect(rangesBetween(body, position, { ...position })).toEqual([])
  })
})
