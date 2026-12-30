import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PAPER_SORT_MODE,
  PAPER_SORT_MODES,
  mergePaperOrder,
  orderPaperDocuments,
  sortPapersInManualOrder,
} from './paperReaderLibrary'

const papers = [
  { id: 'a', title: 'Alpha', sortOrder: 2, mtime: 30 },
  { id: 'b', title: 'Beta', sortOrder: 0, mtime: 10 },
  { id: 'c', title: 'Gamma', sortOrder: 1, mtime: 20 },
]

describe('paper library ordering', () => {
  it('offers manual order beside recent first and name', () => {
    expect(PAPER_SORT_MODES).toEqual(['modified', 'name', 'manual'])
    expect(DEFAULT_PAPER_SORT_MODE).toBe('modified')
  })

  it('orders manual positions first and newest papers first when positions tie', () => {
    expect(sortPapersInManualOrder(papers).map((paper) => paper.id)).toEqual(['b', 'c', 'a'])
    expect(
      sortPapersInManualOrder([
        { id: 'old', sortOrder: 0, mtime: 1 },
        { id: 'new', sortOrder: 0, mtime: 5 },
        { id: 'first', sortOrder: 1, mtime: 2 },
      ]).map((paper) => paper.id),
    ).toEqual(['new', 'old', 'first'])
  })

  it('puts the visible items into their slots and leaves hidden items where they are', () => {
    expect(mergePaperOrder(['a', 'b', 'c', 'd'], ['c', 'a'])).toEqual(['c', 'b', 'a', 'd'])
    expect(mergePaperOrder(['a', 'b', 'c'], ['c'])).toEqual(['a', 'b', 'c'])
    expect(mergePaperOrder(['a', 'b', 'c'], [])).toEqual(['a', 'b', 'c'])
  })

  it('orders documents by id and appends documents the order does not mention', () => {
    expect(orderPaperDocuments(papers, ['c', 'a']).map((paper) => paper.id)).toEqual(['c', 'a', 'b'])
    expect(orderPaperDocuments(papers, ['missing', 'b']).map((paper) => paper.id)).toEqual(['b', 'a', 'c'])
  })
})
