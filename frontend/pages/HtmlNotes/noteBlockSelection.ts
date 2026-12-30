import { isInNoteOverlay } from '../../lib/noteOverlay'

/** Viewport rectangle of a boxed gesture; a tap is a box of zero size. */
export interface SelectionBox {
  left: number
  top: number
  right: number
  bottom: number
}

export function boxBetween(from: { x: number; y: number }, to: { x: number; y: number }): SelectionBox {
  return {
    left: Math.min(from.x, to.x),
    top: Math.min(from.y, to.y),
    right: Math.max(from.x, to.x),
    bottom: Math.max(from.y, to.y),
  }
}

/** The blocks a reader can box: the body's direct children, with lists opened into their top-level items. */
export function noteBlocks(body: Element): HTMLElement[] {
  return Array.from(body.children as HTMLCollectionOf<HTMLElement>)
    .filter((child) => !isInNoteOverlay(child))
    .flatMap((child) =>
      child.matches('ul, ol')
        ? Array.from(child.children as HTMLCollectionOf<HTMLElement>).filter((item) => item.matches('li'))
        : [child],
    )
}

export function blocksInBox(body: Element, box: SelectionBox): HTMLElement[] {
  return noteBlocks(body).filter((block) => {
    const rect = block.getBoundingClientRect()
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.left <= box.right &&
      rect.right >= box.left &&
      rect.top <= box.bottom &&
      rect.bottom >= box.top
    )
  })
}

/** One contiguous range from the first boxed block to the last, so the quote stays locatable. */
export function rangeForBlocks(blocks: HTMLElement[]): Range | null {
  const first = blocks[0]
  const last = blocks[blocks.length - 1]
  if (!first || !last) return null
  const range = first.ownerDocument.createRange()
  range.setStartBefore(first)
  range.setEndAfter(last)
  return range
}
