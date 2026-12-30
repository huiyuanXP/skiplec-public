import { describe, expect, it } from 'vitest'
import type { NoteHighlight } from '../../services/api/types'
import {
  highlightAnchor,
  HighlightQuoteTooLongError,
  highlightsOverlappingRange,
  MAX_NOTE_HIGHLIGHT_QUOTE,
} from './noteHighlight'

describe('highlightAnchor', () => {
  it('trims the quote, clamps the start offset and keeps 32 code points of context', () => {
    const prefix = `${'😀'.repeat(40)}`
    const suffix = `${'x'.repeat(40)}`
    const anchor = highlightAnchor([{ text: '  word  ', start: -4, prefix, suffix }])
    expect(anchor).toEqual([
      {
        quote: 'word',
        start: 0,
        prefix: '😀'.repeat(32),
        suffix: 'x'.repeat(32),
      },
    ])
  })

  it('rejects a selection longer than 2000 code points instead of truncating it', () => {
    const emoji = '😀'
    const quote = `${emoji}${'a'.repeat(MAX_NOTE_HIGHLIGHT_QUOTE)}`
    expect(() => highlightAnchor([{ text: quote }])).toThrow(HighlightQuoteTooLongError)
    expect(() => highlightAnchor([{ text: 'x', truncated: true }])).toThrow(HighlightQuoteTooLongError)
    expect(() => highlightAnchor([{ text: 'new' }, { text: 'x', truncated: true }])).toThrow(HighlightQuoteTooLongError)
  })

  it('rejects passages whose combined quote exceeds the limit', () => {
    const half = 'x'.repeat(MAX_NOTE_HIGHLIGHT_QUOTE / 2 + 1)
    expect(() => highlightAnchor([{ text: half }, { text: half }])).toThrow(HighlightQuoteTooLongError)
  })

  it('keeps one anchor per non-empty passage', () => {
    const anchors = highlightAnchor([
      { text: '  first  ', start: 2 },
      { text: ' \n\t ' },
      { text: 'second', start: 10 },
    ])
    expect(anchors?.map((anchor) => anchor.quote)).toEqual(['first', 'second'])
  })

  it('returns null for empty or whitespace-only selections', () => {
    expect(highlightAnchor([{ text: '' }])).toBeNull()
    expect(highlightAnchor([{ text: ' \n\t ' }])).toBeNull()
    expect(highlightAnchor([{ text: 'word', start: 12 }])).toEqual([
      {
        quote: 'word',
        start: 12,
        prefix: '',
        suffix: '',
      },
    ])
  })
})

describe('highlightsOverlappingRange', () => {
  function stored(overrides: Partial<NoteHighlight> = {}): NoteHighlight {
    return {
      id: 'h1',
      color: 'yellow',
      quote: 'Hello world',
      start: 0,
      prefix: '',
      suffix: '',
      created_at: '2026-12-19T00:00:00Z',
      ...overrides,
    }
  }

  function rangeOver(text: Text, from: number, to: number): Range {
    const range = document.createRange()
    range.setStart(text, from)
    range.setEnd(text, to)
    return range
  }

  it('matches highlights touched by part of the selected text', () => {
    const root = document.createElement('div')
    root.innerHTML = '<p>Hello world</p><p>Second line</p>'
    document.body.append(root)
    try {
      const firstParagraph = root.querySelector('p')
      const secondParagraph = root.querySelectorAll('p')[1]
      if (!firstParagraph?.firstChild || !secondParagraph?.firstChild) throw new Error('missing test paragraphs')
      const first = firstParagraph.firstChild as Text
      const second = secondParagraph.firstChild as Text
      const firstBlock = stored()
      const secondBlock = stored({ id: 'h2', color: 'blue', quote: 'Second line', start: 12 })

      expect(highlightsOverlappingRange(root, [rangeOver(first, 6, first.length)], [firstBlock, secondBlock])).toEqual([
        firstBlock,
      ])
      expect(
        highlightsOverlappingRange(root, [rangeOver(first, 2, 4)], [firstBlock, secondBlock]).map((item) => item.id),
      ).toEqual(['h1'])
      expect(highlightsOverlappingRange(root, [rangeOver(second, 0, 3)], [firstBlock, secondBlock])).toEqual([
        secondBlock,
      ])
      expect(
        highlightsOverlappingRange(root, [rangeOver(first, 0, 5)], [stored({ quote: 'Missing', start: 0 })]),
      ).toEqual([])
      const collapsed = rangeOver(first, 2, 2)
      expect(highlightsOverlappingRange(root, [collapsed], [firstBlock])).toEqual([])
      expect(highlightsOverlappingRange(root, [collapsed, rangeOver(second, 0, 3)], [firstBlock, secondBlock])).toEqual(
        [secondBlock],
      )
    } finally {
      root.remove()
    }
  })
})
