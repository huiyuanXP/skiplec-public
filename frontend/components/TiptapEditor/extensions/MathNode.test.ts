import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'

vi.mock('katex', () => ({
  default: {
    render: vi.fn(),
    renderToString: vi.fn(() => '<span class="katex"></span>'),
  },
}))

import { MathNode } from './MathNode'
import { EscapedDollar, MathSource } from './DollarMarks'
import { htmlToMarkdown } from '../../../utils/markdownConverter'

const createdEditors: Editor[] = []

function createEditor(content?: string): Editor {
  const editor = new Editor({
    extensions: [StarterKit, MathNode.configure({ katexOptions: { throwOnError: false } }), EscapedDollar, MathSource],
    content: content ?? '',
  })
  createdEditors.push(editor)
  return editor
}

afterEach(() => {
  for (const editor of createdEditors.splice(0)) editor.destroy()
})

function pasteText(editor: Editor, text: string) {
  editor.view.pasteText(text, new Event('paste') as ClipboardEvent)
}

function getJSON(editor: Editor): JSONContent {
  return editor.getJSON() as unknown as JSONContent
}

function placeCursorAtEnd(editor: Editor) {
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)))
}

function typeText(editor: Editor, text: string) {
  for (const char of text) {
    const { from, to } = editor.state.selection
    const handled = editor.view.someProp('handleTextInput', (handler) =>
      handler(editor.view, from, to, char, () => editor.state.tr),
    )
    if (!handled) {
      editor.view.dispatch(editor.state.tr.insertText(char, from, to))
    }
  }
}

function pressKey(editor: Editor, key: string): boolean {
  const event = new KeyboardEvent('keydown', { key })
  return editor.view.someProp('handleKeyDown', (handler) => handler(editor.view, event)) ?? false
}

function placeCursorAfterFormula(editor: Editor) {
  let end = -1
  editor.state.doc.descendants((node, pos) => {
    if (end === -1 && node.type.name === 'inlineMath') end = pos + node.nodeSize
  })
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)))
}

const FORMATTED_FORMULAS = [
  [
    'bold',
    'bold',
    'no',
    '<p><strong>粗 <span data-type="inlineMath" data-latex="x^2" data-display="no" data-evaluate="no"></span> 体</strong></p>',
    '**粗 $x^2$ 体**',
  ],
  [
    'bold that opens with a formula',
    'bold',
    'no',
    '<p>前 <strong><span data-type="inlineMath" data-latex="x^2" data-display="no" data-evaluate="no"></span> 体</strong></p>',
    '前 **$x^2$ 体**',
  ],
  [
    'italic',
    'italic',
    'no',
    '<p><em>斜 <span data-type="inlineMath" data-latex="x" data-display="no" data-evaluate="no"></span> 体</em></p>',
    '*斜 $x$ 体*',
  ],
  [
    'link',
    'link',
    'no',
    '<p><a href="https://example.com">链接 <span data-type="inlineMath" data-latex="x^2" data-display="no" data-evaluate="no"></span></a></p>',
    '[链接 $x^2$](https://example.com)',
  ],
  [
    'display',
    'bold',
    'yes',
    '<p><strong>粗 <span data-type="inlineMath" data-latex="y" data-display="yes" data-evaluate="no"></span> 体</strong></p>',
    '**粗 $$y$$ 体**',
  ],
] as const

function mathNodes(editor: Editor) {
  const json = getJSON(editor)
  const blocks = json.content ?? []
  return blocks.flatMap((block) => block.content ?? []).filter((node) => node.type === 'inlineMath')
}

function textRuns(editor: Editor) {
  const json = getJSON(editor)
  const blocks = json.content ?? []
  return blocks.flatMap((block) => block.content ?? []).filter((node) => node.type === 'text')
}

describe('MathNode', () => {
  let editor: Editor

  beforeEach(() => {
    editor = createEditor()
  })

  describe('node schema and attributes', () => {
    it('parses inlineMath node from HTML with correct attributes', () => {
      editor = createEditor(
        '<span data-type="inlineMath" data-latex="x^2" data-display="no" data-evaluate="no"></span>',
      )

      const json = getJSON(editor)
      const paragraph = json.content?.[0]
      const mathNode = paragraph?.content?.find((node) => node.type === 'inlineMath')

      expect(mathNode).toBeDefined()
      expect(mathNode?.attrs?.latex).toBe('x^2')
      expect(mathNode?.attrs?.display).toBe('no')
      expect(mathNode?.attrs?.evaluate).toBe('no')
    })
  })

  describe('HTML parsing (backward compatibility)', () => {
    it('parses display math with inner text content', () => {
      editor = createEditor(
        '<span data-type="inlineMath" data-latex="\\frac{a}{b}" data-display="yes" data-evaluate="no">$$\\frac{a}{b}$$</span>',
      )

      const json = getJSON(editor)
      const paragraph = json.content?.[0]
      const mathNode = paragraph?.content?.find((node) => node.type === 'inlineMath')

      expect(mathNode).toBeDefined()
      expect(mathNode?.attrs?.latex).toBe('\\frac{a}{b}')
      expect(mathNode?.attrs?.display).toBe('yes')
    })
  })

  describe('HTML rendering', () => {
    it('renders inlineMath node to HTML with data attributes', () => {
      editor = createEditor()
      editor.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'inlineMath',
                attrs: { latex: 'x^2', display: 'no', evaluate: 'no' },
              },
            ],
          },
        ],
      })

      const html = editor.getHTML()

      expect(html).toContain('data-type="inlineMath"')
      expect(html).toContain('data-latex="x^2"')
      expect(html).toContain('data-display="no"')
      expect(html).toContain('data-evaluate="no"')
    })
  })

  describe('insertMath command', () => {
    it('inserts an inlineMath node with the given latex', () => {
      editor = createEditor('<p>hello</p>')
      editor.commands.insertMath({ latex: '\\sum_{i=1}^n i' })

      const json = getJSON(editor)
      const allNodes = json.content?.flatMap((block) => block.content ?? []) ?? []
      const mathNode = allNodes.find((node) => node.type === 'inlineMath')

      expect(mathNode).toBeDefined()
      expect(mathNode?.attrs?.latex).toBe('\\sum_{i=1}^n i')
      expect(mathNode?.attrs?.display).toBe('no')
      expect(mathNode?.attrs?.evaluate).toBe('no')
    })
  })

  describe('default attribute values', () => {
    it('defaults display and evaluate to "no" when attributes are missing', () => {
      editor = createEditor('<span data-type="inlineMath" data-latex="a+b"></span>')

      const json = getJSON(editor)
      const paragraph = json.content?.[0]
      const mathNode = paragraph?.content?.find((node) => node.type === 'inlineMath')

      expect(mathNode).toBeDefined()
      expect(mathNode?.attrs?.latex).toBe('a+b')
      expect(mathNode?.attrs?.display).toBe('no')
      expect(mathNode?.attrs?.evaluate).toBe('no')
    })
  })

  describe('typing rules', () => {
    it.each([
      '$5 到 $10',
      '$5 and $10',
      '$5-$10',
      '$5、$10',
      'US$5–US$10',
      '$5k-$10k',
      'x=$5 and y=$10',
      '$HOME 和 $PATH',
      '$HOME和$PATH',
      '$HOME and $PATH',
      '$FOO_BAR costs $5',
      '$5 = $10',
      '$x $',
    ])('keeps literal text for %s', (input) => {
      editor = createEditor()
      placeCursorAtEnd(editor)

      typeText(editor, input)

      expect(mathNodes(editor)).toHaveLength(0)
      expect(editor.state.doc.textContent).toBe(input)
    })

    it.each([
      ['$x^2$', 'x^2', 'no'],
      ['$ x^2 $', 'x^2', 'no'],
      ['$2x$', '2x', 'no'],
      ['$2x$5', '2x', 'no'],
      ['$10^{-3}$2 次', '10^{-3}', 'no'],
      ['$50\\%$', '50\\%', 'no'],
      ['$x$2 次', 'x', 'no'],
      ['$\\sim$10', '\\sim', 'no'],
      ['$2x$ 与', '2x', 'no'],
      ['$准确率$ 为', '准确率', 'no'],
      ['$\\geq $ 95%', '\\geq', 'no'],
      ['$n = $ 5', 'n =', 'no'],
      ['$\\alpha $ 5', '\\alpha', 'no'],
      ['$3 \\times $ 3', '3 \\times', 'no'],
      ['$x_i $', 'x_i', 'no'],
      ['$$y$$', 'y', 'yes'],
      ['$$价格$$', '价格', 'yes'],
    ])('converts %s into a formula', (input, latex, display) => {
      editor = createEditor()
      placeCursorAtEnd(editor)

      typeText(editor, input)

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex, display } }])
    })

    it('converts only the final formula when typing after currency amounts', () => {
      editor = createEditor()
      placeCursorAtEnd(editor)

      typeText(editor, '从 $5 到 $10，$x$')

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: 'x', display: 'no' } }])
      expect(
        textRuns(editor)
          .map((node) => node.text)
          .join(''),
      ).toBe('从 $5 到 $10，')
    })

    it('converts punctuation inside a typed formula followed by prose', () => {
      editor = createEditor()
      placeCursorAtEnd(editor)

      typeText(editor, '取 $1,$ 则')

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: '1,', display: 'no' } }])
      expect(
        textRuns(editor)
          .map((node) => node.text)
          .join(''),
      ).toBe('取  则')
    })

    it.each([
      ['取 $X_1,$其中', 'X_1,'],
      ['从 $5 到 $10，$|x|$', '|x|'],
    ])('converts one formula when typing %s', (typed, latex) => {
      editor = createEditor()
      placeCursorAtEnd(editor)

      typeText(editor, typed)

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex, display: 'no' } }])
    })

    it('converts only the final formula when typing after variables', () => {
      editor = createEditor()
      placeCursorAtEnd(editor)

      typeText(editor, '变量 $HOME 和 $PATH，$x$')

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: 'x', display: 'no' } }])
      expect(
        textRuns(editor)
          .map((node) => node.text)
          .join(''),
      ).toBe('变量 $HOME 和 $PATH，')
    })

    it('keeps text when the opening dollar carries escapedDollar', () => {
      editor = createEditor('<p><span data-escaped-dollar="">$</span>x^2</p>')
      placeCursorAtEnd(editor)

      typeText(editor, '$')

      expect(mathNodes(editor)).toHaveLength(0)
      expect(editor.state.doc.textContent).toBe('$x^2$')
    })

    it('keeps a formula that already existed when a digit is typed after it', () => {
      editor = createEditor(
        '<p><span data-type="inlineMath" data-latex="2x" data-display="no" data-evaluate="no"></span></p>',
      )
      placeCursorAtEnd(editor)

      typeText(editor, '5')

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: '2x', display: 'no' } }])
      expect(
        textRuns(editor)
          .map((node) => node.text)
          .join(''),
      ).toBe('5')
    })
  })

  describe('editing formula source', () => {
    it('marks expanded source with mathSource and leaves later input unmarked', () => {
      editor = createEditor()
      editor.commands.insertMath({ latex: 'x^2' })
      placeCursorAtEnd(editor)

      expect(pressKey(editor, 'Backspace')).toBe(true)

      expect(editor.state.doc.textContent).toBe('$x^2$')
      expect(editor.state.selection.from).toBe(6)
      expect(
        textRuns(editor)
          .map((node) => node.text)
          .join(''),
      ).toBe('$x^2$')
      expect(textRuns(editor).every((node) => node.marks?.some((mark) => mark.type === 'mathSource'))).toBe(true)

      typeText(editor, 'a')

      expect(editor.state.doc.textContent).toBe('$x^2$a')
      expect(textRuns(editor).at(-1)?.marks).toBeUndefined()
    })

    it('keeps the previous formula when a non-empty selection ends with Backspace', () => {
      editor = createEditor(
        '<p><span data-type="inlineMath" data-latex="a"></span><span data-type="inlineMath" data-latex="b"></span></p>',
      )
      let second = -1
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'inlineMath' && node.attrs.latex === 'b') second = pos
      })
      editor.commands.setNodeSelection(second)

      expect(pressKey(editor, 'Backspace')).toBe(true)
      expect(editor.state.selection).not.toBeInstanceOf(NodeSelection)
      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: 'a' } }])
      expect(editor.state.doc.textContent).toBe('')
    })

    it('turns expanded source back into a formula when its closing dollar is retyped', () => {
      editor = createEditor()
      editor.commands.insertMath({ latex: 'x^2' })
      placeCursorAtEnd(editor)
      pressKey(editor, 'Backspace')

      const cursor = editor.state.selection.from
      editor.view.dispatch(editor.state.tr.delete(cursor - 1, cursor))
      typeText(editor, '$')

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: 'x^2', display: 'no' } }])
    })

    it.each(FORMATTED_FORMULAS)(
      'keeps %s marks when the expanded source is saved',
      (_label, _mark, _display, html, markdown) => {
        editor = createEditor(html)
        placeCursorAfterFormula(editor)

        expect(pressKey(editor, 'Backspace')).toBe(true)
        expect(htmlToMarkdown(editor.getHTML())).toBe(markdown)
      },
    )

    it.each(FORMATTED_FORMULAS)(
      'keeps %s marks when the expanded source becomes a formula again',
      (_label, markType, display, html, markdown) => {
        editor = createEditor(html)
        placeCursorAfterFormula(editor)
        expect(pressKey(editor, 'Backspace')).toBe(true)

        const cursor = editor.state.selection.from
        editor.view.dispatch(editor.state.tr.delete(cursor - 1, cursor))
        typeText(editor, '$')

        const [formula] = mathNodes(editor)
        expect(formula?.attrs).toMatchObject({ display })
        expect(formula?.marks?.map((mark) => mark.type)).toContain(markType)
        expect(htmlToMarkdown(editor.getHTML())).toBe(markdown)
      },
    )

    it('keeps surrounding marks when pasted text becomes a formula', () => {
      editor = createEditor('<p><strong>粗 体</strong></p>')
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3)))

      pasteText(editor, '$x$')

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: 'x', display: 'no' } }])
      expect(mathNodes(editor)[0]?.marks?.map((mark) => mark.type)).toContain('bold')
      expect(htmlToMarkdown(editor.getHTML())).toBe('**粗 $x$体**')
    })
  })

  describe('paste rules', () => {
    it('keeps currency text literal', () => {
      editor = createEditor()
      pasteText(editor, '$5 and $10')

      expect(mathNodes(editor)).toHaveLength(0)
      expect(editor.state.doc.textContent).toBe('$5 and $10')
    })

    it('converts inline and display formulas', () => {
      editor = createEditor()
      pasteText(editor, '设 $x$ 与 $$y$$')

      expect(mathNodes(editor)).toMatchObject([
        { attrs: { latex: 'x', display: 'no' } },
        { attrs: { latex: 'y', display: 'yes' } },
      ])
    })

    it('recognizes formulas after rejected dollar pairs', () => {
      editor = createEditor()
      pasteText(editor, '从 $5 到 $10，公式 $x^2$，变量 $HOME 和 $PATH')

      expect(mathNodes(editor)).toMatchObject([{ attrs: { latex: 'x^2', display: 'no' } }])
      expect(editor.state.doc.textContent).toContain('从 $5 到 $10，公式 ')
      expect(editor.state.doc.textContent).toContain('，变量 $HOME 和 $PATH')
    })

    it('uses the following text to accept formulas next to digits', () => {
      editor = createEditor()
      pasteText(editor, '误差 $\\pm$0.5 与 $\\approx$3%')

      expect(mathNodes(editor)).toMatchObject([
        { attrs: { latex: '\\pm', display: 'no' } },
        { attrs: { latex: '\\approx', display: 'no' } },
      ])
    })

    it.each(['<span data-escaped-dollar="">$</span>x^2$', '$x^2<span data-escaped-dollar="">$</span>'])(
      'keeps a pasted formula whose delimiter carries escapedDollar',
      (html) => {
        editor = createEditor()
        editor.view.pasteHTML(html, new Event('paste') as ClipboardEvent)

        expect(mathNodes(editor)).toHaveLength(0)
        expect(editor.state.doc.textContent).toBe('$x^2$')
      },
    )
  })
})
