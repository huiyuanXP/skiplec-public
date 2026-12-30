import { Node } from '@tiptap/core'
import { DOMSerializer } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { contentLanguage } from '@/lib/contentLanguage'
import { setRuntimeLanguage } from '@/lib/interfaceLanguage'

export const CHAT_INSERT_DEFAULT_LABEL = 'From Chat'

/**
 * A collapsible block marking content the user brought into the note from Chat.
 * Stored in markdown as `<details data-chat-insert open><summary>label</summary>` around the
 * inserted blocks, which `marked` and `htmlToMarkdown` both carry unchanged; the `open` state is
 * a node attribute, so collapsing the block is saved with the note.
 */
export const ChatInsert = Node.create({
  name: 'chatInsert',
  group: 'block',
  content: 'block+',
  defining: true,
  isolating: true,

  addAttributes() {
    return {
      label: {
        default: CHAT_INSERT_DEFAULT_LABEL,
        rendered: false,
        parseHTML: (element) => element.querySelector(':scope > summary')?.textContent?.trim() || CHAT_INSERT_DEFAULT_LABEL,
      },
      open: { default: true, rendered: false, parseHTML: (element) => element.hasAttribute('open') },
    }
  },

  parseHTML() {
    return [{ tag: 'details[data-chat-insert] > summary', ignore: true }, { tag: 'details[data-chat-insert]' }]
  },

  renderHTML({ node }) {
    return [
      'details',
      { 'data-chat-insert': '', ...(node.attrs.open ? { open: '' } : {}) },
      ['summary', { contenteditable: 'false' }, node.attrs.label],
      ['div', 0],
    ]
  },

  // The label was written in the interface language of its time, which may differ from the note's. It is
  // tagged on screen only, so the stored note keeps the serialized form of `renderHTML`.
  addNodeView() {
    return ({ node }) => {
      const { dom, contentDOM } = DOMSerializer.renderSpec(document, node.type.spec.toDOM!(node))
      const summary = (dom as HTMLElement).querySelector(':scope > summary')!
      setRuntimeLanguage(summary, contentLanguage(node.attrs.label))
      return { dom: dom as HTMLElement, contentDOM }
    }
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('chatInsertToggle'),
        props: {
          handleDOMEvents: {
            // The node owns its open state, so the browser's own details toggle is replaced by one transaction.
            click: (view, event) => {
              const summary = (event.target as HTMLElement | null)?.closest?.('summary')
              const details = summary?.parentElement
              if (!summary || !details || !view.dom.contains(details)) return false
              let toggled = false
              view.state.doc.descendants((node, pos) => {
                if (toggled || node.type.name !== 'chatInsert') return !toggled
                if (view.nodeDOM(pos) === details) {
                  view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, open: !node.attrs.open }))
                  toggled = true
                }
                return false
              })
              if (toggled) event.preventDefault()
              return toggled
            },
          },
        },
      }),
    ]
  },
})
