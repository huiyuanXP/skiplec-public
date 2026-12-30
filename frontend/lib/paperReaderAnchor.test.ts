import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { MineruLayoutBlock } from '../services/api/types'
import {
  anchorPointMatches,
  createAnchorPoint,
  isPaperAnchor,
  isPaperAnchorLost,
  paperAnchorKey,
  paperBlockSourceText,
  type PaperReaderSelectionAnchor,
} from './paperReaderAnchor'
import { normalizePaperReaderLensWorkspace } from './paperReaderLensWorkspace'

interface SharedCases {
  blocks: Array<{ name: string; block: Pick<MineruLayoutBlock, 'id' | 'type' | 'text' | 'html'>; source: string }>
  points: Array<{ name: string; source: string; side: 'start' | 'end'; offset: number; text: string }>
}

const shared = JSON.parse(
  readFileSync(resolve(process.cwd(), 'backend/tests/paper_reader/fixtures/annotation_source_text.json'), 'utf8'),
) as SharedCases

function layoutBlock(fields: Pick<MineruLayoutBlock, 'id' | 'type' | 'text' | 'html'>): MineruLayoutBlock {
  return { pageIndex: 0, bbox: [0, 0, 1, 1], ...fields }
}

const SOURCE = 'Attention is all you need for this task.'
const TRANSLATION = '完成这项任务只需要注意力。'
const blocksById = new Map([['b1', layoutBlock({ id: 'b1', type: 'text', text: SOURCE })]])

const sourceAnchor: PaperReaderSelectionAnchor = {
  start: createAnchorPoint('b1', 'source', SOURCE, 10, 'start'),
  end: createAnchorPoint('b1', 'source', SOURCE, 25, 'end'),
}
const translationAnchor: PaperReaderSelectionAnchor = {
  start: createAnchorPoint('b1', 'translation', TRANSLATION, 2, 'start'),
  end: createAnchorPoint('b1', 'translation', TRANSLATION, 6, 'end'),
}

describe('shared anchor contract', () => {
  it.each(shared.blocks)('reads the source text of a block: $name', ({ block, source }) => {
    expect(paperBlockSourceText(layoutBlock(block))).toBe(source)
  })

  it.each(shared.points)('stores the text next to a point: $name', ({ source, side, offset, text }) => {
    const point = createAnchorPoint('b1', 'source', source, offset, side)

    expect(point).toEqual({ blockId: 'b1', part: 'source', offset, text })
    expect(anchorPointMatches(point, source, side)).toBe(true)
  })
})

describe('anchorPointMatches', () => {
  it('rejects text that moved and an offset beyond the text', () => {
    expect(anchorPointMatches(sourceAnchor.start, `The ${SOURCE}`, 'start')).toBe(false)
    expect(anchorPointMatches({ blockId: 'b1', part: 'source', offset: 9, text: '' }, 'short', 'start')).toBe(false)
  })
})

describe('isPaperAnchorLost', () => {
  it('keeps an anchor whose source text is unchanged', () => {
    expect(isPaperAnchorLost(sourceAnchor, blocksById, {})).toBe(false)
  })

  it('reports a missing anchor', () => {
    expect(isPaperAnchorLost(null, blocksById, {})).toBe(true)
  })

  it.each(['start', 'end'] as const)('reports a source block that is gone at the %s', (side) => {
    const anchor = { ...sourceAnchor, [side]: { ...sourceAnchor[side], blockId: 'gone' } }

    expect(isPaperAnchorLost(anchor, blocksById, {})).toBe(true)
  })

  it.each(['start', 'end'] as const)('reports source text that differs at the %s', (side) => {
    const anchor = { ...sourceAnchor, [side]: { ...sourceAnchor[side], text: 'something else' } }

    expect(isPaperAnchorLost(anchor, blocksById, {})).toBe(true)
  })

  it('compares a translation point with the trimmed translation', () => {
    expect(isPaperAnchorLost(translationAnchor, blocksById, { b1: `\n${TRANSLATION} ` })).toBe(false)
  })

  it.each(['start', 'end'] as const)('reports a translation that differs at the %s', (side) => {
    const anchor = { ...translationAnchor, [side]: { ...translationAnchor[side], text: '别的译文' } }

    expect(isPaperAnchorLost(anchor, blocksById, { b1: TRANSLATION })).toBe(true)
  })

  it('keeps the anchor while the translation is absent', () => {
    expect(isPaperAnchorLost(translationAnchor, blocksById, {})).toBe(false)
    expect(isPaperAnchorLost(translationAnchor, blocksById, { b1: ' ' })).toBe(false)
  })
})

describe('paperAnchorKey', () => {
  it('depends on block, part and offset only', () => {
    const otherText = { ...sourceAnchor, start: { ...sourceAnchor.start, text: 'other' } }
    const otherOffset = { ...sourceAnchor, start: { ...sourceAnchor.start, offset: 11 } }
    const otherPart = { ...sourceAnchor, start: { ...sourceAnchor.start, part: 'translation' as const } }

    expect(paperAnchorKey(otherText)).toBe(paperAnchorKey(sourceAnchor))
    expect(paperAnchorKey(otherOffset)).not.toBe(paperAnchorKey(sourceAnchor))
    expect(paperAnchorKey(otherPart)).not.toBe(paperAnchorKey(sourceAnchor))
  })
})

const malformedAnchors: Array<[string, unknown]> = [
  ['null', null],
  ['a missing end', { start: sourceAnchor.start }],
  ['points without a block', { start: { offset: 3 }, end: { offset: 9 } }],
  ['an empty block id', { ...sourceAnchor, start: { ...sourceAnchor.start, blockId: '' } }],
  ['an unknown part', { ...sourceAnchor, start: { ...sourceAnchor.start, part: 'summary' } }],
  ['a negative offset', { ...sourceAnchor, end: { ...sourceAnchor.end, offset: -1 } }],
  ['a fractional offset', { ...sourceAnchor, end: { ...sourceAnchor.end, offset: 1.5 } }],
  ['a missing text', { ...sourceAnchor, end: { ...sourceAnchor.end, text: undefined } }],
]

describe('anchor validation', () => {
  function normalizeAnnotation(anchor: unknown) {
    const annotation = {
      id: 'a1',
      anchor,
      blockIds: ['b1'],
      selectedText: 'is all you need',
      selectedHtml: '<p>is all you need</p>',
      noteText: 'key claim',
      color: 'yellow',
      createdAt: 1,
    }
    return { annotation, normalized: normalizePaperReaderLensWorkspace({ annotations: [annotation] }).annotations }
  }

  it.each([sourceAnchor, translationAnchor])('keeps a well-formed anchor as it is', (anchor) => {
    const { annotation, normalized } = normalizeAnnotation(anchor)

    expect(isPaperAnchor(anchor)).toBe(true)
    expect(normalized).toEqual([annotation])
  })

  it.each(malformedAnchors)('keeps the annotation and clears its anchor for %s', (_name, anchor) => {
    const { annotation, normalized } = normalizeAnnotation(anchor)

    expect(isPaperAnchor(anchor)).toBe(false)
    expect(normalized).toEqual([{ ...annotation, anchor: null }])
  })
})
