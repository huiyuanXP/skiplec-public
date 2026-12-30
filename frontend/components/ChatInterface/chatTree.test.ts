import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../types'
import {
  ROOT_PARENT,
  buildChatTree,
  normalizeChatTree,
  removeSubtree,
  resolveChatPath,
  selectBranch,
  selectBranchPath,
} from './chatTree'

function msg(id: string, parentId?: string | null, role: ChatMessage['role'] = 'user', content = id): ChatMessage {
  return { id, role, content, timestamp: new Date(), parentId }
}

describe('chatTree', () => {
  it('shows the newest sibling by default and switches to the chosen one', () => {
    const messages = normalizeChatTree([
      msg('q1', null),
      msg('a1', 'q1', 'assistant', 'first answer'),
      msg('a2', 'q1', 'assistant', 'second answer'),
      msg('q2', 'a2'),
      msg('a3', 'q2', 'assistant', 'follow-up'),
    ])
    const tree = buildChatTree(messages)

    const latest = resolveChatPath(tree, {})
    expect(latest.map((level) => level.message.id)).toEqual(['q1', 'a2', 'q2', 'a3'])
    expect(latest[1].branch).toMatchObject({ index: 1 })
    expect(latest[1].branch.siblings.map((m) => m.id)).toEqual(['a1', 'a2'])

    let selections = selectBranch({}, 'q1', 'a1')
    selections = selectBranch(selections, 'a1', 'a3')
    const switched = resolveChatPath(tree, selections)
    expect(switched.map((level) => level.message.id)).toEqual(['q1', 'a1'])
    expect(resolveChatPath(tree, selectBranch({}, ROOT_PARENT, 'q1'))[1].message.id).toBe('a2')
  })

  it('turns a conversation stored without parents into a linear chain', () => {
    const incoming = [msg('u1'), msg('a1', undefined, 'assistant'), msg('u2'), msg('a2', undefined, 'assistant')]

    const normalized = normalizeChatTree(incoming)

    expect(normalized.map((message) => [message.id, message.parentId])).toEqual([
      ['u1', null],
      ['a1', 'u1'],
      ['u2', 'a1'],
      ['a2', 'u2'],
    ])
    expect(resolveChatPath(buildChatTree(normalized), {}).map((level) => level.message.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
    ])
  })

  it('keeps explicit sibling roots when a conversation is branched', () => {
    const incoming = [msg('q1', null), msg('a1', 'q1', 'assistant'), msg('q1-edit', null)]

    const normalized = normalizeChatTree(incoming)

    expect(normalized.map((message) => [message.id, message.parentId])).toEqual([
      ['q1', null],
      ['a1', 'q1'],
      ['q1-edit', null],
    ])
    const tree = buildChatTree(normalized)
    expect(resolveChatPath(tree, {}).map((level) => level.message.id)).toEqual(['q1-edit'])
    expect(resolveChatPath(tree, selectBranch({}, ROOT_PARENT, 'q1')).map((level) => level.message.id)).toEqual([
      'q1',
      'a1',
    ])
  })

  it('selects every ancestor branch on the way to a new reply', () => {
    const messages = [
      msg('q1', null),
      msg('a1', 'q1', 'assistant'),
      msg('q1-edit', null),
      msg('a1-edit', 'q1-edit', 'assistant'),
      msg('q2-edit', 'a1-edit'),
      msg('a2-edit', 'q2-edit', 'assistant'),
      msg('a2-sibling', 'q2-edit', 'assistant'),
    ]
    let selections = selectBranch({}, ROOT_PARENT, 'q1')
    selections = selectBranch(selections, 'q1', 'a1')
    selections = selectBranch(selections, 'q2-edit', 'a2-sibling')

    const chosen = selectBranchPath(messages, selections, 'a2-edit')

    expect(chosen[ROOT_PARENT]).toBe('q1-edit')
    expect(chosen['q1-edit']).toBe('a1-edit')
    expect(chosen['a1-edit']).toBe('q2-edit')
    expect(chosen['q2-edit']).toBe('a2-edit')
    expect(resolveChatPath(buildChatTree(messages), chosen).map((level) => level.message.id)).toEqual([
      'q1-edit',
      'a1-edit',
      'q2-edit',
      'a2-edit',
    ])
  })

  it('chains legacy messages without a parent field after the previous message while keeping explicit roots', () => {
    const incoming: ChatMessage[] = [
      msg('q1', null),
      msg('a1', 'q1', 'assistant'),
      { id: 'legacy-q', role: 'user', content: 'legacy', timestamp: new Date() },
      { id: 'legacy-a', role: 'assistant', content: 'legacy answer', timestamp: new Date() },
      msg('q2-edit', null),
    ]

    const normalized = normalizeChatTree(incoming)

    expect(normalized.map((message) => [message.id, message.parentId])).toEqual([
      ['q1', null],
      ['a1', 'q1'],
      ['legacy-q', 'a1'],
      ['legacy-a', 'legacy-q'],
      ['q2-edit', null],
    ])
    const tree = buildChatTree(normalized)
    expect(resolveChatPath(tree, {}).map((level) => level.message.id)).toEqual(['q2-edit'])
    expect(
      resolveChatPath(tree, selectBranch({}, ROOT_PARENT, 'q1')).map((level) => level.message.id),
    ).toEqual(['q1', 'a1', 'legacy-q', 'legacy-a'])
  })

  it('treats a message whose parent is missing as a root instead of dropping it', () => {
    const tree = buildChatTree([
      msg('q1', null),
      msg('a1', 'q1', 'assistant'),
      msg('orphan', 'missing', 'user', 'orphan question'),
    ])

    expect(
      resolveChatPath(tree, selectBranch({}, ROOT_PARENT, 'q1')).map((level) => level.message.id),
    ).toEqual(['q1', 'a1'])
    expect(resolveChatPath(tree, {}).map((level) => level.message.id)).toEqual(['orphan'])
  })

  it('removes a branch together with every descendant and leaves siblings alone', () => {
    const messages = [msg('q1'), msg('a1', 'q1'), msg('a2', 'q1'), msg('q2', 'a2'), msg('a3', 'q2')]

    expect(removeSubtree(messages, 'a2').map((message) => message.id)).toEqual(['q1', 'a1'])
    expect(removeSubtree(messages, 'missing').map((message) => message.id)).toEqual(messages.map((m) => m.id))
  })
})
