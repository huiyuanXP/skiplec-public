import type { VibeBranchNode } from '../../services/api/vibeStudyApi'

/** Server limits (`backend/app/vibe_study/schemas.py`): a branch below this depth cannot be saved. */
export const MAX_TREE_DEPTH = 8
export const MAX_TREE_NODES = 200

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

export function depthOf(nodes: readonly VibeBranchNode[], nodeId: string): number {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  let depth = 0
  let node = byId.get(nodeId)
  while (node && depth < MAX_TREE_DEPTH) {
    depth += 1
    node = node.parent_id ? byId.get(node.parent_id) : undefined
  }
  return depth
}
