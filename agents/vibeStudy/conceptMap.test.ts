import { describe, expect, it } from 'vitest'
import { diagramIssue } from './diagramRules.ts'
import {
  alignMapToSteps,
  BRANCH_CANVAS_WIDTH,
  describeConceptMap,
  drawConceptMap,
  EXPLAIN_CANVAS_WIDTH,
  parseConceptMap,
  type ConceptBox,
  type ConceptMap,
} from './conceptMap.ts'

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface Point {
  x: number
  y: number
}

function mapOf(
  boxes: Array<[string, string, Partial<Omit<ConceptBox, 'id' | 'label'>>?]>,
  arrows: Array<[string, string]>,
): ConceptMap {
  return {
    boxes: boxes.map(([id, label, extra]) => ({ id, label, page: 1, key: false, ...extra })),
    arrows: arrows.map(([from, to]) => ({ from, to })),
  }
}

function attrOf(attrs: string, name: string): string {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs)
  return match?.[1] ?? match?.[2] ?? ''
}

function decodeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function withoutDefs(svg: string): string {
  return svg.replace(/<defs>[\s\S]*?<\/defs>/g, '')
}

function parseRects(svg: string): Rect[] {
  return [...withoutDefs(svg).matchAll(/<rect\b([^>]*)\/>/g)].map((match) => {
    const attrs = match[1] ?? ''
    return {
      x: Number(attrOf(attrs, 'x')),
      y: Number(attrOf(attrs, 'y')),
      width: Number(attrOf(attrs, 'width')),
      height: Number(attrOf(attrs, 'height')),
    }
  })
}

function parsePaths(svg: string): Point[][] {
  return [...withoutDefs(svg).matchAll(/<path\b([^>]*)\/>/g)].map((match) => {
    const d = attrOf(match[1] ?? '', 'd')
    const numbers = [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map((number) => Number(number[0]))
    const points: Point[] = []
    for (let index = 0; index + 1 < numbers.length; index += 2) {
      points.push({ x: numbers[index] ?? 0, y: numbers[index + 1] ?? 0 })
    }
    return points
  })
}

interface ParsedBox {
  x: number
  y: number
  width: number
  height: number
  rx: string
  style: string
  step: string | null
  fontSize: string
  textAttrs: string
  label: string
  lines: string[]
  spans: number
  textY: number
}

function parseBoxes(svg: string): ParsedBox[] {
  return [
    ...svg.matchAll(/<g([^>]*)><rect([^>]*)\/><text([^>]*)>([\s\S]*?)<\/text><\/g>/g),
  ].map((match) => {
    const groupAttrs = match[1] ?? ''
    const rectAttrs = match[2] ?? ''
    const textAttrs = match[3] ?? ''
    const inner = match[4] ?? ''
    const spans = [...inner.matchAll(/<tspan\b[^>]*>([\s\S]*?)<\/tspan>/g)].map((span) =>
      decodeXml((span[1] ?? '').replace(/<[^>]*>/g, '')),
    )
    return {
      x: Number(attrOf(rectAttrs, 'x')),
      y: Number(attrOf(rectAttrs, 'y')),
      width: Number(attrOf(rectAttrs, 'width')),
      height: Number(attrOf(rectAttrs, 'height')),
      rx: attrOf(rectAttrs, 'rx'),
      style: attrOf(rectAttrs, 'style'),
      step: attrOf(groupAttrs, 'data-step') || null,
      fontSize: attrOf(textAttrs, 'font-size'),
      textAttrs,
      label: decodeXml(inner.replace(/<[^>]*>/g, '')),
      lines: spans.length > 0 ? spans : [decodeXml(inner.replace(/<[^>]*>/g, ''))],
      spans: spans.length,
      textY: Number(attrOf(textAttrs, 'y')),
    }
  })
}

function firstBox(svg: string): ParsedBox {
  const box = parseBoxes(svg)[0]
  if (!box) throw new Error('The drawing has no labelled box')
  return box
}

function viewBox(svg: string): number[] {
  const match = /viewBox="([^"]+)"/.exec(svg)
  return (match?.[1] ?? '').trim().split(/\s+/).map(Number)
}

const LABEL_FONT_SIZE = 16
const LINE_PADDING = 16

function isWideCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  )
}

function estimatedWidth(text: string, fontSize: number): number {
  let width = 0
  for (const char of text) {
    width += isWideCodePoint(char.codePointAt(0) ?? 0) ? 16 : 8.5
  }
  return (width * fontSize) / LABEL_FONT_SIZE
}

function expectLabelFits(box: ParsedBox): void {
  const fontSize = Number(box.fontSize)
  const lineHeight = Math.max(1, Math.round(fontSize * 1.2))
  expect(box.lines.length * lineHeight).toBeLessThanOrEqual(box.height)
  for (const line of box.lines) {
    expect(estimatedWidth(line, fontSize)).toBeLessThanOrEqual(box.width - LINE_PADDING + 1e-6)
  }
}

function crossesRectInterior(a: Point, b: Point, rect: Rect): boolean {
  const left = rect.x
  const right = rect.x + rect.width
  const top = rect.y
  const bottom = rect.y + rect.height
  let low = -Infinity
  let high = Infinity
  const clipAxis = (start: number, delta: number, min: number, max: number): boolean => {
    if (delta === 0) return start > min && start < max
    const t1 = (min - start) / delta
    const t2 = (max - start) / delta
    low = Math.max(low, Math.min(t1, t2))
    high = Math.min(high, Math.max(t1, t2))
    return low < high
  }
  if (!clipAxis(a.x, b.x - a.x, left, right)) return false
  if (!clipAxis(a.y, b.y - a.y, top, bottom)) return false
  return Math.max(low, 0) < Math.min(high, 1)
}

describe('parseConceptMap', () => {
  it('reads single-quoted attributes in any order, paired arrows, entities and duplicate arrows', () => {
    const { map, issue } = parseConceptMap(
      `<arrow to='b' from="a"></arrow>
       <box key='true' page='2' id='a'> Linear &amp; <b>score</b> </box>
       <box id="b">MSE loss</box>
       <arrow from="a" to="b"/>
       <arrow from='b' to='a' />`,
    )

    expect(issue).toBeNull()
    expect(map).toEqual({
      boxes: [
        { id: 'a', label: 'Linear & score', page: 2, key: true },
        { id: 'b', label: 'MSE loss', page: 1, key: false },
      ],
      arrows: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
      ],
    })
  })

  it('keeps comparison signs and bare angle brackets in box labels while dropping inline markup tags', () => {
    const { map, issue } = parseConceptMap(
      `<box id="a">loss < 1 ⇒ y > 0</box>
       <box id="b"><b>MSE</b> loss</box>
       <box id="c">a < b</box>
       <box id="d">a<b</box>
       <arrow from="a" to="b"/>
       <arrow from="c" to="d"/>`,
    )

    expect(issue).toBeNull()
    expect(map?.boxes.map((box) => box.label)).toEqual([
      'loss < 1 ⇒ y > 0',
      'MSE loss',
      'a < b',
      'a<b',
    ])
  })

  it('keeps only the first key box and defaults invalid pages to 1', () => {
    const { map } = parseConceptMap(
      '<box id="a" key="TRUE" page="0">A</box><box id="b" key="true" page="abc">B</box><box id="c" page="4">C</box>' +
        '<arrow from="a" to="b"/><arrow from="b" to="c"/>',
    )

    expect(map?.boxes.map((box) => box.page)).toEqual([1, 1, 4])
    expect(map?.boxes.map((box) => box.key)).toEqual([true, false, false])
  })

  it('collapses label whitespace and caps a label at 60 characters', () => {
    const long = 'x'.repeat(70)
    const { map } = parseConceptMap(
      `<box id="a">  甲   乙\n丙  </box><box id="b">${long}</box><arrow from="a" to="b"/>`,
    )

    expect(map?.boxes[0]?.label).toBe('甲 乙 丙')
    expect(map?.boxes[1]?.label).toHaveLength(60)
  })

  it.each([
    ['fewer than 2 boxes', '<box id="a">A</box>', 'at least 2 boxes'],
    [
      'more than 12 boxes',
      Array.from({ length: 13 }, (_, index) => `<box id="b${index}">B${index}</box>`).join('') +
        '<arrow from="b0" to="b1"/>',
      'at most 12 boxes',
    ],
    ['a box without id', '<box>A</box><box id="b">B</box><arrow from="a" to="b"/>', 'no id'],
    ['a box without label', '<box id="a"></box><box id="b">B</box><arrow from="a" to="b"/>', 'no label'],
    [
      'duplicate ids',
      '<box id="a">A</box><box id="a">B</box><box id="b">C</box><arrow from="a" to="b"/>',
      'share the id',
    ],
    [
      'an arrow missing its target',
      '<box id="a">A</box><box id="b">B</box><arrow from="a"/>',
      'missing an endpoint',
    ],
    [
      'an arrow to an unknown box',
      '<box id="a">A</box><box id="b">B</box><arrow from="a" to="z"/>',
      'unknown box',
    ],
    [
      'an arrow from a box to itself',
      '<box id="a">A</box><box id="b">B</box><arrow from="a" to="a"/><arrow from="a" to="b"/>',
      'joins a box to itself',
    ],
    ['no arrows', '<box id="a">A</box><box id="b">B</box>', 'no arrows'],
  ])('reports %s', (_name, source, issueText) => {
    const { map, issue } = parseConceptMap(source)
    expect(map).toBeNull()
    expect(issue).toContain(issueText)
  })
})

describe('describeConceptMap', () => {
  it('lists arrows first and then boxes with no arrows', () => {
    const map = mapOf(
      [
        ['a', 'Linear score'],
        ['b', 'MSE loss'],
        ['c', 'Normal equation'],
        ['d', 'Unused idea'],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    )

    expect(describeConceptMap(map)).toBe('Linear score → MSE loss; MSE loss → Normal equation; Unused idea')
  })
})

describe('alignMapToSteps', () => {
  it('pairs a shorter step name with the closest box and moves the box to that step page', () => {
    const map = mapOf(
      [
        ['a', 'Normal equation θ = X†y', { page: 3 }],
        ['b', '映射 f: A→B', { page: 3 }],
        ['c', '映射复合 g∘f', { page: 3 }],
        ['d', 'Gradient descent', { page: 3 }],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
        ['c', 'd'],
      ],
    )
    const aligned = alignMapToSteps(map, ['Normal equation', '映射', '梯度下降'])

    expect(aligned.terms).toEqual(['Normal equation θ = X†y', '映射 f: A→B', '梯度下降'])
    expect(aligned.map.boxes.map((box) => box.page)).toEqual([1, 2, 3, 3])
    expect(aligned.map.boxes.map((box) => box.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(aligned.map.arrows).toEqual(map.arrows)
  })

  it('does not match a shorter Latin fragment inside a longer word', () => {
    const map = mapOf(
      [
        ['a', 'Linear model', { page: 1 }],
        ['b', 'Bias', { page: 1 }],
        ['c', 'Other', { page: 1 }],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    )
    const aligned = alignMapToSteps(map, ['Line', 'Bias'])

    expect(aligned.terms).toEqual(['Line', 'Bias'])
    expect(aligned.map.boxes.map((box) => box.page)).toEqual([1, 2, 1])
  })

  it('compares names after NFKC, lowercase and whitespace folding', () => {
    const map = mapOf(
      [
        ['a', 'Normal Equation', { page: 2 }],
        ['b', 'Other', { page: 1 }],
      ],
      [['a', 'b']],
    )
    const aligned = alignMapToSteps(map, ['  ＮＯＲＭＡＬ   equation  '])

    expect(aligned.terms).toEqual(['Normal Equation'])
    expect(aligned.map.boxes.map((box) => box.page)).toEqual([1, 1])
  })

  it('prefers an exact match over a prefixed label', () => {
    const map = mapOf(
      [
        ['a', 'Alpha model', { page: 1 }],
        ['b', 'Alpha', { page: 1 }],
        ['c', 'Other', { page: 1 }],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    )
    const aligned = alignMapToSteps(map, ['Alpha', 'Other'])

    expect(aligned.terms).toEqual(['Alpha', 'Other'])
    expect(aligned.map.boxes.map((box) => box.page)).toEqual([1, 1, 2])
  })

  it('clamps unmatched pages to the step count and keeps a box on page 1', () => {
    const map = mapOf(
      [
        ['a', 'A', { page: 9 }],
        ['b', 'B', { page: 7 }],
        ['c', 'C', { page: 5 }],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    )
    const aligned = alignMapToSteps(map, ['X', 'Y'])

    expect(aligned.terms).toEqual(['X', 'Y'])
    expect(aligned.map.boxes.map((box) => box.page)).toEqual([1, 2, 2])
  })

  it('gives a box to only the first duplicate step name', () => {
    const map = mapOf(
      [
        ['a', 'Alpha model', { page: 2 }],
        ['b', 'Beta', { page: 2 }],
      ],
      [['a', 'b']],
    )
    const aligned = alignMapToSteps(map, ['alpha', 'alpha'])

    expect(aligned.terms).toEqual(['Alpha model', 'alpha'])
    expect(aligned.map.boxes.map((box) => box.page)).toEqual([1, 2])
  })
})

describe('drawConceptMap', () => {
  it('lays out a linear chain as centered boxes with straight vertical arrows', () => {
    const map = mapOf(
      [
        ['a', 'Linear score'],
        ['b', 'MSE loss'],
        ['c', 'Normal equation'],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    )
    const svg = drawConceptMap(map, { paged: false })

    expect(diagramIssue(svg)).toBeNull()
    expect(svg).toContain(
      '<marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">',
    )
    expect(svg).toContain('style="fill:none;stroke:var(--vs-ink-2);stroke-width:1.5" marker-end="url(#arrow)"')
    expect(svg).not.toContain('data-step')

    const boxes = parseBoxes(svg)
    expect(boxes).toHaveLength(3)
    expect(boxes.every((box) => box.width === 220 && box.x === 70 && box.height === 52 && box.rx === '8')).toBe(true)
    expect(boxes.map((box) => box.y)).toEqual([12, 100, 188])
    expect(boxes.every((box) => box.style === 'fill:var(--vs-accent-soft);stroke:var(--vs-accent)')).toBe(true)
    expect(viewBox(svg)).toEqual([0, 0, 360, 252])

    const paths = parsePaths(svg)
    expect(paths).toEqual([
      [
        { x: 180, y: 64 },
        { x: 180, y: 100 },
      ],
      [
        { x: 180, y: 152 },
        { x: 180, y: 188 },
      ],
    ])
  })

  it('splits one source into two boxes on the next row sharing one horizontal level', () => {
    const map = mapOf(
      [
        ['a', 'Linear score'],
        ['b', 'MSE loss'],
        ['c', 'Normal equation'],
      ],
      [
        ['a', 'b'],
        ['a', 'c'],
      ],
    )
    const svg = drawConceptMap(map, { paged: false })

    expect(diagramIssue(svg)).toBeNull()
    const boxes = parseBoxes(svg)
    expect(boxes.map((box) => [box.x, box.width, box.y])).toEqual([
      [70, 220, 12],
      [24, 140, 100],
      [196, 140, 100],
    ])
    const paths = parsePaths(svg)
    expect(paths).toEqual([
      [
        { x: 180, y: 64 },
        { x: 180, y: 74 },
        { x: 94, y: 74 },
        { x: 94, y: 100 },
      ],
      [
        { x: 180, y: 64 },
        { x: 180, y: 74 },
        { x: 266, y: 74 },
        { x: 266, y: 100 },
      ],
    ])
  })

  it('routes a skipped row through the side channel and a back arrow above the first row', () => {
    const chain = mapOf(
      [
        ['a', 'A'],
        ['b', 'B'],
        ['c', 'C'],
        ['d', 'D'],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
        ['c', 'd'],
        ['a', 'd'],
      ],
    )
    const chainSvg = drawConceptMap(chain, { paged: false })
    expect(diagramIssue(chainSvg)).toBeNull()
    const chainPaths = parsePaths(chainSvg)
    expect(chainPaths).toHaveLength(4)
    expect(chainPaths[3]).toEqual([
      { x: 290, y: 38 },
      { x: 344, y: 38 },
      { x: 344, y: 258 },
      { x: 180, y: 258 },
      { x: 180, y: 280 },
    ])

    const loop = mapOf(
      [
        ['a', 'A'],
        ['b', 'B'],
        ['c', 'C'],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
        ['c', 'a'],
      ],
    )
    const loopSvg = drawConceptMap(loop, { paged: false })
    expect(diagramIssue(loopSvg)).toBeNull()
    const loopBoxes = parseBoxes(loopSvg)
    expect(loopBoxes.map((box) => box.y)).toEqual([36, 124, 212])
    const loopPaths = parsePaths(loopSvg)
    expect(loopPaths[2]).toEqual([
      { x: 290, y: 238 },
      { x: 344, y: 238 },
      { x: 344, y: 10 },
      { x: 180, y: 10 },
      { x: 180, y: 36 },
    ])
  })

  it('splits three boxes of one rank into two consecutive rows and uses the left channel for a left box', () => {
    const map = mapOf(
      [
        ['a', 'A'],
        ['b', 'B'],
        ['c', 'C'],
        ['d', 'D'],
      ],
      [
        ['a', 'd'],
        ['b', 'd'],
      ],
    )
    const svg = drawConceptMap(map, { paged: false })
    expect(diagramIssue(svg)).toBeNull()
    const boxes = parseBoxes(svg)
    expect(boxes.map((box) => [box.x, box.width, box.y])).toEqual([
      [24, 140, 12],
      [196, 140, 12],
      [70, 220, 100],
      [70, 220, 192],
    ])
    const paths = parsePaths(svg)
    expect(paths[0]?.slice(0, 3)).toEqual([
      { x: 24, y: 38 },
      { x: 16, y: 38 },
      { x: 16, y: 162 },
    ])
    expect(paths[1]?.slice(0, 3)).toEqual([
      { x: 336, y: 38 },
      { x: 344, y: 38 },
      { x: 344, y: 170 },
    ])
  })

  it('draws a same-row arrow straight between the facing sides', () => {
    const map = mapOf(
      [
        ['a', 'A'],
        ['b', 'B'],
      ],
      [['b', 'a']],
    )
    const svg = drawConceptMap(map, { paged: false })

    expect(diagramIssue(svg)).toBeNull()
    expect(parsePaths(svg)).toEqual([
      [
        { x: 196, y: 38 },
        { x: 164, y: 38 },
      ],
    ])
    expect(viewBox(svg)).toEqual([0, 0, 360, 76])
  })

  it('marks only the first key box and keeps default text color', () => {
    const { map } = parseConceptMap(
      '<box id="a" key="true">A</box><box id="b" key="true">B</box><arrow from="a" to="b"/>',
    )
    if (!map) throw new Error('Expected a valid concept map')
    const svg = drawConceptMap(map, { paged: false })
    const boxes = parseBoxes(svg)

    expect(boxes.map((box) => box.style)).toEqual([
      'fill:var(--vs-marker);stroke:var(--vs-ink-2)',
      'fill:var(--vs-accent-soft);stroke:var(--vs-accent)',
    ])
    expect(boxes.every((box) => !/fill|style/.test(box.textAttrs))).toBe(true)
  })

  it('wraps long English labels into two lines and keeps the original label text', () => {
    const label = 'Regularized least squares regression'
    const map = mapOf(
      [
        ['a', label],
        ['b', 'MSE loss'],
      ],
      [['a', 'b']],
    )
    const svg = drawConceptMap(map, { paged: false })
    const box = firstBox(svg)

    expect(diagramIssue(svg)).toBeNull()
    expect(box.spans).toBe(2)
    expect(box.fontSize).toBe('16')
    expect(box.label).toBe(label)
    expect(box.textY).toBeGreaterThan(box.y)
    expect(box.textY).toBeLessThan(box.y + box.height)
  })

  it('shrinks then wraps long Chinese labels into three lines', () => {
    const label = '线性回归模型通过最小化平方误差求解参数并预测目标值'
    expect(label.length).toBeGreaterThan(22)
    const map = mapOf(
      [
        ['a', label],
        ['b', '损失'],
      ],
      [['b', 'a']],
    )
    const svg = drawConceptMap(map, { paged: false })
    const box = firstBox(svg)

    expect(diagramIssue(svg)).toBeNull()
    expect(box.width).toBe(140)
    expect(box.spans).toBe(3)
    expect(box.fontSize).toBe('11')
    expect(box.label).toBe(label)
  })

  it('fits long hyphenated names and long Chinese names into single and double boxes', () => {
    const chinese40 = '线性回归模型通过最小化平方误差求解参数并预测目标值并评估泛化能力与稳定性并持续优化迭代'.slice(0, 40)
    expect(chinese40).toHaveLength(40)
    const longChinese = '学'.repeat(60)
    const longLatin = 'SupercalifragilisticexpialidociousSupercalifragilisticexpialidocious'.slice(0, 60)
    expect(longLatin).toHaveLength(60)

    const singleMapOf = (label: string): ConceptMap =>
      mapOf(
        [
          ['a', label],
          ['b', 'next'],
        ],
        [['a', 'b']],
      )
    const doubleMapOf = (label: string): ConceptMap =>
      mapOf(
        [
          ['a', label],
          ['b', 'side'],
          ['c', 'next'],
        ],
        [
          ['a', 'c'],
          ['b', 'c'],
        ],
      )

    for (const [label, width, expectTruncated] of [
      ['Softmax-Regression-Classification', 220, false],
      ['Softmax-Regression-Classification', 140, false],
      [chinese40, 220, false],
      [chinese40, 140, true],
      [longLatin, 220, false],
      [longLatin, 140, false],
      [longChinese, 220, true],
      [longChinese, 140, true],
    ] as const) {
      const map = width === 220 ? singleMapOf(label) : doubleMapOf(label)
      expect(map.boxes[0]?.label).toBe(label)
      const svg = drawConceptMap(map, { paged: false })
      expect(diagramIssue(svg)).toBeNull()
      const box = firstBox(svg)
      expect(box.width).toBe(width)
      expectLabelFits(box)
      if (expectTruncated) {
        expect(box.label.endsWith('…')).toBe(true)
        expect(label.startsWith(box.label.slice(0, -1))).toBe(true)
      } else {
        expect(box.label).toBe(label)
      }
    }
  })

  it('marks the root svg as a concept-map layout for paged and unpaged drawings', () => {
    const map = mapOf(
      [
        ['a', 'A'],
        ['b', 'B'],
      ],
      [['a', 'b']],
    )

    expect(drawConceptMap(map, { paged: false })).toMatch(/^<svg\b[^>]*\bdata-layout="concept-map"/)
    expect(drawConceptMap(map, { paged: true })).toMatch(/^<svg\b[^>]*\bdata-layout="concept-map"/)
  })

  it('writes page steps on boxes and arrows when paged', () => {
    const map = mapOf(
      [
        ['a', 'A', { page: 1 }],
        ['b', 'B', { page: 2 }],
        ['c', 'C', { page: 3 }],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
        ['a', 'c'],
      ],
    )
    const svg = drawConceptMap(map, { paged: true })

    expect(diagramIssue(svg)).toBeNull()
    expect(parseBoxes(svg).map((box) => box.step)).toEqual(['1', '2', '3'])
    const arrowSteps = [...svg.matchAll(/<g data-step="(\d+)"><path\b/g)].map((match) => match[1])
    expect(arrowSteps).toEqual(['2', '3', '3'])
  })

  it('escapes XML in labels', () => {
    const map = mapOf(
      [
        ['a', 'A & B < C'],
        ['b', 'D "E" \'F\''],
      ],
      [['a', 'b']],
    )
    const svg = drawConceptMap(map, { paged: false })

    expect(svg).toContain('A &amp; B &lt; C')
    expect(svg).toContain('D &quot;E&quot; &apos;F&apos;')
  })

  it('lays out the 480-wide branch canvas as 314-wide centered boxes with 240-center arrows', () => {
    const map = mapOf(
      [
        ['a', 'Linear score'],
        ['b', 'MSE loss'],
        ['c', 'Normal equation'],
      ],
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
    )
    const svg = drawConceptMap(map, { paged: false, width: BRANCH_CANVAS_WIDTH })

    expect(diagramIssue(svg)).toBeNull()
    const boxes = parseBoxes(svg)
    expect(boxes).toHaveLength(3)
    expect(boxes.every((box) => box.width === 314 && box.x === 83 && box.height === 52)).toBe(true)
    expect(boxes.map((box) => box.y)).toEqual([12, 100, 188])
    expect(viewBox(svg)).toEqual([0, 0, 480, 252])
    expect(parsePaths(svg)).toEqual([
      [
        { x: 240, y: 64 },
        { x: 240, y: 100 },
      ],
      [
        { x: 240, y: 152 },
        { x: 240, y: 188 },
      ],
    ])
  })

  it('splits one source into two 200-wide boxes on the 480-wide canvas with arrows touching each box edge', () => {
    const map = mapOf(
      [
        ['a', 'Linear score'],
        ['b', 'MSE loss'],
        ['c', 'Normal equation'],
      ],
      [
        ['a', 'b'],
        ['a', 'c'],
      ],
    )
    const svg = drawConceptMap(map, { paged: false, width: BRANCH_CANVAS_WIDTH })

    expect(diagramIssue(svg)).toBeNull()
    const boxes = parseBoxes(svg)
    expect(boxes.map((box) => [box.x, box.width, box.y])).toEqual([
      [83, 314, 12],
      [24, 200, 100],
      [256, 200, 100],
    ])
    const paths = parsePaths(svg)
    expect(paths).toEqual([
      [
        { x: 240, y: 64 },
        { x: 240, y: 74 },
        { x: 124, y: 74 },
        { x: 124, y: 100 },
      ],
      [
        { x: 240, y: 64 },
        { x: 240, y: 74 },
        { x: 356, y: 74 },
        { x: 356, y: 100 },
      ],
    ])
    const [firstTarget, secondTarget] = boxes.slice(1)
    expect(paths[0]?.[paths[0].length - 1]).toEqual({ x: 124, y: (firstTarget?.y ?? 0) })
    expect(paths[1]?.[paths[1].length - 1]).toEqual({ x: 356, y: (secondTarget?.y ?? 0) })
  })

  it('routes 480-wide detours through the 16 left and 464 right channels', () => {
    const map = mapOf(
      [
        ['a', 'A'],
        ['b', 'B'],
        ['c', 'C'],
        ['d', 'D'],
      ],
      [
        ['a', 'd'],
        ['b', 'd'],
      ],
    )
    const svg = drawConceptMap(map, { paged: false, width: BRANCH_CANVAS_WIDTH })

    expect(diagramIssue(svg)).toBeNull()
    const boxes = parseBoxes(svg)
    expect(boxes.map((box) => [box.x, box.width, box.y])).toEqual([
      [24, 200, 12],
      [256, 200, 12],
      [83, 314, 100],
      [83, 314, 192],
    ])
    const paths = parsePaths(svg)
    expect(paths[0]).toEqual([
      { x: 24, y: 38 },
      { x: 16, y: 38 },
      { x: 16, y: 162 },
      { x: 240, y: 162 },
      { x: 240, y: 192 },
    ])
    expect(paths[1]).toEqual([
      { x: 456, y: 38 },
      { x: 464, y: 38 },
      { x: 464, y: 170 },
      { x: 240, y: 170 },
      { x: 240, y: 192 },
    ])
  })
})

describe('concept map layout properties', () => {
  it('keeps boxes apart and arrows clear of boxes for 60 generated maps at 360 and 480', () => {
    let seed = 0x5eed1234
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x100000000
    }
    const labels = [
      'Linear score',
      'MSE loss',
      'Normal equation',
      'Gradient descent',
      '学习率',
      '正则化项与模型复杂度',
      'Regularized least squares regression',
      '特征向量',
      'θ vector',
    ]
    const latinPool = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_/0123456789'
    const chinesePool = '线性回归模型最小化平方误差求解参数预测目标值评估泛化能力稳定性特征向量矩阵'
    const randomLongLabel = (): string => {
      const length = 20 + Math.floor(random() * 41)
      const pool = random() < 0.5 ? latinPool : chinesePool
      let label = ''
      for (let index = 0; index < length; index += 1) {
        label += pool[Math.floor(random() * pool.length)] ?? ''
      }
      return label
    }

    for (const width of [EXPLAIN_CANVAS_WIDTH, BRANCH_CANVAS_WIDTH]) {
      seed = 0x5eed1234
      for (let trial = 0; trial < 30; trial += 1) {
        const count = 2 + Math.floor(random() * 11)
        const pages = 1 + Math.floor(random() * 5)
        const boxes = Array.from({ length: count }, (_, index) => {
          const label =
            random() < 0.5 ? (labels[Math.floor(random() * labels.length)] ?? 'Label') : randomLongLabel()
          const page = 1 + Math.floor(random() * pages)
          const key = index === Math.floor(random() * count)
          return `<box id="b${index}" page="${page}"${key ? ' key="true"' : ''}>${label}</box>`
        })
        const pairs = new Set<string>()
        const desired = Math.max(1, Math.floor(random() * (count * 2)))
        while (pairs.size < Math.min(desired, count * (count - 1))) {
          const from = Math.floor(random() * count)
          const to = Math.floor(random() * count)
          if (from !== to) pairs.add(`${from}:${to}`)
        }
        if (pairs.size === 0) pairs.add('0:1')
        const arrows = [...pairs].map((pair) => {
          const [from, to] = pair.split(':')
          return `<arrow from="b${from}" to="b${to}"/>`
        })
        const source = boxes.join('') + arrows.join('')
        const parsed = parseConceptMap(source)
        expect(parsed.issue).toBeNull()
        const map = parsed.map
        if (!map) throw new Error('Expected every generated map to parse')

        const svg = drawConceptMap(map, { paged: random() < 0.5, width })
        expect(diagramIssue(svg)).toBeNull()
        const [viewX, viewY, viewWidth = 0, viewHeight = 0] = viewBox(svg)
        expect(viewX).toBe(0)
        expect(viewY).toBe(0)
        expect(viewWidth).toBe(width)
        expect(viewHeight).toBeGreaterThan(0)

        const rects = parseRects(svg)
        expect(rects.length).toBe(count)
        for (const rect of rects) {
          expect(rect.x).toBeGreaterThanOrEqual(0)
          expect(rect.y).toBeGreaterThanOrEqual(0)
          expect(rect.x + rect.width).toBeLessThanOrEqual(viewWidth)
          expect(rect.y + rect.height).toBeLessThanOrEqual(viewHeight)
        }
        for (let first = 0; first < rects.length; first += 1) {
          for (let second = first + 1; second < rects.length; second += 1) {
            const a = rects[first]
            const b = rects[second]
            if (!a || !b) throw new Error('Missing generated rectangle')
            const overlap =
              a.x < b.x + b.width &&
              b.x < a.x + a.width &&
              a.y < b.y + b.height &&
              b.y < a.y + a.height
            expect(overlap).toBe(false)
          }
        }

        const drawnBoxes = parseBoxes(svg)
        expect(drawnBoxes).toHaveLength(count)
        for (const box of drawnBoxes) expectLabelFits(box)

        const paths = parsePaths(svg)
        expect(paths.length).toBe(map.arrows.length)
        for (const points of paths) {
          expect(points.length).toBeGreaterThanOrEqual(2)
          for (const point of points) {
            expect(point.x).toBeGreaterThanOrEqual(0)
            expect(point.x).toBeLessThanOrEqual(viewWidth)
            expect(point.y).toBeGreaterThanOrEqual(0)
            expect(point.y).toBeLessThanOrEqual(viewHeight)
          }
          for (let index = 0; index + 1 < points.length; index += 1) {
            const start = points[index]
            const end = points[index + 1]
            if (!start || !end) throw new Error('Missing path point')
            expect(start.x === end.x || start.y === end.y).toBe(true)
            for (const rect of rects) {
              expect(crossesRectInterior(start, end, rect)).toBe(false)
            }
          }
        }
      }
    }
  })
})
