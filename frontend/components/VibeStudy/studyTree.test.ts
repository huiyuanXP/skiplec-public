import { describe, expect, it } from 'vitest'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import { depthOf, walkTree } from './studyTree'

const node = (id: string, parent: string | null, anchor: string, answer = `About ${anchor}`): VibeBranchNode => ({
  id,
  parent_id: parent,
  anchor_text: anchor,
  answer,
  diagram: null,
  model: 'm',
  created_at: '2026-12-10T00:00:00Z',
})

const nodes = [
  node('root00', null, 'TLB'),
  node('a00000', 'root00', 'translation'),
  node('b00000', 'root00', 'miss'),
  node('a10000', 'a00000', 'virtual page'),
]

describe('walkTree', () => {
  it('lists a branch right after its parent with its depth', () => {
    expect(walkTree(nodes).map((entry) => [entry.node.id, entry.depth])).toEqual([
      ['root00', 1],
      ['a00000', 2],
      ['a10000', 3],
      ['b00000', 2],
    ])
  })

  it('is empty for an empty tree', () => {
    expect(walkTree([])).toEqual([])
  })
})

describe('depthOf', () => {
  it('counts the levels down to the node and stops at the depth limit', () => {
    expect(depthOf(nodes, 'root00')).toBe(1)
    expect(depthOf(nodes, 'a10000')).toBe(3)
    expect(depthOf(nodes, 'missing')).toBe(0)
  })
})
