import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { MineruLayoutBlock } from '../../../services/api/types'
import { createMineruMatcher, findMatchingMineruBlock } from '../../../lib/mineruTextMatcher'
import {
  MINERU_BLOCK_HOVER_CLASS,
  MINERU_BLOCK_SELECTED_CLASS,
  type MineruBlockEventSource,
} from '../../../lib/mineruBlockEvents'

export interface MineruEditorOptions {
  mineruBlocks?: MineruLayoutBlock[]
  onMineruBlockHover?: (blockId: string | null, source: MineruBlockEventSource) => void
  onMineruBlockClick?: (blockId: string, source: MineruBlockEventSource) => void
}
export const mineruEditorKey = new PluginKey<{
  hover: string | null
  selected: string | null
  options: MineruEditorOptions
}>('mineruEditor')

export const MineruBlocks = Extension.create<MineruEditorOptions>({
  name: 'mineruBlocks',
  addOptions: () => ({ mineruBlocks: [] }),
  addProseMirrorPlugins() {
    const options = this.options
    const blockAt = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>('[data-mineru-block-id]') : null
    return [
      new Plugin({
        key: mineruEditorKey,
        state: {
          init: () => ({ hover: null, selected: null, options }),
          apply: (transaction, state) => ({ ...state, ...transaction.getMeta(mineruEditorKey) }),
        },
        props: {
          decorations(state) {
            const active = mineruEditorKey.getState(state)
            const matcher = createMineruMatcher(active?.options.mineruBlocks)
            const decorations: Decoration[] = []
            state.doc.descendants((node, position) => {
              if (!['paragraph', 'heading', 'listItem'].includes(node.type.name)) return
              const block = findMatchingMineruBlock(node.textContent, matcher)
              if (!block) return
              decorations.push(
                Decoration.node(position, position + node.nodeSize, {
                  'data-mineru-block-id': block.id,
                  class: [
                    active?.hover === block.id ? MINERU_BLOCK_HOVER_CLASS : '',
                    active?.selected === block.id ? MINERU_BLOCK_SELECTED_CLASS : '',
                  ]
                    .filter(Boolean)
                    .join(' '),
                }),
              )
            })
            return DecorationSet.create(state.doc, decorations)
          },
          handleDOMEvents: {
            mouseover: (view, event) => {
              const id = blockAt(event.target)?.dataset.mineruBlockId
              if (id) mineruEditorKey.getState(view.state)?.options.onMineruBlockHover?.(id, 'note')
              return false
            },
            mouseout: (view, event) => {
              const block = blockAt(event.target)
              if (block && !(event.relatedTarget instanceof Node && block.contains(event.relatedTarget)))
                mineruEditorKey.getState(view.state)?.options.onMineruBlockHover?.(null, 'note')
              return false
            },
            click: (view, event) => {
              const id = blockAt(event.target)?.dataset.mineruBlockId
              if (id) mineruEditorKey.getState(view.state)?.options.onMineruBlockClick?.(id, 'note')
              return false
            },
          },
        },
      }),
    ]
  },
})
