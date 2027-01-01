import { describe, expect, it } from 'vitest'
import { notePoint, requires } from './mapFixtures'
import { isWide, noteNodeId, PREREQUISITES_GROUP_ID, sectionNodeId } from './mapLayout'
import {
  ancestorIds,
  buildMindMap,
  defaultFolds,
  fitScale,
  foldableIds,
  FOLD_SPACE,
  isNarrowMap,
  layoutMindMap,
  READABLE_SCALE,
  wrapLabel,
  type MeasureText,
  type MindMapLayout,
  type MindMapNode,
} from './mindMap'
import type { NoteMap, NoteMapPoint, NoteMapSuggestion, MapSection } from '../../services/api/knowledgeMapApi'

/** 13 px per CJK character and 7 px per other character, matching the app's canvas-free estimate. */
const measure: MeasureText = (text) => Array.from(text).reduce((width, char) => width + (isWide(char) ? 13 : 7), 0)

function section(id: string, title = id, parent_id: string | null = null, level = 2): MapSection {
  return { id, title, level, parent_id }
}

function point(id: string, term: string, section_id: string | null, extra: Partial<NoteMapPoint> = {}): NoteMapPoint {
  return notePoint({
    id,
    term,
    occurrences: [{ task_id: 'task-1', section_id, count: 1 }],
    ...extra,
  })
}

function suggestion(id: string, term: string, section_id: string | null): NoteMapSuggestion {
  return {
    id,
    term,
    kind: 'concept',
    definition: '',
    aliases: [],
    source_url: null,
    definition_source: 'note',
    occurrences: [{ task_id: 'task-1', section_id, count: 1 }],
  }
}

function mapOf(parts: Partial<NoteMap>): NoteMap {
  return {
    task_id: 'task-1',
    title: 'Note',
    course_id: null,
    sections: [],
    points: [],
    suggestions: [],
    suggestions_enabled: true,
    edges: [],
    earlier_truncated: false,
    ...parts,
  }
}

const labels = { prerequisites: 'Prerequisites' }

function overlaps(layout: MindMapLayout): string[] {
  const clashes: string[] = []
  layout.nodes.forEach((a, index) => {
    layout.nodes.slice(index + 1).forEach((b) => {
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
      if (!apart) clashes.push(`${a.item.id}~${b.item.id}`)
    })
  })
  return clashes
}

function inside(layout: MindMapLayout): boolean {
  return layout.nodes.every(
    (node) =>
      node.x >= 0 && node.y >= 0 && node.x + node.width <= layout.width && node.y + node.height <= layout.height,
  )
}

function nodeById(layout: MindMapLayout, id: string): MindMapNode {
  const node = layout.nodes.find((candidate) => candidate.item.id === id)
  if (!node) throw new Error(`missing node ${id}`)
  return node
}

/** Two chapters, one nested, with points at both levels and relations across them. */
function foldableMap(): NoteMap {
  return mapOf({
    sections: [section('intro', 'Intro'), section('details', 'Details', 'intro')],
    points: [
      point('p-intro', 'Intro point', 'intro'),
      point('p-extra', 'Extra point', 'intro'),
      point('p-details', 'Details point', 'details'),
    ],
    edges: [requires('p-details', 'p-intro'), requires('p-extra', 'p-intro')],
  })
}

describe('buildMindMap', () => {
  it('drops inline math delimiters from headings and leaves prices alone', () => {
    const map = mapOf({ sections: [section('a', 'Why $O(1)$ holds'), section('b', 'From $5 to $9')] })
    const { byId } = buildMindMap(map, labels)
    expect(byId.get(sectionNodeId('a'))?.label).toBe('Why O(1) holds')
    expect(byId.get(sectionNodeId('b'))?.label).toBe('From $5 to $9')
  })

  it('attaches points and suggestions under their first named section and puts roots first', () => {
    const map = mapOf({
      sections: [section('intro', 'Intro'), section('details', 'Details', 'intro', 3)],
      points: [
        point('p-intro', 'Intro point', 'intro'),
        { ...point('p-first', 'First point', 'details'), occurrences: [{ task_id: 'task-1', section_id: null, count: 1 }, { task_id: 'task-1', section_id: 'details', count: 1 }] },
        { ...point('p-null', 'Null point', null), occurrences: [{ task_id: 'task-1', section_id: null, count: 1 }] },
        point('p-pre', 'Prerequisite', null, { in_note: false, status: 'unmet' }),
      ],
      suggestions: [
        suggestion('s-details', 'Suggested in details', 'details'),
        suggestion('s-null', 'Suggested at root', null),
      ],
    })

    const tree = buildMindMap(map, labels)
    const root = tree.root
    const intro = tree.byId.get(sectionNodeId('intro'))!
    const details = tree.byId.get(sectionNodeId('details'))!
    const group = tree.byId.get(PREREQUISITES_GROUP_ID)!

    expect(root.children.map((child) => child.id)).toEqual([
      'p-null',
      's-null',
      sectionNodeId('intro'),
      PREREQUISITES_GROUP_ID,
    ])
    expect(intro.children.map((child) => child.id)).toEqual(['p-intro', sectionNodeId('details')])
    expect(details.children.map((child) => child.id)).toEqual(['p-first', 's-details'])
    expect(tree.byId.get('p-first')!.parentId).toBe(sectionNodeId('details'))
    expect(tree.byId.get('p-null')!.parentId).toBe(root.id)
    expect(tree.byId.get('s-details')).toMatchObject({ tone: 'suggested', parentId: sectionNodeId('details') })
    expect(tree.byId.get('s-details')!.mastery).toBeUndefined()
    expect(tree.byId.get('s-null')).toMatchObject({ tone: 'suggested', parentId: root.id })
    expect(group).toMatchObject({ tone: 'group', label: labels.prerequisites, parentId: root.id })
    expect(group.children.map((child) => child.id)).toEqual(['p-pre'])
    expect(root.pointCount).toBe(6)
    expect(intro.pointCount).toBe(3)
    expect(details.pointCount).toBe(2)
    expect(group.pointCount).toBe(1)
  })

  it('gives repeated headings unique ids, puts points under the first match and children under the nearest match', () => {
    const map = mapOf({
      sections: [
        section('dup', 'First duplicate'),
        section('dup', 'Second duplicate'),
        section('child', 'Child', 'dup'),
      ],
      points: [point('p-dup', 'Duplicate point', 'dup')],
    })

    const tree = buildMindMap(map, labels)
    const ids = [...tree.byId.keys()]
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain('sec:dup')
    expect(ids).toContain('sec@1:dup')
    expect(ids).toContain(sectionNodeId('child'))

    const first = tree.byId.get('sec:dup')!
    const nearest = tree.byId.get('sec@1:dup')!
    expect(first.children.map((child) => child.id)).toEqual(['p-dup'])
    expect(nearest.children.map((child) => child.id)).toEqual([sectionNodeId('child')])
  })

  it('reports ancestors from the parent up to the root', () => {
    const tree = buildMindMap(foldableMap(), labels)
    expect(ancestorIds(tree, 'p-details')).toEqual([sectionNodeId('details'), sectionNodeId('intro'), noteNodeId('task-1')])
  })
})

describe('wrapLabel', () => {
  it('wraps a long Chinese label without losing text and keeps every line within the width', () => {
    const text = '线性代数中的特征值与特征向量和矩阵的对角化性质及其应用'
    const maxWidth = 130

    const lines = wrapLabel(text, maxWidth, measure)

    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('').replace(/\s+/g, '')).toBe(text)
    for (const line of lines) expect(measure(line)).toBeLessThanOrEqual(maxWidth)
  })

  it('breaks English at word boundaries', () => {
    const text = 'matrix eigenvalue vector linear algebra field space'
    const maxWidth = 80

    const lines = wrapLabel(text, maxWidth, measure)

    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join(' ')).toBe(text)
    for (const line of lines) expect(measure(line)).toBeLessThanOrEqual(maxWidth)
  })

  it('keeps closing Chinese punctuation away from the start of a line', () => {
    const text = '一二三四五六七八九十。一二三四五六七八九十，一二三四五六七八九十'
    const maxWidth = 130

    const lines = wrapLabel(text, maxWidth, measure)

    expect(lines.length).toBeGreaterThan(1)
    expect(lines.join('').replace(/\s+/g, '')).toBe(text)
    for (const line of lines) {
      expect(line).not.toMatch(/^[，。、；：！？）》」』”]/)
      expect(measure(line)).toBeLessThanOrEqual(maxWidth)
    }
  })

  it('balances a 16-character Chinese label into two even lines when the width fits 15', () => {
    const text = '一二三四五六七八九十一二三四五六'
    expect(Array.from(text)).toHaveLength(16)

    expect(wrapLabel(text, 15 * 13, measure)).toEqual(['一二三四五六七八', '九十一二三四五六'])
  })

  it('keeps whole English words when balancing lines', () => {
    expect(wrapLabel('eigenvalues a', 80, measure)).toEqual(['eigenvalues', 'a'])
  })
})

describe('layoutMindMap', () => {
  function chapterMap(count: number, perChapter: number): NoteMap {
    const longTitle = '一二三四五六七八九十'.repeat(4)
    const sections = Array.from({ length: count }, (_, index) => section(`s${index}`, `${index}${longTitle}`))
    const points = sections.flatMap((chapter, chapterIndex) =>
      Array.from({ length: perChapter }, (_, pointIndex) =>
        point(`p${chapterIndex}-${pointIndex}`, `${chapterIndex}-${pointIndex}${longTitle}`, chapter.id),
      ),
    )
    return mapOf({ sections, points })
  }

  it.each([
    ['every chapter expanded', () => new Set<string>()],
    ['several chapters folded', () => new Set(['sec:s0', 'sec:s2', 'sec:s5', 'sec:s9'])],
  ])('lays out 12 chapters of 5 points without overlap and inside the canvas when %s', (_, folds) => {
    const tree = buildMindMap(chapterMap(12, 5), labels)

    const layout = layoutMindMap(tree, folds(), measure)

    expect(layout.nodes.length).toBeGreaterThan(12)
    expect(overlaps(layout)).toEqual([])
    expect(inside(layout)).toBe(true)
  })

  it('folds descendants and their relation edges away, and never folds the root', () => {
    const tree = buildMindMap(foldableMap(), labels)
    const rootId = noteNodeId('task-1')
    expect(foldableIds(tree)).not.toContain(rootId)

    const folded = layoutMindMap(tree, new Set([sectionNodeId('details')]), measure)
    expect(folded.nodes.map((node) => node.item.id)).not.toContain('p-details')
    expect(nodeById(folded, sectionNodeId('details')).folded).toBe(true)
    expect(folded.edges.some((edge) => edge.from === 'p-details' || edge.to === 'p-details')).toBe(false)
    expect(folded.edges.filter((edge) => edge.kind !== 'tree')).toHaveLength(1)

    const rootFolded = layoutMindMap(tree, new Set([rootId]), measure)
    const expanded = layoutMindMap(tree, new Set(), measure)
    expect(rootFolded.nodes.map((node) => node.item.id)).toEqual(expanded.nodes.map((node) => node.item.id))
    expect(nodeById(rootFolded, rootId).folded).toBe(false)
  })

  it('lays out a narrow tree in preorder within 300px', () => {
    const tree = buildMindMap(chapterMap(12, 4), labels)
    const foldable = new Set(foldableIds(tree))
    const states = [
      ['default folds', defaultFolds(tree, { width: 300, height: 739 }, measure)],
      ['all expanded', new Set<string>()],
    ] as const

    for (const [, folds] of states) {
      const layout = layoutMindMap(tree, folds, measure, 300)
      const byId = new Map(layout.nodes.map((node) => [node.item.id, node]))

      expect(overlaps(layout)).toEqual([])
      for (const node of layout.nodes) {
        const right = node.x + node.width + (foldable.has(node.item.id) ? FOLD_SPACE : 0)
        expect(right).toBeLessThanOrEqual(300)
        if (node.item.parentId) expect(node.x).toBeGreaterThan(byId.get(node.item.parentId)!.x)
      }
      for (let index = 1; index < layout.nodes.length; index++) {
        expect(layout.nodes[index].y).toBeGreaterThan(layout.nodes[index - 1].y)
      }
    }
  })

  it('keeps the horizontal layout at 560px and zero width', () => {
    const tree = buildMindMap(foldableMap(), labels)
    const folds = new Set([sectionNodeId('details')])
    const horizontal = layoutMindMap(tree, folds, measure)

    expect(layoutMindMap(tree, folds, measure, 560)).toEqual(horizontal)
    expect(layoutMindMap(tree, folds, measure, 0)).toEqual(horizontal)
  })
})

describe('defaultFolds', () => {
  function foldingMap(): NoteMap {
    const inSection = (prefix: string, section_id: string, count = 4) =>
      Array.from({ length: count }, (_, index) => point(`${prefix}${index}`, `${prefix}${index}`, section_id))
    return mapOf({
      sections: [
        section('a', 'A'),
        section('a1', 'A1', 'a', 3),
        section('b', 'B'),
      ],
      points: [...inSection('pa', 'a'), ...inSection('qa', 'a1'), ...inSection('pb', 'b')],
    })
  }

  it('leaves a small map fully expanded', () => {
    const tree = buildMindMap(
      mapOf({ sections: [section('only', 'Only')], points: [point('p', 'P', 'only')] }),
      labels,
    )
    expect(defaultFolds(tree, { width: 400, height: 400 }, measure).size).toBe(0)
  })

  it('folds leaf chapters at a medium viewport and first-level chapters at a tiny one', () => {
    const tree = buildMindMap(foldingMap(), labels)
    const leafFolds = new Set([sectionNodeId('a1'), sectionNodeId('b')])
    const topFolds = new Set([sectionNodeId('a'), sectionNodeId('b')])
    expect([...leafFolds].every((id) => foldableIds(tree).includes(id))).toBe(true)

    expect(defaultFolds(tree, { width: 1000, height: 500 }, measure).size).toBe(0)
    expect(defaultFolds(tree, { width: 1000, height: 300 }, measure)).toEqual(leafFolds)
    expect(defaultFolds(tree, { width: 1000, height: 50 }, measure)).toEqual(topFolds)
  })

  it('folds only the largest section when that is enough to fit', () => {
    const points = (id: string, count: number) => Array.from({ length: count }, (_, i) => point(`${id}${i}`, `${id}${i}`, id))
    const map = mapOf({
      sections: [section('few', 'Few'), section('many', 'Many'), section('some', 'Some')],
      points: [...points('few', 2), ...points('many', 6), ...points('some', 3)],
    })
    expect(defaultFolds(buildMindMap(map, labels), { width: 1000, height: 300 }, measure)).toEqual(new Set([sectionNodeId('many')]))
  })

  it('opens a section that fits the width while a deeper one that overflows it stays folded', () => {
    const long = (letter: string) => letter.repeat(60)
    const map = mapOf({
      sections: [section('flat', 'Flat'), section('outer', long('O')), section('deep', long('D'), 'outer', 3)],
      points: [...['1', '2', '3'].map((i) => point(`flat${i}`, i, 'flat')), point('p-deep', long('P'), 'deep')],
    })
    const tree = buildMindMap(map, labels)
    const deep = new Set([sectionNodeId('deep')])
    const width = layoutMindMap(tree, deep, measure).width * READABLE_SCALE
    expect(isNarrowMap(width)).toBe(false)
    expect(defaultFolds(tree, { width, height: 1000 }, measure)).toEqual(deep)
  })

  it('does not fold when the viewport has no area', () => {
    const tree = buildMindMap(foldingMap(), labels)
    expect(defaultFolds(tree, { width: 0, height: 0 }, measure).size).toBe(0)
    expect(defaultFolds(tree, { width: 1000, height: 0 }, measure).size).toBe(0)
  })

  it('never scales a layout above its natural size', () => {
    expect(fitScale({ width: 400, height: 300 }, { width: 800, height: 600 })).toBe(1)
    expect(fitScale({ width: 400, height: 300 }, { width: 200, height: 300 })).toBe(0.5)
    expect(READABLE_SCALE).toBeLessThanOrEqual(1)
  })
})

describe('layoutMindMap relations', () => {
  it('draws one relation when both ends are visible and keeps its right end inside the canvas', () => {
    const tree = buildMindMap(foldableMap(), labels)
    const layout = layoutMindMap(tree, new Set(), measure)
    const relations = layout.edges.filter((edge) => edge.kind !== 'tree')

    expect(relations).toHaveLength(2)
    const drawn = relations.find((edge) => edge.from === 'p-extra')!
    expect(relations.filter((edge) => edge.from === 'p-extra' && edge.to === 'p-intro')).toHaveLength(1)
    const coords = drawn.d.match(/-?[\d.]+/g)!.map(Number)
    const endX = coords[6]
    const midX = (coords[0] + 3 * coords[2] + 3 * coords[4] + coords[6]) / 8
    expect(endX).toBeLessThanOrEqual(layout.width)
    expect(midX).toBeLessThanOrEqual(layout.width)
  })

  it('caps an arc that a nearly level middle node would push far past the nodes', () => {
    const deepPoints = Array.from({ length: 60 }, (_, index) => point(`q${index}`, `q${index}`, 'c2'))
    const map = mapOf({
      sections: [section('s1', 'S1'), section('s2', 'S2'), section('c2', 'C2', 's2', 3)],
      points: [point('p1', 'p1', 's1'), ...deepPoints],
      edges: [requires('p1', 'q59')],
    })
    const tree = buildMindMap(map, labels)

    const withoutRelations = layoutMindMap(buildMindMap(mapOf({ ...map, edges: [] }), labels), new Set(), measure)
    const withRelations = layoutMindMap(tree, new Set(), measure)

    expect(withRelations.edges.filter((edge) => edge.kind !== 'tree')).toHaveLength(1)
    expect(withRelations.width).toBeLessThanOrEqual(withoutRelations.width * 2)
    expect(withRelations.width).toBeGreaterThan(withoutRelations.width)
  })
})
