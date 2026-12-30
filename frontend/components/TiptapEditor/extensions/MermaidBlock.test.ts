import { createElement } from 'react'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { EditorContent } from '@tiptap/react'
import { afterEach, assert, describe, expect, it, vi } from 'vitest'
import { htmlToMarkdown, markdownToEditorHtml } from '@/utils/markdownConverter'
import { getDefaultExtensions } from './index'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../../MermaidDiagram', async () => {
  const { createElement } = await import('react')
  return {
    MermaidDiagram: ({ source }: { source: string }) =>
      createElement('div', {
        className: 'mermaid-diagram',
        'data-mermaid-state': 'ready',
        'data-source': source,
      }),
  }
})

const SOURCE = 'graph LR\nA --> B'

describe('MermaidBlock', () => {
  const editors: Editor[] = []

  function createEditor(content = '', mount = false) {
    const editor = new Editor({
      extensions: getDefaultExtensions(),
      content,
      editorProps: { handleScrollToSelection: () => true },
    })
    editors.push(editor)
    if (!mount) return { editor }
    const view = render(createElement(EditorContent, { editor }))
    return { editor, ...view }
  }

  afterEach(() => {
    for (const editor of editors.splice(0)) editor.destroy()
  })

  function typeText(editor: Editor, text: string) {
    for (const char of text) {
      const { from, to } = editor.state.selection
      const handled = editor.view.someProp('handleTextInput', (handler) =>
        handler(editor.view, from, to, char, () => editor.state.tr),
      )
      if (!handled) editor.view.dispatch(editor.state.tr.insertText(char, from, to))
    }
  }

  function press(editor: Editor, key: string) {
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  }

  function pasteText(editor: Editor, text: string) {
    editor.view.pasteText(text, new Event('paste') as ClipboardEvent)
  }

  function mermaidNodes(editor: Editor) {
    const nodes: Editor['state']['doc'][] = []
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'mermaidBlock') nodes.push(node)
    })
    return nodes
  }

  function mermaidHtml(source = SOURCE, language = 'mermaid') {
    return `<pre><code class="language-${language}">${source}</code></pre>`
  }

  function mountMermaid(content = mermaidHtml()) {
    const mounted = createEditor(content, true)
    return mounted
  }

  async function openSource(container: HTMLElement) {
    const toggle = await waitFor(() => {
      const element = container.querySelector<HTMLButtonElement>('.mermaid-block-toggle')
      assert(element, 'Toggle should be mounted')
      return element
    })
    fireEvent.click(toggle)
    const textarea = await waitFor(() => {
      const element = container.querySelector<HTMLTextAreaElement>('.mermaid-block-source')
      assert(element, 'Source textarea should be mounted')
      return element
    })
    return { toggle, textarea }
  }

  describe('HTML and Markdown', () => {
    it('parses and renders HTML with a trailing newline verbatim', () => {
      const source = SOURCE + '\n'
      const html = `<pre><code class="language-mermaid">${source}</code></pre>`
      const { editor } = createEditor(html)
      const node = editor.state.doc.firstChild
      assert(node)
      expect(node.type.name).toBe('mermaidBlock')
      expect(node.attrs).toEqual({ source, language: 'mermaid' })
      expect(editor.getHTML()).toBe(
        '<pre class="code-block"><code class="language-mermaid">graph LR\nA --&gt; B\n</code></pre>',
      )
      expect(editor.getText()).toBe(source)
    })

    it.each(['Mermaid', 'MERMAID'])('keeps the original %s language spelling', (language) => {
      const markdown = '```' + language + '\n' + SOURCE + '\n```'
      const { editor } = createEditor(markdownToEditorHtml(markdown))
      const node = editor.state.doc.firstChild
      assert(node)
      expect(node.type.name).toBe('mermaidBlock')
      expect(node.attrs).toMatchObject({ source: SOURCE + '\n', language })
      expect(editor.getHTML()).toContain(`<code class="language-${language}">`)
      expect(htmlToMarkdown(editor.getHTML())).toBe(markdown)
    })

    it('round-trips an empty source', () => {
      const html = '<pre><code class="language-mermaid"></code></pre>'
      const { editor } = createEditor(html)
      expect(editor.state.doc.firstChild?.attrs).toEqual({ source: '', language: 'mermaid' })
      expect(editor.getHTML()).toBe('<pre class="code-block"><code class="language-mermaid"></code></pre>')
      expect(editor.getText()).toBe('')
    })

    it('parses and serializes diagrams inside list items and blockquotes', () => {
      const html =
        '<ul><li><pre><code class="language-mermaid">graph TD</code></pre></li></ul>' +
        '<blockquote><pre><code class="language-mermaid">graph LR</code></pre></blockquote>'
      const { editor } = createEditor(html)
      expect(mermaidNodes(editor).map((node) => node.attrs)).toEqual([
        { source: 'graph TD', language: 'mermaid' },
        { source: 'graph LR', language: 'mermaid' },
      ])
      const saved = editor.getHTML()
      const reloaded = createEditor(saved).editor
      expect(mermaidNodes(reloaded).map((node) => node.attrs)).toEqual(mermaidNodes(editor).map((node) => node.attrs))
      expect(reloaded.getHTML()).toBe(saved)
    })

    it('keeps ordinary code blocks as codeBlock', () => {
      const { editor } = createEditor('<pre><code class="language-js">const x = 1</code></pre>')
      expect(editor.state.doc.firstChild?.type.name).toBe('codeBlock')
      expect(editor.getHTML()).toBe('<pre class="code-block"><code class="language-js">const x = 1</code></pre>')
    })
  })

  describe('creating diagrams', () => {
    describe.each(['```', '~~~'])('%s fence', (fence) => {
      it.each([
        [' ', 'mermaid', ''],
        ['\u3000', 'mermaid', ''],
        ['\u00a0', 'mermaid', ''],
        ['Enter', 'MERMAID', ''],
        [' ', 'Mermaid', SOURCE],
        ['Enter', 'mermaid', SOURCE],
      ])('converts on %j and focuses the start of %s source %j', async (trigger, language, source) => {
        const { editor, container } = createEditor('<p>' + source.replace('\n', '<br>') + '</p>', true)
        editor.commands.setTextSelection(1)
        act(() => {
          typeText(editor, fence + language)
          if (trigger === 'Enter') press(editor, 'Enter')
          else typeText(editor, trigger)
        })
        const diagram = editor.state.doc.firstChild
        expect(diagram?.type.name).toBe('mermaidBlock')
        expect(diagram?.attrs).toEqual({ source, language })
        expect(editor.state.selection).toBeInstanceOf(NodeSelection)
        await waitFor(() => {
          const textarea = container.querySelector<HTMLTextAreaElement>('.mermaid-block-source')
          expect(textarea).toHaveFocus()
          expect(textarea).toHaveValue(source)
          expect(textarea?.selectionStart).toBe(0)
          expect(textarea?.selectionEnd).toBe(0)
        })
        expect(createEditor(editor.getHTML()).editor.getJSON()).toEqual(editor.getJSON())
      })
    })

    it('opens existing diagrams collapsed without taking focus', async () => {
      const { container } = mountMermaid()
      await waitFor(() => assert(container.querySelector('.mermaid-block')))
      expect(container.querySelector('.mermaid-block-source')).toBeNull()
      expect(document.activeElement).not.toBe(container.querySelector('.mermaid-block'))
    })

    function pasteVSCodeMermaid(editor: Editor) {
      const text = 'graph LR\r\nA --> B\r\n'
      const event = new Event('paste') as ClipboardEvent
      Object.defineProperty(event, 'clipboardData', {
        value: {
          getData: (type: string) =>
            type === 'text/plain' ? text : type === 'vscode-editor-data' ? JSON.stringify({ mode: 'Mermaid' }) : '',
        },
      })
      expect(editor.view.pasteText(text, event)).toBe(true)
    }

    it('pastes VS Code Mermaid as text inside the existing code block', () => {
      const { editor } = createEditor('<pre><code class="language-js">left right</code></pre><p>tail</p>')
      editor.commands.setTextSelection(5)
      const original = editor.getJSON()
      pasteVSCodeMermaid(editor)
      expect(editor.state.doc.childCount).toBe(2)
      const code = editor.state.doc.child(0)
      expect(code.type.name).toBe('codeBlock')
      expect(code.attrs.language).toBe('js')
      expect(code.textContent).toBe('left' + SOURCE + '\n right')
      editor.commands.undo()
      expect(editor.getJSON()).toEqual(original)
    })

    it('converts a VS Code mermaid paste into a diagram', () => {
      const { editor } = createEditor('<p>before</p>')
      pasteVSCodeMermaid(editor)
      const node = mermaidNodes(editor)[0]
      assert(node)
      expect(node.attrs).toEqual({ source: 'graph LR\nA --> B\n', language: 'Mermaid' })
    })

    it('undoes a VS Code diagram paste across a divider in one step', () => {
      const { editor } = createEditor('<p>before</p><hr><p>tail</p>')
      const original = editor.getJSON()
      const beforeEnd = editor.state.doc.child(0).nodeSize - 1
      editor.commands.setTextSelection({ from: beforeEnd, to: beforeEnd + 3 })
      pasteVSCodeMermaid(editor)
      expect(editor.state.doc.child(1).attrs.source).toBe(SOURCE + '\n')
      expect(editor.state.doc.textContent).toBe('before' + SOURCE + '\ntail')
      editor.commands.undo()
      expect(editor.getJSON()).toEqual(original)
    })

    it.each([
      ['formula', '<p><span data-type="inlineMath" data-latex="x"></span></p>', 1],
      ['diagram', mermaidHtml('graph TD'), 0],
    ] as const)('pastes a VS Code diagram after a selected %s in one undo step', (_, html, pos) => {
      const { editor } = createEditor(html + '<p>tail</p>')
      editor.commands.setNodeSelection(pos)
      const original = editor.getJSON()
      const selected = editor.state.doc.nodeAt(pos)
      pasteVSCodeMermaid(editor)
      expect(editor.state.doc.nodeAt(pos)).toBe(selected)
      expect(editor.state.doc.child(1).attrs.source).toBe('graph LR\nA --> B\n')
      expect(editor.state.doc.child(2).textContent).toBe('tail')
      editor.commands.undo()
      expect(editor.getJSON()).toEqual(original)
    })
  })

  describe('source editor', () => {
    it('makes expanded source read-only with the editor', async () => {
      const { editor, container } = mountMermaid()
      const { textarea } = await openSource(container)
      act(() => editor.setEditable(false))
      expect(textarea.readOnly).toBe(true)
      act(() => editor.setEditable(true))
      expect(textarea.readOnly).toBe(false)
    })

    it('keeps a later diagram open and a decoration on its text after deleting into a table', async () => {
      const { editor, container } = mountMermaid(
        '<h2>Heading</h2><table><tbody><tr><td><p>cell</p></td></tr></tbody></table>' + mermaidHtml() + '<p>tail</p>',
      )
      const { textarea } = await openSource(container)
      const { doc } = editor.state
      const diagram = doc.child(2)
      const tail = doc.content.size - 5
      let decorations = DecorationSet.create(doc, [Decoration.inline(tail, tail + 4, { class: 'highlight' })])
      editor.on('transaction', ({ transaction }) => {
        decorations = decorations.map(transaction.mapping, transaction.doc)
      })
      act(() => {
        editor.commands.setTextSelection({ from: 4, to: doc.child(0).nodeSize + 7 })
        press(editor, 'Backspace')
      })
      expect(editor.state.doc.textContent).toBe('Heall' + SOURCE + 'tail')
      expect(editor.state.doc.child(2)).toBe(diagram)
      expect(container.querySelector('.mermaid-block-source')).toBe(textarea)
      const [highlight] = decorations.find()
      assert(highlight)
      expect(editor.state.doc.textBetween(highlight.from, highlight.to)).toBe('tail')
    })

    it('toggles the textarea while keeping focus on the button', async () => {
      const { container } = mountMermaid()
      const { toggle, textarea } = await openSource(container)
      expect(toggle).toHaveFocus()
      expect(textarea).toHaveAttribute('aria-label', 'Mermaid source')
      fireEvent.click(toggle)
      await waitFor(() => expect(container.querySelector('.mermaid-block-source')).toBeNull())
      expect(toggle).toHaveFocus()
    })

    it('updates the node attribute and diagram as the source changes', async () => {
      const { editor, container } = mountMermaid(mermaidHtml(SOURCE + '\n'))
      const { textarea } = await openSource(container)
      expect(textarea).toHaveValue(SOURCE + '\n')
      fireEvent.change(textarea, { target: { value: 'graph TD\nX --> Y' } })
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe('graph TD\nX --> Y'))
      await waitFor(() =>
        expect(container.querySelector('.mermaid-diagram')).toHaveAttribute('data-source', 'graph TD\nX --> Y'),
      )
    })

    it('undoes and redoes textarea edits through editor history', async () => {
      const { editor, container } = mountMermaid(mermaidHtml(SOURCE + '\n'))
      const { textarea } = await openSource(container)
      fireEvent.change(textarea, { target: { value: 'edited' } })
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe('edited'))

      const current = () => container.querySelector<HTMLTextAreaElement>('.mermaid-block-source') ?? textarea
      const undo = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
      current().dispatchEvent(undo)
      expect(undo.defaultPrevented).toBe(true)
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe(SOURCE + '\n'))
      await waitFor(() => expect(current().value).toBe(SOURCE + '\n'))
      expect(document.activeElement).toBe(current())

      const redoShift = new KeyboardEvent('keydown', {
        key: 'Z',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      current().dispatchEvent(redoShift)
      expect(redoShift.defaultPrevented).toBe(true)
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe('edited'))

      const undoAgain = new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true })
      current().dispatchEvent(undoAgain)
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe(SOURCE + '\n'))

      const redoY = new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true })
      current().dispatchEvent(redoY)
      expect(redoY.defaultPrevented).toBe(true)
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe('edited'))
    })

    it('syncs the textarea when the editor undoes externally', async () => {
      const { editor, container } = mountMermaid(mermaidHtml(SOURCE + '\n'))
      const { textarea } = await openSource(container)
      fireEvent.change(textarea, { target: { value: 'edited' } })
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe('edited'))
      act(() => {
        editor.commands.undo()
      })
      await waitFor(() => expect(editor.state.doc.firstChild?.attrs.source).toBe(SOURCE + '\n'))
      await waitFor(() => expect(textarea.value).toBe(SOURCE + '\n'))
    })

    it('leaves save, Tab and Enter shortcuts to the document and textarea', async () => {
      const { container } = mountMermaid()
      const { textarea } = await openSource(container)
      const save = vi.fn()
      document.addEventListener('keydown', save)
      try {
        for (const init of [{ key: 's', ctrlKey: true }, { key: 'Tab' }, { key: 'Enter' }]) {
          const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
          textarea.dispatchEvent(event)
          expect(event.defaultPrevented).toBe(false)
        }
        expect(save).toHaveBeenCalled()
      } finally {
        document.removeEventListener('keydown', save)
      }
    })
  })

  describe('selection and editing around diagrams', () => {
    function selectBlock(language = 'mermaid') {
      const { editor } = createEditor(mermaidHtml(SOURCE, language) + '<p>tail</p>')
      editor.commands.setNodeSelection(0)
      expect(editor.state.selection).toBeInstanceOf(NodeSelection)
      return editor
    }

    it('selects the whole diagram when its preview is clicked inside a blockquote', async () => {
      const { editor, container } = createEditor(
        '<blockquote><pre><code class="language-mermaid">graph LR\nA --&gt; B</code></pre></blockquote>',
        true,
      )
      const diagram = await waitFor(() => {
        const element = container.querySelector('.mermaid-diagram')
        assert(element, 'Mermaid preview should be mounted')
        return element
      })
      fireEvent.click(diagram)
      const { doc, selection } = editor.state
      assert(selection instanceof NodeSelection)
      expect(selection.from).toBe(1)
      expect(selection.node).toBe(doc.child(0).child(0))
    })

    it.each(['Backspace', 'Delete'])('%s deletes the selected block and undo restores it', (key) => {
      const editor = selectBlock()
      const original = editor.getJSON()
      press(editor, key)
      expect(editor.getHTML()).toBe('<p>tail</p>')
      editor.commands.undo()
      expect(editor.getJSON()).toEqual(original)
    })

    it('places Enter below a diagram even at the very start of a note', () => {
      const editor = selectBlock()
      const diagram = editor.state.doc.firstChild
      press(editor, 'Enter')
      const { doc, selection } = editor.state
      expect(doc.firstChild).toEqual(diagram)
      expect(doc.child(1).type.name).toBe('paragraph')
      expect(doc.child(1).textContent).toBe('')
      expect(selection.$from.parent).toBe(doc.child(1))
      expect(doc.child(2).textContent).toBe('tail')
    })

    it('pastes into a new paragraph below the diagram', () => {
      const editor = selectBlock()
      const diagram = editor.state.doc.firstChild
      pasteText(editor, 'added')
      const { doc } = editor.state
      expect(doc.firstChild).toEqual(diagram)
      expect(doc.child(1).type.name).toBe('paragraph')
      expect(doc.child(1).textContent).toBe('added')
      expect(doc.child(2).textContent).toBe('tail')
    })

    it('inserts direct input once as literal text and cancels the native replacement', () => {
      const editor = selectBlock()
      const diagram = editor.state.doc.firstChild
      const event = new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: '<b>中文</b>',
      })
      editor.view.dom.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      const { doc, selection } = editor.state
      expect(doc.firstChild).toEqual(diagram)
      expect(doc.child(1).textContent).toBe(event.data)
      expect(selection.$from.parent).toBe(doc.child(1))
      expect(doc.child(2).textContent).toBe('tail')
    })

    it('preserves normal replacement of other selected code blocks', () => {
      const editor = selectBlock('js')
      pasteText(editor, 'added')
      expect(editor.getHTML()).toBe('<p>added</p><p>tail</p>')
    })

    it.each([
      ['Backspace at the start of the next paragraph', 'Backspace', 1],
      ['Delete at the end of the previous paragraph', 'Delete', 0],
    ])('%s either removes the whole diagram or keeps its source intact', (_label, key, at) => {
      const { editor } = createEditor('<p>before</p>' + mermaidHtml(SOURCE + '\n') + '<p>after</p>')
      const beforeEnd = editor.state.doc.child(0).nodeSize - 1
      const afterStart = editor.state.doc.child(0).nodeSize + 1 + 1
      act(() => editor.commands.setTextSelection(at === 0 ? beforeEnd : afterStart))
      press(editor, key)
      const nodes = mermaidNodes(editor)
      if (nodes.length) expect(nodes[0].attrs.source).toBe(SOURCE + '\n')
      else expect(nodes).toHaveLength(0)
      expect(editor.state.doc.textContent).not.toContain('graph LR')
    })

    it('removes the diagram and its source when deleting a selection across paragraphs', () => {
      const { editor } = createEditor('<p>before</p>' + mermaidHtml(SOURCE) + '<p>after</p>')
      const afterStart = editor.state.doc.child(0).nodeSize + 1 + 1
      act(() => {
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3, afterStart + 2)))
      })
      press(editor, 'Backspace')
      expect(mermaidNodes(editor)).toHaveLength(0)
      expect(editor.getHTML()).not.toContain('graph LR')
      expect(editor.state.doc.textContent).not.toContain('graph LR')
    })

    it('keeps the whole selected diagram on Shift+click', async () => {
      const { editor, container } = mountMermaid('<p>before</p>' + mermaidHtml() + '<p>after</p>')
      const preview = await waitFor(() => {
        const element = container.querySelector('.mermaid-block-preview')
        assert(element)
        return element
      })
      fireEvent.click(preview)
      const selected = editor.state.selection
      expect(selected).toBeInstanceOf(NodeSelection)
      fireEvent.mouseDown(preview, { shiftKey: true })
      fireEvent.click(preview, { shiftKey: true })
      expect(editor.state.selection.eq(selected)).toBe(true)
    })

    it('extends a selection over the whole diagram with Shift+click from either side', async () => {
      const html = '<p>before</p>' + mermaidHtml(SOURCE) + '<p>after</p>'
      const { editor, container } = createEditor(html, true)
      const preview = await waitFor(() => {
        const element = container.querySelector<HTMLElement>('.mermaid-block-preview')
        assert(element)
        return element
      })
      const diagramPos = editor.state.doc.child(0).nodeSize
      const afterStart = diagramPos + 2

      act(() => editor.commands.setTextSelection(3))
      const forward = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, shiftKey: true })
      preview.dispatchEvent(forward)
      expect(forward.defaultPrevented).toBe(true)
      expect(editor.state.selection).toBeInstanceOf(TextSelection)
      expect(editor.state.selection.from).toBe(3)
      expect(editor.state.selection.to).toBe(afterStart)
      expect(editor.state.selection.from).toBeLessThanOrEqual(diagramPos)
      expect(editor.state.selection.to).toBeGreaterThanOrEqual(diagramPos + 1)

      act(() => editor.commands.setTextSelection(afterStart + 2))
      const backward = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, shiftKey: true })
      preview.dispatchEvent(backward)
      expect(backward.defaultPrevented).toBe(true)
      expect(editor.state.selection).toBeInstanceOf(TextSelection)
      expect(editor.state.selection.to).toBe(afterStart + 2)
      expect(editor.state.selection.from).toBe(editor.state.doc.child(0).nodeSize - 1)
      expect(editor.state.selection.from).toBeLessThanOrEqual(diagramPos)
      expect(editor.state.selection.to).toBeGreaterThanOrEqual(diagramPos + 1)
    })

    describe.each(['forward', 'backward'])('Shift-click %s', (direction) => {
      const forward = direction === 'forward'
      const other = mermaidHtml('graph TD\nX --> Y')
      const paragraph = '<p>text</p>'
      const adjacent = [
        ['another diagram', other],
        ['a divider', '<hr>'],
        ['the document boundary', ''],
      ] as const

      async function mountForShiftClick(html: string) {
        const { editor, container } = mountMermaid(html)
        // A trailing paragraph would turn a document boundary into an ordinary text position.
        if (editor.state.doc.lastChild?.type.name === 'mermaidBlock') editor.unregisterPlugin('trailingNode')
        const previews = await waitFor(() => {
          const elements = container.querySelectorAll('.mermaid-block-preview')
          expect(elements).toHaveLength(mermaidNodes(editor).length)
          return elements
        })
        return { editor, previews }
      }

      async function shiftClick(outside: string, inset = 0) {
        const neighbor = outside && (forward ? outside + paragraph : paragraph + outside)
        const html = forward ? paragraph + mermaidHtml() + neighbor : neighbor + mermaidHtml() + paragraph
        const { editor, previews } = await mountForShiftClick(html)
        const { doc } = editor.state
        if (!outside && forward) expect(doc.lastChild?.type.name).toBe('mermaidBlock')
        const edge = forward ? doc.child(0).nodeSize - 1 : doc.content.size - doc.child(doc.childCount - 1).nodeSize + 1
        act(() => editor.commands.setTextSelection(forward ? edge - inset : edge + inset))
        fireEvent.mouseDown(previews[forward ? 0 : previews.length - 1], { shiftKey: true })
        return editor
      }

      function deleteOnlyDiagram(editor: Editor) {
        const { doc, selection } = editor.state
        const selected = selection.content().content
        const diagrams: string[] = []
        selected.descendants((node) => {
          if (node.isBlock && node.isAtom) diagrams.push(node.attrs.source)
        })
        expect(diagrams).toEqual([SOURCE])
        expect(selected.textBetween(0, selected.size)).toBe(SOURCE)
        const original = editor.getJSON()
        const expected = original.content?.filter((node) => node.attrs?.source !== SOURCE)
        act(() => press(editor, 'Backspace'))
        expect(editor.getJSON().content).toEqual(expected)
        expect(createEditor(editor.getHTML()).editor.getJSON().content).toEqual(expected)
        act(() => editor.commands.undo())
        expect(editor.state.doc.eq(doc)).toBe(true)
      }

      it.each(adjacent)('selects just the target next to %s', async (_, outside) => {
        const editor = await shiftClick(outside)
        expect(editor.state.selection).toBeInstanceOf(NodeSelection)
        deleteOnlyDiagram(editor)
      })

      it.each(adjacent)('keeps the intervening text selected next to %s', async (_, outside) => {
        const editor = await shiftClick(outside, 2)
        const { doc, selection } = editor.state
        expect(selection).toBeInstanceOf(TextSelection)
        expect(selection.$anchor.sameParent(selection.$head)).toBe(true)
        expect(doc.textBetween(selection.from, selection.to)).toBe(forward ? 'xt' : 'te')
        const sources = mermaidNodes(editor).map((node) => node.attrs.source)
        act(() => press(editor, 'Backspace'))
        expect(editor.state.doc.child(forward ? 0 : doc.childCount - 1).textContent).toBe(forward ? 'te' : 'xt')
        expect(mermaidNodes(editor).map((node) => node.attrs.source)).toEqual(sources)
        act(() => editor.commands.undo())
        expect(editor.state.doc.eq(doc)).toBe(true)
      })

      it.each([
        ['list', '<ul><li><p>edge</p></li></ul>'],
        ['table', '<table><tbody><tr><td><p>edge</p></td></tr></tbody></table>'],
      ])('extends to the adjacent %s text boundary', async (_, outside) => {
        const editor = await shiftClick(outside)
        const { selection } = editor.state
        expect(selection).toBeInstanceOf(TextSelection)
        expect(selection.$head.parent.textContent).toBe('edge')
        expect(selection.$head.parentOffset).toBe(forward ? 0 : 4)
        deleteOnlyDiagram(editor)
      })

      it.each(['text', 'node'])(
        'selects only the clicked diagram across another diagram from a %s selection',
        async (kind) => {
          const pair = forward ? other + mermaidHtml() : mermaidHtml() + other
          const { editor, previews } = await mountForShiftClick(paragraph + pair + paragraph)
          if (kind === 'node') {
            fireEvent.click(previews[forward ? 0 : 1])
            expect(editor.state.selection).toBeInstanceOf(NodeSelection)
          } else {
            act(() => editor.commands.setTextSelection(forward ? 1 : editor.state.doc.content.size - 1))
          }
          fireEvent.mouseDown(previews[forward ? 1 : 0], { shiftKey: true })
          expect(editor.state.selection).toBeInstanceOf(NodeSelection)
          deleteOnlyDiagram(editor)
        },
      )
    })

    it('reveals a NodeSelection when moving from a paragraph onto the diagram', () => {
      const { editor } = createEditor('<p>before</p>' + mermaidHtml(SOURCE) + '<p>after</p>')
      const afterBefore = editor.state.doc.child(0).nodeSize
      const selection = Selection.findFrom(editor.state.doc.resolve(afterBefore), 1, false)
      assert(selection instanceof NodeSelection)
      expect(selection.node.type.name).toBe('mermaidBlock')
    })
  })
})
