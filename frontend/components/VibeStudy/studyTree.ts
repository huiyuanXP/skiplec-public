import type { BranchTurn } from '../../agents/vibeStudy/prompt'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'

/** Server limits (`backend/app/vibe_study/schemas.py`): a branch below this depth cannot be saved. */
export const MAX_TREE_DEPTH = 8
export const MAX_TREE_NODES = 200

/** How much of each earlier answer the next branch sees, so a deep thread stays within the model's window. */
const THREAD_ANSWER_CHARS = 1500

export interface TreeEntry<N extends { id: string; parent_id: string | null }> {
  node: N
  depth: number
}

/** Pre-order walk: a branch right after its parent, siblings in creation order. */
export function walkTree<N extends { id: string; parent_id: string | null }>(nodes: readonly N[]): TreeEntry<N>[] {
  const children = new Map<string | null, N[]>()
  for (const node of nodes) children.set(node.parent_id, [...(children.get(node.parent_id) ?? []), node])
  const entries: TreeEntry<N>[] = []
  const visit = (parentId: string | null, depth: number) => {
    for (const node of children.get(parentId) ?? []) {
      entries.push({ node, depth })
      visit(node.id, depth + 1)
    }
  }
  visit(null, 1)
  return entries
}

/** Only the exchanges leading to the selected answer belong in a new branch. */
function lineage(nodes: readonly VibeBranchNode[], nodeId: string) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const path: VibeBranchNode[] = []
  for (
    let node = byId.get(nodeId);
    node && path.length < MAX_TREE_DEPTH;
    node = node.parent_id ? byId.get(node.parent_id) : undefined
  ) {
    path.unshift(node)
  }
  return path
}

export function threadTo(nodes: readonly VibeBranchNode[], nodeId: string, turnId?: string): BranchTurn[] {
  const path = lineage(nodes, nodeId)
  return path.flatMap((node, index) => {
    const turns: BranchTurn[] = [
      { anchor: node.question ?? node.anchor_text, answer: node.answer.slice(0, THREAD_ANSWER_CHARS) },
    ]
    const stop = index === path.length - 1 ? turnId : (path[index + 1].anchor_turn_id ?? node.id)
    if (stop === node.id) return turns
    for (const turn of node.follow_ups ?? []) {
      turns.push({ anchor: turn.question, answer: turn.answer.slice(0, THREAD_ANSWER_CHARS) })
      if (stop === turn.id) break
    }
    return turns
  })
}

export function depthOf(nodes: readonly VibeBranchNode[], nodeId: string): number {
  return lineage(nodes, nodeId).length
}

/**
 * A point tree has one root: the first card without a parent, and every other root card hangs
 * under it. Returns `nodes` itself when there is nothing to change.
 */
export function withOneRoot(nodes: VibeBranchNode[]): VibeBranchNode[] {
  const root = nodes.find((node) => node.parent_id === null)
  if (!root) return nodes
  let changed = false
  const attached = nodes.map((node) => {
    if (node === root || node.parent_id !== null) return node
    changed = true
    return { ...node, parent_id: root.id }
  })
  return changed ? attached : nodes
}

/**
 * The newest tree with what was added here since `stored`: new cards at the end, new follow-ups on
 * their card. Null when the card an addition belongs to is gone.
 */
export function mergeReplies(
  stored: readonly VibeBranchNode[],
  local: readonly VibeBranchNode[],
  latest: readonly VibeBranchNode[],
): VibeBranchNode[] | null {
  const known = new Map(stored.map((node) => [node.id, node]))
  const merged = new Map(latest.map((node) => [node.id, node]))
  for (const node of local) {
    const before = known.get(node.id)
    const target = merged.get(node.id)
    if (!before && !target) {
      if (node.parent_id !== null && !merged.has(node.parent_id)) return null
      merged.set(node.id, node)
      continue
    }
    const held = new Set([...(before?.follow_ups ?? []), ...(target?.follow_ups ?? [])].map((turn) => turn.id))
    const added = (node.follow_ups ?? []).filter((turn) => !held.has(turn.id))
    if (added.length === 0) continue
    if (!target) return null
    merged.set(node.id, { ...target, follow_ups: [...(target.follow_ups ?? []), ...added] })
  }
  return [...merged.values()]
}
