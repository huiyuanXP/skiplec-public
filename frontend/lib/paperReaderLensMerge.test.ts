import { describe, expect, it } from 'vitest'
import type {
  PaperReaderAnchorPoint,
  PaperReaderSelectionAnchor,
} from './paperReaderAnchor'
import { mergeLensEdits, mergeLensText, sameLensValue } from './paperReaderLensMerge'
import {
  emptyPaperReaderLensWorkspace,
  type PaperReaderBoardItem,
  type PaperReaderLensWorkspace,
  type PaperReaderSelectionAnnotation,
} from './paperReaderLensWorkspace'

function anchor(offset = 0): PaperReaderSelectionAnchor {
  const point = (side: number): PaperReaderAnchorPoint => ({
    blockId: 'p1-b1',
    part: 'source',
    offset: offset + side,
    text: side === 0 ? 'start' : 'end',
  })
  return { start: point(0), end: point(4) }
}

function annotation(
  id: string,
  overrides: Partial<PaperReaderSelectionAnnotation> = {},
): PaperReaderSelectionAnnotation {
  return {
    id,
    anchor: anchor(),
    blockIds: ['p1-b1'],
    selectedText: 'claim',
    selectedHtml: '<p>claim</p>',
    noteText: 'note',
    color: 'yellow',
    createdAt: 1,
    ...overrides,
  }
}

function boardItem(id: string, overrides: Partial<PaperReaderBoardItem> = {}): PaperReaderBoardItem {
  return {
    id,
    blockId: 'p1-b1',
    kind: 'text',
    title: 'Block',
    text: 'same text',
    pageIndex: 0,
    createdAt: 1,
    ...overrides,
  }
}

function workspace(patch: Partial<PaperReaderLensWorkspace> = {}): PaperReaderLensWorkspace {
  return { ...emptyPaperReaderLensWorkspace(), ...patch }
}

describe('sameLensValue', () => {
  it('ignores key order and undefined-valued keys', () => {
    expect(sameLensValue({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true)
    expect(sameLensValue({ a: 1 }, { a: 1, b: undefined })).toBe(true)
    expect(sameLensValue({ a: 1, b: undefined }, { a: 1 })).toBe(true)
    expect(sameLensValue({ a: 1, b: undefined }, { a: 1, b: null })).toBe(false)
  })

  it('compares arrays in order and rejects different nested values', () => {
    expect(sameLensValue([1, { a: 2 }], [1, { a: 2 }])).toBe(true)
    expect(sameLensValue([1, 2], [2, 1])).toBe(false)
    expect(sameLensValue({ a: [1] }, { a: [1, 2] })).toBe(false)
    expect(sameLensValue(null, {})).toBe(false)
    expect(sameLensValue('x', 'x')).toBe(true)
  })
})

describe('mergeLensText', () => {
  it('takes local when local and stored match, and stored when local did not change', () => {
    expect(mergeLensText('base', 'same', 'same')).toBe('same')
    expect(mergeLensText('base', 'base', 'server edit')).toBe('server edit')
    expect(mergeLensText('base', '', 'base')).toBe('')
  })

  it('takes local when the server did not change, including local deletion', () => {
    expect(mergeLensText('base', 'local edit', 'base')).toBe('local edit')
    expect(mergeLensText('base', '', 'base')).toBe('')
  })

  it('treats an empty string as no text and takes the other side', () => {
    expect(mergeLensText('', '', 'server')).toBe('server')
    expect(mergeLensText('', 'local', '')).toBe('local')
    expect(mergeLensText('base', '', 'server edit')).toBe('server edit')
  })

  it('keeps the longer text when one trimmed text includes the other', () => {
    expect(mergeLensText('short', 'short', 'a short sentence')).toBe('a short sentence')
    expect(mergeLensText('short', 'a longer short sentence', 'short')).toBe('a longer short sentence')
    expect(mergeLensText('', 'server', 'server  ')).toBe('server')
  })

  it('joins both texts when both sides changed differently', () => {
    expect(mergeLensText('base', 'local edit', 'server edit')).toBe('server edit\n\nlocal edit')
  })
})

describe('mergeLensEdits', () => {
  it('keeps highlights added on both sides in stored order then local order', () => {
    const base = workspace()
    const local = workspace({ annotations: [annotation('local-1')] })
    const stored = workspace({ annotations: [annotation('stored-1')] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations.map((item) => item.id)).toEqual(['stored-1', 'local-1'])
  })

  it('keeps all highlights when the base is empty and both sides added several', () => {
    const base = emptyPaperReaderLensWorkspace()
    const local = workspace({ annotations: [annotation('local-1')] })
    const stored = workspace({ annotations: [annotation('stored-1'), annotation('stored-2')] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations.map((item) => item.id)).toEqual(['stored-1', 'stored-2', 'local-1'])
  })

  it('applies a local erase and keeps a highlight the server added meanwhile', () => {
    const gone = annotation('a1')
    const base = workspace({ annotations: [gone] })
    const local = workspace({ annotations: [] })
    const stored = workspace({ annotations: [gone, annotation('a2')] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations.map((item) => item.id)).toEqual(['a2'])
  })

  it('keeps the edited highlight when the other side deleted it', () => {
    const original = annotation('a1', { noteText: 'old' })
    const base = workspace({ annotations: [original] })

    const serverDeleted = mergeLensEdits(
      base,
      workspace({ annotations: [annotation('a1', { noteText: 'local edit' })] }),
      workspace({ annotations: [] }),
    )
    expect(serverDeleted.annotations).toEqual([annotation('a1', { noteText: 'local edit' })])

    const localDeleted = mergeLensEdits(
      base,
      workspace({ annotations: [] }),
      workspace({ annotations: [annotation('a1', { noteText: 'server edit' })] }),
    )
    expect(localDeleted.annotations).toEqual([annotation('a1', { noteText: 'server edit' })])
  })

  it('combines both texts when the same note block changed on both sides', () => {
    const base = workspace({ notes: { 'p1-b1': 'base note' } })
    const local = workspace({ notes: { 'p1-b1': 'local note' } })
    const stored = workspace({ notes: { 'p1-b1': 'server note' } })

    expect(mergeLensEdits(base, local, stored).notes).toEqual({
      'p1-b1': 'server note\n\nlocal note',
    })
  })

  it('keeps local and server edits to separate note blocks', () => {
    const base = workspace({ notes: { 'p1-b1': 'base' } })
    const local = workspace({ notes: { 'p1-b1': 'base', 'p2-b1': 'local block' } })
    const stored = workspace({ notes: { 'p1-b1': 'server edit' } })

    expect(mergeLensEdits(base, local, stored).notes).toEqual({
      'p1-b1': 'server edit',
      'p2-b1': 'local block',
    })
  })

  it('merges one highlight with both note texts when anchors match', () => {
    const base = workspace({ annotations: [annotation('a1', { noteText: 'old' })] })
    const local = workspace({ annotations: [annotation('a1', { noteText: 'local note' })] })
    const stored = workspace({ annotations: [annotation('a1', { noteText: 'server note' })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toHaveLength(1)
    expect(merged.annotations[0].noteText).toBe('server note\n\nlocal note')
  })

  it('keeps a local recolor when the server edited the note text', () => {
    const base = workspace({ annotations: [annotation('a1', { noteText: 'OLD' })] })
    const local = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: 'green' })] })
    const stored = workspace({ annotations: [annotation('a1', { noteText: 'NEW' })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toEqual([annotation('a1', { noteText: 'NEW', color: 'green' })])
  })

  it('takes the server recolor when local edited the note text', () => {
    const base = workspace({ annotations: [annotation('a1', { noteText: 'OLD' })] })
    const local = workspace({ annotations: [annotation('a1', { noteText: 'NEW' })] })
    const stored = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: 'green' })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toEqual([annotation('a1', { noteText: 'NEW', color: 'green' })])
  })

  it('keeps a local color erase when the server edited the note text', () => {
    const base = workspace({ annotations: [annotation('a1', { noteText: 'OLD' })] })
    const local = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: undefined })] })
    const stored = workspace({ annotations: [annotation('a1', { noteText: 'NEW' })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toEqual([annotation('a1', { noteText: 'NEW', color: undefined })])
  })

  it('takes a server color erase when local edited the note text', () => {
    const base = workspace({ annotations: [annotation('a1', { noteText: 'OLD' })] })
    const local = workspace({ annotations: [annotation('a1', { noteText: 'NEW' })] })
    const stored = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: undefined })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toEqual([annotation('a1', { noteText: 'NEW', color: undefined })])
  })

  it('takes the local color when both sides picked different colors', () => {
    const base = workspace({ annotations: [annotation('a1', { noteText: 'OLD' })] })
    const local = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: 'green' })] })
    const stored = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: 'blue' })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toEqual([annotation('a1', { noteText: 'OLD', color: 'green' })])
  })

  it('takes the picked color over an erase from either side', () => {
    const base = workspace({ annotations: [annotation('a1', { noteText: 'OLD' })] })
    const erased = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: undefined })] })
    const colored = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: 'green' })] })

    expect(mergeLensEdits(base, erased, colored).annotations).toEqual([
      annotation('a1', { noteText: 'OLD', color: 'green' }),
    ])
    expect(mergeLensEdits(base, colored, erased).annotations).toEqual([
      annotation('a1', { noteText: 'OLD', color: 'green' }),
    ])
  })

  it('applies the same color rule to a highlight added on both sides', () => {
    const empty = workspace()
    const green = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: 'green' })] })
    const blue = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: 'blue' })] })
    const erased = workspace({ annotations: [annotation('a1', { noteText: 'OLD', color: undefined })] })

    expect(mergeLensEdits(empty, green, blue).annotations).toEqual([
      annotation('a1', { noteText: 'OLD', color: 'green' }),
    ])
    expect(mergeLensEdits(empty, green, erased).annotations).toEqual([
      annotation('a1', { noteText: 'OLD', color: 'green' }),
    ])
    expect(mergeLensEdits(empty, erased, green).annotations).toEqual([
      annotation('a1', { noteText: 'OLD', color: 'green' }),
    ])
  })

  it('keeps both highlights with distinct ids when anchors differ', () => {
    const base = workspace({ annotations: [annotation('a1', { anchor: anchor(0), noteText: 'old' })] })
    const local = workspace({ annotations: [annotation('a1', { anchor: anchor(20), noteText: 'local' })] })
    const stored = workspace({ annotations: [annotation('a1', { anchor: anchor(40), noteText: 'server' })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toHaveLength(2)
    expect(merged.annotations[0]).toEqual(annotation('a1', { anchor: anchor(40), noteText: 'server' }))
    expect(merged.annotations[1].id).not.toBe('a1')
    expect(merged.annotations[1].id.startsWith('a1-')).toBe(true)
    expect(new Set(merged.annotations.map((item) => item.id)).size).toBe(2)
  })

  it('truncates a long annotation id before inserting the new id parts', () => {
    const longId = 'x'.repeat(190)
    const base = workspace({ annotations: [annotation(longId, { anchor: anchor(0), noteText: 'old' })] })
    const local = workspace({ annotations: [annotation(longId, { anchor: anchor(20), noteText: 'local' })] })
    const stored = workspace({ annotations: [annotation(longId, { anchor: anchor(40), noteText: 'server' })] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.annotations).toHaveLength(2)
    expect(merged.annotations[1].id.startsWith(`${'x'.repeat(150)}-`)).toBe(true)
    expect(merged.annotations[1].id.length).toBeLessThanOrEqual(200)
  })

  it('merges handoff tags as a set', () => {
    const base = workspace({ handoff: { tags: ['a', 'b'], remarks: 'old' } })
    const local = workspace({ handoff: { tags: ['a', 'c'], remarks: 'old' } })
    const stored = workspace({ handoff: { tags: ['a', 'b', 'd'], remarks: 'old' } })

    expect(mergeLensEdits(base, local, stored).handoff).toEqual({ tags: ['a', 'd', 'c'], remarks: 'old' })
  })

  it('takes stored tags when local did not touch them and local tags when the server did not', () => {
    const base = workspace({ handoff: { tags: ['a'], remarks: '' } })
    const untouched = mergeLensEdits(
      base,
      workspace({ handoff: { tags: ['a'], remarks: '' } }),
      workspace({ handoff: { tags: ['a', 'b'], remarks: '' } }),
    )
    expect(untouched.handoff.tags).toEqual(['a', 'b'])

    const serverUntouched = mergeLensEdits(
      base,
      workspace({ handoff: { tags: ['a', 'c'], remarks: '' } }),
      workspace({ handoff: { tags: ['a'], remarks: '' } }),
    )
    expect(serverUntouched.handoff.tags).toEqual(['a', 'c'])
  })

  it('moves handoff tags past twelve into remarks', () => {
    const base = workspace({ handoff: { tags: [], remarks: 'keep' } })
    const manyTags = Array.from({ length: 14 }, (_, index) => `t${index + 1}`)
    const local = workspace({ handoff: { tags: manyTags, remarks: 'keep' } })
    const stored = workspace({ handoff: { tags: [], remarks: 'keep' } })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.handoff.tags).toEqual(manyTags.slice(0, 12))
    expect(merged.handoff.remarks).toBe('keep\nt13, t14')
  })

  it('skips a locally added board item duplicating a stored block and text', () => {
    const base = workspace()
    const local = workspace({ board: [boardItem('local-1')] })
    const stored = workspace({ board: [boardItem('stored-1')] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.board.map((item) => item.id)).toEqual(['stored-1'])
  })

  it('keeps local board order and appends stored-only items when local reordered', () => {
    const a = boardItem('a', { blockId: 'b1', text: 'one' })
    const b = boardItem('b', { blockId: 'b2', text: 'two' })
    const d = boardItem('d', { blockId: 'b3', text: 'three' })
    const base = workspace({ board: [a, b] })
    const local = workspace({ board: [b, a] })
    const stored = workspace({ board: [a, b, d] })

    const merged = mergeLensEdits(base, local, stored)

    expect(merged.board.map((item) => item.id)).toEqual(['b', 'a', 'd'])
  })

  it('takes local for a board item both sides edited', () => {
    const base = workspace({ board: [boardItem('a', { text: 'old' })] })
    const local = workspace({ board: [boardItem('a', { text: 'local' })] })
    const stored = workspace({ board: [boardItem('a', { text: 'server' })] })

    expect(mergeLensEdits(base, local, stored).board).toEqual([boardItem('a', { text: 'local' })])
  })

  it('does not modify any input workspace', () => {
    const base = workspace({
      notes: { 'p1-b1': 'base' },
      annotations: [annotation('a1', { anchor: anchor(0), noteText: 'old' })],
      board: [boardItem('b1')],
      handoff: { tags: ['a'], remarks: 'base remarks' },
    })
    const local = workspace({
      notes: { 'p1-b1': 'local' },
      annotations: [annotation('a1', { anchor: anchor(20), noteText: 'local' })],
      board: [boardItem('b1', { text: 'local text' })],
      handoff: { tags: ['a', 'c'], remarks: 'local remarks' },
    })
    const stored = workspace({
      notes: { 'p1-b1': 'server' },
      annotations: [annotation('a1', { anchor: anchor(40), noteText: 'server' })],
      board: [boardItem('b1', { text: 'server text' })],
      handoff: { tags: ['a', 'b'], remarks: 'server remarks' },
    })
    const before = JSON.stringify({ base, local, stored })

    const merged = mergeLensEdits(base, local, stored)

    expect(JSON.stringify({ base, local, stored })).toBe(before)
    expect(merged).not.toBe(base)
    expect(merged.notes).not.toBe(local.notes)
    expect(merged.handoff).not.toBe(stored.handoff)
  })
})
