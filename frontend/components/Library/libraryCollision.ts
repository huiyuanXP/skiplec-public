import { pointerWithin, type CollisionDetection } from '@dnd-kit/core'

export const ROW_DROP_PREFIX = 'row:'
export const FOLDER_DROP_PREFIX = 'folder:'
export const ITEM_DRAG_PREFIX = 'drag-item:'
export const FOLDER_DRAG_PREFIX = 'drag-folder:'

function rank(id: string | number): number {
  return String(id).startsWith(ROW_DROP_PREFIX) ? 0 : 1
}

/** Rows win over their enclosing folder; a folder drag only lands on folder targets. */
export const libraryCollision: CollisionDetection = (args) => {
  const activeKind = args.active?.data.current?.kind
  const hits = pointerWithin(args).filter((hit) => {
    const id = String(hit.id)
    if (activeKind === 'folder') return id.startsWith(FOLDER_DROP_PREFIX)
    return id.startsWith(ROW_DROP_PREFIX) || id.startsWith(FOLDER_DROP_PREFIX)
  })
  return [...hits].sort((a, b) => rank(a.id) - rank(b.id))
}
