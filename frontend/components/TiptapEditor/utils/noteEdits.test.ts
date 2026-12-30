import { afterEach, describe, expect, it } from 'vitest'
import { Editor, Node } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { markdownToEditorHtml } from '../../../utils/markdownConverter'
import { ChatInsert } from '../extensions/ChatInsert'
import {
  applyInsertBelow,
  applyParagraphReplacement,
  findInsertPos,
  mapParagraphTarget,
  selectedParagraphAt,
  selectedParagraphMarkdown,
  type ParagraphTarget,
} from './noteEdits'

// Same schema shape as the real CitationNode, without its React node view.
const Citation = Node.create({
  name: 'citation',
  group: 'inline',
  inline: true,
  atom: true,
  addAttributes: () => ({
    hash: { default: '', parseHTML: (el) => el.getAttribute('data-hash') || '' },
    page: { default: 1, parseHTML: (el) => parseInt(el.getAttribute('data-page') || '1', 10) },
    label: { default: '', parseHTML: (el) => el.getAttribute('data-label') || '' },
  }),
  parseHTML: () => [{ tag: 'span[data-citation]' }],
  renderHTML: ({ node }) => [
    'span',
    {
      'data-citation': '',
      'data-hash': node.attrs.hash,
      'data-page': node.attrs.page,
      'data-label': node.attrs.label,
    },
  ],
})

const NOTE = [
  '# Lecture',
  '',
  'First paragraph.',
  '',
  'Second paragraph about entropy. <span data-citation="" data-hash="abcd1234" data-page="3" data-label="p.3"></span>',
  '',
  '- item one',
  '- item two',
  '',
  'Last paragraph.',
].join('\n')

let editor: Editor | null = null

function createEditor(markdown = NOTE): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  editor = new Editor({
    element,
    extensions: [StarterKit, ChatInsert, Citation],
    content: markdownToEditorHtml(markdown),
  })
  return editor
}

function selectText(target: Editor, text: string): void {
  selectTextNth(target, text, 0)
}

function selectTextNth(target: Editor, text: string, occurrence: number): void {
  let seen = 0
  let from = -1
  target.state.doc.descendants((node, pos) => {
    if (from < 0 && node.isText && node.text?.includes(text)) {
      if (seen === occurrence) from = pos + (node.text?.indexOf(text) ?? 0)
      seen += 1
    }
    return from < 0
  })
  expect(from).toBeGreaterThan(-1)
  target.commands.setTextSelection({ from, to: from + text.length })
}

function selectedRange(target: Editor): { from: number; to: number } {
  const selected = selectedParagraphAt(target)
  expect(selected).not.toBeNull()
  return { from: selected!.from, to: selected!.to }
}

function trackTarget(target: Editor, range: { from: number; to: number }): () => ParagraphTarget {
  let current: ParagraphTarget = { from: range.from, to: range.to, deleted: false }
  target.on('transaction', ({ transaction }) => {
    current = mapParagraphTarget(transaction.mapping, current)
  })
  return () => current
}

function topLevelTypes(target: Editor): string[] {
  return (target.getJSON().content ?? []).map((node) => node.type ?? '')
}

afterEach(() => {
  editor?.destroy()
  editor = null
  document.body.innerHTML = ''
})

describe('findInsertPos', () => {
  it('places the insert below the paragraph holding the selection', () => {
    const e = createEditor()
    selectText(e, 'First')
    const pos = findInsertPos(e, { selected: true })
    expect(e.state.doc.resolve(pos).nodeBefore?.textContent).toBe('First paragraph.')
  })

  it('places the insert below the whole list when the selection is inside a list item', () => {
    const e = createEditor()
    selectText(e, 'item one')
    const pos = findInsertPos(e, { selected: true })
    expect(e.state.doc.resolve(pos).nodeBefore?.type.name).toBe('bulletList')
  })

  it('falls back to the paragraph with the citation of the reading position when nothing is selected', () => {
    const e = createEditor()
    const pos = findInsertPos(e, { selected: false, anchor: { page: 3, hash: 'abcd1234' } })
    expect(e.state.doc.resolve(pos).nodeBefore?.textContent).toContain('Second paragraph')
  })

  it('picks the first block citing the reading position when several blocks cite the same page', () => {
    const cite = '<span data-citation="" data-hash="abcd1234" data-page="3" data-label="p.3"></span>'
    const e = createEditor(`Early point ${cite}\n\nMiddle.\n\nLater point ${cite}\n\nEnd.`)
    const pos = findInsertPos(e, { selected: false, anchor: { page: 3, hash: 'abcd1234' } })
    expect(e.state.doc.resolve(pos).nodeBefore?.textContent).toContain('Early point')
  })

  it('matches the reading position hash through a replaced PDF alias', () => {
    const cite = '<span data-citation="" data-hash="newHash" data-page="3" data-label="p.3"></span>'
    const e = createEditor(`Early point ${cite}\n\nMiddle.\n\nEnd.`)
    const entries = [{ hash: 'newHash', pages: 5, aliases: ['oldHash'] }]
    const pos = findInsertPos(e, { selected: false, anchor: { page: 3, hash: 'oldHash' } }, entries)
    expect(e.state.doc.resolve(pos).nodeBefore?.textContent).toContain('Early point')
  })

  it('falls back to the end of the note when nothing is selected and no reading position matches', () => {
    const e = createEditor()
    expect(findInsertPos(e, { selected: false })).toBe(e.state.doc.content.size)
    expect(findInsertPos(e, { selected: false, anchor: { page: 99, hash: 'zzzz' } })).toBe(e.state.doc.content.size)
  })
})

describe('applyInsertBelow', () => {
  it('inserts a labelled collapsible block after the selected paragraph and leaves the rest in order', () => {
    const e = createEditor()
    selectText(e, 'First')
    expect(applyInsertBelow(e, { selected: true }, 'Inserted **text**.', 'From Chat')).toBe(true)
    expect(topLevelTypes(e)).toEqual(['heading', 'paragraph', 'chatInsert', 'paragraph', 'bulletList', 'paragraph'])
    const block = e.getJSON().content?.[2]
    expect(block?.attrs).toMatchObject({ label: 'From Chat', open: true })
    expect(e.getHTML()).toContain('<strong>text</strong>')
  })

  it('keeps citation pills in the inserted markdown as citation nodes', () => {
    const e = createEditor()
    selectText(e, 'First')
    applyInsertBelow(
      e,
      { selected: true },
      'Entropy rises. <span data-citation="" data-hash="abcd1234" data-page="5" data-label="p.5"></span>',
      'From Chat',
    )
    const html = e.getHTML()
    expect(html).toContain('data-citation')
    expect(html).toContain('data-page="5"')
    expect(html).toContain('data-hash="abcd1234"')
  })

  it('removes script, event handlers and javascript links from chat markup', () => {
    const e = createEditor()
    selectText(e, 'First')
    applyInsertBelow(
      e,
      { selected: true },
      '<script>alert(1)</script><img src="x" onerror="alert(2)"> [click](javascript:alert(3)) <iframe src="https://evil.test"></iframe>',
      'From Chat',
    )
    const html = e.getHTML()
    expect(html).not.toMatch(/<script|onerror|href="javascript|<iframe/i)
  })

  it('keeps undo working so one step removes the insert', () => {
    const e = createEditor()
    selectText(e, 'First')
    applyInsertBelow(e, { selected: true }, 'Inserted.', 'From Chat')
    expect(topLevelTypes(e)).toContain('chatInsert')
    e.commands.undo()
    expect(topLevelTypes(e)).not.toContain('chatInsert')
  })
})

describe('selectedParagraphMarkdown', () => {
  it('returns the markdown of the paragraph holding the selection, citations included', () => {
    const e = createEditor()
    selectText(e, 'entropy')
    expect(selectedParagraphMarkdown(e)).toBe(
      'Second paragraph about entropy. <span data-citation="" data-hash="abcd1234" data-page="3" data-label="p.3"></span>',
    )
  })

  it('returns null when the selection is not inside a text paragraph', () => {
    const e = createEditor('')
    expect(selectedParagraphMarkdown(e)).toBeNull()
  })
})

describe('applyParagraphReplacement', () => {
  it('replaces the paragraph holding the selection when no target is given', () => {
    const e = createEditor()
    selectText(e, 'First')
    const original = 'First paragraph.'
    expect(applyParagraphReplacement(e, original, 'A clearer first paragraph.')).toBe('applied')
    expect(e.getText()).toContain('A clearer first paragraph.')
    expect(e.getText()).not.toContain('First paragraph.')
    expect(topLevelTypes(e)).toEqual(['heading', 'paragraph', 'paragraph', 'bulletList', 'paragraph'])
    expect(e.getText()).toContain('Last paragraph.')
  })

  it('reports unlocated without searching other paragraphs when no target is given', () => {
    const e = createEditor()
    selectText(e, 'Second')
    const before = e.getHTML()
    expect(applyParagraphReplacement(e, 'First paragraph.', 'Rewritten.')).toBe('unlocated')
    expect(e.getHTML()).toBe(before)
  })

  it('reports changed and leaves the twin untouched when the registered paragraph was edited', () => {
    const e = createEditor('Same.\n\nMiddle.\n\nSame.')
    selectTextNth(e, 'Same.', 0)
    const getTarget = trackTarget(e, selectedRange(e))
    e.commands.insertContent('Edited.')
    const before = e.getHTML()
    expect(applyParagraphReplacement(e, 'Same.', 'Rewritten.', getTarget())).toBe('changed')
    expect(e.getHTML()).toBe(before)
    expect(e.getText()).toMatch(/Edited\.[\s\S]*Middle\.[\s\S]*Same\./)
  })

  it('replaces only the registered paragraph when both duplicates are unchanged and the cursor moved to the twin', () => {
    const e = createEditor('Same.\n\nMiddle.\n\nSame.')
    selectTextNth(e, 'Same.', 0)
    const getTarget = trackTarget(e, selectedRange(e))
    selectTextNth(e, 'Same.', 1)
    expect(applyParagraphReplacement(e, 'Same.', 'First rewritten.', getTarget())).toBe('applied')
    expect(e.getText()).toMatch(/First rewritten\.[\s\S]*Middle\.[\s\S]*Same\./)
  })

  it('follows the registered paragraph after a new paragraph is inserted above it', () => {
    const e = createEditor('Same.\n\nMiddle.\n\nSame.')
    selectTextNth(e, 'Same.', 0)
    const getTarget = trackTarget(e, selectedRange(e))
    e.commands.insertContentAt(0, '<p>Inserted first.</p>')
    expect(getTarget().deleted).toBe(false)
    expect(applyParagraphReplacement(e, 'Same.', 'First rewritten.', getTarget())).toBe('applied')
    expect(e.getText()).toMatch(/Inserted first\.[\s\S]*First rewritten\.[\s\S]*Middle\.[\s\S]*Same\./)
  })

  it('follows the registered paragraph after a paragraph above it is deleted', () => {
    const e = createEditor('Intro.\n\nSame.\n\nMiddle.\n\nSame.')
    selectTextNth(e, 'Same.', 0)
    const getTarget = trackTarget(e, selectedRange(e))
    selectText(e, 'Intro')
    e.commands.deleteRange(selectedRange(e))
    expect(getTarget().deleted).toBe(false)
    expect(applyParagraphReplacement(e, 'Same.', 'First rewritten.', getTarget())).toBe('applied')
    expect(e.getText()).toMatch(/First rewritten\.[\s\S]*Middle\.[\s\S]*Same\./)
  })

  it('reports changed when the registered paragraph was deleted', () => {
    const e = createEditor('Same.\n\nMiddle.\n\nSame.')
    selectTextNth(e, 'Same.', 0)
    const range = selectedRange(e)
    const getTarget = trackTarget(e, range)
    e.commands.deleteRange(range)
    const before = e.getHTML()
    expect(applyParagraphReplacement(e, 'Same.', 'Rewritten.', getTarget())).toBe('changed')
    expect(e.getHTML()).toBe(before)
    expect(e.getText()).toMatch(/Middle\.[\s\S]*Same\./)
  })

  it('reports changed when the registered paragraph was split', () => {
    const e = createEditor('Same paragraph.\n\nMiddle.')
    selectText(e, 'Same')
    const range = selectedRange(e)
    const getTarget = trackTarget(e, range)
    e.commands.setTextSelection(range.to - 1)
    e.commands.splitBlock()
    const before = e.getHTML()
    expect(applyParagraphReplacement(e, 'Same paragraph.', 'Rewritten.', getTarget())).toBe('changed')
    expect(e.getHTML()).toBe(before)
  })

  it('reports changed when the whole document was replaced', () => {
    const e = createEditor('Same.\n\nMiddle.\n\nSame.')
    selectTextNth(e, 'Same.', 0)
    const getTarget = trackTarget(e, selectedRange(e))
    e.commands.setContent('<p>Same.</p>')
    const before = e.getHTML()
    expect(applyParagraphReplacement(e, 'Same.', 'Rewritten.', getTarget())).toBe('changed')
    expect(e.getHTML()).toBe(before)
  })

  it('removes malicious markup from the replacement', () => {
    const e = createEditor()
    selectText(e, 'First')
    applyParagraphReplacement(e, 'First paragraph.', 'Safe <img src="x" onerror="alert(1)"> <script>alert(2)</script>')
    expect(e.getHTML()).not.toMatch(/<script|onerror/i)
  })
})
