import { defaultBlockAt, Extension, findParentNodeClosestToPos, isMacOS } from '@tiptap/core'
import { closeHistory } from '@tiptap/pm/history'
import type { Node, ResolvedPos, Slice } from '@tiptap/pm/model'
import {
  type EditorState,
  NodeSelection,
  Plugin,
  type Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

const isCell = (node: Node) => node.type.name === 'noteTableCell' || node.type.name === 'noteTableHeader'
const tableStructure = new Set(['noteTableRow', 'noteTableHead', 'noteTableBody'])

function isAtomSelection(selection: Selection): selection is NodeSelection {
  return selection instanceof NodeSelection && selection.node.isAtom
}

function isCrossBlockSelection(selection: Selection): selection is TextSelection {
  return selection instanceof TextSelection && !selection.$from.sameParent(selection.$to)
}

function touchesBlockAtom($pos: ResolvedPos, direction: 1 | -1): boolean {
  if ($pos.pos !== (direction === 1 ? $pos.end() : $pos.start())) return false
  for (let depth = $pos.depth; depth > 0; depth--) {
    const neighbor =
      direction === 1 ? $pos.doc.resolve($pos.after(depth)).nodeAfter : $pos.doc.resolve($pos.before(depth)).nodeBefore
    if (neighbor) return neighbor.isBlock && neighbor.isAtom
  }
  return false
}

export function deleteSelectionInput(tr: Transaction): boolean {
  if (isAtomSelection(tr.selection)) {
    tr.deleteSelection()
    return true
  }
  if (!isCrossBlockSelection(tr.selection)) return false
  const { from, to, $from, $to } = tr.selection
  const sameCell = findParentNodeClosestToPos($from, isCell)?.pos === findParentNodeClosestToPos($to, isCell)?.pos
  if (sameCell && !touchesBlockAtom($from, 1) && !touchesBlockAtom($to, -1)) {
    // Keep the starting block even when the selection covers its entire text.
    tr.delete(from, to)
  } else {
    const edits: Array<() => void> = []
    tr.doc.nodesBetween(from, to, (node, pos) => {
      const end = pos + node.nodeSize
      if (tableStructure.has(node.type.name)) return
      if (from <= pos && end <= to) {
        if (isCell(node))
          edits.push(() => tr.replaceWith(pos + 1, end - 1, tr.doc.type.schema.nodes.paragraph.create()))
        else edits.push(() => tr.delete(pos, end))
      } else if (node.isTextblock) {
        edits.push(() => tr.delete(Math.max(from, pos + 1), Math.min(to, end - 1)))
      } else return
      return false
    })
    // Later edits leave the positions of earlier fragments and the cursor unchanged.
    for (const edit of edits.reverse()) edit()
  }
  tr.setSelection(TextSelection.create(tr.doc, from))
  return true
}

function prepareSelectionForInput(tr: Transaction): boolean {
  const { selection } = tr
  if (!isAtomSelection(selection)) return deleteSelectionInput(tr)
  const { $to, node } = selection
  if (node.isBlock) {
    const block = defaultBlockAt($to.parent.contentMatchAt($to.index()))?.createAndFill()
    if (!block) return false
    tr.insert($to.pos, block)
  }
  tr.setSelection(TextSelection.create(tr.doc, $to.pos + (node.isBlock ? 1 : 0)))
  return true
}

function typeText(view: EditorView, text: string): boolean {
  const tr = view.state.tr
  if (!prepareSelectionForInput(tr)) return false
  view.dispatch(tr.insertText(text).scrollIntoView())
  return true
}

const pastePreparations = new WeakMap<EditorState, Transaction>()

function preparePasteFor(matches: (selection: Selection) => boolean) {
  return (view: EditorView, _event: ClipboardEvent, slice: Slice) => {
    if (!slice?.size || !matches(view.state.selection)) return false
    const tr = view.state.tr
    if (!prepareSelectionForInput(tr)) return false
    view.dispatch(closeHistory(tr))
    if (tr.docChanged) pastePreparations.set(view.state, tr)
    return false
  }
}

const CrossBlockPaste = Extension.create({
  name: 'crossBlockPaste',
  // Link (1000) needs the original text selection. MermaidBlock (200) and CodeBlock need the replacement caret.
  priority: 500,

  addProseMirrorPlugins() {
    return [new Plugin({ props: { handlePaste: preparePasteFor(isCrossBlockSelection) } })]
  },
})

export const SelectionInput = Extension.create({
  name: 'selectionInput',
  // List shortcuts and Link need the caret after a selected atom.
  priority: 1100,

  addExtensions() {
    return [CrossBlockPaste]
  },

  dispatchTransaction({ transaction, next }) {
    // A paste can land outside the last deletion (e.g. across cells or a divider).
    // Link it to the preparation so history groups even non-adjacent edits.
    const preparation = pastePreparations.get(this.editor.state)
    if (preparation && transaction.getMeta('paste')) transaction.setMeta('appendedTransaction', preparation)
    next(transaction)
  },

  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        props: {
          handleKeyDown(view, event) {
            if (event.isComposing || event.keyCode === 229) return false
            const { selection } = view.state
            // On macOS, Cmd+Arrow stops at the line boundary even beside a block atom.
            if (event.metaKey && !event.shiftKey && !event.altKey && !event.ctrlKey && isMacOS()) {
              const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
              const cursor = selection instanceof TextSelection && selection.$cursor
              if (direction && cursor && touchesBlockAtom(cursor, direction)) return true
            }
            if (!isAtomSelection(selection) && !isCrossBlockSelection(selection)) return false
            if (event.key === 'Backspace' || event.key === 'Delete') {
              const tr = view.state.tr
              deleteSelectionInput(tr)
              view.dispatch(tr.scrollIntoView())
              return true
            }
            if (event.key !== 'Enter' || event.ctrlKey || event.metaKey || event.altKey) return false
            return editor
              .chain()
              .command(({ tr }) => prepareSelectionForInput(tr))
              .command(({ commands }) => {
                if (isAtomSelection(selection) && selection.node.isBlock) return commands.scrollIntoView()
                if (event.shiftKey) return commands.setHardBreak()
                return commands.first([
                  () => commands.splitListItem('listItem'),
                  () => commands.newlineInCode(),
                  () => commands.createParagraphNear(),
                  () => commands.liftEmptyBlock(),
                  () => commands.splitBlock(),
                ])
              })
              .run()
          },
          handleTextInput: (view, _from, _to, text) => typeText(view, text),
          handlePaste: preparePasteFor(isAtomSelection),
          handleDOMEvents: {
            beforeinput(view, event) {
              if (!view.editable || view.composing || event.inputType !== 'insertText' || !event.data) return false
              if (!typeText(view, event.data)) return false
              // WebKit applies native input to the range captured before this event.
              event.preventDefault()
              return true
            },
            compositionstart(view) {
              if (!view.editable) return false
              const tr = view.state.tr
              if (prepareSelectionForInput(tr)) view.dispatch(tr)
              return false
            },
            cut(view, event) {
              const { clipboardData } = event
              if (!view.editable || !clipboardData || !isCrossBlockSelection(view.state.selection)) return false
              const { dom, text } = view.serializeForClipboard(view.state.selection.content())
              event.preventDefault()
              clipboardData.clearData()
              clipboardData.setData('text/html', dom.innerHTML)
              clipboardData.setData('text/plain', text)
              const tr = view.state.tr
              deleteSelectionInput(tr)
              view.dispatch(tr.scrollIntoView().setMeta('uiEvent', 'cut'))
              return true
            },
          },
        },
      }),
    ]
  },
})
