import type { ChatMessage } from '../../types'

/** The parent key shared by the first messages of a conversation. */
export const ROOT_PARENT = '__root__'

/** The branch chosen under each parent: parent key -> child message id. */
export type BranchSelections = Readonly<Record<string, string>>

export interface BranchInfo {
  /** The sibling messages sharing this message's parent, oldest first. */
  siblings: ReadonlyArray<ChatMessage>
  /** Zero-based position of this message among its siblings. */
  index: number
  /** The key the siblings are grouped under (a parent id, or ROOT_PARENT for roots). */
  parentKey: string
}

export interface ChatTree {
  children: ReadonlyMap<string, ReadonlyArray<ChatMessage>>
  branch: ReadonlyMap<string, BranchInfo>
}

export interface ChatPathLevel {
  message: ChatMessage
  branch: BranchInfo
}

/** The key a message's children are grouped under. */
export function parentKey(parentId: string | null | undefined): string {
  return parentId ?? ROOT_PARENT
}

/** Groups messages under their parent, treating a missing or self parent as a root. */
export function buildChatTree(messages: ReadonlyArray<ChatMessage>): ChatTree {
  const ids = new Set(messages.map((message) => message.id))
  const children = new Map<string, ChatMessage[]>()
  for (const message of messages) {
    const hasParent = Boolean(message.parentId && message.parentId !== message.id && ids.has(message.parentId))
    const key = hasParent ? parentKey(message.parentId) : ROOT_PARENT
    const siblings = children.get(key)
    if (siblings) siblings.push(message)
    else children.set(key, [message])
  }
  const branch = new Map<string, BranchInfo>()
  for (const [key, siblings] of children.entries()) {
    siblings.forEach((message, index) => branch.set(message.id, { siblings, index, parentKey: key }))
  }
  return { children, branch }
}

/**
 * Gives messages that predate the parent field a linear chain, so conversations from earlier versions
 * keep their order. An explicit null parent is a root branch and stays a root.
 */
export function normalizeChatTree(messages: ReadonlyArray<ChatMessage>): ChatMessage[] {
  return messages.map((message, index) => {
    if (message.parentId !== undefined) return message
    const parentId = index === 0 ? null : messages[index - 1].id
    return { ...message, parentId }
  })
}

/**
 * The messages shown for the current branch choices. A parent with no stored choice shows its
 * newest child, so a fresh regenerate or edit opens on the new branch.
 */
export function resolveChatPath(tree: ChatTree, selections: BranchSelections): ChatPathLevel[] {
  const path: ChatPathLevel[] = []
  const seen = new Set<string>()
  let key = ROOT_PARENT
  let siblings = tree.children.get(key) ?? []
  while (siblings.length > 0) {
    const selectedId = selections[key]
    const message = siblings.find((candidate) => candidate.id === selectedId) ?? siblings[siblings.length - 1]
    if (seen.has(message.id)) break
    seen.add(message.id)
    path.push({
      message,
      branch: tree.branch.get(message.id) ?? { siblings, index: siblings.length - 1, parentKey: key },
    })
    key = message.id
    siblings = tree.children.get(key) ?? []
  }
  return path
}

/** Chooses `messageId` among the children of `parentId`. */
export function selectBranch(
  selections: BranchSelections,
  parentId: string | null | undefined,
  messageId: string,
): BranchSelections {
  return { ...selections, [parentKey(parentId)]: messageId }
}

/** Selects `messageId` and every ancestor on its stored parent chain, so the path ends at that message. */
export function selectBranchPath(
  messages: ReadonlyArray<ChatMessage>,
  selections: BranchSelections,
  messageId: string,
): BranchSelections {
  const byId = new Map(messages.map((message) => [message.id, message]))
  const seen = new Set<string>()
  let next = selections
  let current = byId.get(messageId)
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    const hasParent = Boolean(current.parentId && current.parentId !== current.id && byId.has(current.parentId))
    next = selectBranch(next, hasParent ? current.parentId : null, current.id)
    if (!hasParent) break
    current = byId.get(current.parentId as string)
  }
  return next
}

/** Removes a message and every descendant of it from the stored tree. */
export function removeSubtree(messages: ReadonlyArray<ChatMessage>, rootId: string): ChatMessage[] {
  const removed = new Set<string>([rootId])
  let changed = true
  while (changed) {
    changed = false
    for (const message of messages) {
      if (message.parentId && removed.has(message.parentId) && !removed.has(message.id)) {
        removed.add(message.id)
        changed = true
      }
    }
  }
  return messages.filter((message) => !removed.has(message.id))
}
