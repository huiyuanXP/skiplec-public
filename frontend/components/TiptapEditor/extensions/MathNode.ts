import { Node, mergeAttributes, InputRule, PasteRule } from '@tiptap/core'
import type { EditorState } from '@tiptap/pm/state'
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state'
import katex from 'katex'
import {
  DISPLAY_MATH,
  INLINE_MATH,
  MATH_PLACEHOLDER,
  protectMath,
  readDisplayFormula,
  readInlineFormula,
} from '../../../utils/noteMath'

const INLINE_INPUT = new RegExp(`${INLINE_MATH.source}$`)
const DISPLAY_INPUT = new RegExp(`${DISPLAY_MATH.source}$`)
const mathPluginKey = new PluginKey<number | null>('mathBackspace')

// Trailing-space content without a leading space stays text unless it carries a
// LaTeX command or a math symbol that does not read as prose or an amount, so
// `$\geq $ 95%` converts while `$5 and $10` stays literal.
function isSpacedFormula(inner: string): boolean {
  if (!/\s$/.test(inner) || /^\s/.test(inner)) return true
  if (/\\[a-zA-Z]/.test(inner)) return true
  if (!/[_^{}=]/.test(inner)) return false
  return !/[A-Za-z]{2}/.test(inner) && !/^\d/.test(inner)
}

function findPastedFormulas(text: string) {
  const { text: protectedText, math } = protectMath(text)
  const placeholder = new RegExp(MATH_PLACEHOLDER.source, MATH_PLACEHOLDER.flags)
  const matches: Array<{ index: number; text: string; data: { latex: string; display: string } }> = []
  let sourceIndex = 0
  let protectedIndex = 0
  for (let match = placeholder.exec(protectedText); match; match = placeholder.exec(protectedText)) {
    sourceIndex += match.index - protectedIndex
    protectedIndex = match.index + match[0].length
    const formula = math[Number(match[1])]
    if (!formula) continue
    if (formula.source.startsWith('$')) {
      matches.push({
        index: sourceIndex,
        text: formula.source,
        data: { latex: formula.value, display: formula.type === 'display' ? 'yes' : 'no' },
      })
    }
    sourceIndex += formula.source.length
  }
  return matches
}

/**
 * Whether a matched formula's opening or closing dollar carries the
 * `escapedDollar` mark. Input matches end with not-yet-inserted text, so only
 * delimiter characters that already exist in the document are checked.
 */
function hasEscapedDollar(
  state: EditorState,
  range: { from: number; to: number },
  match: RegExpMatchArray,
  delimiterLength: number,
): boolean {
  const markType = state.schema.marks.escapedDollar
  if (!markType) return false

  const docTo = Math.min(range.to, range.from + match[0].length)
  if (range.from >= docTo) return false

  const openingTo = Math.min(range.from + delimiterLength, docTo)
  if (state.doc.rangeHasMark(range.from, openingTo, markType)) return true

  const closingFrom = range.from + match[0].length - delimiterLength
  return closingFrom < docTo && state.doc.rangeHasMark(Math.max(range.from, closingFrom), docTo, markType)
}

/** Formatting of the text at `pos` that a formula keeps when it replaces that text. */
function inheritedMarks(state: EditorState, pos: number) {
  const marks = state.doc.nodeAt(pos)?.marks ?? []
  return marks.filter((mark) => mark.type.name !== 'mathSource' && mark.type.name !== 'escapedDollar')
}

export interface MathNodeOptions {
  katexOptions: {
    throwOnError: boolean
    [key: string]: unknown
  }
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    mathNode: {
      insertMath: (attrs: { latex: string; display?: string }) => ReturnType
    }
  }
}

/**
 * Custom TipTap math extension (`inlineMath` node).
 *
 * - Input and paste rules follow `noteMath`'s formula recognition
 * - NodeView: KaTeX rendering
 * - ProseMirror schema stays compatible with existing documents
 */
export const MathNode = Node.create<MathNodeOptions>({
  name: 'inlineMath',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return {
      katexOptions: {
        throwOnError: false,
      },
    }
  },

  addAttributes() {
    return {
      latex: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-latex') ?? '',
        renderHTML: (attributes) => ({ 'data-latex': attributes.latex as string }),
      },
      display: {
        default: 'no',
        parseHTML: (element) => element.getAttribute('data-display') ?? 'no',
        renderHTML: (attributes) => ({ 'data-display': attributes.display as string }),
      },
      evaluate: {
        default: 'no',
        renderHTML: (attributes) => ({ 'data-evaluate': attributes.evaluate as string }),
      },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-type="inlineMath"]',
        getAttrs: (node) => {
          const el = node as HTMLElement
          return {
            latex: el.getAttribute('data-latex') ?? '',
            display: el.getAttribute('data-display') ?? 'no',
            evaluate: 'no',
          }
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-type': 'inlineMath' })]
  },

  addNodeView() {
    const katexOptions = this.options.katexOptions
    return ({ node }) => {
      const dom = document.createElement('span')
      dom.classList.add('tiptap-math', 'latex')

      const isDisplay = node.attrs.display === 'yes'
      if (isDisplay) {
        dom.classList.add('tiptap-math-display')
      }

      const content = document.createElement('span')
      dom.appendChild(content)

      const renderKatex = (latex: string) => {
        try {
          katex.render(latex, content, {
            ...katexOptions,
            displayMode: isDisplay,
            throwOnError: false,
          })
        } catch {
          content.textContent = latex
        }
      }

      renderKatex(node.attrs.latex as string)

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'inlineMath') return false
          renderKatex(updatedNode.attrs.latex as string)
          return true
        },
      }
    }
  },

  addCommands() {
    return {
      insertMath:
        (attrs) =>
        ({ commands }) => {
          return commands.insertContent({
            type: 'inlineMath',
            attrs: {
              latex: attrs.latex,
              display: attrs.display ?? 'no',
              evaluate: 'no',
            },
          })
        },
    }
  },

  addInputRules() {
    const blockMathRule = new InputRule({
      find: DISPLAY_INPUT,
      handler: ({ state, range, match }) => {
        const latex = readDisplayFormula(match[1] ?? '')
        if (latex === null) return null
        if (hasEscapedDollar(state, range, match, 2)) return null

        const node = state.schema.nodes.inlineMath?.create(
          {
            latex,
            display: 'yes',
            evaluate: 'no',
          },
          null,
          inheritedMarks(state, range.from),
        )
        if (!node) return null

        state.tr.replaceWith(range.from, range.to, node)
        return undefined
      },
    })

    const inlineMathRule = new InputRule({
      find: INLINE_INPUT,
      handler: ({ state, range, match }) => {
        const inner = match[1] ?? ''
        const latex = readInlineFormula(inner)
        if (latex === null || !isSpacedFormula(inner)) return null
        if (hasEscapedDollar(state, range, match, 1)) return null

        const node = state.schema.nodes.inlineMath?.create(
          {
            latex,
            display: 'no',
            evaluate: 'no',
          },
          null,
          inheritedMarks(state, range.from),
        )
        if (!node) return null

        const tr = state.tr
        tr.replaceWith(range.from, range.to, node)
        tr.setMeta(mathPluginKey, range.from + node.nodeSize)
        return undefined
      },
    })

    return [blockMathRule, inlineMathRule]
  },

  addPasteRules() {
    const formulaPasteRule = new PasteRule({
      find: findPastedFormulas,
      handler: ({ state, range, match }) => {
        const data = match.data as { latex: string; display: string } | undefined
        if (!data) return
        const delimiterLength = match[0].startsWith('$$') ? 2 : 1
        if (hasEscapedDollar(state, range, match, delimiterLength)) return

        const node = state.schema.nodes.inlineMath?.create(
          {
            latex: data.latex,
            display: data.display,
            evaluate: 'no',
          },
          null,
          inheritedMarks(state, range.from),
        )
        if (!node) return

        state.tr.replaceWith(range.from, range.to, node)
      },
    })

    return [formulaPasteRule]
  },

  addProseMirrorPlugins() {
    const nodeType = this.type
    return [
      new Plugin<number | null>({
        key: mathPluginKey,
        state: {
          init: () => null,
          apply(tr, prev) {
            const generated = tr.getMeta(mathPluginKey) as number | undefined
            if (generated !== undefined) return generated
            return tr.docChanged || tr.selectionSet ? null : prev
          },
        },
        props: {
          handleTextInput(view, from, to, text) {
            if (from !== to || mathPluginKey.getState(view.state) !== from) return false
            const nodeBefore = view.state.doc.resolve(from).nodeBefore
            if (!nodeBefore || nodeBefore.type !== nodeType) return false
            const latex = nodeBefore.attrs.latex as string
            if (readInlineFormula(latex, text) !== null) return false
            const start = from - nodeBefore.nodeSize
            const restored = `$${latex}$${text}`
            const tr = view.state.tr.replaceWith(start, to, view.state.schema.text(restored, nodeBefore.marks))
            tr.setSelection(TextSelection.create(tr.doc, start + restored.length))
            view.dispatch(tr)
            return true
          },
          handleKeyDown(view, event) {
            if (event.key !== 'Backspace') return false

            const { state } = view
            const { selection } = state
            if (!selection.empty) return false
            const { $from } = selection

            // Check if cursor is right after a math node
            const nodeBefore = $from.nodeBefore
            if (!nodeBefore || nodeBefore.type !== nodeType) return false

            const latex = nodeBefore.attrs.latex as string
            const isDisplay = nodeBefore.attrs.display === 'yes'
            const text = isDisplay ? `$$${latex}$$` : `$${latex}$`

            const from = $from.pos - nodeBefore.nodeSize
            const to = $from.pos
            const mathSource = state.schema.marks.mathSource
            const marks = mathSource ? mathSource.create().addToSet(nodeBefore.marks) : nodeBefore.marks
            const tr = state.tr.delete(from, to)
            tr.replaceWith(from, from, state.schema.text(text, marks))

            view.dispatch(tr)
            return true
          },
        },
      }),
    ]
  },
})
