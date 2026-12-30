import { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it } from 'vitest'
import { getDefaultExtensions } from './index'

describe('DomSelectionSync', () => {
  let editor: Editor

  function focusEditor(lastParagraph = 'last') {
    editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: getDefaultExtensions(),
      content: `<p>first</p><p>${lastParagraph}</p>`,
      // jsdom has no layout for ProseMirror's scroll-to-caret measurements.
      editorProps: { handleScrollToSelection: () => true },
    })
    editor.view.focus()
    return editor.view.dom.querySelectorAll('p')[1]
  }

  afterEach(() => {
    const element = editor.view.dom.parentElement
    editor.destroy()
    element?.remove()
    window.getSelection()?.removeAllRanges()
  })

  function moveSelection(node: Node, start: number, end = start) {
    const selection = window.getSelection()
    if (!selection) throw new Error('missing window selection')
    selection.setBaseAndExtent(node, start, node, end)
    expect(editor.state.selection.from).toBe(1)
  }

  function keydown(key: string, options: KeyboardEventInit = {}) {
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
  }

  it('splits the clicked paragraph when Enter precedes selectionchange', () => {
    const paragraph = focusEditor()
    moveSelection(paragraph.childNodes[0], 2)
    keydown('Enter', { keyCode: 13 })
    expect(editor.getText()).toBe('first\n\nla\n\nst')
  })

  it('deletes the browser selection on Backspace', () => {
    const paragraph = focusEditor()
    moveSelection(paragraph.childNodes[0], 1, 3)
    keydown('Backspace', { keyCode: 8 })
    expect(editor.getText()).toBe('first\n\nlt')
  })

  it('expands the formula immediately before the browser caret on Backspace', () => {
    const paragraph = focusEditor('a<span data-type="inlineMath" data-latex="x"></span>b')
    moveSelection(paragraph, 2)
    keydown('Backspace', { keyCode: 8 })
    expect(editor.getText()).toBe('first\n\na$x$b')
  })

  it('syncs the caret on a plain keydown before native text input', () => {
    const text = focusEditor().childNodes[0]
    moveSelection(text, 2)
    keydown('a')
    expect(editor.state.selection.empty).toBe(true)
    expect(editor.state.selection.from).toBe(editor.view.posAtDOM(text, 2))
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves the caret alone for %o', (options) => {
    const paragraph = focusEditor()
    moveSelection(paragraph.childNodes[0], 2)
    keydown('Process', options)
    expect(editor.state.selection.from).toBe(1)
  })

  it('leaves the caret alone while the view is composing', () => {
    const paragraph = focusEditor()
    editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(editor.view.composing).toBe(true)
    moveSelection(paragraph.childNodes[0], 2)
    keydown('a')
    expect(editor.state.selection.from).toBe(1)
  })

  it('keeps the caret when a dialog closed right after a click hands focus back', () => {
    const paragraph = focusEditor()
    const { view } = editor
    const caret = view.posAtDOM(paragraph.childNodes[0], 2)
    editor.commands.setTextSelection(caret)
    const field = document.body.appendChild(document.createElement('input'))
    field.focus()
    // ProseMirror restores the caret itself only when the last click is over 300ms old.
    const { input } = view as typeof view & { input: { lastClick: { time: number } } }
    input.lastClick.time = Date.now()
    // Chrome puts the caret at the start of the note before the focus event; jsdom does so after it.
    view.dom.focus()
    window.getSelection()?.collapse(view.dom.querySelector('p')?.firstChild ?? null, 0)
    view.dom.dispatchEvent(new FocusEvent('focus'))
    document.dispatchEvent(new Event('selectionchange'))
    field.remove()
    expect(editor.state.selection.from).toBe(caret)
    expect(window.getSelection()?.anchorNode).toBe(paragraph.childNodes[0])
    expect(window.getSelection()?.anchorOffset).toBe(2)
  })
})
