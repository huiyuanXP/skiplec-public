import type { ContextualTarget } from '../../lib/actions/types'
import { isPaperReaderFigureBlock } from '../../lib/paperReaderLensWorkspace'
import { mineruBlockSelector } from '../../lib/mineruBlockEvents'
import type { MineruLayoutBlock } from '../../services/api/types'

export type PaperBlockTargetKind = 'block' | 'figure' | 'table'

export interface PaperBlockTarget {
  block: MineruLayoutBlock
  blockId: string
  bbox: [number, number, number, number]
  kind: PaperBlockTargetKind
  contextualKind: ContextualTarget | null
}

export function paperBlockTargetKind(block: MineruLayoutBlock): PaperBlockTargetKind {
  if (block.type.toLowerCase() === 'table') return 'table'
  if (isPaperReaderFigureBlock(block)) return 'figure'
  return 'block'
}

export function resolvePaperBlockTarget(
  blockId: string | null | undefined,
  blocksById: ReadonlyMap<string, MineruLayoutBlock>,
): PaperBlockTarget | null {
  if (!blockId) return null
  const block = blocksById.get(blockId)
  if (!block) return null
  const kind = paperBlockTargetKind(block)
  return {
    block,
    blockId: block.id,
    bbox: block.bbox,
    kind,
    contextualKind: kind === 'block' ? null : kind,
  }
}

/** Resolves a pointer target to a MinerU model block through its rendered block marker. */
export function resolvePaperTargetFromEvent(
  target: EventTarget | null,
  root: HTMLElement | null,
  blocksById: ReadonlyMap<string, MineruLayoutBlock>,
): PaperBlockTarget | null {
  if (!(target instanceof Element)) return null
  if (
    target.closest(
      'button, a, input, textarea, select, [contenteditable="true"], [role="button"]:not(img), [role="dialog"]',
    )
  ) {
    return null
  }
  const renderedBlock = target.closest<HTMLElement>('[data-mineru-block-id]')
  if (!renderedBlock || (root && !root.contains(renderedBlock))) return null
  return resolvePaperBlockTarget(renderedBlock.dataset.mineruBlockId ?? null, blocksById)
}

/** Ids of the blocks rendered around `node`, itself included, outermost first. */
export function enclosingPaperBlockIds(root: HTMLElement, node: Node): string[] {
  const ids: string[] = []
  let element = node instanceof Element ? node : node.parentElement
  for (; element && element !== root; element = element.parentElement) {
    const blockId = element.getAttribute('data-mineru-block-id')
    if (blockId) ids.unshift(blockId)
  }
  return ids
}

/** Model block ids intersecting a rendered selection range inside `root`, in document order. */
export function selectedPaperBlockIds(
  root: HTMLElement,
  range: Range,
  blocksById: ReadonlyMap<string, MineruLayoutBlock>,
): string[] {
  const container = range.commonAncestorContainer
  const ids = new Set(enclosingPaperBlockIds(root, container))
  // A range reaches nothing outside its common ancestor, so a selection within one block reads that block alone.
  const scope = container instanceof Element ? container : container.parentElement
  for (const element of scope?.querySelectorAll<HTMLElement>('[data-mineru-block-id]') ?? []) {
    const blockId = element.dataset.mineruBlockId
    if (blockId && range.intersectsNode(element)) ids.add(blockId)
  }
  return [...ids].filter((blockId) => blocksById.has(blockId))
}

/** Rendered DOM element carrying the selection outline for a MinerU block. */
export function paperBlockElements(root: ParentNode, blockId: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(mineruBlockSelector(blockId)))
}

/** Resolved views of a MinerU block's rendered text when creating selection annotations. */
export function renderedBlockRange(root: HTMLElement, blockId: string): Range | null {
  const first = paperBlockElements(root, blockId)[0]
  if (!first) return null
  const range = document.createRange()
  range.setStart(first, 0)
  range.setEnd(first, first.childNodes.length)
  return range
}
