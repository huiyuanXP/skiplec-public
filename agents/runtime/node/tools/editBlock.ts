import type { AgentTool } from '@mariozechner/pi-agent-core'
import { Type } from 'typebox'
import { checkBlocks, type BlockIssue } from '../markdownRender.ts'
import type { NodeToolContext } from './index.ts'
import { formatIssues } from './renderCheck.ts'
import { findBlock, workingDocument } from './workingDocument.ts'

const editBlockParameters = Type.Object({
  block_id: Type.String({ description: 'Id of the block to replace, e.g. "b3".' }),
  text: Type.String({ description: 'Full replacement markdown for the block.', maxLength: 20000 }),
})

const BLOCK_TAG = /<\/?block\b/

/** Replace one editable block of the working document and re-check it. */
export function createEditBlockTool(
  context: NodeToolContext,
): AgentTool<typeof editBlockParameters, { issues: BlockIssue[] }> {
  const document = workingDocument(context)
  return {
    name: 'edit_block',
    label: 'Edit block',
    description:
      'Replace the whole text of one block by id, then re-check that block. Returns the remaining issues of the block.',
    parameters: editBlockParameters,
    execute: async (_toolCallId, params) => {
      const block = findBlock(document, params.block_id)
      if (document.editable && !document.editable.includes(block.id))
        throw new Error(`Block ${block.id} is read-only context; edit only ${document.editable.join(', ')}`)
      if (BLOCK_TAG.test(params.text)) throw new Error('Send the block markdown only, without the <block> wrapper tags')
      block.text = params.text
      const issues = checkBlocks([block])
      return { content: [{ type: 'text', text: formatIssues(issues) }], details: { issues } }
    },
  }
}
