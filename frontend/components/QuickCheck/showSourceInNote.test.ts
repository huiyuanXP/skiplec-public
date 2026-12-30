import { afterEach, describe, expect, it } from 'vitest'
import { showSourceInNote } from './showSourceInNote'

const NOTE = [
  '<h2>One</h2><p>The TLB caches <em>page</em> entries.</p><note-chapter-end data-note-overlay=""><p>Only in the card</p></note-chapter-end>',
  '<h2>Two</h2><p>The TLB caches page entries.</p><note-chapter-end data-note-overlay=""></note-chapter-end>',
].join('')

function surface() {
  const scroller = document.body.appendChild(document.createElement('div'))
  scroller.innerHTML = `<div class="markdown-renderer">${NOTE}</div>`
  scroller.scrollTo = () => {}
  const [first, second] = scroller.querySelectorAll('note-chapter-end')
  return { scroller, first, second }
}

Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10)

afterEach(() => {
  document.body.innerHTML = ''
})

describe('showSourceInNote', () => {
  it('marks the sentence in the chapter the question belongs to, through Markdown marks', () => {
    const { scroller, first, second } = surface()
    const root = scroller.querySelector<HTMLElement>('.markdown-renderer')!

    const remove = showSourceInNote(second, scroller, 'The TLB caches **page** entries.')
    expect(root.dataset.noteSearchMatch).toBe('The TLB caches page entries.')
    remove?.()
    expect(root.dataset.noteSearchMatch).toBeUndefined()

    expect(showSourceInNote(first, scroller, 'The TLB caches *page* entries.')).not.toBeNull()
  })

  it('finds nothing for a sentence the note no longer holds or only a card shows', () => {
    const { scroller, first } = surface()

    expect(showSourceInNote(first, scroller, 'A removed sentence.')).toBeNull()
    expect(showSourceInNote(first, scroller, 'Only in the card')).toBeNull()
  })
})
