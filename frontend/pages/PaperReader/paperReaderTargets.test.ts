import { describe, expect, it, vi } from 'vitest'
import type { MineruLayoutBlock } from '../../services/api/types'
import {
  renderedBlockRange,
  resolvePaperTargetFromEvent,
  selectedPaperBlockIds,
} from './paperReaderTargets'

describe('renderedBlockRange', () => {
  const rootWith = (html: string) => {
    const root = document.createElement('div')
    root.innerHTML = html
    return root
  }

  it('stays on the first element when the same text repeats elsewhere', () => {
    const root = rootWith('<p data-mineru-block-id="w">where</p><p>A long derivation.</p><p data-mineru-block-id="w">where</p>')

    expect(renderedBlockRange(root, 'w')?.toString()).toBe('where')
  })
})

describe('selectedPaperBlockIds', () => {
  const blocksById = new Map(
    ['a', 'b', 'c', 'outer', 'inner'].map((id) => [id, { id } as MineruLayoutBlock] as const),
  )

  /** A rendered paper, detached so ranges resolve against it alone. */
  const rootWith = (html: string) => {
    const root = document.createElement('div')
    root.innerHTML = html
    return root
  }

  const rangeOver = (from: Node, to: Node) => {
    const range = document.createRange()
    range.setStart(from, 0)
    range.setEnd(to, to.textContent!.length)
    return range
  }

  const textOf = (root: Element, selector: string) => root.querySelector(selector)!.firstChild!

  it('reads only the block holding the selection', () => {
    const root = rootWith(
      '<p data-mineru-block-id="a"><em>one</em></p>' +
        '<p data-mineru-block-id="b"><em data-mineru-block-id="unknown">two</em> <span>words</span></p>' +
        '<p data-mineru-block-id="c"><em>three</em></p>',
    )
    const paragraph = root.querySelector('[data-mineru-block-id="b"]')!
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    const intersects = vi.spyOn(range, 'intersectsNode')

    expect(selectedPaperBlockIds(root, range, blocksById)).toEqual(['b'])
    expect(intersects.mock.calls.every(([node]) => paragraph.contains(node))).toBe(true)
  })

  it('returns blocks crossed by a selection in document order, leaving unknown ids out', () => {
    const root = rootWith(
      '<p data-mineru-block-id="a">one</p><p data-mineru-block-id="unknown">skip</p>' +
        '<p data-mineru-block-id="b">two</p><p data-mineru-block-id="c">three</p>',
    )

    const range = rangeOver(textOf(root, '[data-mineru-block-id="a"]'), textOf(root, '[data-mineru-block-id="b"]'))

    expect(selectedPaperBlockIds(root, range, blocksById)).toEqual(['a', 'b'])
  })

  it('returns the outer block before the nested one', () => {
    const root = rootWith(
      '<ul><li data-mineru-block-id="outer">top<ul><li data-mineru-block-id="inner">nested</li></ul></li></ul>',
    )
    const nested = textOf(root, '[data-mineru-block-id="inner"]')

    expect(selectedPaperBlockIds(root, rangeOver(nested, nested), blocksById)).toEqual(['outer', 'inner'])
  })

  it('splits a list shared by several blocks', () => {
    const root = rootWith(
      '<ul><li data-mineru-block-id="a">one</li><li data-mineru-block-id="a">two</li><li data-mineru-block-id="b">three</li></ul>',
    )
    const [first, second, third] = Array.from(root.querySelectorAll('li'), (item) => item.firstChild!)

    expect(selectedPaperBlockIds(root, rangeOver(first, second), blocksById)).toEqual(['a'])
    expect(selectedPaperBlockIds(root, rangeOver(second, third), blocksById)).toEqual(['a', 'b'])
  })
})

describe('resolvePaperTargetFromEvent', () => {
  it('selects a paper figure when its previewable image is a role button', () => {
    const block: MineruLayoutBlock = {
      id: 'p0-fig1',
      pageIndex: 0,
      type: 'image',
      bbox: [0, 0, 100, 100],
      text: 'Figure 1',
    }
    const blocks = new Map([[block.id, block]])
    const root = document.createElement('div')
    root.innerHTML = '<figure data-mineru-block-id="p0-fig1"><img role="button" tabindex="0" alt="Figure 1"></figure>'
    const image = root.querySelector('img')
    if (!image) throw new Error('image missing')

    expect(resolvePaperTargetFromEvent(image, root, blocks)?.blockId).toBe('p0-fig1')
  })
})
