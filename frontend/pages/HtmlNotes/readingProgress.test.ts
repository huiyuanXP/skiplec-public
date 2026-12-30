import { afterEach, describe, expect, it } from 'vitest'
import { chapterReadStatus, READ_DONE_AT } from '@/lib/chapterProgress'
import { measureReadingProgress } from './readingProgress'
import type { ReadingSurface } from './noteReadingPosition'

interface Layout {
  /** Viewport-relative tops of the note's elements in document order, after scrolling. */
  tops: number[]
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

function surfaceWith(html: string, layout: Layout): ReadingSurface {
  const scroller = document.createElement('div')
  scroller.innerHTML = html
  document.body.appendChild(scroller)
  Object.defineProperty(scroller, 'clientHeight', { value: layout.clientHeight, configurable: true })
  Object.defineProperty(scroller, 'scrollHeight', { value: layout.scrollHeight, configurable: true })
  scroller.scrollTop = layout.scrollTop
  Array.from(scroller.children).forEach((child, index) => {
    child.getBoundingClientRect = () => ({ top: layout.tops[index] ?? 9999 }) as DOMRect
  })
  return { root: scroller, scroller, events: scroller }
}

afterEach(() => {
  document.body.innerHTML = ''
})

const THREE_CHAPTERS = '<h1>Title</h1><h2>One</h2><h2>Two</h2><h2>Three</h2>'

describe('measureReadingProgress', () => {
  it('reports the scroll position and the furthest viewport bottom', () => {
    const surface = surfaceWith('<p>text</p>', { tops: [0], scrollTop: 300, scrollHeight: 1000, clientHeight: 400 })

    const measurement = measureReadingProgress(surface)

    expect(measurement.position).toBeCloseTo(0.5)
    expect(measurement.furthest).toBeCloseTo(0.7)
  })

  it('treats a note that fits the viewport as fully scrolled', () => {
    const surface = surfaceWith('<p>text</p>', { tops: [0], scrollTop: 0, scrollHeight: 300, clientHeight: 400 })

    const measurement = measureReadingProgress(surface)

    expect(measurement.position).toBe(1)
    expect(measurement.furthest).toBe(1)
  })

  it('measures only the chapters in view, by how far the viewport bottom has entered them', () => {
    // Chapters start at 0, 400, 800 (viewport-relative); the note ends at 1200. Viewport is 0..500.
    const surface = surfaceWith(THREE_CHAPTERS, {
      tops: [-100, 0, 400, 800],
      scrollTop: 100,
      scrollHeight: 1300,
      clientHeight: 500,
    })

    const measurement = measureReadingProgress(surface)

    expect(measurement.titles).toEqual(['One', 'Two', 'Three'])
    // Chapter one spans 0..400 and is fully in view; chapter two spans 400..800 and is a quarter entered.
    expect(measurement.chapters).toEqual([
      { index: 0, read: 1 },
      { index: 1, read: 0.25 },
    ])
  })

  it('leaves chapters the viewport never touched out of the report', () => {
    const surface = surfaceWith(THREE_CHAPTERS, {
      tops: [-900, -800, -400, 0],
      scrollTop: 900,
      scrollHeight: 1400,
      clientHeight: 500,
    })

    const reported = measureReadingProgress(surface).chapters.map((chapter) => chapter.index)

    expect(reported).toEqual([2])
  })

  it('reports only A at index 1 after a chapter containing a quoted heading', () => {
    const surface = surfaceWith('<h2>X</h2><blockquote><h2>Quoted</h2></blockquote><h2>A</h2><h2>B</h2>', {
      tops: [-360, -180, 0, 400],
      scrollTop: 360,
      scrollHeight: 1000,
      clientHeight: 380,
    })
    const [quoted] = surface.root.querySelectorAll('blockquote h2')
    quoted.getBoundingClientRect = () => ({ top: -180 }) as DOMRect

    expect(measureReadingProgress(surface).chapters).toEqual([{ index: 1, read: 0.95 }])
  })

  it('skips editor placeholders and widgets while counting inline content', () => {
    const surface = surfaceWith(
      '<h2><button class="ProseMirror-widget">Regenerate</button><br class="ProseMirror-trailingBreak"></h2>' +
        '<h2><span data-math="x"></span><img class="ProseMirror-separator"><br class="ProseMirror-trailingBreak"></h2>' +
        '<h2>A<button class="ProseMirror-widget">Regenerate</button></h2>',
      { tops: [-100, 0, 400], scrollTop: 100, scrollHeight: 1000, clientHeight: 380 },
    )

    expect(measureReadingProgress(surface).titles).toEqual(['', 'A'])
  })

  it('marks the last chapter read once the note bottom is reached', () => {
    const surface = surfaceWith(THREE_CHAPTERS, {
      tops: [-1500, -1400, -900, -300],
      scrollTop: 1500,
      scrollHeight: 2000,
      clientHeight: 500,
    })

    const last = measureReadingProgress(surface).chapters.find((chapter) => chapter.index === 2)

    expect(last?.read).toBe(1)
  })

  it('counts a note without H2 headings as one chapter over its whole body', () => {
    const surface = surfaceWith('<h1>Title</h1><p>text</p>', {
      tops: [0, 100],
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 500,
    })

    const measurement = measureReadingProgress(surface)

    expect(measurement.titles).toEqual([''])
    expect(measurement.chapters).toEqual([{ index: 0, read: 0.25 }])
  })

  it('reads no chapter from a heading inside a card, and ends a chapter where its card starts', () => {
    const end = '<note-chapter-end data-note-overlay=""><h2>A question</h2></note-chapter-end>'
    // Chapter one's text spans 0..400; the card below it takes 400..900. The viewport is 0..400.
    const surface = surfaceWith(`<h2>One</h2>${end}<h2>Two</h2>`, {
      tops: [0, 400, 900],
      scrollTop: 0,
      scrollHeight: 2000,
      clientHeight: 400,
    })
    surface.root.querySelector('note-chapter-end')!.getBoundingClientRect = () =>
      ({ top: 400, width: 600, height: 500 }) as DOMRect

    const measurement = measureReadingProgress(surface)

    expect(measurement.titles).toEqual(['One', 'Two'])
    expect(measurement.chapters).toEqual([{ index: 0, read: 1 }])
  })

  it('counts at most the chapters the server tracks', () => {
    const headings = Array.from({ length: 70 }, (_, n) => `<h2>C${n}</h2>`).join('')
    const surface = surfaceWith(headings, {
      tops: Array.from({ length: 70 }, (_, n) => n * 100),
      scrollTop: 0,
      scrollHeight: 7000,
      clientHeight: 500,
    })

    expect(measureReadingProgress(surface).titles).toHaveLength(60)
  })
})

describe('chapterReadStatus', () => {
  it('shows unread, in progress and done at the thresholds the server uses', () => {
    expect(chapterReadStatus(0)).toBe('unread')
    expect(chapterReadStatus(0.01)).toBe('in_progress')
    expect(chapterReadStatus(READ_DONE_AT - 0.01)).toBe('in_progress')
    expect(chapterReadStatus(READ_DONE_AT)).toBe('done')
    expect(chapterReadStatus(1)).toBe('done')
  })
})
