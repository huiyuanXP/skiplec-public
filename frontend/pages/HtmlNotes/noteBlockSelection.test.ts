import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { blocksInBox, boxBetween, noteBlocks, rangeForBlocks, type SelectionBox } from './noteBlockSelection'
import { MAX_STUDY_PASSAGE_QUOTE, studyPassageFromRange } from './renderedText'

let body: HTMLElement

/** Stacks the blocks 40px apart, 20px tall, from x 10 to 310. */
function render(markup: string): HTMLElement[] {
  body.innerHTML = markup
  const blocks = noteBlocks(body)
  blocks.forEach((block, index) => {
    block.getBoundingClientRect = () => new DOMRect(10, index * 40, 300, 20)
  })
  return blocks
}

function quote(box: SelectionBox) {
  const range = rangeForBlocks(blocksInBox(body, box))
  return range ? studyPassageFromRange(body, range) : null
}

const point = (x: number, y: number) => ({ x, y })

beforeEach(() => {
  body = document.createElement('div')
  document.body.appendChild(body)
})
afterEach(() => body.remove())

describe('boxed note blocks', () => {
  it('counts direct children and top-level list items as blocks', () => {
    const blocks = render('<h1>Title</h1><ul><li>One<ul><li>Nested</li></ul></li><li>Two</li></ul><p>Tail</p>')

    expect(blocks.map((block) => block.tagName)).toEqual(['H1', 'LI', 'LI', 'P'])
  })

  it('leaves a note overlay out of the blocks it can box', () => {
    const blocks = render(
      '<p>First.</p><note-chapter-end data-note-overlay=""><p>Quiz card</p></note-chapter-end><p>Last.</p>',
    )

    expect(blocks.map((block) => block.textContent)).toEqual(['First.', 'Last.'])
  })

  it('quotes a tapped block', () => {
    render('<p>First.</p><p>Second.</p>')

    expect(quote(boxBetween(point(20, 45), point(20, 45)))?.text).toBe('Second.')
  })

  it('quotes a contiguous passage whichever way the box was drawn', () => {
    render('<p>First.</p><ol><li>Alpha</li><li>Beta</li></ol><p>Last.</p>')
    const down = quote(boxBetween(point(20, 45), point(200, 130)))

    expect(down).toMatchObject({ text: 'Alpha\nBeta\nLast.', start: 'First.\n'.length, truncated: false })
    expect(quote(boxBetween(point(200, 130), point(20, 45)))).toEqual(down)
  })

  it('reaches nothing with a box in the gap between blocks', () => {
    render('<p>First.</p><p>Second.</p>')

    expect(quote(boxBetween(point(20, 25), point(200, 35)))).toBeNull()
  })

  it('yields no text for an image block', () => {
    render('<p><img alt="figure"></p>')

    expect(quote(boxBetween(point(20, 10), point(20, 10)))?.text).toBe('')
  })

  it('marks a passage past the quote limit as truncated', () => {
    render(`<p>${'x'.repeat(MAX_STUDY_PASSAGE_QUOTE + 1)}</p>`)
    const passage = quote(boxBetween(point(20, 10), point(20, 10)))

    expect(passage?.text).toHaveLength(MAX_STUDY_PASSAGE_QUOTE)
    expect(passage?.truncated).toBe(true)
  })
})
