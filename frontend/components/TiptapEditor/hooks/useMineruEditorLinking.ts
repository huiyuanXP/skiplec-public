import { useEffect } from 'react'
import type { Editor } from '@tiptap/react'
import { mineruEditorKey, type MineruEditorOptions } from '../extensions/MineruBlocks'
import {
  getCurrentMineruBlockSelection,
  MINERU_BLOCK_HOVER_EVENT,
  MINERU_BLOCK_SELECT_EVENT,
  type MineruBlockEventDetail,
} from '../../../lib/mineruBlockEvents'

export function useMineruEditorLinking(editor: Editor | null, options: MineruEditorOptions) {
  const { mineruBlocks, onMineruBlockHover, onMineruBlockClick } = options
  useEffect(() => {
    const extension = editor?.extensionManager?.extensions.find((item) => item.name === 'mineruBlocks')
    if (!editor || !extension) return
    const update = (value: { hover?: string | null; selected?: string | null; options?: MineruEditorOptions }) => {
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(mineruEditorKey, value))
    }
    update({
      selected: getCurrentMineruBlockSelection(),
      options: { mineruBlocks, onMineruBlockHover, onMineruBlockClick },
    })
    const hover = (event: Event) =>
      update({ hover: (event as CustomEvent<MineruBlockEventDetail>).detail?.blockId ?? null })
    const select = (event: Event) =>
      update({ selected: (event as CustomEvent<MineruBlockEventDetail>).detail?.blockId ?? null })
    window.addEventListener(MINERU_BLOCK_HOVER_EVENT, hover)
    window.addEventListener(MINERU_BLOCK_SELECT_EVENT, select)
    return () => {
      window.removeEventListener(MINERU_BLOCK_HOVER_EVENT, hover)
      window.removeEventListener(MINERU_BLOCK_SELECT_EVENT, select)
    }
  }, [editor, mineruBlocks, onMineruBlockHover, onMineruBlockClick])
}
