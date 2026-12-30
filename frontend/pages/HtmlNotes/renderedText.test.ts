import { assert, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { MathNode } from '../../components/TiptapEditor/extensions/MathNode'
import {
  collectRenderedText,
  editorSelectionRange,
  locatePassage,
  offsetsForRange,
  rangeForOffsets,
  studyPassageFromEditorSelection,
  studyPassageFromRange,
} from './renderedText'

function render(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  document.body.appendChild(root)
  return root
}

describe('rangeForOffsets', () => {
  it('maps offsets inside one text node', () => {
    const rendered = collectRenderedText(render('<p>Gradient descent</p>'))!

    expect(rangeForOffsets(rendered, 0, 8)?.toString()).toBe('Gradient')
    expect(rangeForOffsets(rendered, 9, 16)?.toString()).toBe('descent')
  })

  it('spans nodes split by inline markup', () => {
    const rendered = collectRenderedText(render('<p>Use <em>gradient</em> descent now</p>'))!

    expect(rendered.text).toBe('Use gradient descent now')
    expect(rangeForOffsets(rendered, 4, 20)?.toString()).toBe('gradient descent')
  })

  it('reads the note the same with and without the cards drawn inside it', () => {
    const card = '<div data-note-overlay="" contenteditable="false"><p>Quick Check: First question</p><input></div>'
    const plain = collectRenderedText(render('<p>First</p><h2>Next</h2><p>Second term</p>'))!
    const carded = collectRenderedText(render(`<p>First</p>${card}<h2>Next</h2><p>Second term</p>${card}`))!

    expect(carded.text).toBe(plain.text)
    const start = plain.text.indexOf('term')
    expect(rangeForOffsets(carded, start, start + 4)?.toString()).toBe('term')
    expect(locatePassage(carded, 'First question')).toBeNull()
  })

  it('keeps highlight offsets stable when Mermaid source expands', () => {
    const root = render('<p>First</p><div class="mermaid-block"></div><p>Second term</p>')
    const collapsed = collectRenderedText(root)
    const block = root.querySelector('.mermaid-block')
    assert(block)
    block.innerHTML = '<pre><textarea>graph LR</textarea></pre>'
    const expanded = collectRenderedText(root)
    assert(collapsed && expanded)
    expect(expanded.text).toBe(collapsed.text)
    const start = collapsed.text.indexOf('term')
    expect(rangeForOffsets(expanded, start, start + 4)?.toString()).toBe('term')
  })

  it('keeps blocks apart and maps terms in later blocks', () => {
    const rendered = collectRenderedText(render('<p>First</p><p>Second term</p>'))!

    expect(rendered.text).toBe('First\nSecond term')
    expect(rangeForOffsets(rendered, 13, 17)?.toString()).toBe('term')
  })

  it('maps the first and last characters of a long note', () => {
    const paragraphs = Array.from({ length: 500 }, (_, index) => `<p>Line ${index}</p>`).join('')
    const rendered = collectRenderedText(render(paragraphs))!

    expect(rangeForOffsets(rendered, 0, 4)?.toString()).toBe('Line')
    expect(rangeForOffsets(rendered, rendered.text.length - 3, rendered.text.length)?.toString()).toBe('499')
    const middle = rendered.text.indexOf('Line 250')
    expect(rangeForOffsets(rendered, middle, middle + 8)?.toString()).toBe('Line 250')
  })

  it('returns null for offsets outside the text or in a block separator', () => {
    const rendered = collectRenderedText(render('<p>One</p><p>Two</p>'))!

    expect(rangeForOffsets(rendered, 0, 99)).toBeNull()
    expect(rangeForOffsets(rendered, 50, 60)).toBeNull()
    expect(rangeForOffsets(rendered, 3, 4)).toBeNull()
  })
})

it('reads each shared parent style once per scan and refreshes it on the next scan', () => {
  const root = render('<p></p>')
  const parent = root.querySelector('p')
  if (!parent) throw new Error('missing paragraph')
  for (let i = 0; i < 10; i++) parent.append(document.createTextNode('缓存层次'))
  const style = vi.spyOn(window, 'getComputedStyle')
  try {
    expect(collectRenderedText(root)?.nodes).toHaveLength(10)
    expect(style.mock.calls.filter(([element]) => element === parent)).toHaveLength(1)
    parent.style.visibility = 'hidden'
    expect(collectRenderedText(root)?.nodes).toHaveLength(0)
  } finally {
    style.mockRestore()
  }
})

it('uses stored prefix and suffix to pick the right duplicate when start is stale', () => {
  const rendered = collectRenderedText(render('<p>alpha one target tail</p><p>alpha two target tail</p>'))
  if (!rendered) throw new Error('missing rendered text')

  const hit = locatePassage(rendered, 'target', { start: 14, prefix: 'alpha two ', suffix: ' tail' })
  expect(hit?.start).toBe(32)
  expect(hit?.range.toString()).toBe('target')
  expect(locatePassage(rendered, 'target', { start: 14 })?.start).toBe(10)
  expect(locatePassage(rendered, 'target', { start: 10, prefix: 'alpha one ', suffix: ' tail' })?.start).toBe(10)
})

it('maps a live DOM range back to offsets in the rendered text', () => {
  const root = render('<p>First</p><p>Second</p>')
  const rendered = collectRenderedText(root)
  if (!rendered) throw new Error('missing rendered text')
  const nodes = root.querySelectorAll('p')
  const range = document.createRange()
  range.setStart(nodes[0].firstChild as Text, 1)
  range.setEnd(nodes[1].firstChild as Text, 3)

  expect(offsetsForRange(rendered, range)).toEqual({ start: 1, end: 9 })
})

it('anchors a passage at its own offset even when the saved case drifted', () => {
  const rendered = collectRenderedText(render('<p>cache layers keep data.</p><p>much later: Cache layers are slow</p>'))
  if (!rendered) throw new Error('missing rendered text')

  const hit = locatePassage(rendered, 'Cache layers', 0)
  expect(hit?.start).toBe(0)
  expect(hit?.text).toBe('cache layers')
  // A missing offset is no anchor: the exact-case nearest occurrence wins from the start.
  expect(locatePassage(rendered, 'Cache layers')?.start).toBe(36)
  // Elsewhere the exact-case nearest occurrence still wins.
  expect(locatePassage(rendered, 'much later', 12)?.start).toBe(24)
})

it('rejects a folded match reported before the anchor offset', () => {
  const rendered = collectRenderedText(render('<p>📚abc</p><p>📚ABC</p>'))
  if (!rendered) throw new Error('missing rendered text')

  // The anchor offset 1 sits on the low surrogate of the first emoji; the folded sticky
  // attempt there must count as a miss, so the exact-case nearest occurrence wins.
  const hit = locatePassage(rendered, '📚ABC', 1)
  expect(hit?.start).toBe(6)
  expect(hit?.text).toBe('📚ABC')
})

it('keeps a selection cut at an astral code point locatable', () => {
  const root = render('<p>x</p>')
  root.textContent = 'x'.repeat(1999) + '📚 tail'
  const rendered = collectRenderedText(root)
  if (!rendered) throw new Error('missing rendered text')
  const node = root.firstChild
  if (!node) throw new Error('missing text node')
  const range = document.createRange()
  range.selectNodeContents(root)
  const passage = studyPassageFromRange(root, range)

  expect(Array.from(passage.text)).toHaveLength(2000)
  expect(passage.truncated).toBe(true)
  expect(passage.text.codePointAt(1999)?.toString(16)).toBe('1f4da')
  expect(locatePassage(rendered, passage.text, passage.start)?.start).toBe(0)
  // A quote cut by code units still degrades to the exact prefix before the orphaned surrogate.
  expect(locatePassage(rendered, ('x'.repeat(1999) + '📚 tail').slice(0, 2000), 0)?.start).toBe(0)
})

it('drops the block space an excerpt kept before its orphaned surrogate', () => {
  const rendered = collectRenderedText(render('<p>' + 'x'.repeat(1998) + '</p><p>📚 tail</p>'))
  if (!rendered) throw new Error('missing rendered text')

  // An old excerpt cut by code units ends in the block space plus the orphaned high surrogate;
  // after the strip the trailing space must go too, or the pattern swallows the synthesized
  // block newline and no DOM range can cover it.
  const hit = locatePassage(rendered, 'x'.repeat(1998) + ' \ud83d', 0)
  expect(hit?.start).toBe(0)
  expect(hit?.range?.toString()).toBe('x'.repeat(1998))
})

it('records the surrounding context for a selected passage', () => {
  const root = render('<p>before target after</p>')
  const rendered = collectRenderedText(root)
  if (!rendered) throw new Error('missing rendered text')
  const node = root.querySelector('p')?.firstChild
  if (!node) throw new Error('missing text node')
  const range = document.createRange()
  range.setStart(node, 7)
  range.setEnd(node, 13)

  const passage = studyPassageFromRange(root, range)

  expect(passage).toMatchObject({
    text: 'target',
    start: 7,
    prefix: 'before ',
    suffix: ' after',
    truncated: false,
  })
})

it('keeps a cross-paragraph selection quote equal to its rendered range', () => {
  const root = render('<p>First</p><p>Second</p>')
  const rendered = collectRenderedText(root)
  const paragraphs = root.querySelectorAll('p')
  if (!rendered || paragraphs.length !== 2) throw new Error('missing rendered text')
  const range = document.createRange()
  range.setStart(paragraphs[0].firstChild as Text, 0)
  range.setEnd(paragraphs[1].firstChild as Text, 6)

  const passage = studyPassageFromRange(root, range)

  expect(range.toString()).toBe('FirstSecond')
  expect(passage).toMatchObject({ text: 'First\nSecond', start: 0, truncated: false })
  expect(passage.text.length).toBe(rendered.text.length)
  const located = locatePassage(rendered, passage.text, { start: passage.start })
  expect(located?.text).toBe(passage.text)
  expect(located?.range.toString()).toBe('FirstSecond')
})

it('omits failed-image alerts from the rendered text so a crossing highlight stays locatable', () => {
  const root = render(
    '<p>Alpha paragraph.</p><span role="alert">Failed to load image<span>Diagram</span></span><p>Beta paragraph.</p>',
  )
  const rendered = collectRenderedText(root)
  if (!rendered) throw new Error('missing rendered text')

  expect(rendered.text).toBe('Alpha paragraph.\nBeta paragraph.')
  const hit = locatePassage(rendered, 'paragraph.\nBeta', { start: 6 })
  expect(hit?.text).toBe('paragraph.\nBeta')
  expect(hit && offsetsForRange(rendered, hit.range)).toEqual({ start: 6, end: 21 })
})

it('slices a selection crossing from plain text into bold after hidden inline math', () => {
  const root = render(
    '<p><span class="katex"><span class="katex-mathml">E=mc^2</span><span class="katex-html" aria-hidden="true">E=mc^2</span></span>光反应发生在<strong>类囊体膜上</strong>。</p>',
  )
  const paragraph = root.querySelector('p')
  const plain = paragraph?.childNodes[1]
  const bold = paragraph?.querySelector('strong')?.firstChild
  if (!paragraph || plain?.nodeType !== Node.TEXT_NODE || bold?.nodeType !== Node.TEXT_NODE) {
    throw new Error('missing passage text nodes')
  }
  const range = document.createRange()
  range.setStart(plain, 3)
  range.setEnd(bold, 3)

  expect(range.toString()).toBe('发生在类囊体')
  expect(studyPassageFromRange(root, range)).toMatchObject({
    text: '发生在类囊体',
    start: 3,
    prefix: '光反应',
    suffix: '膜上。',
    truncated: false,
  })

  range.setStart(paragraph, 1)
  range.setEnd(bold, 3)
  expect(studyPassageFromRange(root, range)).toMatchObject({ text: '光反应发生在类囊体', start: 0 })
})

it('rechecks the 2000 code point limit after rendered block newlines join the quote', () => {
  const root = render(`<p>${'x'.repeat(1000)}</p><p>${'x'.repeat(1000)}</p>`)
  const range = document.createRange()
  range.selectNodeContents(root)

  const passage = studyPassageFromRange(root, range)

  expect(passage.truncated).toBe(true)
  expect(Array.from(passage.text)).toHaveLength(2000)
  expect(passage.text).toContain('\n')
})

it('maps a ProseMirror selection across inline math and bold to its rendered passage', () => {
  const element = document.body.appendChild(document.createElement('div'))
  const editor = new Editor({
    element,
    extensions: [StarterKit, MathNode.configure({ katexOptions: { throwOnError: false } })],
    content: '<p>先看<span data-type="inlineMath" data-latex="E=mc^2"></span>光反应<strong>类囊体</strong>膜。</p>',
  })
  try {
    editor.commands.setTextSelection({ from: 2, to: 7 })
    expect(editorSelectionRange(editor)).not.toBeNull()
    expect(studyPassageFromEditorSelection(editor)).toMatchObject({
      text: '看光反应',
      start: 1,
      prefix: '先',
      suffix: '类囊体膜。',
      truncated: false,
    })

    editor.commands.setTextSelection({ from: 3, to: 10 })
    expect(editorSelectionRange(editor)).not.toBeNull()
    expect(studyPassageFromEditorSelection(editor)).toMatchObject({
      text: '光反应类囊体',
      start: 2,
      prefix: '先看',
      suffix: '膜。',
      truncated: false,
    })

    editor.commands.setTextSelection({ from: 3, to: 3 })
    expect(editorSelectionRange(editor)).toBeNull()
    expect(studyPassageFromEditorSelection(editor)).toEqual({ text: '', truncated: false })
  } finally {
    editor.destroy()
    element.remove()
  }
})
