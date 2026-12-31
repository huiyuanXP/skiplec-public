import { describe, expect, it } from 'vitest'
import { courseMapFixture, globalMapFixture, noteMapFixture, notePoint, requires } from './mapFixtures'
import {
  layoutCourseMap,
  layoutGlobalMap,
  layoutNoteMap,
  noteNodeId,
  PREREQUISITES_GROUP_ID,
  sectionNodeId,
  truncateLabel,
  USER_NODE_ID,
  type GraphLayout,
} from './mapLayout'
import type { MapEdge, MapSection, NoteMap, NoteMapPoint } from '../../services/api/knowledgeMapApi'

function overlaps(layout: GraphLayout): string[] {
  const clashes: string[] = []
  layout.nodes.forEach((a, index) => {
    layout.nodes.slice(index + 1).forEach((b) => {
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
      if (!apart) clashes.push(`${a.id}~${b.id}`)
    })
  })
  return clashes
}

/** The three relations of one pair of points. */
function allKinds(from: string, to: string): MapEdge[] {
  return [
    requires(from, to),
    { from_id: from, to_id: to, kind: 'contains', source: 'model', confidence: 70 },
    { from_id: from, to_id: to, kind: 'similar', source: 'model', confidence: 55 },
  ]
}

const relationsOf = (layout: GraphLayout) => layout.edges.filter((edge) => edge.kind !== 'tree')

function inside(layout: GraphLayout): boolean {
  return layout.nodes.every(
    (node) =>
      node.x >= 0 && node.y >= 0 && node.x + node.width <= layout.width && node.y + node.height <= layout.height,
  )
}

describe('truncateLabel', () => {
  it('keeps short labels and cuts long ones with an ellipsis', () => {
    expect(truncateLabel('Matrix')).toBe('Matrix')
    expect(truncateLabel('a very long knowledge point title', 10)).toBe('a very lon…')
  })

  it('counts CJK characters as two units', () => {
    expect(truncateLabel('线性代数基础概念与应用', 10)).toBe('线性代数基…')
  })
})

describe('layoutNoteMap', () => {
  const layout = layoutNoteMap(noteMapFixture(), { prerequisites: 'Prerequisites' })
  const byId = new Map(layout.nodes.map((node) => [node.id, node]))
  const heading = (id: string, level: number, parent_id: string | null = null): MapSection => ({
    id,
    title: id,
    level,
    parent_id,
  })
  const pointIn = (id: string, section_id: string): NoteMapPoint =>
    notePoint({ id, term: id, occurrences: [{ task_id: 'task-2', section_id, count: 1 }] })
  const mapOf = (sections: MapSection[], points: NoteMapPoint[] = []): NoteMap => ({
    ...noteMapFixture(),
    sections,
    points,
    edges: [],
  })
  const branchingSections = (): MapSection[] => {
    const sections: MapSection[] = []
    for (let index = 1; index <= 8; index += 1) {
      sections.push(heading(`s${index}`, 2))
      if (index === 2 || index === 5) {
        for (let child = 1; child <= 3; child += 1) sections.push(heading(`s${index}-${child}`, 3, `s${index}`))
      }
    }
    return sections
  }
  const deepSections = (): MapSection[] => [
    heading('a', 2),
    heading('a3', 3, 'a'),
    heading('a4', 4, 'a3'),
    heading('a5', 5, 'a4'),
    heading('a4b', 4, 'a'),
    heading('b', 2),
    heading('b3', 3, 'b'),
    heading('b4a', 4, 'b3'),
    heading('b4b', 4, 'b3'),
    heading('b5', 5, 'b4b'),
  ]

  it('lays out the note, its sections and its points with the API ids', () => {
    expect([...byId.keys()].sort()).toEqual(
      [
        noteNodeId('task-2'),
        sectionNodeId('spectra'),
        sectionNodeId('eigenvalues'),
        PREREQUISITES_GROUP_ID,
        'p-eigen',
        'p-matrix',
        'p-vector',
        'p-field',
      ].sort(),
    )
    expect(byId.get('p-eigen')?.tone).toBe('new')
    expect(byId.get('p-matrix')?.tone).toBe('reviewed')
    expect(byId.get('p-field')?.tone).toBe('unmet')
    expect(byId.get(noteNodeId('task-2'))).toMatchObject({ tone: 'root', label: 'Lecture 2' })
  })

  it('places points under their first section, in outline columns, without overlap', () => {
    const spectra = byId.get(sectionNodeId('spectra'))!
    const eigenvalues = byId.get(sectionNodeId('eigenvalues'))!
    expect(spectra.x).toBeLessThan(eigenvalues.x)
    expect(byId.get('p-eigen')!.x).toBeGreaterThan(eigenvalues.x)
    expect(byId.get('p-matrix')!.x).toBe(byId.get('p-eigen')!.x)
    expect(overlaps(layout)).toEqual([])
    expect(inside(layout)).toBe(true)
  })

  it('connects the tree with structure edges and the prerequisites with arrows from prerequisite to dependent', () => {
    const requires = layout.edges
      .filter((edge) => edge.kind === 'prerequisite')
      .map((edge) => `${edge.from}>${edge.to}`)
    expect(requires.sort()).toEqual(['p-field>p-eigen', 'p-matrix>p-eigen', 'p-vector>p-matrix'])
    const treeTargets = layout.edges.filter((edge) => edge.kind === 'tree').map((edge) => edge.to)
    expect(treeTargets.sort()).toEqual(
      layout.nodes
        .filter((node) => node.tone !== 'root')
        .map((node) => node.id)
        .sort(),
    )
    expect(layout.edges.every((edge) => edge.d.startsWith('M'))).toBe(true)
  })

  it('runs the three relations of one pair side by side, inside the canvas', () => {
    const map = noteMapFixture()
    map.edges = allKinds('p-matrix', 'p-eigen')

    const drawn = relationsOf(layoutNoteMap(map, { prerequisites: 'Prerequisites' }))

    expect(drawn.map((edge) => edge.kind)).toEqual(['prerequisite', 'contains', 'similar'])
    expect(new Set(drawn.map((edge) => edge.d.split(' C')[0])).size).toBe(3)
    expect(drawn[1].relation).toEqual({ source: 'model', confidence: 70 })
  })

  it('takes its structure from the outline alone: other relations only add lines', () => {
    const map = noteMapFixture()
    map.edges = [...map.edges, ...allKinds('p-eigen', 'p-matrix').slice(1)]

    const related = layoutNoteMap(map, { prerequisites: 'Prerequisites' })

    expect(related.nodes).toEqual(layout.nodes)
    expect(relationsOf(related)).toHaveLength(relationsOf(layout).length + 2)
  })

  it('shows the occurrence count and mastery of a point', () => {
    expect(byId.get('p-eigen')).toMatchObject({ badge: '×2', mastery: 0, needsAttention: true })
    expect(byId.get('p-matrix')).toMatchObject({ mastery: 100, needsAttention: false })
  })

  it('is deterministic', () => {
    expect(layoutNoteMap(noteMapFixture(), { prerequisites: 'Prerequisites' })).toEqual(layout)
  })

  it('places points that appear before any heading directly under the note', () => {
    const map = noteMapFixture()
    map.sections = []
    map.points = [map.points[0]]
    map.points[0].occurrences = [{ task_id: 'task-2', section_id: null, count: 1 }]
    map.edges = []

    const flat = layoutNoteMap(map, { prerequisites: 'Prerequisites' })

    expect(flat.nodes.map((node) => node.id).sort()).toEqual([noteNodeId('task-2'), 'p-eigen'].sort())
  })

  it.each([
    [
      'sections with a few points',
      () => mapOf(branchingSections(), [pointIn('p-branch', 's2-1'), pointIn('p-leaf', 's4')]),
    ],
    ['sections without points', () => mapOf(branchingSections())],
    ['four heading levels with a skipped one', () => mapOf(deepSections(), [pointIn('p-deep', 'a5')])],
  ])('lays out %s without overlap and inside the canvas', (_, make) => {
    const result = layoutNoteMap(make(), { prerequisites: 'Prerequisites' })

    expect(overlaps(result)).toEqual([])
    expect(inside(result)).toBe(true)
  })

  it('orders leaf sections like the headings, centers parents on their children and joins tree edges at midpoints', () => {
    const sections = branchingSections()
    const result = layoutNoteMap(mapOf(sections), { prerequisites: 'Prerequisites' })
    const nodes = new Map(result.nodes.map((node) => [node.id, node]))
    const childrenOf = (id: string) => sections.filter((section) => section.parent_id === id)
    const leaves = sections.filter((section) => childrenOf(section.id).length === 0)

    const leafY = leaves.map((section) => nodes.get(sectionNodeId(section.id))!.y)
    expect(leafY).toEqual([...leafY].sort((a, b) => a - b))
    expect(new Set(leafY).size).toBe(leafY.length)

    for (const parent of sections.filter((section) => childrenOf(section.id).length > 0)) {
      const children = childrenOf(parent.id)
      const first = nodes.get(sectionNodeId(children[0].id))!
      const last = nodes.get(sectionNodeId(children[children.length - 1].id))!
      expect(nodes.get(sectionNodeId(parent.id))!.y).toBeCloseTo((first.y + last.y) / 2, 5)
    }

    const tree = result.edges.filter((edge) => edge.kind === 'tree')
    expect(tree.length).toBeGreaterThan(0)
    for (const edge of tree) {
      const from = nodes.get(edge.from)!
      const to = nodes.get(edge.to)!
      const coords = edge.d.match(/-?[\d.]+/g)!.map(Number)
      expect(coords[0]).toBeCloseTo(from.x + from.width, 1)
      expect(coords[1]).toBeCloseTo(from.y + from.height / 2, 1)
      expect(coords[6]).toBeCloseTo(to.x, 1)
      expect(coords[7]).toBeCloseTo(to.y + to.height / 2, 1)
    }
  })

  it('returns one point node and no overlap when two headings share a slug', () => {
    const sections = [heading('示例', 2), heading('示例-1', 2), heading('示例-1', 3, '示例-1')]

    const result = layoutNoteMap(mapOf(sections, [pointIn('p-one', '示例-1')]), { prerequisites: 'Prerequisites' })

    expect(result.nodes.filter((node) => node.id === 'p-one')).toHaveLength(1)
    expect(overlaps(result)).toEqual([])
  })
})

describe('layoutCourseMap', () => {
  const layout = layoutCourseMap(courseMapFixture())
  const byId = new Map(layout.nodes.map((node) => [node.id, node]))

  it('gives each note a lane, in learning order, holding the points first met there', () => {
    const lecture1 = byId.get(noteNodeId('task-1'))!
    const lecture2 = byId.get(noteNodeId('task-2'))!
    expect(lecture1.y).toBeLessThan(lecture2.y)
    expect(byId.get('p-vector')!.y).toBeLessThan(byId.get('p-eigen')!.y)
    expect(byId.get('p-matrix')!.y).toBe(byId.get('p-vector')!.y)
    expect(byId.get('p-matrix')!.badge).toBe('×2')
    expect(overlaps(layout)).toEqual([])
    expect(inside(layout)).toBe(true)
  })

  it('draws prerequisite arrows between points', () => {
    expect(layout.edges.map((edge) => `${edge.from}>${edge.to}`).sort()).toEqual([
      'p-matrix>p-eigen',
      'p-vector>p-matrix',
    ])
  })

  it.each([
    ['neighbours in a row', 'p-vector', 'p-matrix'],
    ['points of different rows', 'p-vector', 'p-eigen'],
  ])('separates the relations between %s', (_, from, to) => {
    const map = courseMapFixture()
    map.edges = allKinds(from, to)

    const drawn = relationsOf(layoutCourseMap(map))

    expect(new Set(drawn.map((edge) => edge.d.split(' ').slice(0, 2).join(' '))).size).toBe(3)
  })

  it('keeps the kinds between two rows at different heights halfway', () => {
    const map = courseMapFixture()
    map.edges = allKinds('p-vector', 'p-eigen')

    const heights = relationsOf(layoutCourseMap(map)).map((edge) => {
      // A cubic path "M x y C x y x y x y"; its midpoint height is (y0 + 3 y1 + 3 y2 + y3) / 8.
      const [, y0, , y1, , y2, , y3] = edge.d.match(/-?[\d.]+/g)!.map(Number)
      return (y0 + 3 * y1 + 3 * y2 + y3) / 8
    })

    const sorted = [...heights].sort((a, b) => a - b)
    expect(sorted[1] - sorted[0]).toBeGreaterThan(5)
    expect(sorted[2] - sorted[1]).toBeGreaterThan(5)
  })

  it('arcs under the row between points that are not neighbours', () => {
    const map = courseMapFixture()
    map.points = ['a', 'b', 'c'].map((id) => ({ ...map.points[0], id, first_task_id: 'task-1' }))
    map.edges = [requires('a', 'c')]
    const arced = layoutCourseMap(map)
    const first = arced.nodes.find((node) => node.id === 'a')!

    expect(relationsOf(arced)[0].d).toMatch(new RegExp(`^M\\S+ ${first.y + first.height} C`))
  })

  it('wraps a lane into rows and keeps empty notes visible', () => {
    const map = courseMapFixture()
    map.notes.push({ task_id: 'task-3', title: 'Lecture 3', point_count: 0 })
    map.points = Array.from({ length: 9 }, (_, index) => ({
      ...map.points[0],
      id: `p${index}`,
      term: `Point ${index}`,
      first_task_id: 'task-1',
    }))
    map.edges = []

    const wrapped = layoutCourseMap(map)

    const rows = new Set(wrapped.nodes.filter((node) => node.id.startsWith('p')).map((node) => node.y))
    expect(rows.size).toBe(3)
    expect(wrapped.nodes.some((node) => node.id === noteNodeId('task-3'))).toBe(true)
    expect(overlaps(wrapped)).toEqual([])
  })

  it('lays out an empty course', () => {
    const empty = layoutCourseMap({ ...courseMapFixture(), notes: [], points: [], edges: [] })
    expect(empty.nodes).toEqual([])
    expect(empty.height).toBeGreaterThan(0)
  })
})

describe('layoutGlobalMap', () => {
  const layout = layoutGlobalMap(globalMapFixture(), { user: 'You' })
  const byId = new Map(layout.nodes.map((node) => [node.id, node]))
  const center = (id: string) => {
    const node = byId.get(id)!
    return { x: node.x + node.width / 2, y: node.y + node.height / 2 }
  }
  const distance = (id: string) => {
    const user = center(USER_NODE_ID)
    const point = center(id)
    return Math.hypot(point.x - user.x, point.y - user.y)
  }

  it('keeps an edge that skips a layer visible beside the course in between', () => {
    // calc -> la -> ml and calc -> ml: ml must not sit on the straight line from calc through la.
    const a = center('calc')
    const b = center('la')
    const c = center('ml')
    const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
    expect(Math.abs(cross)).toBeGreaterThan(2000)
  })

  it('holds a virtual user node and only course nodes', () => {
    expect([...byId.keys()].sort()).toEqual([USER_NODE_ID, 'art', 'calc', 'la', 'ml'].sort())
    expect(byId.get(USER_NODE_ID)).toMatchObject({ tone: 'user', label: 'You' })
    expect(byId.get('la')).toMatchObject({ tone: 'course', badge: '2' })
    expect(byId.get('ml')?.badge).toBeUndefined()
  })

  it('puts courses further from the user as their prerequisite chain gets longer', () => {
    expect(distance('calc')).toBeLessThan(distance('la'))
    expect(distance('la')).toBeLessThan(distance('ml'))
    expect(Math.abs(distance('calc') - distance('art'))).toBeLessThan(1)
  })

  it('links the user to courses without prerequisites and draws prerequisite arrows outward', () => {
    const fromUser = layout.edges.filter((edge) => edge.kind === 'tree').map((edge) => edge.to)
    expect(fromUser.sort()).toEqual(['art', 'calc'])
    expect(
      layout.edges
        .filter((edge) => edge.kind === 'prerequisite')
        .map((edge) => `${edge.from}>${edge.to}`)
        .sort(),
    ).toEqual(['calc>la', 'calc>ml', 'la>ml'])
  })

  it('keeps unrelated courses apart and every node inside the canvas', () => {
    expect(overlaps(layout)).toEqual([])
    expect(inside(layout)).toBe(true)
  })

  it('spreads many unrelated courses around the user without overlap', () => {
    const map = {
      courses: Array.from({ length: 14 }, (_, index) => ({
        id: `c${index}`,
        name: `Course ${index}`,
        note_count: 0,
        prerequisite_ids: [],
      })),
      edges: [],
      uncategorized_note_count: 0,
    }
    const crowded = layoutGlobalMap(map, { user: 'You' })
    expect(overlaps(crowded)).toEqual([])
    expect(inside(crowded)).toBe(true)
  })

  it('lays out the user alone when there are no courses', () => {
    const alone = layoutGlobalMap({ courses: [], edges: [], uncategorized_note_count: 0 }, { user: 'You' })
    expect(alone.nodes.map((node) => node.id)).toEqual([USER_NODE_ID])
  })

  it('survives a cyclic or dangling prerequisite list without hanging', () => {
    const map = {
      courses: [
        { id: 'a', name: 'A', note_count: 0, prerequisite_ids: ['b', 'ghost'] },
        { id: 'b', name: 'B', note_count: 0, prerequisite_ids: ['a'] },
      ],
      edges: [
        { from_id: 'b', to_id: 'a' },
        { from_id: 'a', to_id: 'b' },
      ],
      uncategorized_note_count: 0,
    }
    expect(layoutGlobalMap(map, { user: 'You' }).nodes).toHaveLength(3)
  })

  it('lays out two parallel prerequisite chains without overlap', () => {
    const map = {
      courses: [
        { id: 'c0', name: 'Course 0', note_count: 0, prerequisite_ids: [] },
        { id: 'c1', name: 'Course 1', note_count: 0, prerequisite_ids: [] },
        { id: 'c2', name: 'Course 2', note_count: 0, prerequisite_ids: ['c1'] },
        { id: 'c3', name: 'Course 3', note_count: 0, prerequisite_ids: ['c0', 'c1'] },
      ],
      edges: [
        { from_id: 'c1', to_id: 'c2' },
        { from_id: 'c0', to_id: 'c3' },
        { from_id: 'c1', to_id: 'c3' },
      ],
      uncategorized_note_count: 0,
    }

    expect(overlaps(layoutGlobalMap(map, { user: 'You' }))).toEqual([])
  })
})
