import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { afterEach, describe, expect, it } from 'vitest'
import { noteTableExtensions } from './NoteStructure'

const TABLE =
  '<table><thead><tr><th><p>Name</p></th><th><p>Use</p></th></tr></thead>' +
  '<tbody><tr><td><p>TLB</p></td><td><p>caches <strong>pages</strong></p></td></tr></tbody></table>'

const editors: Editor[] = []

function createEditor(content = TABLE): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  const editor = new Editor({ element, extensions: [StarterKit, ...noteTableExtensions], content })
  editors.push(editor)
  return editor
}

function positionOf(editor: Editor, text: string): number {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text?.includes(text)) found = pos + node.text.indexOf(text)
    return found < 0
  })
  return found
}

afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy())
  document.body.innerHTML = ''
})

describe('noteTable', () => {
  it('renders the table inside its own scroll frame without changing saved HTML', () => {
    const editor = createEditor()
    const table = editor.view.dom.querySelector('table')

    expect(table?.parentElement).toHaveClass('note-table-scroll')
    expect(editor.getHTML()).toContain('<table>')
    expect(editor.getHTML()).not.toContain('note-table-scroll')
  })

  it('edits cell text while keeping the scroll frame', () => {
    const editor = createEditor()
    const start = positionOf(editor, 'TLB')
    editor.view.dispatch(editor.state.tr.insertText('Cache', start, start + 3))

    const table = editor.view.dom.querySelector('table')
    expect(table?.parentElement).toHaveClass('note-table-scroll')
    expect(editor.getHTML()).toContain('Cache')
    expect(editor.getHTML()).not.toContain('TLB')
    expect(editor.getHTML()).not.toContain('note-table-scroll')
  })
})
