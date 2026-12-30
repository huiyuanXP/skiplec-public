import { describe, expect, it } from 'vitest'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import { depthOf, mergeReplies, threadTo, walkTree, withOneRoot } from './studyTree'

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

describe('threadTo', () => {
  it('returns the path from the root with each answer', () => {
    expect(threadTo(nodes, 'a10000')).toEqual([
      { anchor: 'TLB', answer: 'About TLB' },
      { anchor: 'translation', answer: 'About translation' },
      { anchor: 'virtual page', answer: 'About virtual page' },
    ])
  })

  it('carries in-card turns on the path up to the answer the reader selected, without adding levels', () => {
    const root = {
      ...nodes[0],
      follow_ups: [
        { ...nodes[1], question: 'Does it expire?', answer: 'It can be evicted.' },
        { ...nodes[2], question: 'An unrelated later turn', answer: 'Later' },
      ],
    }
    const child = { ...nodes[3], parent_id: root.id, anchor_turn_id: nodes[1].id }
    expect(threadTo([root, child], child.id).map((turn) => turn.anchor)).toEqual([
      'TLB',
      'Does it expire?',
      'virtual page',
    ])
    expect(depthOf([root, child], child.id)).toBe(2)
    const direct = { ...child, anchor_turn_id: null }
    expect(threadTo([root, direct], direct.id).map((turn) => turn.anchor)).toEqual(['TLB', 'virtual page'])
  })

  it('clips long answers', () => {
    const long = [node('root00', null, 'TLB', 'x'.repeat(5000))]

    expect(threadTo(long, 'root00')[0].answer).toHaveLength(1500)
  })

  it('is empty for an unknown node', () => {
    expect(threadTo(nodes, 'missing')).toEqual([])
  })
})

describe('depthOf', () => {
  it('counts the levels down to the node', () => {
    expect(depthOf(nodes, 'root00')).toBe(1)
    expect(depthOf(nodes, 'a10000')).toBe(3)
  })
})

describe('mergeReplies', () => {
  const [root, a, b, a1] = nodes
  const asked = (card: VibeBranchNode, ...ids: string[]): VibeBranchNode => ({
    ...card,
    follow_ups: ids.map((id) => ({ ...node(id, null, id), question: id })),
  })
  const shape = (merged: VibeBranchNode[] | null) =>
    merged?.map((card) => [card.id, (card.follow_ups ?? []).map((turn) => turn.id)])

  it('adds new cards after the newest tree, parents first', () => {
    expect(shape(mergeReplies([root], [root, a, a1], [root, b]))).toEqual([
      ['root00', []],
      ['b00000', []],
      ['a00000', []],
      ['a10000', []],
    ])
  })

  it('adds new follow-ups to the newest copy of their card', () => {
    const merged = mergeReplies([asked(root, 't1')], [asked(root, 't1', 'mine')], [asked(root, 't1', 'theirs'), a])
    expect(shape(merged)).toEqual([
      ['root00', ['t1', 'theirs', 'mine']],
      ['a00000', []],
    ])
  })

  it('keeps one copy of what the newest tree already has', () => {
    const local = [asked(root, 't1'), asked(a, 't2', 't3')]
    expect(shape(mergeReplies([root], local, [asked(root, 't1'), asked(a, 't2')]))).toEqual([
      ['root00', ['t1']],
      ['a00000', ['t2', 't3']],
    ])
  })

  it('leaves out cards deleted elsewhere that gained nothing here', () => {
    expect(shape(mergeReplies([root, a, b], [root, a, b, a1], [root, a]))).toEqual([
      ['root00', []],
      ['a00000', []],
      ['a10000', []],
    ])
  })

  it('is null when the card a new reply belongs to is gone', () => {
    expect(mergeReplies([root, a], [root, a, a1], [root])).toBeNull()
    expect(mergeReplies([root, a], [root, asked(a, 't1')], [root])).toBeNull()
  })

  it('keeps both roots in a note tree', () => {
    const theirs = node('theirs', null, 'Their question')
    const mine = asked(node('mine00', null, 'My question'), 'my-turn')
    const child = node('child0', 'mine00', 'Follow-up card')

    expect(mergeReplies([], [mine, child], [theirs])).toEqual([theirs, mine, child])
    expect(
      mergeReplies([], [mine, child], [theirs])
        ?.filter((card) => card.parent_id === null)
        .map((card) => card.id),
    ).toEqual(['theirs', 'mine00'])
  })
})

describe('withOneRoot', () => {
  const theirs = node('theirs', null, 'Their question')
  const mine = {
    ...node('mine00', null, 'My question'),
    follow_ups: [{ ...node('my-turn', null, 'my-turn'), question: 'my-turn' }],
  }
  const child = node('child0', 'mine00', 'Follow-up card')

  it('hangs extra root cards under the first root, keeping their children and follow-ups', () => {
    const rooted = withOneRoot([theirs, mine, child])

    expect(rooted).toEqual([theirs, { ...mine, parent_id: 'theirs' }, child])
    expect(rooted[1].follow_ups).toEqual(mine.follow_ups)
  })

  it('returns the same array for a tree with one root or no cards', () => {
    const single = [theirs, child]
    const empty: VibeBranchNode[] = []

    expect(withOneRoot(single)).toBe(single)
    expect(withOneRoot(empty)).toBe(empty)
  })
})
