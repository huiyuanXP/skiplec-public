import type { NodeToolContext } from './index.ts'

/** Blocks under repair, held in `tool_context.document`; `edit_block` mutates them in place. */
export interface WorkingDocument {
  blocks: { id: string; text: string }[]
  /** Block ids `edit_block` may replace; the other blocks are read-only context. All blocks when absent. */
  editable?: string[]
}

export function workingDocument(context: NodeToolContext): WorkingDocument {
  const document = context.document as WorkingDocument | undefined
  if (!document || !Array.isArray(document.blocks)) throw new Error('tool_context.document.blocks is required')
  return document
}

export function findBlock(document: WorkingDocument, blockId: string): { id: string; text: string } {
  const block = document.blocks.find((candidate) => candidate.id === blockId)
  if (!block) throw new Error(`Unknown block id: ${blockId}`)
  return block
}
