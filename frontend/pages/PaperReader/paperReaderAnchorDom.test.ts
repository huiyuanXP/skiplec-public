import { cleanup, render, waitFor } from '@testing-library/react'
import { createElement, type ComponentProps } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MarkdownRenderer } from '../../components/MarkdownRenderer'
import { paperBlockSourceText } from '../../lib/paperReaderAnchor'
import type { MineruLayoutBlock } from '../../services/api/types'
import { createPaperAnchorIndex } from './paperReaderAnchorDom'

afterEach(cleanup)

const block = (id: string, text: string, extra: Partial<MineruLayoutBlock> = {}): MineruLayoutBlock => ({
  id,
  pageIndex: 0,
  type: 'text',
  bbox: [0, 0, 100, 100],
  text,
  ...extra,
})
const page = (html: string): HTMLElement => {
  const root = document.createElement('div')
  root.innerHTML = html
  return root
}
const p = (id: string, html: string) => `<p data-mineru-block-id="${id}">${html}</p>`
const tex = (source: string, shown = source) =>
  `<span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>${shown}</mi></mrow>` +
  `<annotation encoding="application/x-tex">${source}</annotation></semantics></math></span>` +
  `<span class="katex-html"><span>${shown}</span></span></span>`
const translated = (id: string, html: string) =>
  `<span data-mineru-injected="" data-mineru-translation-id="${id}"><br>${html}<button>Retranslate</button></span>`

/** The nth place where one text node holds `text`. */
const find = (root: Node, text: string, nth = 0): [Text, number] => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    for (let at = node.data.indexOf(text); at >= 0; at = node.data.indexOf(text, at + 1))
      if (nth-- === 0) return [node, at]
  }
  throw new Error(`"${text}" is not rendered`)
}
const select = (root: Node, from: string, to = from, nth = 0): Range => {
  const range = document.createRange()
  range.setStart(...find(root, from, nth))
  const [node, at] = find(root, to, from === to ? nth : 0)
  range.setEnd(node, at + to.length)
  return range
}
const around = (node: Node): Range => {
  const range = document.createRange()
  range.selectNode(node)
  return range
}

/** Anchors the range, checks that its restored place anchors the same, and reads the source it covers. */
const roundTrip = (
  root: HTMLElement,
  blocks: MineruLayoutBlock[],
  range: Range,
  translations: Record<string, string> = {},
) => {
  const index = createPaperAnchorIndex(root, blocks, translations)
  const anchor = index.anchorFromRange(range)
  if (!anchor) throw new Error('The selection has no anchor')
  const restored = index.rangeFromAnchor(anchor)
  if (!restored) throw new Error('The anchor has no range')
  expect(index.anchorFromRange(restored)).toEqual(anchor)
  const { start, end } = anchor
  const text = (id: string) =>
    start.part === 'translation'
      ? translations[id].trim()
      : paperBlockSourceText(blocks.find((item) => item.id === id)!)
  const covered = start.blockId === end.blockId && start.part === end.part
  return { anchor, restored, source: covered ? text(start.blockId).slice(start.offset, end.offset) : null }
}

describe('createPaperAnchorIndex', () => {
  const plain = 'The cell needs energy, and the cell makes energy from glucose.'

  it('anchors a selection by offsets in the block text', () => {
    const root = page(p('a', plain))
    const { anchor, restored } = roundTrip(root, [block('a', plain)], select(root, 'needs energy'))

    expect(anchor).toEqual({
      start: { blockId: 'a', part: 'source', offset: 9, text: 'needs energy, and the ce' },
      end: { blockId: 'a', part: 'source', offset: 21, text: 'The cell needs energy' },
    })
    expect(restored.toString()).toBe('needs energy')
  })

  it('restores the selected occurrence of a repeated word', () => {
    const root = page(p('a', plain))
    const { anchor, restored } = roundTrip(root, [block('a', plain)], select(root, 'energy', 'energy', 1))

    expect(anchor.start.offset).toBe(plain.lastIndexOf('energy'))
    expect(restored.startOffset).toBe(plain.lastIndexOf('energy'))
  })

  it('moves the ends inward past whitespace, notes and controls', () => {
    const root = page(
      `${p('a', ' Glucose enters. <button>Translate this</button><span data-mineru-note="">My note</span>')}<i data-mineru-transient="">Busy</i>`,
    )
    const index = createPaperAnchorIndex(root, [block('a', 'Glucose enters.')], {})
    const anchor = index.anchorFromRange(around(root.querySelector('p')!))!

    expect([anchor.start.offset, anchor.end.offset]).toEqual([0, 15])
    expect(index.rangeFromAnchor(anchor)!.toString()).toBe('Glucose enters.')
    expect(index.anchorFromRange(select(root, 'My note'))).toBeNull()
    expect(index.anchorFromRange(select(root, 'Busy'))).toBeNull()
    const caret = select(root, 'Glucose')
    caret.collapse()
    expect(index.anchorFromRange(caret)).toBeNull()
    expect(index.anchorFromRange(around(document.createElement('p').appendChild(new Text('elsewhere'))))).toBeNull()
  })

  it('maps emphasis and formulas to their Markdown source', () => {
    const source = '$x$ is **very** small when $x ^ { 2 } < \\alpha$ holds.'
    const root = page(p('a', `${tex('x')} is <strong>very</strong> small when ${tex('x^{2}&lt;\\alpha', 'x2')} holds.`))
    const blocks = [block('a', source)]

    expect(roundTrip(root, blocks, select(root, 'very', 'small')).source).toBe('very** small')
    const formula = root.querySelectorAll('.katex')[1]
    const part = document.createRange()
    part.selectNodeContents(formula.querySelector('.katex-html span')!)
    const inside = roundTrip(root, blocks, part)
    expect(inside.source).toBe('x ^ { 2 } < \\alpha')
    expect(inside.restored.cloneContents().querySelector('.katex')).not.toBeNull()
    expect(roundTrip(root, blocks, around(root.querySelector('p')!)).source).toBe(source.slice(1))
  })

  it('records each end of a selection across blocks in its own block', () => {
    const blocks = [block('a', 'Glucose enters the cell.'), block('b', 'Oxygen follows later.')]
    const root = page(p('a', blocks[0].text) + p('b', blocks[1].text))
    const { anchor, restored } = roundTrip(root, blocks, select(root, 'cell.', 'Oxygen'))

    expect(anchor.start).toMatchObject({ blockId: 'a', offset: 19 })
    expect(anchor.end).toMatchObject({ blockId: 'b', offset: 6 })
    expect(restored.toString()).toBe('cell.Oxygen')
  })

  it('aligns nested lists and a list block holding several items', () => {
    const blocks = [
      block('list', '1. Glycolysis splits glucose 2. The citric acid cycle runs', { type: 'list' }),
      block('inner', 'Pyruvate leaves the cytoplasm'),
    ]
    const root = page(
      '<ol data-mineru-block-id="list"><li>Glycolysis splits glucose' +
        '<ul><li data-mineru-block-id="inner">Pyruvate leaves the cytoplasm</li></ul></li>' +
        '<li>The citric acid cycle runs</li></ol>',
    )

    expect(roundTrip(root, blocks, select(root, 'splits')).source).toBe('splits')
    expect(roundTrip(root, blocks, select(root, 'leaves')).anchor.start).toMatchObject({ blockId: 'inner', offset: 9 })
    const second = roundTrip(root, blocks, select(root, 'citric'))
    expect([second.anchor.start.blockId, second.source]).toEqual(['list', 'citric'])
  })

  it('aligns a paragraph that merges the blocks around the matched one', () => {
    const blocks = [
      block('a', 'Cells break sugar down in'),
      block('b', 'several steps that release a large amount of energy, which'),
      block('c', 'the cell then stores as ATP.'),
      block('d', 'Another paragraph.'),
    ]
    const root = page(
      p(
        'b',
        blocks
          .slice(0, 3)
          .map(({ text }) => text)
          .join(' '),
      ) + p('d', blocks[3].text),
    )

    const { anchor, restored } = roundTrip(root, blocks, select(root, 'sugar', 'stores'))
    expect(anchor.start).toMatchObject({ blockId: 'a', offset: 12 })
    expect(anchor.end).toMatchObject({ blockId: 'c', offset: 20 })
    expect(restored.toString()).toMatch(/^sugar down .* stores$/)
  })

  it.each([
    ['unmarked', '<p>where the energy is conserved.</p>'],
    ['marked again', p('a', 'where the energy is conserved.')],
    ['marked again after another block', p('b', 'A figure note.') + p('a', 'where the energy is conserved.')],
  ])('aligns a block split by a display formula, its rest %s', (_, rest) => {
    const blocks = [
      block('a', 'The energy is given by E = m c ^ { 2 } where the energy is conserved.'),
      block('b', 'A figure note.'),
    ]
    const root = page(`${p('a', 'The energy is given by')}<div>${tex('E=mc^{2}')}</div>${rest}`)

    const { anchor, restored } = roundTrip(root, blocks, select(root, 'energy', 'energy', 1))
    expect(anchor.start).toMatchObject({ blockId: 'a', offset: blocks[0].text.lastIndexOf('energy') })
    expect(restored.startContainer.textContent).toContain('conserved')
    expect(roundTrip(root, blocks, around(root.querySelector('.katex')!)).source).toBe('E = m c ^ { 2 }')
  })

  it('finds passages saved without a container inside the one that now holds a split block', () => {
    const blocks = [
      block('z', 'The paragraph before it.'),
      block('a', 'We define E = m c ^ { 2 } and also p = m v where the energy is conserved.'),
    ]
    const translations = { a: '我们定义能量，它是守恒的。' }
    const before = p('z', blocks[0].text)
    const parts =
      `<p>We define</p><div>${tex('E=mc^{2}')}</div><p>and also</p><div>${tex('p=mv')}</div>` +
      '<p>where the energy is conserved.</p>'
    const translation = `<span data-mineru-injected="" data-mineru-translation-id="a">${translations.a}</span>`
    const saved = page(before + parts)
    const root = page(`${before}<div data-mineru-block-id="a" data-mineru-block-run="">${parts}${translation}</div>`)
    const savedIndex = createPaperAnchorIndex(saved, blocks, {})
    const index = createPaperAnchorIndex(root, blocks, translations)

    for (const pick of [
      (page: HTMLElement) => select(page, 'define', 'also'),
      (page: HTMLElement) => select(page, 'energy', 'conserved'),
      (page: HTMLElement) => around(page.querySelectorAll('.katex')[1]),
    ]) {
      const anchor = savedIndex.anchorFromRange(pick(saved))!
      expect(anchor).toMatchObject({ start: { blockId: 'a' }, end: { blockId: 'a' } })
      expect(index.anchorFromRange(pick(root))).toEqual(anchor)
      expect(index.rangeFromAnchor(anchor)!.toString()).toBe(savedIndex.rangeFromAnchor(anchor)!.toString())
    }
  })

  it('keeps an unmarked paragraph apart from the similar end of the block before it', () => {
    const blocks = [
      block('a', 'Morgan<sup>∗</sup> <sup>†</sup> author@example.test'),
      block('b', 'Casey cm@example.test'),
    ]
    const root = page(`${p('a', 'Morgan<sup>∗</sup> <sup>†</sup> author@example.test')}<p>Casey cm@example.test</p>`)

    expect(roundTrip(root, blocks, select(root, '†')).source).toBe('†')
    expect(roundTrip(root, blocks, select(root, 'author@example.test')).source).toBe('author@example.test')
    expect(roundTrip(root, blocks, select(root, 'cm@example.test')).anchor).toMatchObject({
      start: { blockId: 'b', offset: 6 },
      end: { blockId: 'b', offset: 21 },
    })
  })

  it('aligns text before the first marked block', () => {
    const blocks = [block('title', 'A Study of Cells'), block('a', 'Glucose enters the cell.')]
    const root = page(`<h1>A Study of Cells</h1>${p('a', blocks[1].text)}`)

    expect(roundTrip(root, blocks, select(root, 'Study')).anchor.start).toMatchObject({ blockId: 'title', offset: 2 })
  })

  it('keeps saved positions in the second of two repeated blocks on its own copy', () => {
    const blocks = [block('a', 'Proof.'), block('b', 'The first claim holds.'), block('c', 'Proof.')]
    const root = page(p('a', 'Proof.') + p('b', blocks[1].text) + p('c', 'Proof.'))
    const { anchor, restored } = roundTrip(root, blocks, select(root, 'Proof', 'Proof', 1))

    expect(anchor.start.blockId).toBe('c')
    expect(restored.startContainer).toBe(root.lastElementChild!.firstChild)
  })

  it('keeps saved positions when repeated blocks differ only in punctuation', () => {
    const blocks = [block('a', 'Proof.'), block('b', 'Proof')]
    const root = page(p('a', 'Proof.') + p('b', 'Proof'))
    const { anchor, restored } = roundTrip(root, blocks, select(root, 'Proof', 'Proof', 1))

    expect(anchor.start.blockId).toBe('b')
    expect(restored.startContainer).toBe(root.lastElementChild!.firstChild)
  })

  it('leaves text that no block holds without an anchor', () => {
    const blocks = [block('a', 'Glucose enters the cell.'), block('b', 'The membrane stays closed in the other state.')]
    const root = page(`${p('a', blocks[0].text)}<p>Something else that the reader added on this page.</p>`)
    const index = createPaperAnchorIndex(root, blocks, {})

    expect(index.anchorFromRange(select(root, 'Something', 'page.'))).toBeNull()
  })

  const table = block('t', 'Table 1: Net yield', {
    type: 'table',
    html: '<table><tr><th>Stage</th><th>Net yield</th></tr><tr><td>Glycolysis</td><td>2 <eq>x ^ { 2 }</eq></td></tr></table>',
  })
  const cells = (extra = '') =>
    `<table><tbody><tr><th>Stage</th><th>Net yield${extra}</th></tr><tr><td>Glycolysis</td><td>2 ${tex('x^{2}')}</td></tr></tbody></table>`

  it.each([
    ['inside a marked table', `<div data-mineru-block-id="t">${cells(translated('t:cell:0:1', '净产量'))}</div>`],
    ['in an unmarked table under its caption', p('t', table.text) + cells()],
    ['in an unmarked table above its caption', p('a', 'Glucose enters.') + cells() + p('t', table.text)],
  ])('aligns cells %s', (_, html) => {
    const root = page(html)
    const blocks = [block('a', 'Glucose enters.'), table]
    const translations = { 't:cell:0:1': '净产量' }

    const cell = select(root.querySelector('table')!, 'yield')
    expect(roundTrip(root, blocks, cell, translations)).toMatchObject({
      source: 'yield',
      restored: { startContainer: cell.startContainer },
    })
    expect(roundTrip(root, blocks, around(root.querySelector('table .katex')!), translations).source).toBe('x^{2}')
  })

  const tableSource = 'Table 1: Net yieldStageNetyieldGlycolysis2x^{2}'
  const intro = block('a', 'Glucose enters.')
  const closing = block('z', 'Oxygen follows.')
  const marked = `<div data-mineru-block-id="t">${cells()}</div>`
  const caption = p('t', table.text)
  const plainCaption = `<p>${table.text}</p>`

  it.each([
    ['above a marked table', caption + marked],
    ['above an unmarked table', caption + cells()],
    ['below a marked table', marked + caption],
    ['below an unmarked table', cells() + caption],
    ['without a block id above a marked table', plainCaption + marked],
    ['without a block id below a marked table', marked + plainCaption],
  ])('keeps a caption %s apart from cells with the same words', (_, html) => {
    const root = page(p('a', intro.text) + html + p('z', closing.text))
    const blocks = [intro, table, closing]
    const title = [...root.querySelectorAll('p')].find(({ textContent }) => textContent === table.text)!
    const places: Array<[Node, number]> = [
      [title, table.text.indexOf('yield')],
      [root.querySelector('table')!, tableSource.indexOf('yieldGlycolysis')],
    ]

    for (const [place, offset] of places) {
      const range = select(place, 'yield')
      const { anchor, restored, source } = roundTrip(root, blocks, range)
      expect([anchor.start.blockId, anchor.start.offset, source]).toEqual(['t', offset, 'yield'])
      expect(restored.startContainer).toBe(range.startContainer)
    }
    expect(roundTrip(root, blocks, around(title)).source).toBe(table.text)
    expect(roundTrip(root, blocks, around(root.querySelector('table')!)).source).toBe(
      tableSource.slice(table.text.length),
    )
    const across = roundTrip(root, blocks, select(root, 'enters', 'Oxygen')).anchor
    expect([across.start.blockId, across.end.blockId]).toEqual(['a', 'z'])
  })

  it('anchors a selection from a caption into the cells under it', () => {
    const root = page(caption + marked)
    const { restored, source } = roundTrip(root, [table], select(root, 'Net yield', 'Glycolysis'))

    expect(source).toBe('Net yieldStageNetyieldGlycolysis')
    expect(restored.toString()).toBe('Net yieldStageNet yieldGlycolysis')
  })

  it.each([
    ['marked', marked],
    ['unmarked', cells()],
  ])('covers the block whole for a selection from a %s table into the caption below it', (_, html) => {
    const root = page(p('a', intro.text) + html + caption + p('z', closing.text))
    const { restored, source } = roundTrip(root, [intro, table, closing], select(root, 'Glycolysis', 'Table 1'))

    expect(source).toBe(tableSource)
    expect(restored.startContainer).toBe(find(root, 'Stage')[0])
    expect(restored.endContainer).toBe(find(root, 'Table 1')[0])
    expect(restored.endOffset).toBe(table.text.length)
  })

  it('covers a table between its caption and its footnote', () => {
    const noted = { ...table, text: 'Table 1: Net yield Measured twice.' }
    const root = page(`${caption}${marked}<p>Measured twice.</p>`)
    const blocks = [noted]

    expect(roundTrip(root, blocks, select(root, 'twice')).source).toBe('twice')
    const { restored } = roundTrip(root, blocks, select(root, 'Glycolysis', 'Measured'))
    expect(restored.toString()).toMatch(/^Table 1.*Glycolysis.*Measured twice\.$/)
  })

  it('tells tables with the same caption apart by reading order', () => {
    const second = block('u', table.text, { type: 'table', html: '<table><tr><td>Citric acid</td></tr></table>' })
    const root = page(
      `${caption}${marked}${p('u', table.text)}<div data-mineru-block-id="u"><table><tr><td>Citric acid</td></tr></table></div>`,
    )
    const { anchor, restored } = roundTrip(root, [table, second], select(root.querySelectorAll('p')[1], 'Net yield'))

    expect(anchor.start.blockId).toBe('u')
    expect(restored.startContainer).toBe(root.querySelectorAll('p')[1].firstChild)
  })

  it('gives each unmarked table the block that holds its cells', () => {
    const second = block('u', '', { type: 'table', html: '<table><tr><td>Stage two</td><td>Krebs</td></tr></table>' })
    const root = page(
      `${p('a', intro.text)}${cells()}<table><tr><td>Stage two</td><td>Krebs</td></tr></table>${p('z', closing.text)}`,
    )
    const blocks = [intro, { ...table, text: '' }, second, closing]

    expect(roundTrip(root, blocks, select(root, 'Stage')).anchor.start).toMatchObject({ blockId: 't', offset: 0 })
    expect(roundTrip(root, blocks, select(root, 'Stage', 'Stage two', 1)).anchor.start.blockId).toBe('u')
    expect(roundTrip(root, blocks, select(root, 'Krebs')).anchor.start).toMatchObject({ blockId: 'u', offset: 8 })
  })

  it.each([
    ['picture', '<img data-mineru-block-id="f" src="f.png">'],
    ['picture without an id', '<img src="f.png">'],
    ['failed picture', '<span data-image-replacement="" data-mineru-block-id="f">Failed to load image</span>'],
    ['loading picture', '<div data-pdf-figure-placeholder="true"></div>'],
  ])('anchors a %s alone and together with text', (_, picture) => {
    const blocks = [block('a', 'Glucose enters.'), block('f', 'Figure 1: A cell', { type: 'image' })]
    const root = page(`${p('a', blocks[0].text)}<div>${picture}</div>${p('f', blocks[1].text)}`)
    const element = root.children[1].firstChild!

    const alone = roundTrip(root, blocks, around(element))
    expect([alone.anchor.start.blockId, alone.source]).toEqual(['f', '\uFFFC'])
    expect(alone.restored.cloneContents().childNodes).toHaveLength(1)
    const mixed = around(element)
    mixed.setEnd(...find(root, ': A cell'))
    expect(roundTrip(root, blocks, mixed).source).toBe('\uFFFCFigure 1')
    mixed.setStart(...find(root, 'enters'))
    mixed.setEndAfter(element)
    const across = roundTrip(root, blocks, mixed).anchor
    expect([across.start.blockId, across.end]).toMatchObject(['a', { blockId: 'f', offset: 1 }])
  })

  it('covers a caption rendered above its picture', () => {
    const blocks = [block('f', 'Figure 1: A cell', { type: 'image' }), block('a', 'Glucose enters.')]
    const root = page(`${p('f', blocks[0].text)}<p><img data-mineru-block-id="f"></p>${p('a', blocks[1].text)}`)
    const range = select(root, 'Figure')
    range.setEndAfter(root.querySelector('img')!)
    const { restored, source } = roundTrip(root, blocks, range)

    expect(source).toBe('\uFFFCFigure 1: A cell')
    expect(restored.toString()).toBe('Figure 1: A cell')
    expect(restored.cloneContents().querySelector('img')).not.toBeNull()
  })

  it('anchors selections in a translation and from the source into it', () => {
    const blocks = [block('a', 'Glucose enters.'), block('b', 'Oxygen follows.')]
    const translations = { a: ' 葡萄糖**进入**细胞。 ' }
    const root = page(
      p('a', `Glucose enters.${translated('a', '葡萄糖<strong>进入</strong>细胞。')}`) + p('b', blocks[1].text),
    )

    const inside = roundTrip(root, blocks, select(root, '进入', '细胞'), translations)
    expect([inside.anchor.start.part, inside.source]).toEqual(['translation', '进入**细胞'])
    const across = roundTrip(root, blocks, select(root, 'enters', '葡萄糖'), translations).anchor
    expect([across.start, across.end]).toMatchObject([
      { part: 'source', offset: 8 },
      { part: 'translation', blockId: 'a', offset: 3 },
    ])

    const untranslated = page(p('a', 'Glucose enters.') + p('b', blocks[1].text))
    expect(createPaperAnchorIndex(untranslated, blocks, {}).rangeFromAnchor(across)).toBeNull()
    expect(createPaperAnchorIndex(root, blocks, { a: '糖进入细胞。' }).rangeFromAnchor(across)).toBeNull()
  })

  it('restores the same text after the layout around it changes', () => {
    const blocks = [block('a', 'Glucose **quickly enters** the cell.'), block('b', 'Oxygen follows.')]
    const before = page(p('a', 'Glucose <strong>quickly enters</strong> the cell.') + p('b', blocks[1].text))
    const { anchor } = roundTrip(before, blocks, select(before, 'enters', 'Oxygen'))
    const after = page(
      `<section>${p('a', `Glucose <strong>quickly</strong> <strong>en<em>ters</em></strong> the cell.${translated('a', '葡萄糖')}<span data-mineru-injected="" data-mineru-note="">Recompose the cell</span>`)}</section>` +
        `<div>${p('b', `<mark>Oxygen</mark> follows.<button data-mineru-transient="">Translate</button>`)}</div>`,
    )
    const restored = createPaperAnchorIndex(after, blocks, { a: '葡萄糖' }).rangeFromAnchor(anchor)!

    expect(restored.startContainer).toBe(find(after, 'en', 0)[0])
    expect([restored.endContainer.textContent, restored.endOffset]).toEqual(['Oxygen', 6])
    expect(createPaperAnchorIndex(before, blocks, {}).rangeFromAnchor(anchor)!.toString()).toBe(
      'enters the cell.Oxygen',
    )
  })

  it('has no range for a block whose text changed', () => {
    const root = page(p('a', plain))
    const { anchor } = roundTrip(root, [block('a', plain)], select(root, 'glucose'))

    expect(
      createPaperAnchorIndex(root, [block('a', plain.replace('glucose', 'glycogen'))], {}).rangeFromAnchor(anchor),
    ).toBeNull()
    expect(createPaperAnchorIndex(root, [], {}).rangeFromAnchor(anchor)).toBeNull()
  })
})

describe('createPaperAnchorIndex on the rendered paper', () => {
  const blocks = [
    block('intro', 'Cells burn glucose, and the yield is x _ { 1 } = 3 0 per molecule of glucose.', {
      mathSpans: [{ type: 'inline_equation', text: 'x _ { 1 } = 3 0' }],
    }),
    block('eq', 'E = \\frac { a } { b }', {
      type: 'interline_equation',
      mathSpans: [{ type: 'interline_equation', text: 'E = \\frac { a } { b }' }],
    }),
    block('list', 'Glycolysis splits glucose in the cytoplasm The citric acid cycle runs in the matrix', {
      type: 'list',
    }),
    block('table', 'Table 1: Stage and yield', {
      type: 'table',
      html: '<table><tr><td>Stage</td><td>Yield <eq>x ^ { 2 }</eq></td></tr></table>',
    }),
    block('figure', 'Figure 1: The mitochondrion', { type: 'image', imagePath: 'images/f.png' }),
  ]
  const content = [
    '# Rendered paper',
    '',
    '<!-- page 1 -->',
    '',
    blocks[0].text,
    '',
    blocks[1].text,
    '',
    blocks[2].text,
  ].join('\n')
  const translations = { intro: '细胞燃烧葡萄糖，产量为 $x _ { 1 } = 3 0$。', list: '糖酵解', 'table:cell:0:0': '阶段' }
  const view = (props: Partial<ComponentProps<typeof MarkdownRenderer>> = {}) =>
    createElement(MarkdownRenderer, {
      content,
      baseImagePath: '/paper/',
      mineruBlocks: blocks,
      blockPerLine: true,
      ...props,
    })

  it('anchors List<T> values straight to their source offsets', async () => {
    const source = 'Use List<T> values in the map.'
    const codeBlock = block('code', source)
    const { container } = render(
      view({
        content: ['# Rendered paper', '', '<!-- page 1 -->', '', source].join('\n'),
        mineruBlocks: [codeBlock],
      }),
    )
    await waitFor(() => expect(container.querySelector('[data-mineru-block-id="code"]')).not.toBeNull())
    const { anchor, source: covered } = roundTrip(container, [codeBlock], select(container, 'List<T> values'))

    expect(anchor.start).toMatchObject({ blockId: 'code', offset: source.indexOf('List<T> values') })
    expect(covered).toBe('List<T> values')
  })

  it('keeps anchors while translations, notes and pins come and go', async () => {
    const { container, rerender } = render(view())
    await waitFor(() => expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(3))
    const places = [
      () => select(container, 'glucose', 'glucose', 1),
      () => select(container, 'yield is', 'per molecule'),
      () => around(container.querySelector('p .katex')!),
      () => around(container.querySelector('.katex-display')!),
      () => select(container, 'citric acid'),
      () => select(container.querySelector('table')!, 'Stage'),
      () => around(container.querySelector('table .katex')!),
      () => around(container.querySelector('img')!),
    ]
    const saved = places.map((place) => {
      const { anchor, restored } = roundTrip(container, blocks, place())
      return { anchor, text: restored.toString() }
    })
    expect(saved.map(({ anchor }) => anchor.start.blockId)).toEqual([
      'intro',
      'intro',
      'intro',
      'eq',
      'list',
      'table',
      'table',
      'figure',
    ])

    rerender(
      view({
        blockTranslations: translations,
        blockNotes: { intro: 'My note on glucose' },
        boardBlockIds: ['intro', 'list'],
        onRetranslateBlock: vi.fn(),
        clickTranslateBlockIds: ['figure'],
        onTranslateBlock: vi.fn(),
      }),
    )
    const index = createPaperAnchorIndex(container, blocks, translations)
    saved.slice(0, -1).forEach(({ anchor, text }) => {
      const restored = index.rangeFromAnchor(anchor)!
      expect(restored.toString()).toBe(text)
      expect(index.anchorFromRange(restored)).toEqual(anchor)
    })
    const translation = container.querySelector('[data-mineru-translation-id="intro"]')!
    const inside = roundTrip(container, blocks, around(translation), translations)
    expect(inside.source).toBe(translations.intro)
  })
})
