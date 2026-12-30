import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import {
  ChapterRegenerate,
  addChapterPanel,
  chapterContentEquals,
  chapterPanelPosition,
  chapterSection,
  removeChapterPanel,
  replaceChapterSection,
  setChapterRegenerateHandler,
} from './ChapterRegenerate'

const NOTE = '<h1>Lecture</h1><h2>Intro</h2><p>a</p><h3>Detail</h3><p>a2</p><h2>Graphs</h2><p>b</p>'

let editor: Editor | null = null

function createEditor(content = NOTE): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  editor = new Editor({ element, extensions: [StarterKit, ChapterRegenerate], content })
  return editor
}

function headingPos(target: Editor, title: string): number {
  let found = -1
  target.state.doc.forEach((node, offset) => {
    if (node.type.name === 'heading' && node.textContent === title) found = offset
  })
  return found
}

afterEach(() => {
  editor?.destroy()
  editor = null
  document.body.innerHTML = ''
})

describe('ChapterRegenerate', () => {
  it('adds a regenerate button to every H2 only once a handler is set, outside the document content', () => {
    const e = createEditor()
    expect(e.view.dom.querySelectorAll('.chapter-regenerate-button')).toHaveLength(0)

    const onRequest = vi.fn()
    setChapterRegenerateHandler(e, onRequest, 'Regenerate chapter')
    const buttons = [...e.view.dom.querySelectorAll<HTMLButtonElement>('.chapter-regenerate-button')]
    expect(buttons.map((b) => b.closest('h1, h2, h3')?.tagName)).toEqual(['H2', 'H2'])
    expect(buttons[0]).toHaveAttribute('aria-label', 'Regenerate chapter')
    expect(buttons[0]).toHaveAttribute('data-tooltip', '')
    expect(buttons[0].type).toBe('button')
    expect(e.getHTML()).toBe(NOTE)

    buttons[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(onRequest).toHaveBeenCalledWith({
      pos: headingPos(e, 'Graphs'),
      title: 'Graphs',
      index: 2,
      headings: ['Intro', 'Graphs'],
    })

    setChapterRegenerateHandler(e, null, '')
    expect(e.view.dom.querySelectorAll('.chapter-regenerate-button')).toHaveLength(0)
  })

  it('shows a live panel under its heading, hides that heading button and tracks the heading through edits', () => {
    const e = createEditor()
    setChapterRegenerateHandler(e, vi.fn(), 'Regenerate chapter')
    const panel = document.createElement('div')
    addChapterPanel(e, 'p1', headingPos(e, 'Graphs'), panel)

    expect(panel.isConnected).toBe(true)
    expect(panel.previousElementSibling?.textContent).toBe('Graphs')
    const graphsHeading = [...e.view.dom.querySelectorAll('h2')].find((h) => h.textContent === 'Graphs')!
    expect(graphsHeading.querySelector('.chapter-regenerate-button')).toBeNull()

    e.commands.insertContentAt(headingPos(e, 'Intro') + 1, 'New ')
    expect(chapterPanelPosition(e, 'p1')).toBe(headingPos(e, 'Graphs'))

    removeChapterPanel(e, 'p1')
    expect(panel.isConnected).toBe(false)
    expect(chapterPanelPosition(e, 'p1')).toBeNull()
  })

  it('loses the tracked heading when the user deletes it and keeps the panel viewable', () => {
    const e = createEditor()
    const pos = headingPos(e, 'Graphs')
    const panel = document.createElement('div')
    addChapterPanel(e, 'p1', pos, panel)
    e.commands.deleteRange({ from: pos, to: pos + e.state.doc.nodeAt(pos)!.nodeSize })
    expect(chapterPanelPosition(e, 'p1')).toBeNull()
    expect(panel.isConnected).toBe(true)
  })

  it('replaces a chapter section from its H2 up to the next H1/H2, or to the end', () => {
    const e = createEditor()
    const intro = chapterSection(e.state.doc, headingPos(e, 'Intro'))
    expect(intro).not.toBeNull()
    expect(intro!.from).toBe(headingPos(e, 'Intro'))
    expect(intro!.to).toBe(headingPos(e, 'Graphs'))
    expect(intro!.content.textBetween(0, intro!.content.size, ' ')).toBe('Intro a Detail a2')
    expect(chapterSection(e.state.doc, headingPos(e, 'Lecture'))).toBeNull()

    expect(replaceChapterSection(e, headingPos(e, 'Intro'), '<h2>Intro v2</h2><p>new</p>')).toBe(true)
    expect(e.getHTML()).toBe('<h1>Lecture</h1><h2>Intro v2</h2><p>new</p><h2>Graphs</h2><p>b</p>')

    expect(replaceChapterSection(e, headingPos(e, 'Graphs'), '<h2>Graphs v2</h2><p>last</p>')).toBe(true)
    expect(e.getHTML()).toBe('<h1>Lecture</h1><h2>Intro v2</h2><p>new</p><h2>Graphs v2</h2><p>last</p>')

    expect(replaceChapterSection(e, headingPos(e, 'Lecture'), '<h2>x</h2>')).toBe(false)
  })

  it('compares chapter content while ignoring heading anchor ids', () => {
    const e = createEditor('<h2 id="old" data-toc-id="old">Intro</h2><p>a</p>')
    const before = chapterSection(e.state.doc, 0)!
    e.commands.updateAttributes('heading', { id: 'new', 'data-toc-id': 'new' })
    const renamedAnchor = chapterSection(e.state.doc, 0)!
    expect(chapterContentEquals(before.content, renamedAnchor.content)).toBe(true)

    e.commands.insertContentAt(e.state.doc.content.size - 1, ' edited')
    const edited = chapterSection(e.state.doc, 0)!
    expect(chapterContentEquals(before.content, edited.content)).toBe(false)
  })
})
