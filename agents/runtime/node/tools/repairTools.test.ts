import { describe, expect, it } from 'vitest'
import { nodeTools } from './index.ts'

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? '').join('')

describe('render_check and edit_block', () => {
  const makeContext = () => ({
    document: {
      blocks: [
        { id: 'b1', text: 'Context $x$' },
        { id: 'b2', text: 'Broken $\\frac{a}{$' },
      ],
      editable: ['b2'],
    },
  })

  it('reports issues with block ids and fixes a block in the shared document', async () => {
    const context = makeContext()
    const [renderCheck, editBlock] = nodeTools.resolve(['render_check', 'edit_block'], context)

    const before = await renderCheck.execute('c1', {})
    expect(before.details.issues).toEqual([expect.objectContaining({ block_id: 'b2', kind: 'katex' })])

    const still = await editBlock.execute('c2', { block_id: 'b2', text: 'Broken $\\frac{a}{b$' })
    expect(still.details.issues).toHaveLength(1)

    const fixed = await editBlock.execute('c3', { block_id: 'b2', text: 'Fixed $\\frac{a}{b}$' })
    expect(textOf(fixed)).toBe('No render issues.')
    expect(context.document.blocks[1].text).toBe('Fixed $\\frac{a}{b}$')
    expect(textOf(await renderCheck.execute('c4', { block_id: 'b2' }))).toBe('No render issues.')
  })

  it('keeps neighbour blocks read-only and rejects unknown ids', async () => {
    const context = makeContext()
    const [editBlock] = nodeTools.resolve(['edit_block'], context)
    await expect(editBlock.execute('c1', { block_id: 'b1', text: 'x' })).rejects.toThrow(/read-only/)
    await expect(editBlock.execute('c2', { block_id: 'b9', text: 'x' })).rejects.toThrow(/Unknown block id/)
    await expect(
      editBlock.execute('c3', { block_id: 'b2', text: '<block id="b2" role="fix">\nFixed $x$\n</block>' }),
    ).rejects.toThrow(/without the <block> wrapper/)
    expect(context.document.blocks[0].text).toBe('Context $x$')
  })
})
