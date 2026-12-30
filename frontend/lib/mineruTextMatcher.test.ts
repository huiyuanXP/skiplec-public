import { describe, expect, it } from 'vitest'
import type { MineruLayoutBlock } from '../services/api/types'
import {
  assignListItemBlocks,
  createMineruMatcher,
  findListMineruBlocks,
  findMatchingMineruBlock,
} from './mineruTextMatcher'

function block(id: string, text: string, type = 'text'): MineruLayoutBlock {
  return { id, pageIndex: Number(id.slice(1).split('-')[0]) || 0, type, bbox: [0, 0, 10, 10], text }
}

describe('mineruTextMatcher', () => {
  it('matches a bare formula block when whitespace differs from the rendered formula', () => {
    const heading = block('p2-b8', '3.1 Forward process and L _ { T }', 'title')

    expect(findMatchingMineruBlock('3.1 Forward process and L_{T}', createMineruMatcher([heading]))).toBe(heading)
  })

  it('does not attach a block to a paragraph that holds only a fragment of it', () => {
    const heading = block('p2-b6', '3.2 Attention', 'title')

    expect(findMatchingMineruBlock('attention', createMineruMatcher([heading]))).toBeNull()
  })

  it('matches block text with HTML superscript tags against rendered text', () => {
    const author = block('p0-b10', 'Alex Morgan<sup>∗</sup> <sup>‡</sup> author@example.test')
    const footnote = block(
      'p12-b14',
      '<sup>13</sup>https://cloudplatform.googleblog.com/2018/06/Cloud- TPU-now-offers-preemptible-pricing-and-global availability.html',
    )
    const matcher = createMineruMatcher([author, footnote])

    expect(
      findMatchingMineruBlock('Alex Morgan∗ ‡ author@example.test', matcher),
    ).toBe(author)
    expect(
      findMatchingMineruBlock(
        '13https://cloudplatform.googleblog.com/2018/06/Cloud- TPU-now-offers-preemptible-pricing-and-global availability.html',
        matcher,
      ),
    ).toBe(footnote)
  })

  it('ignores whitespace in list block comparisons', () => {
    const list = block(
      'p0-list',
      'Glycolysis L _ { T } splits glucose The citric acid cycle runs in the matrix',
      'list',
    )
    const matcher = createMineruMatcher([list])

    expect(
      findListMineruBlocks(
        ['Glycolysis L_{T} splits glucose', 'The citric acid cycle runs in the matrix'],
        matcher,
      ),
    ).toEqual([list])
    expect(
      assignListItemBlocks(
        ['Glycolysis L_{T} splits glucose', 'The citric acid cycle runs in the matrix'],
        [list],
      ),
    ).toEqual(['p0-list', 'p0-list'])
  })
})
