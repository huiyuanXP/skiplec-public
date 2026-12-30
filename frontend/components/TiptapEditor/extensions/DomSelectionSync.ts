import { Extension } from '@tiptap/core'
import { Plugin, Selection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

function syncSelection(view: EditorView, event: KeyboardEvent) {
  if (event.isComposing || view.composing || event.keyCode === 229) return false

  // Use the same internal flush as selectionchange so ProseMirror handles node selections,
  // read-only node views and pending DOM mutations together. The public API would require
  // duplicating that logic.
  const { domObserver } = view as EditorView & { domObserver: { flush(): void } }
  domObserver.flush()
  return false
}

function restoreCaret(view: EditorView) {
  // A press focuses the editor before the browser puts the caret where it landed.
  const { input } = view as EditorView & { input: { mouseDown: unknown } }
  const selection = view.dom.ownerDocument.getSelection()
  if (input.mouseDown || !selection?.isCollapsed || !selection.anchorNode) return false
  if (!view.dom.contains(selection.anchorNode)) return false
  const caret = view.posAtDOM(selection.anchorNode, selection.anchorOffset)
  if (caret <= Selection.atStart(view.state.doc).from) view.focus()
  return false
}

export const DomSelectionSync = Extension.create({
  name: 'domSelectionSync',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            // The browser moves the caret to the start of the note when a closing dialog or toolbar
            // hands focus back. ProseMirror restores its own caret only when the last click is over
            // 300ms old, so after a quick close the reader would type at the top of the note.
            focus: restoreCaret,
            // A key can arrive before selectionchange after a click. Commands need the new
            // caret immediately. prosemirror-view 1.43.0+ does this on keydown itself.
            keydown: syncSelection,
            // The 20ms focus timer can shrink a keyboard selection before selectionchange.
            // Capture each extension of the range before focus restoration or toolbar actions.
            keyup: syncSelection,
          },
        },
      }),
    ]
  },
})
