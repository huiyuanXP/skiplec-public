import { afterEach, assert, beforeEach, describe, expect, it } from 'vitest'
import { rangesBetween } from './noteDragRanges'
import { besideNoteText, textPositionAt } from './noteGestureRange'

let surface: HTMLElement
let body: HTMLElement
let probed: { x: number; y: number }[]

const point = (x: number, y: number) => ({ x, y })
const text = (index: number) => body.children[index].firstChild as Text
const savedRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')

function layOut(rects: (node: Node) => DOMRect[]) {
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value(this: Range) {
      return rects(this.startContainer)
    },
  })
}

function answerWith(name: 'caretPositionFromPoint' | 'caretRangeFromPoint', value: unknown) {
  Object.defineProperty(document, name, { configurable: true, value })
}

beforeEach(() => {
  surface = document.body.appendChild(document.createElement('div'))
  body = surface.appendChild(document.createElement('div'))
  body.innerHTML = '<p>first line</p><p>second line</p>'
  // The panel shows x 0..400, y 100..300; the note body runs from above it to below it.
  surface.getBoundingClientRect = () => new DOMRect(0, 100, 400, 200)
  Object.defineProperty(surface, 'clientWidth', { value: 400 })
  Object.defineProperty(surface, 'clientHeight', { value: 200 })
  body.getBoundingClientRect = () => new DOMRect(50, 40, 300, 600)
  Array.from(body.children).forEach((block, index) => {
    block.getBoundingClientRect = () => new DOMRect(50, 150 + index * 40, 300, 20)
  })
  probed = []
  // Every text is level with every point unless a test lays its lines out.
  layOut(() => [new DOMRect(0, -1000, 1000, 3000)])
  answerWith('caretPositionFromPoint', (x: number, y: number) => {
    probed.push({ x, y })
    return { offsetNode: text(0), offset: 2 }
  })
})

afterEach(() => {
  surface.remove()
  Reflect.deleteProperty(document, 'caretPositionFromPoint')
  Reflect.deleteProperty(document, 'caretRangeFromPoint')
  if (savedRects) Object.defineProperty(Range.prototype, 'getClientRects', savedRects)
  else Reflect.deleteProperty(Range.prototype, 'getClientRects')
})

describe('textPositionAt', () => {
  it.each([
    ['left of the note', point(10, 200), point(51, 200)],
    ['right of the panel', point(900, 200), point(349, 200)],
    ['above the panel', point(200, -20), point(200, 101)],
    ['below the panel', point(200, 900), point(200, 299)],
  ])('looks inside the visible note for a point %s', (_, at, expected) => {
    expect(textPositionAt(surface, body, at)).toEqual({ node: text(0), offset: 2 })
    expect(probed).toEqual([expected])
  })

  it('finds nothing when no part of the note is in view', () => {
    body.getBoundingClientRect = () => new DOMRect(50, 400, 300, 600)
    expect(textPositionAt(surface, body, point(200, 200))).toBeNull()
    expect(probed).toEqual([])
  })

  it('finds nothing where the browser reports no caret or something else covers the spot', () => {
    answerWith('caretPositionFromPoint', () => null)
    expect(textPositionAt(surface, body, point(200, 200))).toBeNull()
    const overlay = surface.appendChild(document.createElement('div'))
    answerWith('caretPositionFromPoint', () => ({ offsetNode: overlay, offset: 0 }))
    expect(textPositionAt(surface, body, point(200, 200))).toBeNull()
  })

  it('reaches content that runs past the box of the note, as a long formula does', () => {
    Object.defineProperty(body, 'scrollWidth', { value: 900 })
    textPositionAt(surface, body, point(900, 200))
    expect(probed).toEqual([point(399, 200)])
  })

  describe('where the browser names a boundary between blocks', () => {
    beforeEach(() => {
      // Each block holds one line of text, 80 wide, filling the block's height.
      layOut((node) => {
        const { top, height } = node.parentElement!.getBoundingClientRect()
        return [new DOMRect(50, top, 80, height)]
      })
      answerWith('caretPositionFromPoint', (x: number, y: number) => {
        probed.push({ x, y })
        const line = Array.from(body.children).findIndex((block) => {
          const { top, bottom } = block.getBoundingClientRect()
          return x < 130 && y >= top && y < bottom
        })
        // Off the text: the boundary after the last block, which as a range end takes it whole.
        return line < 0 ? { offsetNode: body, offset: 2 } : { offsetNode: text(line), offset: 4 }
      })
    })

    it('reads a spot beside a line off the near end of that line', () => {
      expect(textPositionAt(surface, body, point(300, 160))).toEqual({ node: text(0), offset: 4 })
      expect(probed).toEqual([point(300, 160), point(129, 160)])
    })

    it('reads the blank between two blocks as the end of the line above', () => {
      const from = textPositionAt(surface, body, point(60, 180))
      const to = textPositionAt(surface, body, point(300, 180))
      expect(from).toEqual({ node: text(0), offset: 'first line'.length })
      expect(to).toEqual(from)
    })

    it('takes the start of the note above its first line', () => {
      expect(textPositionAt(surface, body, point(300, 120))).toEqual({ node: text(0), offset: 0 })
    })

    it('takes the near end of a line whose glyphs name no text position, as formulas do', () => {
      answerWith('caretPositionFromPoint', () => ({ offsetNode: body, offset: 1 }))
      expect(textPositionAt(surface, body, point(300, 160))).toEqual({ node: text(0), offset: 'first line'.length })
      expect(textPositionAt(surface, body, point(52, 160))).toEqual({ node: text(0), offset: 0 })
    })

    it('skips the unseen MathML copy of a formula', () => {
      const copy = body.appendChild(document.createElement('span'))
      copy.className = 'katex-mathml'
      copy.textContent = 'E = mc^2'
      copy.getBoundingClientRect = () => new DOMRect(50, 230, 80, 20)
      expect(textPositionAt(surface, body, point(300, 240))).toEqual({ node: text(1), offset: 'second line'.length })
    })

    it('reads the blank around the note off the line at that height', () => {
      answerWith('caretPositionFromPoint', (x: number) =>
        x < 130 ? { offsetNode: text(0), offset: 4 } : { offsetNode: surface, offset: 0 },
      )
      expect(textPositionAt(surface, body, point(300, 160))).toEqual({ node: text(0), offset: 4 })
    })

    it('finds nothing where the line at that height is out of sight', () => {
      answerWith('caretPositionFromPoint', (x: number) => (x < 130 ? null : { offsetNode: surface, offset: 0 }))
      expect(textPositionAt(surface, body, point(300, 160))).toBeNull()
    })
  })

  describe('where the point is level with a line but on none of its text', () => {
    // Glyphs as [left, top, width, height], keyed by their text.
    let glyphs: Record<string, [number, number, number, number]>
    /** The text node holding `words`. */
    const node = (words: string) => {
      const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
      for (let next = walker.nextNode(); next; next = walker.nextNode()) {
        if (next.textContent === words) return next as Text
      }
      throw new Error('No such text: ' + words)
    }
    const boxed = (element: Element, top: number, height: number, left = 50, width = 300) => {
      element.getBoundingClientRect = () => new DOMRect(left, top, width, height)
    }
    /** The browser's answer: a caret in `answer`, or on glyphs the offset 1 of the text under the point. */
    const browserNames = (answer: { offsetNode: Node; offset: number }) =>
      answerWith('caretPositionFromPoint', (x: number, y: number) => {
        const under = Object.entries(glyphs).find(
          ([, [left, top, width, height]]) => x >= left && x < left + width && y >= top && y < top + height,
        )
        return under ? { offsetNode: node(under[0]), offset: 1 } : answer
      })
    const lay = (content: string, lines: typeof glyphs) => {
      body.innerHTML = content
      glyphs = lines
      layOut((target) => {
        const [left, top, width, height] = glyphs[target.textContent!] ?? [0, 0, 0, 0]
        return [new DOMRect(left, top, width, height)]
      })
    }

    it('stays in the cell under the point, in the padding above and below its text', () => {
      lay('<table><tbody><tr><td>one</td><td>two</td><td>three</td></tr></tbody></table>', {
        one: [60, 160, 40, 18],
        two: [160, 160, 40, 18],
        three: [260, 160, 40, 18],
      })
      boxed(body.firstElementChild!, 140, 58)
      body.querySelectorAll('td').forEach((cell, index) => boxed(cell, 140, 58, 50 + index * 100, 100))
      const row = body.querySelector('tr')!
      // Beyond half a line off the glyphs, yet still this cell's row.
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(180, 195))).toEqual({ node: node('two'), offset: 1, row })
      expect(textPositionAt(surface, body, point(55, 143))).toEqual({ node: node('one'), offset: 1, row })
      // A text caret from another line is as far off as a boundary.
      browserNames({ offsetNode: node('three'), offset: 'three'.length })
      expect(textPositionAt(surface, body, point(180, 195))).toEqual({ node: node('two'), offset: 1, row })
    })

    it('takes the line it is level with, not the end of the line above', () => {
      lay('<ul><li>alpha</li><li>beta</li></ul>', { alpha: [60, 150, 80, 18], beta: [60, 178, 80, 18] })
      boxed(body.firstElementChild!, 145, 56)
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(300, 171))).toEqual({ node: node('alpha'), offset: 1 })
      expect(textPositionAt(surface, body, point(52, 175))).toEqual({ node: node('beta'), offset: 1 })
    })

    it('settles the line by height, whatever the sizes of the glyphs on it', () => {
      lay('<p>lead <code>code</code> tail</p>', {
        'lead ': [60, 150, 40, 18],
        code: [100, 149, 40, 22],
        ' tail': [140, 150, 40, 18],
      })
      boxed(body.firstElementChild!, 145, 30)
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(62, 173))).toEqual({ node: node('lead '), offset: 1 })
      expect(textPositionAt(surface, body, point(300, 173))).toEqual({ node: node(' tail'), offset: 1 })
    })

    it('takes no line far off all of them, as on an image or around a table', () => {
      lay('<p>above</p><p>words<img></p>', { above: [60, 150, 80, 18], words: [60, 250, 80, 18] })
      boxed(body.children[0], 150, 18)
      boxed(body.children[1], 180, 90)
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(300, 200))).toEqual({ node: node('above'), offset: 'above'.length })

      lay('<p>above</p><div><table><tbody><tr><td>cell</td></tr></tbody></table></div>', {
        above: [60, 150, 80, 18],
        cell: [60, 215, 80, 18],
      })
      boxed(body.children[0], 150, 18)
      boxed(body.children[1], 180, 70)
      boxed(body.querySelector('td')!, 210, 28)
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(300, 205))).toEqual({ node: node('above'), offset: 'above'.length })
    })

    const scrolledTable = () => {
      lay('<div><table><tbody><tr><td>one</td><td>two</td><td>three</td><td>four</td></tr></tbody></table></div>', {
        one: [20, 160, 60, 18],
        two: [120, 160, 60, 18],
        three: [260, 160, 80, 18],
        four: [400, 160, 60, 18],
      })
      const wrapper = body.firstElementChild as HTMLElement
      boxed(wrapper, 140, 58, 100, 200)
      wrapper.style.overflowX = 'auto'
      Object.defineProperty(wrapper, 'clientWidth', { value: 200, configurable: true })
      Object.defineProperty(wrapper, 'scrollWidth', { value: 460, configurable: true })
      const cells = Array.from(body.querySelectorAll('td'))
      ;[20, 120, 260, 400].forEach((left, index) => boxed(cells[index], 140, 58, left, index === 2 ? 80 : 60))
      const row = body.querySelector('tr') as HTMLTableRowElement
      boxed(row, 140, 58, 20, 440)
      return row
    }

    it('reads the visible cell of a table scrolled inside its own box', () => {
      const row = scrolledTable()
      answerWith('caretPositionFromPoint', (x: number, y: number) => {
        probed.push({ x, y })
        return { offsetNode: body, offset: 1 }
      })
      expect(textPositionAt(surface, body, point(55, 160))).toEqual({ node: node('two'), offset: 0, row })
      const leftProbe = probed[probed.length - 1]
      expect(leftProbe.x).toBeGreaterThanOrEqual(100)
      expect(leftProbe.x).toBeLessThanOrEqual(300)
      probed.length = 0
      expect(textPositionAt(surface, body, point(400, 160))).toEqual({
        node: node('three'),
        offset: 'three'.length,
        row,
      })
      const rightProbe = probed[probed.length - 1]
      expect(rightProbe.x).toBeGreaterThanOrEqual(100)
      expect(rightProbe.x).toBeLessThanOrEqual(300)
    })

    it('passes over a caret for a cell scrolled out of view', () => {
      const row = scrolledTable()
      browserNames({ offsetNode: node('one'), offset: 1 })
      expect(textPositionAt(surface, body, point(55, 160))).toEqual({ node: node('two'), offset: 1, row })
    })

    it('ends at the clipped text of a cell that shows only its padding', () => {
      const row = scrolledTable()
      boxed(body.querySelector('td')!, 140, 58, 20, 90)
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(55, 160))).toEqual({ node: node('one'), offset: 'one'.length, row })
    })

    it('takes the nearest text boundary on either side when only cell padding shows', () => {
      const row = scrolledTable()
      const [left, , third, right] = Array.from(row.cells)
      left.innerHTML = '<strong>head</strong>tail'
      right.innerHTML = '<strong>start</strong>end'
      boxed(left, 140, 58, 20, 90)
      boxed(third, 140, 58, 210, 80)
      boxed(right, 140, 58, 290, 100)
      glyphs.head = [30, 160, 21, 18]
      glyphs.tail = [51, 160, 38, 18]
      glyphs.three = [220, 160, 60, 18]
      glyphs.start = [311, 160, 38, 18]
      glyphs.end = [349, 160, 21, 18]
      answerWith('caretPositionFromPoint', () => ({ offsetNode: body, offset: 1 }))
      const from = textPositionAt(surface, body, point(55, 160))
      const to = textPositionAt(surface, body, point(345, 160))
      assert(from && to)
      expect(rangesBetween(body, from, to).map(String)).toEqual(['twothree'])
      expect(rangesBetween(body, to, from).map(String)).toEqual(['twothree'])
      expect(from).toEqual({ node: node('tail'), offset: 'tail'.length, row })
      expect(to).toEqual({ node: node('start'), offset: 0, row })
    })

    const multilineTable = () => {
      lay(
        '<div><table><tbody><tr><td rowspan="2"><strong>head</strong>tail<br>lower</td>' +
          '<td>two</td><td>three</td><td rowspan="2">upper<br><strong>start</strong>end</td></tr>' +
          '<tr><td>four</td><td>five</td></tr></tbody></table></div>',
        {
          head: [30, 150, 30, 18],
          tail: [60, 150, 32, 18],
          lower: [30, 187, 40, 18],
          two: [126, 150, 30, 18],
          three: [234, 150, 40, 18],
          upper: [306, 150, 40, 18],
          start: [306, 187, 40, 18],
          end: [346, 187, 24, 18],
          four: [126, 187, 32, 18],
          five: [234, 187, 32, 18],
        },
      )
      const wrapper = body.firstElementChild as HTMLElement
      boxed(wrapper, 140, 74, 100, 200)
      wrapper.style.overflowX = 'auto'
      Object.defineProperties(wrapper, { clientWidth: { value: 200 }, scrollWidth: { value: 380 } })
      const [first, second] = body.querySelectorAll('tr')
      boxed(first, 140, 37, 10, 380)
      boxed(second, 177, 37, 10, 380)
      boxed(first.cells[0], 140, 74, 10, 100)
      boxed(first.cells[3], 140, 74, 290, 100)
      boxed(first.cells[1], 140, 37, 110, 90)
      boxed(first.cells[2], 140, 37, 200, 90)
      boxed(second.cells[0], 177, 37, 110, 90)
      boxed(second.cells[1], 177, 37, 200, 90)
      answerWith('caretPositionFromPoint', (x: number) => {
        if (x === 273) return { offsetNode: node('three'), offset: 'three'.length }
        if (x === 127) return { offsetNode: node('four'), offset: 0 }
        return { offsetNode: body, offset: 1 }
      })
      return { first, second }
    }

    it.each([
      [55, 273, 159, 'twothree'],
      [273, 55, 159, 'twothree'],
      [345, 127, 196, 'fourfive'],
      [127, 345, 196, 'fourfive'],
    ] as const)('skips a clipped multiline cell from x=%i to x=%i at y=%i', (x1, x2, y, expected) => {
      multilineTable()
      const from = textPositionAt(surface, body, point(x1, y))
      const to = textPositionAt(surface, body, point(x2, y))
      assert(from && to)
      expect(rangesBetween(body, from, to).map(String)).toEqual([expected])
    })

    it('checks the whole cell when the browser returns a clipped caret at the scroll edge', () => {
      const { first } = multilineTable()
      boxed(body, 40, 600, 99, 202)
      browserNames({ offsetNode: node('tail'), offset: 4 })
      expect(textPositionAt(surface, body, point(55, 159))).toEqual({ node: node('lower'), offset: 5, row: first })
    })

    it('keeps the pointer row when the clipped cell text also lies above the panel', () => {
      const { second } = multilineTable()
      boxed(surface, 190, 200, 0, 400)
      glyphs.upper = [306, 145, 40, 18]
      glyphs.start = [306, 166, 40, 18]
      glyphs.end = [346, 166, 24, 18]
      expect(textPositionAt(surface, body, point(345, 196))).toEqual({ node: node('upper'), offset: 0, row: second })
    })

    it('uses the pointer line when another line of the cell is visible', () => {
      const { first, second } = multilineTable()
      glyphs.lower = [30, 187, 75, 18]
      glyphs.upper = [295, 150, 40, 18]
      expect(textPositionAt(surface, body, point(55, 159))).toEqual({ node: node('tail'), offset: 4, row: first })
      expect(textPositionAt(surface, body, point(345, 196))).toEqual({ node: node('start'), offset: 0, row: second })
    })

    it('reads a table with no horizontal scrolling like one outside a box', () => {
      const lines = {
        one: [60, 160, 60, 18] as [number, number, number, number],
        two: [140, 160, 60, 18] as [number, number, number, number],
      }
      const setup = (wrapped: boolean) => {
        const content = '<table><tbody><tr><td>one</td><td>two</td></tr></tbody></table>'
        lay(wrapped ? `<div>${content}</div>` : content, lines)
        const table = body.querySelector('table')!
        boxed(table, 140, 30)
        const scroller = wrapped ? (body.firstElementChild as HTMLElement) : table
        boxed(scroller, 140, 30, 50, 200)
        scroller.style.overflowX = 'auto'
        Object.defineProperty(scroller, 'clientWidth', { value: 200, configurable: true })
        Object.defineProperty(scroller, 'scrollWidth', { value: 200, configurable: true })
        const cells = Array.from(table.querySelectorAll('td'))
        boxed(cells[0], 140, 30, 50, 100)
        boxed(cells[1], 140, 30, 150, 100)
        const row = table.querySelector('tr') as HTMLTableRowElement
        boxed(row, 140, 30, 50, 200)
        browserNames({ offsetNode: body, offset: 1 })
        const got = textPositionAt(surface, body, point(280, 155))!
        return { text: (got.node as Text).data, offset: got.offset, row: got.row?.textContent }
      }
      expect(setup(true)).toEqual(setup(false))
    })

    it('reads the nearest cell at that height in a table with a rowspan, and its row', () => {
      lay(
        '<table><tbody><tr><td rowspan="2">SPANA</td><td>R1B</td><td>R1C</td></tr>' +
          '<tr><td>R2B</td><td>R2C</td></tr></tbody></table>',
        {
          SPANA: [60, 151, 80, 18],
          R1B: [160, 141, 70, 18],
          R1C: [260, 141, 70, 18],
          R2B: [160, 162, 70, 18],
          R2C: [260, 162, 70, 18],
        },
      )
      const table = body.firstElementChild as HTMLTableElement
      boxed(table, 140, 40, 50, 300)
      const rows = Array.from(table.querySelectorAll('tr')) as HTMLTableRowElement[]
      boxed(rows[0], 140, 20, 50, 300)
      boxed(rows[1], 160, 20, 50, 300)
      const cells = Array.from(table.querySelectorAll('td'))
      boxed(cells[0], 140, 40, 50, 100)
      boxed(cells[1], 140, 20, 150, 100)
      boxed(cells[2], 140, 20, 250, 100)
      boxed(cells[3], 160, 20, 150, 100)
      boxed(cells[4], 160, 20, 250, 100)
      browserNames({ offsetNode: node('R2B'), offset: 2 })
      expect(textPositionAt(surface, body, point(55, 170))).toEqual({
        node: node('SPANA'),
        offset: 1,
        row: rows[1],
      })
    })

    it.each([
      ['SPANA', 55, 0],
      ['SPANC', 345, 'SPANC'.length],
    ] as const)('keeps the pointer row when %s has scrolled above the panel', (span, x, offset) => {
      lay(
        '<table><tbody><tr><td rowspan="2">SPANA</td><td>R1B</td><td rowspan="2">SPANC</td></tr>' +
          '<tr><td>R2B</td></tr></tbody></table>',
        {
          SPANA: [60, 70, 80, 18],
          SPANC: [260, 70, 80, 18],
          R1B: [160, 70, 70, 18],
          R2B: [160, 110, 70, 18],
        },
      )
      const table = body.getElementsByTagName('table')[0]
      boxed(table, 60, 80)
      boxed(table.rows[0], 60, 40)
      boxed(table.rows[1], 100, 40)
      boxed(table.rows[0].cells[0], 60, 80, 50, 100)
      boxed(table.rows[0].cells[1], 60, 40, 150, 100)
      boxed(table.rows[0].cells[2], 60, 80, 250, 100)
      boxed(table.rows[1].cells[0], 100, 40, 150, 100)
      browserNames({ offsetNode: node('R2B'), offset: 2 })
      expect(textPositionAt(surface, body, point(x, 120))).toEqual({ node: node(span), offset, row: table.rows[1] })
    })

    it('takes the browser caret directly in a table without rowspans', () => {
      lay('<table><tbody><tr><td>one</td><td>two</td></tr></tbody></table>', {
        one: [60, 150, 70, 18],
        two: [200, 150, 70, 18],
      })
      const table = body.firstElementChild as HTMLTableElement
      boxed(table, 140, 20, 50, 300)
      const row = table.querySelector('tr') as HTMLTableRowElement
      boxed(row, 140, 20, 50, 300)
      const cells = Array.from(table.querySelectorAll('td'))
      boxed(cells[0], 140, 20, 50, 100)
      boxed(cells[1], 140, 20, 150, 100)
      browserNames({ offsetNode: node('two'), offset: 1 })
      expect(textPositionAt(surface, body, point(55, 150))).toEqual({ node: node('two'), offset: 1, row })
    })

    it('ends at the boundary after a table with rowspans', () => {
      lay(
        '<p>above</p>' +
          '<table><tbody><tr><td rowspan="2">SPANA</td><td>R1B</td></tr><tr><td>R2B</td></tr></tbody></table>' +
          '<p>after</p>',
        {
          above: [60, 120, 80, 18],
          SPANA: [60, 145, 80, 18],
          R1B: [160, 145, 70, 18],
          R2B: [160, 165, 70, 18],
          after: [60, 210, 80, 18],
        },
      )
      boxed(body.children[0], 120, 20, 50, 300)
      const table = body.children[1] as HTMLTableElement
      boxed(table, 140, 40, 50, 300)
      boxed(body.children[2], 200, 20, 50, 300)
      const rows = Array.from(table.querySelectorAll('tr')) as HTMLTableRowElement[]
      boxed(rows[0], 140, 20, 50, 300)
      boxed(rows[1], 160, 20, 50, 300)
      const cells = Array.from(table.querySelectorAll('td'))
      boxed(cells[0], 140, 40, 50, 100)
      boxed(cells[1], 140, 20, 150, 100)
      boxed(cells[2], 160, 20, 150, 100)
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(300, 190))).toEqual({ node: body, offset: 2 })
    })

    it('ends at the text above for an ordinary table', () => {
      lay(
        '<p>above</p>' +
          '<table><tbody><tr><td>R1A</td><td>R1B</td></tr><tr><td>R2A</td><td>R2B</td></tr></tbody></table>' +
          '<p>after</p>',
        {
          above: [60, 120, 80, 18],
          R1A: [60, 145, 70, 18],
          R1B: [160, 145, 70, 18],
          R2A: [60, 165, 70, 18],
          R2B: [160, 165, 70, 18],
          after: [60, 210, 80, 18],
        },
      )
      boxed(body.children[0], 120, 20, 50, 300)
      const table = body.children[1] as HTMLTableElement
      boxed(table, 140, 40, 50, 300)
      boxed(body.children[2], 200, 20, 50, 300)
      const rows = Array.from(table.querySelectorAll('tr')) as HTMLTableRowElement[]
      boxed(rows[0], 140, 20, 50, 300)
      boxed(rows[1], 160, 20, 50, 300)
      const cells = Array.from(table.querySelectorAll('td'))
      boxed(cells[0], 140, 20, 50, 100)
      boxed(cells[1], 140, 20, 150, 100)
      boxed(cells[2], 160, 20, 50, 100)
      boxed(cells[3], 160, 20, 150, 100)
      browserNames({ offsetNode: body, offset: 1 })
      expect(textPositionAt(surface, body, point(300, 190))).toEqual({
        node: node('R2B'),
        offset: 'R2B'.length,
        row: rows[1],
      })
    })
  })

  it('reads the caret as a range where the browser has no position API', () => {
    answerWith('caretPositionFromPoint', undefined)
    const caret = document.createRange()
    caret.setStart(text(1), 3)
    answerWith('caretRangeFromPoint', () => caret)
    expect(textPositionAt(surface, body, point(200, 200))).toEqual({ node: text(1), offset: 3 })
  })
})

describe('besideNoteText', () => {
  it.each([
    ['both above the first block', 120, 149, true],
    ['both below the last block', 260, 280, true],
    ['one above and one below', 120, 280, false],
    ['one on a block', 120, 160, false],
  ])('%s', (_, fromY, toY, expected) => {
    expect(besideNoteText(body, point(60, fromY), point(300, toY))).toBe(expected)
  })
})
