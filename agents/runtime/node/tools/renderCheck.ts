import type { AgentTool } from '@mariozechner/pi-agent-core'
import { Type } from 'typebox'
import { checkBlocks, type BlockIssue } from '../markdownRender.ts'
import type { NodeToolContext } from './index.ts'
import { findBlock, workingDocument } from './workingDocument.ts'

const renderCheckParameters = Type.Object({
  block_id: Type.Optional(Type.String({ description: 'Check only this block; omit to check every block.' })),
})

export const formatIssues = (issues: BlockIssue[]) =>
  issues.length ? JSON.stringify(issues, null, 1) : 'No render issues.'

/** Check the working document (or one block) with KaTeX and the markdown rules. */
export function createRenderCheckTool(
  context: NodeToolContext,
): AgentTool<typeof renderCheckParameters, { issues: BlockIssue[] }> {
  const document = workingDocument(context)
  return {
    name: 'render_check',
    label: 'Render check',
    description:
      'Check markdown blocks for KaTeX errors, unmatched $ or $$, multi-line $$, \\( \\[ delimiters, unclosed code fences and table column mismatches. Returns issues with block ids.',
    parameters: renderCheckParameters,
    execute: async (_toolCallId, params) => {
      const blocks = params.block_id ? [findBlock(document, params.block_id)] : document.blocks
      const issues = checkBlocks(blocks)
      return { content: [{ type: 'text', text: formatIssues(issues) }], details: { issues } }
    },
  }
}
