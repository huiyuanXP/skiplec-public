import { URL as NodeURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { studyPassageFromRange } from '../../pages/HtmlNotes/renderedText'
import { findMatches, highlightMatches } from './documentSearch'

const highlights = new Map<string, { ranges: Range[] }>()

afterEach(() => {
  highlights.clear()
  vi.unstubAllGlobals()
})

describe('search positions in normalized text', () => {
  it('returns to the selected occurrence when a passage occurs more than once', () => {
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal(
      'Highlight',
      class {
        constructor(...ranges: Range[]) {
          this.ranges = ranges
        }
        ranges: Range[]
      },
    )
    const root = document.createElement('div')
    root.innerHTML = '<p>TLB, then TLB</p>'
    const { hits, index } = findMatches(root, 'TLB', { noteId: 'n', requestId: 1, query: 'TLB', start: 10 })
    const highlight = highlightMatches(root, hits)
    highlight.show(index, false)
    expect(highlights.get('note-search-all')?.ranges).toHaveLength(2)
    expect(highlights.get('note-search-match')?.ranges[0].startOffset).toBe(10)
    highlight.clear()
  })

  it.each([
    ['a soft newline', '<p>Before target\nphrase after</p>', 'target\nphrase'],
    ['adjacent blocks', '<p>Before target</p><p>phrase after</p>', 'targetphrase'],
  ])('matches an indexed snippet with a space across %s while preserving rendered content', (_, html, matchedText) => {
    vi.stubGlobal('CSS', { highlights })
    vi.stubGlobal(
      'Highlight',
      class {
        constructor(...ranges: Range[]) {
          this.ranges = ranges
        }
        ranges: Range[]
      },
    )
    const root = document.createElement('div')
    root.innerHTML = html
    document.body.appendChild(root)
    try {
      const highlight = highlightMatches(
        root,
        findMatches(root, 'target phrase', { noteId: 'n', query: 'target phrase', snippet: 'Before target phrase after', requestId: 1 }).hits,
      )
      highlight.show(0, false)
      expect(highlights.get('note-search-match')?.ranges[0].toString()).toBe(matchedText)
      expect(root.innerHTML).toBe(html)
      highlight.clear()
      expect(highlights.size).toBe(0)
    } finally {
      root.remove()
    }
  })
})

it('matches Chinese and literal punctuation across marks, folding case', () => {
  const root = document.createElement('div')
  root.innerHTML = '<p>中<strong>文C</strong><a>++[.*]</a> 中文c++[.*] 中文CC</p>'
  expect(findMatches(root, '中文C++[.*]').hits.map((hit) => hit.range.toString())).toEqual([
    '中文C++[.*]',
    '中文c++[.*]',
  ])
})

it('reports overflow for dense long documents', () => {
  const root = document.createElement('div')
  root.textContent = '文'.repeat(22000)
  const result = findMatches(root, '文')
  expect(result.truncated).toBe(true)
  expect(result.hits.length).toBe(2000)
})

it('keeps whitespace literal in local replacements', () => {
  const root = document.createElement('div')
  root.textContent = 'cat catfish'
  expect(findMatches(root, 'cat ').hits.map((hit) => hit.text)).toEqual(['cat '])
})

it.each([1, 4101])('retains an explicit passage starting at %i', (start) => {
  const root = document.createElement('div')
  root.textContent = '哈'.repeat(4200)
  const { hits, index } = findMatches(root, '哈哈', { noteId: 'n', query: '哈哈', requestId: 1, passage: true, start })
  expect(hits[index].range.startOffset).toBe(start)
})

it('filters hidden ancestors and collapsed details but keeps the summary and read-only labels', () => {
  const root = document.createElement('div')
  root.innerHTML =
    '<section style="display:none"><p>hit hidden</p></section><details><summary>hit summary</summary><p>hit closed</p></details><div contenteditable="false">hit label</div>'
  const texts = () => findMatches(root, 'hit').hits.map(({ range }) => range.startContainer.textContent)
  expect(texts()).toEqual(['hit summary', 'hit label'])
  root.querySelector('details')?.setAttribute('open', '')
  expect(texts()).toEqual(['hit summary', 'hit closed', 'hit label'])
})

it('reveals the second saved passage across a hard break while keeping local search literal', () => {
  const root = document.createElement('div')
  root.innerHTML = '<p>one<br>two</p><p>x one<br>two</p>'
  const { hits, index } = findMatches(root, 'onetwo', {
    noteId: 'n',
    query: 'onetwo',
    passage: true,
    start: 10,
    requestId: 1,
  })
  expect(hits).toHaveLength(2)
  expect(hits[index].start).toBe(10)
  expect(hits[index].range.toString()).toBe('onetwo')
  expect(hits[index].range.endContainer.parentElement).toBe(root.lastElementChild)
  expect(findMatches(root, 'onetwo').hits).toHaveLength(0)
  expect(findMatches(root, 'two').hits[0].start).toBe(4)
  expect(findMatches(root, 'one two', { query: 'one two', requestId: 1, snippet: 'one two' }).hits).toHaveLength(2)
})

it('reveals a repeated passage after a read-only citation using captured editor offsets', () => {
  const root = document.createElement('div')
  root.setAttribute('contenteditable', 'true')
  root.innerHTML = '<p>hit <span contenteditable="false">P1</span> hit</p>'
  const text = root.firstChild?.lastChild
  if (!text) throw new Error('missing selection')
  const range = document.createRange()
  range.setStart(text, 1)
  range.setEnd(text, 4)
  const { start } = studyPassageFromRange(root, range)
  const { hits, index } = findMatches(root, 'hit', { noteId: 'n', query: 'hit', passage: true, start, requestId: 2 })
  expect(hits[index].range.startContainer).toBe(text)
  expect(findMatches(root, 'P1').hits).toHaveLength(0)
})

it('separates text around read-only atoms while keeping inline marks contiguous', () => {
  const root = document.createElement('div')
  root.setAttribute('contenteditable', 'true')
  root.innerHTML = '<p>中<span contenteditable="false">P1</span>文 中<strong>文</strong></p>'
  const { hits } = findMatches(root, '中文')
  expect(hits.map((hit) => hit.range.toString())).toEqual(['中文'])
})

it('chooses the closest repeated passage after stored offsets drift', () => {
  const root = document.createElement('div')
  root.innerHTML = '<p>a<br>b</p><p>hit</p><p>hit</p>'
  const { hits, index } = findMatches(root, 'hit', { noteId: 'n', query: 'hit', requestId: 1, passage: true, start: 7 })
  expect(hits[index].start).toBe(8)
})

it('keeps a visible descendant of a visibility-hidden ancestor', () => {
  const root = document.createElement('div')
  root.innerHTML =
    '<div style="visibility:hidden">hit hidden<span>hit inherited</span><span style="visibility:visible">hit shown</span></div>'
  expect(findMatches(root, 'hit').hits.map((hit) => hit.range.startContainer.textContent)).toEqual(['hit shown'])
})

it('uses distinct light and dark Veil tokens in the emitted highlight rules', () => {
  const themeCss = readFileSync(new NodeURL('../../styles/tokens.css', import.meta.url), 'utf8')
  const tokens = (selector: string) => {
    const block = themeCss.split(selector + ' {')[1].split('}')[0]
    return Object.fromEntries(
      Array.from(block.matchAll(/(--note-find-[\w-]+):\s*([^;]+);/g), ([, name, value]) => [name, value.trim()]),
    )
  }
  const light = tokens(':root')
  const dark = tokens('.dark')
  vi.stubGlobal('CSS', { highlights })
  vi.stubGlobal('Highlight', class {})
  const highlight = highlightMatches(document.body, [])
  try {
    const rules = document.head.lastElementChild?.textContent
    for (const key of ['--note-find-all', '--note-find-current', '--note-find-ink']) {
      expect(light[key]).toBeTruthy()
      expect(dark[key]).toBeTruthy()
      expect(light[key]).not.toBe(dark[key])
      expect(rules).toContain(`var(${key})`)
    }
    // A match running across a note overlay tints the note's text, not the card or translation between.
    for (const name of ['note-search-all', 'note-search-match']) {
      expect(rules).toMatch(
        new RegExp(`\\[data-note-overlay\\] \\*::highlight\\(${name}\\)[^}]*background-color: transparent`),
      )
    }
  } finally {
    highlight.clear()
  }
})

it('matches a saved passage with exact case but folds case for ordinary find', () => {
  const root = document.createElement('div')
  root.textContent = 'cache Cache'
  const result = findMatches(root, 'Cache', { query: 'Cache', start: 1, passage: true, noteId: 'n', requestId: 1 })
  expect(result.hits[result.index].start).toBe(6)
  expect(result.hits.map((h) => h.text)).toEqual(['Cache'])
  expect(findMatches(root, 'Cache').hits.map((h) => h.text)).toEqual(['cache', 'Cache'])
})

it('highlights the anchored passage when the saved case drifted at its own offset', () => {
  const root = document.createElement('div')
  root.innerHTML = '<p>cache layers keep data.</p><p>much later: Cache layers are slow</p>'
  const { hits, index } = findMatches(root, 'Cache layers', {
    noteId: 'n',
    query: 'Cache layers',
    passage: true,
    start: 0,
    requestId: 1,
  })
  expect(hits[index].start).toBe(0)
  expect(hits[index].text).toBe('cache layers')
  expect(hits.map((h) => h.start)).toEqual([0, 36])
})

it('uses the DOM selection boundary to locate a repeated passage after a hard break', () => {
  const root = document.createElement('div')
  root.innerHTML = '<p>a<br>b</p><p>x<br>ab</p>'
  const paragraph = root.lastElementChild
  if (!paragraph) throw new Error('missing selection')
  const range = document.createRange()
  range.setStart(paragraph, 1)
  range.setEnd(paragraph.lastChild as Text, 2)
  expect(studyPassageFromRange(root, range).start).toBe(6)
})

it.each([undefined, 0])('uses literal spaces for a local result with start %s', (start) => {
  const root = document.createElement('div')
  root.innerHTML = '<p>a b</p><p>a</p><p>b</p>'
  const query = 'a b'
  const result = findMatches(root, query, { query, start, requestId: 1 })
  expect(result.hits.map((hit) => hit.text)).toEqual(['a b'])
})
