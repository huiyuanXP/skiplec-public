export const MINERU_BLOCK_HOVER_EVENT = 'mineru-block-hover'
export const MINERU_BLOCK_SELECT_EVENT = 'mineru-block-select'

export const MINERU_BLOCK_HOVER_CLASS = 'mineru-block-hover'
export const MINERU_BLOCK_SELECTED_CLASS = 'mineru-block-selected'
export const MINERU_BLOCK_CLICKED_CLASS = 'mineru-block-clicked'

export type MineruBlockEventSource = 'note' | 'pdf'

export interface MineruBlockEventDetail {
  blockId: string | null
  source?: MineruBlockEventSource
}

let currentSelectedBlockId: string | null = null

function escapeAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function mineruBlockSelector(blockId: string): string {
  return `[data-mineru-block-id="${escapeAttributeValue(blockId)}"]`
}

export function getCurrentMineruBlockSelection(): string | null {
  return currentSelectedBlockId
}

export function emitMineruBlockHover(blockId: string | null, source?: MineruBlockEventSource): void {
  window.dispatchEvent(
    new CustomEvent<MineruBlockEventDetail>(MINERU_BLOCK_HOVER_EVENT, {
      detail: { blockId, source },
    }),
  )
}

export function emitMineruBlockSelect(blockId: string | null, source?: MineruBlockEventSource): void {
  currentSelectedBlockId = blockId
  window.dispatchEvent(
    new CustomEvent<MineruBlockEventDetail>(MINERU_BLOCK_SELECT_EVENT, {
      detail: { blockId, source },
    }),
  )
}

export function syncMineruBlockClass(root: ParentNode, className: string, blockId: string | null): void {
  root.querySelectorAll(`.${className}`).forEach((element) => element.classList.remove(className))
  if (!blockId) return
  root.querySelectorAll(mineruBlockSelector(blockId)).forEach((element) => element.classList.add(className))
}

export function flashMineruBlockClick(root: ParentNode, blockId: string | null): void {
  if (!blockId) return
  root.querySelectorAll(mineruBlockSelector(blockId)).forEach((element) => {
    element.classList.remove(MINERU_BLOCK_CLICKED_CLASS)
    // Force animation restart when clicking the same block repeatedly.
    void (element as HTMLElement).offsetWidth
    element.classList.add(MINERU_BLOCK_CLICKED_CLASS)
    window.setTimeout(() => element.classList.remove(MINERU_BLOCK_CLICKED_CLASS), 700)
  })
}
