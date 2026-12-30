import { Mark, mergeAttributes } from '@tiptap/core'

// Source-level dollar state stays inside bold, italic, link, underline and strike
// so those marks wrap one continuous run; the low priority sorts these marks last
// into the schema, where later marks serialize as the innermost element.
const DOLLAR_MARK_PRIORITY = 1

export const EscapedDollar = Mark.create({
  name: 'escapedDollar',
  priority: DOLLAR_MARK_PRIORITY,
  inclusive: false,

  parseHTML() {
    return [{ tag: 'span[data-escaped-dollar]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-escaped-dollar': '' }), 0]
  },
})

export const MathSource = Mark.create({
  name: 'mathSource',
  priority: DOLLAR_MARK_PRIORITY,
  inclusive: false,

  parseHTML() {
    return [{ tag: 'span[data-math-source]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes(HTMLAttributes, { 'data-math-source': '' }), 0]
  },
})
