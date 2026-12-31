import type { RelationKind, RelationSource } from '../../services/api/knowledgeApi'
import type { CourseMap, GlobalMap, MapEdge, NoteMap, NoteMapPoint } from '../../services/api/knowledgeMapApi'

/**
 * Pure layouts for the three knowledge maps. Each returns positioned nodes and edge paths;
 * `GraphCanvas` draws them. Node ids are the ids the API and the URL (`node=`) use.
 */

export type NodeTone = 'root' | 'section' | 'new' | 'reviewed' | 'unmet' | 'note' | 'course' | 'user'

export interface LayoutNode {
  id: string
  label: string
  tone: NodeTone
  x: number
  y: number
  width: number
  height: number
  /** 0-100 mastery bar of a knowledge point. */
  mastery?: number
  /** A point that is unmastered or due for review. */
  needsAttention?: boolean
  /** Short extra text on the node (an occurrence count, a note count). */
  badge?: string
}

export interface LayoutEdge {
  id: string
  from: string
  to: string
  /** `tree` is structure (outline, lanes); the others are relations, oriented as `RelationKind` defines. */
  kind: 'tree' | RelationKind
  d: string
  /** Who drew a relation between two knowledge points; course prerequisites carry none. */
  relation?: { source: RelationSource; confidence: number | null }
}

export interface GraphLayout {
  width: number
  height: number
  nodes: LayoutNode[]
  edges: LayoutEdge[]
}

const PAD = 16
const NODE_W = 150
const NODE_H = 30
const ROW_GAP = 10
const COL_GAP = 44
const LABEL_UNITS = 22

/**
 * Sideways shift of each kind of relation, so several relations of one pair run side by side and
 * the end markers of different kinds never meet at a node.
 */
const LANE: Record<RelationKind, number> = { prerequisite: 0, contains: -9, similar: 9 }

function relationEdge(edge: MapEdge, d: string): LayoutEdge {
  return {
    id: `${edge.kind}:${edge.from_id}>${edge.to_id}`,
    from: edge.from_id,
    to: edge.to_id,
    kind: edge.kind,
    d,
    relation: { source: edge.source, confidence: edge.confidence },
  }
}

export const PREREQUISITES_GROUP_ID = 'group:prerequisites'

export function sectionNodeId(sectionId: string): string {
  return `sec:${sectionId}`
}

export function noteNodeId(taskId: string): string {
  return `note:${taskId}`
}

function isWide(char: string): boolean {
  return /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/.test(char)
}

/** Fit a label into a node: CJK characters count double; the full text stays available as a tooltip. */
export function truncateLabel(text: string, maxUnits = LABEL_UNITS): string {
  let units = 0
  let result = ''
  for (const char of text) {
    units += isWide(char) ? 2 : 1
    if (units > maxUnits) return `${result.trimEnd()}…`
    result += char
  }
  return result
}

function f(value: number): string {
  return String(Math.round(value * 10) / 10)
}

/** A smooth horizontal connector from the right edge of `a` to the left edge of `b`. */
function elbow(a: LayoutNode, b: LayoutNode): string {
  const x1 = a.x + a.width
  const y1 = a.y + a.height / 2
  const x2 = b.x
  const y2 = b.y + b.height / 2
  const mid = (x1 + x2) / 2
  return `M${f(x1)} ${f(y1)} C${f(mid)} ${f(y1)} ${f(mid)} ${f(y2)} ${f(x2)} ${f(y2)}`
}

/** A bracket on the right of two nodes in one column: out of `a`, back into `b`, both shifted down. */
function bracket(a: LayoutNode, b: LayoutNode, bulge: number, shift: number): string {
  const x1 = a.x + a.width
  const y1 = a.y + a.height / 2 + shift
  const x2 = b.x + b.width
  const y2 = b.y + b.height / 2 + shift
  return `M${f(x1)} ${f(y1)} C${f(x1 + bulge)} ${f(y1)} ${f(x2 + bulge)} ${f(y2)} ${f(x2)} ${f(y2)}`
}

/**
 * A connector between two nodes of a grid: side to side for neighbours in a row, an arc under the
 * row for nodes further apart in it, else bottom to top or top to bottom.
 */
function grid(a: LayoutNode, b: LayoutNode, shift: number): string {
  const ay = a.y + a.height / 2
  const by = b.y + b.height / 2
  const sameRow = Math.abs(ay - by) < a.height / 2
  if (sameRow && Math.abs(a.x - b.x) < a.width + b.width) {
    const leftToRight = a.x < b.x
    const x1 = leftToRight ? a.x + a.width : a.x
    const x2 = leftToRight ? b.x : b.x + b.width
    return `M${f(x1)} ${f(ay + shift)} L${f(x2)} ${f(by + shift)}`
  }
  const x1 = a.x + a.width / 2 + shift * 2
  const x2 = b.x + b.width / 2 + shift * 2
  if (sameRow) {
    const y = a.y + a.height
    const dip = y + 18 + shift * 0.8
    return `M${f(x1)} ${f(y)} C${f(x1)} ${f(dip)} ${f(x2)} ${f(dip)} ${f(x2)} ${f(y)}`
  }
  const down = by > ay
  const y1 = down ? a.y + a.height : a.y
  const y2 = down ? b.y : b.y + b.height
  const dy = Math.max(24, Math.abs(y2 - y1) / 2)
  const sign = down ? 1 : -1
  // `shift` also bends the middle of the curve, so kinds running between the same rows stay apart.
  const c1 = y1 + sign * dy + shift
  const c2 = y2 - sign * dy + shift
  return `M${f(x1)} ${f(y1)} C${f(x1)} ${f(c1)} ${f(x2)} ${f(c2)} ${f(x2)} ${f(y2)}`
}

/** The point on the rectangle's border toward (tx, ty). */
function borderToward(node: LayoutNode, tx: number, ty: number): { x: number; y: number } {
  const cx = node.x + node.width / 2
  const cy = node.y + node.height / 2
  const dx = tx - cx
  const dy = ty - cy
  if (dx === 0 && dy === 0) return { x: cx, y: cy }
  const scale = Math.min(
    dx === 0 ? Infinity : node.width / 2 / Math.abs(dx),
    dy === 0 ? Infinity : node.height / 2 / Math.abs(dy),
  )
  return { x: cx + dx * scale, y: cy + dy * scale }
}

function straight(a: LayoutNode, b: LayoutNode): string {
  const from = borderToward(a, b.x + b.width / 2, b.y + b.height / 2)
  const to = borderToward(b, a.x + a.width / 2, a.y + a.height / 2)
  return `M${f(from.x)} ${f(from.y)} L${f(to.x)} ${f(to.y)}`
}

function pointNode(point: { id: string; term: string; mastery: number; needs_attention: boolean }, tone: NodeTone) {
  return {
    id: point.id,
    label: point.term,
    tone,
    width: NODE_W,
    height: NODE_H,
    mastery: point.mastery,
    needsAttention: point.needs_attention,
  }
}

// --- note map: root -> sections -> points, relations as brackets ---

/** How much further out each kind of bracket bulges than a prerequisite of the same pair. */
const BULGE: Record<RelationKind, number> = { prerequisite: 0, contains: 12, similar: 24 }

interface OutlineSection {
  id: string
  title: string
  column: number
  points: NoteMapPoint[]
  children: OutlineSection[]
}

export function layoutNoteMap(map: NoteMap, labels: { prerequisites: string }): GraphLayout {
  const root: OutlineSection = {
    id: noteNodeId(map.task_id),
    title: map.title,
    column: 0,
    points: [],
    children: [],
  }
  // Parents resolve to the nearest preceding heading, and points belong to the first heading with their slug.
  const first = new Map<string | null, OutlineSection>()
  const latest = new Map<string | null, OutlineSection>()
  let maxDepth = 0
  for (const [index, section] of map.sections.entries()) {
    const parent = latest.get(section.parent_id) ?? root
    const repeated = first.has(section.id)
    const branch: OutlineSection = {
      id: repeated ? `sec@${index}:${section.id}` : sectionNodeId(section.id),
      title: section.title,
      column: parent.column + 1,
      points: [],
      children: [],
    }
    parent.children.push(branch)
    if (!repeated) first.set(section.id, branch)
    latest.set(section.id, branch)
    maxDepth = Math.max(maxDepth, branch.column)
  }

  const outside: NoteMapPoint[] = []
  for (const point of map.points) {
    if (point.in_note) {
      const home = first.get(point.occurrences[0]?.section_id ?? null) ?? root
      home.points.push(point)
    } else {
      outside.push(point)
    }
  }
  if (outside.length > 0) {
    root.children.push({
      id: PREREQUISITES_GROUP_ID,
      title: labels.prerequisites,
      column: 1,
      points: outside,
      children: [],
    })
  }

  const columnX = (column: number): number => PAD + column * (NODE_W + COL_GAP)
  const pointX = columnX(Math.max(1, maxDepth) + 1)
  let row = 0
  const nextRowY = (): number => PAD + row++ * (NODE_H + ROW_GAP)
  const nodes: LayoutNode[] = []
  const edges: LayoutEdge[] = []
  const place = (section: OutlineSection): LayoutNode => {
    const node: LayoutNode = {
      id: section.id,
      label: section.title,
      tone: section === root ? 'root' : 'section',
      x: columnX(section.column),
      y: PAD,
      width: NODE_W,
      height: NODE_H,
    }
    nodes.push(node)
    const children: LayoutNode[] = section.points.map((point) => ({
      ...pointNode(point, point.status),
      x: pointX,
      y: nextRowY(),
      badge: countBadge(point),
    }))
    nodes.push(...children)
    for (const child of section.children) children.push(place(child))
    if (children.length > 0) node.y = centerY(children)
    else if (section !== root) node.y = nextRowY()
    for (const child of children) {
      edges.push({
        id: `tree:${node.id}>${child.id}`,
        from: node.id,
        to: child.id,
        kind: 'tree',
        d: elbow(node, child),
      })
    }
    return node
  }
  place(root)

  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  // One slot per pair of points, so brackets of different pairs bulge to different depths.
  const slots = new Map<string, number>()
  for (const edge of map.edges) {
    const from = nodeById.get(edge.from_id)
    const to = nodeById.get(edge.to_id)
    if (!from || !to) continue
    const pair = [edge.from_id, edge.to_id].sort().join('|')
    const slot = slots.get(pair) ?? slots.size + 1
    slots.set(pair, slot)
    edges.push(relationEdge(edge, bracket(from, to, 22 + (slot % 4) * 8 + BULGE[edge.kind], LANE[edge.kind])))
  }

  const bottom = Math.max(...nodes.map((node) => node.y + node.height))
  const width = (map.points.length > 0 ? pointX + 48 : columnX(maxDepth)) + NODE_W + PAD
  return { width, height: bottom + PAD, nodes, edges }
}

function countBadge(point: NoteMapPoint): string | undefined {
  const total = point.occurrences.reduce((sum, occurrence) => sum + occurrence.count, 0)
  return total > 1 ? `×${total}` : undefined
}

function centerY(children: LayoutNode[]): number {
  const first = children[0]
  const last = children[children.length - 1]
  return (first.y + last.y) / 2
}

// --- course map: one lane per note in learning order ---

const LANE_HEAD_W = 170
const LANE_COLUMNS = 4
const LANE_GAP = 30
// Wide enough between points for a relation's line and its end marker.
const POINT_STEP = NODE_W + 36
const POINT_ROW_GAP = 56

export function layoutCourseMap(map: CourseMap): GraphLayout {
  const nodes: LayoutNode[] = []
  const edges: LayoutEdge[] = []
  const pointsByNote = new Map<string, CourseMap['points']>()
  for (const point of map.points) {
    pointsByNote.set(point.first_task_id, [...(pointsByNote.get(point.first_task_id) ?? []), point])
  }

  let y = PAD
  for (const note of map.notes) {
    const points = pointsByNote.get(note.task_id) ?? []
    const rows = Math.max(1, Math.ceil(points.length / LANE_COLUMNS))
    const laneHeight = rows * NODE_H + (rows - 1) * POINT_ROW_GAP
    const head: LayoutNode = {
      id: noteNodeId(note.task_id),
      label: note.title,
      tone: 'note',
      x: PAD,
      y: y + (laneHeight - NODE_H) / 2,
      width: LANE_HEAD_W,
      height: NODE_H,
      badge: String(note.point_count),
    }
    nodes.push(head)
    points.forEach((point, index) => {
      const spread = new Set(point.occurrences.map((occurrence) => occurrence.task_id)).size
      nodes.push({
        ...pointNode(point, 'new'),
        x: PAD + LANE_HEAD_W + COL_GAP + (index % LANE_COLUMNS) * POINT_STEP,
        y: y + Math.floor(index / LANE_COLUMNS) * (NODE_H + POINT_ROW_GAP),
        badge: spread > 1 ? `×${spread}` : undefined,
      })
    })
    y += laneHeight + LANE_GAP
  }

  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  for (const edge of map.edges) {
    const from = nodeById.get(edge.from_id)
    const to = nodeById.get(edge.to_id)
    if (!from || !to) continue
    edges.push(relationEdge(edge, grid(from, to, LANE[edge.kind])))
  }

  const width = PAD * 2 + LANE_HEAD_W + COL_GAP + LANE_COLUMNS * POINT_STEP
  return { width, height: Math.max(y - LANE_GAP + PAD, PAD * 2), nodes, edges }
}

// --- global map: a forest around the user node ---

export const USER_NODE_ID = 'user'
const COURSE_W = 170
const MIN_SPACING = 190

export function layoutGlobalMap(map: GlobalMap, labels: { user: string }): GraphLayout {
  const ids = new Set(map.courses.map((course) => course.id))
  const requires = new Map<string, string[]>()
  for (const course of map.courses) {
    requires.set(
      course.id,
      course.prerequisite_ids.filter((id) => ids.has(id) && id !== course.id),
    )
  }

  // Layer = longest chain of prerequisites below the course (1 = no prerequisite).
  const layerOf = new Map<string, number>()
  const resolving = new Set<string>()
  const layer = (id: string): number => {
    const known = layerOf.get(id)
    if (known) return known
    if (resolving.has(id)) return 1
    resolving.add(id)
    const value = 1 + Math.max(0, ...(requires.get(id) ?? []).map(layer))
    resolving.delete(id)
    layerOf.set(id, value)
    return value
  }
  map.courses.forEach((course) => layer(course.id))

  // Connected groups of courses (ignoring edge direction) each get an angular sector.
  const parent = new Map<string, string>(map.courses.map((course) => [course.id, course.id]))
  const find = (id: string): string => (parent.get(id) === id ? id : find(parent.get(id)!))
  for (const [id, list] of requires) for (const other of list) parent.set(find(id), find(other))
  const groups = new Map<string, string[]>()
  for (const course of map.courses) groups.set(find(course.id), [...(groups.get(find(course.id)) ?? []), course.id])
  const nameOf = new Map(map.courses.map((course) => [course.id, course.name]))
  const ordered = [...groups.values()].sort(
    (a, b) => b.length - a.length || (nameOf.get(a[0]) ?? '').localeCompare(nameOf.get(b[0]) ?? ''),
  )

  const total = map.courses.length || 1
  const angleOf = new Map<string, number>()
  const radiusByLayer = new Map<number, number>()
  const bands: Array<{ ids: string[]; start: number; span: number }> = []
  let cursor = -Math.PI / 2
  for (const members of ordered) {
    const span = (2 * Math.PI * members.length) / total
    bands.push({ ids: members, start: cursor, span })
    cursor += span
  }

  const maxLayer = Math.max(1, ...layerOf.values())
  for (let current = 1; current <= maxLayer; current += 1) {
    for (const band of bands) {
      const inLayer = band.ids.filter((id) => layerOf.get(id) === current)
      if (inLayer.length === 0) continue
      const mean = (id: string): number => {
        const angles = (requires.get(id) ?? [])
          .map((other) => angleOf.get(other))
          .filter((a): a is number => a !== undefined)
        return angles.length ? angles.reduce((sum, a) => sum + a, 0) / angles.length : 0
      }
      inLayer.sort((a, b) => mean(a) - mean(b) || (nameOf.get(a) ?? '').localeCompare(nameOf.get(b) ?? ''))
      // A lone course per layer alternates sides of the sector's middle, so a chain bends and an edge that skips
      // a layer (a course requiring both its parent and its grandparent) stays visible beside the intermediate course.
      const swing =
        inLayer.length === 1 && current > 1 ? (current % 2 === 0 ? 1 : -1) * Math.min(0.35, band.span / 6) : 0
      inLayer.forEach((id, index) => angleOf.set(id, band.start + ((index + 0.5) / inLayer.length) * band.span + swing))
      // Half a gap at each sector edge keeps both the shortest chord (182px) and ring gap above the 173px diagonal.
      const needed = (inLayer.length * MIN_SPACING) / (band.span - 2 * Math.abs(swing))
      radiusByLayer.set(current, Math.max(radiusByLayer.get(current) ?? 0, needed))
    }
  }
  const radius = new Map<number, number>()
  let previous = 0
  for (let current = 1; current <= maxLayer; current += 1) {
    previous = Math.max(previous + MIN_SPACING, radiusByLayer.get(current) ?? 0)
    radius.set(current, previous)
  }

  const nodes: LayoutNode[] = [
    {
      id: USER_NODE_ID,
      label: labels.user,
      tone: 'user',
      x: -50,
      y: -(NODE_H + 4) / 2,
      width: 100,
      height: NODE_H + 4,
    },
  ]
  for (const course of map.courses) {
    const r = radius.get(layerOf.get(course.id) ?? 1) ?? MIN_SPACING
    const a = angleOf.get(course.id) ?? 0
    nodes.push({
      id: course.id,
      label: course.name,
      tone: 'course',
      x: r * Math.cos(a) - COURSE_W / 2,
      y: r * Math.sin(a) - NODE_H / 2,
      width: COURSE_W,
      height: NODE_H,
      badge: course.note_count > 0 ? String(course.note_count) : undefined,
    })
  }

  const minX = Math.min(...nodes.map((node) => node.x))
  const minY = Math.min(...nodes.map((node) => node.y))
  for (const node of nodes) {
    node.x += PAD - minX
    node.y += PAD - minY
  }
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const user = nodeById.get(USER_NODE_ID)!
  const edges: LayoutEdge[] = []
  for (const course of map.courses) {
    if ((requires.get(course.id) ?? []).length > 0) continue
    edges.push({
      id: `tree:${USER_NODE_ID}>${course.id}`,
      from: USER_NODE_ID,
      to: course.id,
      kind: 'tree',
      d: straight(user, nodeById.get(course.id)!),
    })
  }
  for (const edge of map.edges) {
    const from = nodeById.get(edge.from_id)
    const to = nodeById.get(edge.to_id)
    if (!from || !to || edge.from_id === edge.to_id) continue
    edges.push({
      id: `req:${edge.from_id}>${edge.to_id}`,
      from: edge.from_id,
      to: edge.to_id,
      kind: 'prerequisite',
      d: straight(from, to),
    })
  }

  return {
    width: Math.max(...nodes.map((node) => node.x + node.width)) + PAD,
    height: Math.max(...nodes.map((node) => node.y + node.height)) + PAD,
    nodes,
    edges,
  }
}
