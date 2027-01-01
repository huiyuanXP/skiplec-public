import type { MapEdge, MapOccurrence, NoteMap } from '../../services/api/knowledgeMapApi'
import {
  BULGE,
  COL_GAP,
  countBadge,
  isWide,
  LANE,
  type LayoutEdge,
  noteNodeId,
  PAD,
  PREREQUISITES_GROUP_ID,
  relationEdge,
  sectionNodeId,
} from './mapLayout'

export const FONT_SIZE = 13
export const LINE_HEIGHT = 18
export const NODE_PAD_X = 12
export const NODE_PAD_Y = 6
export const FOLD_SPACE = 20
/** Labels stay at least 11 px tall, so a map opens legible even when it is larger than its panel. */
export const READABLE_SCALE = 0.85
const ROW_GAP = 8
const INDENT = 16
const MIN_LABEL_WIDTH = 120
const CLOSING_PUNCTUATION = /[，。、；：！？）》」』”]/

export type MindMapTone = 'root' | 'section' | 'group' | 'new' | 'reviewed' | 'unmet' | 'suggested'

export interface MindMapItem {
  id: string
  label: string
  tone: MindMapTone
  depth: number
  parentId: string | null
  children: MindMapItem[]
  /** Points and pending suggestions in this subtree, including folded descendants. */
  pointCount: number
  mastery?: number
  needsAttention?: boolean
  badge?: string
}

export interface MindMapTree {
  root: MindMapItem
  byId: ReadonlyMap<string, MindMapItem>
  relations: MapEdge[]
}

export type MeasureText = (text: string) => number

export interface MindMapNode {
  item: MindMapItem
  lines: string[]
  x: number
  y: number
  width: number
  height: number
  folded: boolean
}

export interface MindMapLayout {
  width: number
  height: number
  nodes: MindMapNode[]
  edges: LayoutEdge[]
}

export function homeSection(occurrences: readonly MapOccurrence[]): string | null {
  return occurrences.find((occurrence) => occurrence.section_id !== null)?.section_id ?? null
}

/** Drops the delimiters of inline math, so a `$O(1)$` in a heading reads as O(1). */
function plainTitle(title: string) {
  return title.replace(/\$(?!\s)([^$]+?)(?<!\s)\$/g, '$1')
}

export function buildMindMap(map: NoteMap, labels: { prerequisites: string }): MindMapTree {
  function item(id: string, label: string, tone: MindMapTone, parent: MindMapItem | null): MindMapItem {
    return {
      id,
      label,
      tone,
      depth: parent ? parent.depth + 1 : 0,
      parentId: parent?.id ?? null,
      children: [],
      pointCount: 0,
    }
  }

  const root = item(noteNodeId(map.task_id), plainTitle(map.title), 'root', null)
  // Heading parents use the closest preceding match. Links to a slug target its first heading.
  const first = new Map<string | null, MindMapItem>()
  const latest = new Map<string | null, MindMapItem>()
  const sections: { parent: MindMapItem; branch: MindMapItem }[] = []
  for (const [index, section] of map.sections.entries()) {
    const parent = latest.get(section.parent_id) ?? root
    const repeated = first.has(section.id)
    const id = repeated ? `sec@${index}:${section.id}` : sectionNodeId(section.id)
    const branch = item(id, plainTitle(section.title), 'section', parent)
    sections.push({ parent, branch })
    if (!repeated) first.set(section.id, branch)
    latest.set(section.id, branch)
  }

  const home = (occurrences: MapOccurrence[]) => first.get(homeSection(occurrences)) ?? root
  const group = item(PREREQUISITES_GROUP_ID, labels.prerequisites, 'group', root)
  for (const point of map.points) {
    const parent = point.in_note ? home(point.occurrences) : group
    const node = item(point.id, point.term, point.status, parent)
    node.mastery = point.mastery
    node.needsAttention = point.needs_attention
    node.badge = countBadge(point)
    node.pointCount = 1
    parent.children.push(node)
  }
  for (const suggestion of map.suggestions) {
    const parent = home(suggestion.occurrences)
    const node = item(suggestion.id, suggestion.term, 'suggested', parent)
    node.pointCount = 1
    parent.children.push(node)
  }

  // Each heading's own points precede its subsections, including at the note root.
  for (const { parent, branch } of sections) parent.children.push(branch)
  if (group.children.length) root.children.push(group)

  const byId = new Map<string, MindMapItem>()
  function index(node: MindMapItem) {
    byId.set(node.id, node)
    for (const child of node.children) {
      index(child)
      node.pointCount += child.pointCount
    }
  }
  index(root)
  return { root, byId, relations: map.edges }
}

function canFold(item: MindMapItem): boolean {
  return item.parentId !== null && item.children.length > 0
}

export function foldableIds(tree: MindMapTree): string[] {
  return [...tree.byId.values()].filter(canFold).map((item) => item.id)
}

export function ancestorIds(tree: MindMapTree, id: string): string[] {
  const ids: string[] = []
  let parent = tree.byId.get(id)?.parentId
  while (parent != null) {
    ids.push(parent)
    parent = tree.byId.get(parent)?.parentId
  }
  return ids
}

function splitLabel(chars: string[], maxWidth: number, measure: MeasureText): string[] {
  const lines: string[] = []
  let start = 0
  while (start < chars.length) {
    let end = start + 1
    let line = chars[start]
    while (end < chars.length && measure(line + chars[end]) <= maxWidth) {
      line += chars[end++]
    }
    if (end === chars.length) {
      lines.push(line)
      break
    }

    // Prefer word boundaries, then split an oversized word at a Unicode code point.
    let next = end
    while (next < chars.length && /\s/.test(chars[next])) next++
    let split = end
    if (next < chars.length && CLOSING_PUNCTUATION.test(chars[next])) {
      do {
        split--
      } while (split > start && (/\s/.test(chars[split]) || CLOSING_PUNCTUATION.test(chars[split])))
    }
    const fallback = split > start ? split : end
    while (split > start) {
      const left = chars[split - 1]
      const right = chars[split]
      if (isWide(left) || isWide(right) || /\s/.test(left + right)) break
      split--
    }
    if (split === start) split = fallback
    const part = chars.slice(start, split).join('').trimEnd()
    if (part) lines.push(part)
    start = split
    while (start < chars.length && /\s/.test(chars[start])) start++
  }
  return lines.length ? lines : ['']
}

function balanceLines(text: string, maxWidth: number, measure: MeasureText): string[] {
  const chars = Array.from(text)
  let lines = splitLabel(chars, maxWidth, measure)
  if (lines.length === 1) return lines

  // Preserve whole words when looking for the narrowest width with the same line count.
  let low = Math.floor(lines.reduce((sum, line) => sum + measure(line), 0) / lines.length)
  const words = chars.map((char) => isWide(char) ? ' ' : char).join('').split(/\s+/)
  for (const word of words) {
    if (!word) continue
    const width = measure(word)
    if (width <= maxWidth) low = Math.max(low, Math.ceil(width))
  }
  let high = Math.ceil(maxWidth)
  while (low < high) {
    const width = Math.floor((low + high) / 2)
    const candidate = splitLabel(chars, width, measure)
    if (candidate.length === lines.length && candidate.every((line) => !CLOSING_PUNCTUATION.test(line[0]))) {
      lines = candidate
      high = width
    } else low = width + 1
  }
  return lines
}

export function wrapLabel(text: string, maxWidth: number, measure: MeasureText): string[] {
  const lines = balanceLines(text, maxWidth, measure)
  const last = lines[lines.length - 1]
  // A long word in an earlier line can keep the last two lines from balancing together.
  if (lines.length > 2 && Array.from(last).length === 1) {
    const label = text.trimEnd()
    const start = label.slice(0, -last.length).trimEnd().length - lines[lines.length - 2].length
    const pair = balanceLines(label.slice(start), maxWidth, measure)
    if (pair.length === 2) lines.splice(-2, 2, ...pair)
  }
  return lines
}

function rightEdge(node: MindMapNode): number {
  return node.x + node.width + (canFold(node.item) ? FOLD_SPACE : 0)
}

function center(node: MindMapNode): number {
  return node.y + node.height / 2
}

function treeEdge(parent: MindMapNode, child: MindMapNode, narrow: boolean): LayoutEdge {
  const from = parent.item.id
  const to = child.item.id
  const x = rightEdge(parent)
  const mid = (x + child.x) / 2
  const y = center(parent)
  const end = center(child)
  const trunk = (parent.x + child.x) / 2
  return {
    id: `tree:${from}>${to}`,
    from,
    to,
    kind: 'tree',
    d: narrow
      ? `M${trunk} ${parent.y + parent.height} V${end} H${child.x}`
      : `M${x} ${y} C${mid} ${y} ${mid} ${end} ${child.x} ${end}`,
  }
}

function relationArc(edge: MapEdge, from: MindMapNode, to: MindMapNode, nodes: MindMapNode[]) {
  const x1 = rightEdge(from)
  const x2 = rightEdge(to)
  const y1 = center(from) + LANE[edge.kind]
  const y2 = center(to) + LANE[edge.kind]
  let reach = 32
  for (const node of nodes) {
    if (node === from || node === to) continue
    const right = rightEdge(node) + 8
    // The arc bows to the right of its chord. Clearing both corners clears the full rectangle.
    for (const y of [node.y, node.y + node.height]) {
      const s = (y - y1) / (y2 - y1)
      if (!(s > 0 && s < 1)) continue
      const chord = x1 + (x2 - x1) * s
      // At vertical progress s = t²(3 - 2t), the cubic's horizontal offset is
      // 3t(1 - t) * reach, at least 1.5√(s(1 - s)) * reach and at most 0.75 * reach.
      reach = Math.max(reach, (right - chord) / (1.5 * Math.sqrt(s * (1 - s))))
    }
  }
  // A corner level with an end would push the arc out without limit; nodes are drawn over the line there.
  const limit = (Math.max(...nodes.map(rightEdge)) - Math.min(x1, x2) + 32) / 0.75
  reach = Math.ceil(Math.min(reach, limit)) + BULGE[edge.kind]
  const d = `M${x1} ${y1} C${x1 + reach} ${y1} ${x2 + reach} ${y2} ${x2} ${y2}`
  return { edge: relationEdge(edge, d), right: Math.max(x1, x2) + 0.75 * reach }
}

interface Branch {
  node: MindMapNode
  children: Branch[]
  childrenHeight: number
  height: number
}

export function isNarrowMap(width: number) {
  return width > 0 && width < 560
}

export function layoutMindMap(
  tree: MindMapTree, folded: ReadonlySet<string>, measure: MeasureText, viewportWidth = 0,
): MindMapLayout {
  const narrow = isNarrowMap(viewportWidth)
  const available = Math.floor(viewportWidth) - 2 * (PAD + NODE_PAD_X)
  let indent = INDENT
  if (narrow) {
    // Keep the same indentation when a deep branch is folded or expanded.
    for (const item of tree.byId.values()) {
      if (!item.depth) continue
      const space = available - MIN_LABEL_WIDTH - (canFold(item) ? FOLD_SPACE : 0)
      indent = Math.min(indent, Math.max(INDENT, space) / item.depth)
    }
  }
  const columns: { width: number; foldSpace: number }[] = []
  function size(item: MindMapItem): Branch {
    const foldable = canFold(item)
    const maxWidth = narrow
      ? available - Math.ceil(item.depth * indent) - (foldable ? FOLD_SPACE : 0)
      : item.tone === 'section' ? 240 : 200
    const lines = wrapLabel(item.label, maxWidth, measure)
    const width = Math.max(56, Math.ceil(Math.max(...lines.map(measure))) + NODE_PAD_X * 2)
    const height = lines.length * LINE_HEIGHT + NODE_PAD_Y * 2 + (item.mastery === undefined ? 0 : 6)
    const node = { item, lines, x: 0, y: 0, width, height, folded: foldable && folded.has(item.id) }
    const column = (columns[item.depth] ??= { width: 0, foldSpace: 0 })
    column.width = Math.max(column.width, width)
    if (foldable) column.foldSpace = FOLD_SPACE

    const children = node.folded ? [] : item.children.map(size)
    const gaps = Math.max(0, children.length - 1) * ROW_GAP
    const childrenHeight = children.reduce((sum, child) => sum + child.height, gaps)
    const branchHeight = narrow ? height + (childrenHeight ? ROW_GAP + childrenHeight : 0) : Math.max(height, childrenHeight)
    return { node, children, childrenHeight, height: branchHeight }
  }

  const root = size(tree.root)
  const nodes: MindMapNode[] = []
  const edges: LayoutEdge[] = []
  const visible = new Map<string, MindMapNode>()
  let right = 0
  function place(branch: Branch, x: number, top: number, parent?: MindMapNode) {
    const { node, children, childrenHeight, height } = branch
    node.x = x
    node.y = narrow ? top : top + (height - node.height) / 2
    right = Math.max(right, rightEdge(node))
    nodes.push(node)
    visible.set(node.item.id, node)
    if (parent) edges.push(treeEdge(parent, node, narrow))

    const column = columns[node.item.depth]
    const childX = narrow ? x + indent : x + column.width + column.foldSpace + COL_GAP
    let childTop = top + (narrow ? node.height + ROW_GAP : (height - childrenHeight) / 2)
    for (const child of children) {
      place(child, childX, childTop, node)
      childTop += child.height + ROW_GAP
    }
  }
  place(root, PAD, PAD)

  for (const edge of tree.relations) {
    const from = visible.get(edge.from_id)
    const to = visible.get(edge.to_id)
    if (!from || !to) continue
    const arc = relationArc(edge, from, to, nodes)
    edges.push(arc.edge)
    right = Math.max(right, arc.right)
  }
  return { width: Math.ceil(right) + PAD, height: root.height + PAD * 2, nodes, edges }
}

interface Size {
  width: number
  height: number
}

export function fitScale(layout: Size, viewport: Size): number {
  return Math.min(viewport.width / layout.width, viewport.height / layout.height, 1)
}

/**
 * Keeps as many sections open as a readable size allows, trying those with few points first.
 * A note whose headings alone overflow folds to its chapters.
 */
export function defaultFolds(tree: MindMapTree, viewport: Size, measure: MeasureText): Set<string> {
  const expanded = new Set<string>()
  if (viewport.width <= 0 || viewport.height <= 0) return expanded
  const fits = (folds: Set<string>) => fitScale(layoutMindMap(tree, folds, measure, viewport.width), viewport) >= READABLE_SCALE
  if (fits(expanded)) return expanded

  const foldable = [...tree.byId.values()].filter(canFold)
  const leaves = foldable
    .filter((item) => item.pointCount > 0 && item.children.every((child) => child.tone !== 'section'))
    .sort((a, b) => a.pointCount - b.pointCount)
  const folds = new Set(leaves.map((item) => item.id))
  if (!fits(folds)) return new Set(foldable.filter((item) => item.depth === 1).map((item) => item.id))
  for (const { id } of leaves) {
    folds.delete(id)
    if (!fits(folds)) folds.add(id)
  }
  return folds
}
