import { describe, expect, it } from 'vitest'
import type { OutlineChapterDoc, OutlineDoc } from '../../services/api'
import {
  addChapterAfter,
  canAddChapterAfter,
  deleteChapter,
  mergeWithNext,
  moveChapter,
  outlineHasBlankTitle,
  renameChapter,
} from './outlineEdit'

const chapter = (id: number, title: string, slides: number[], extra: Partial<OutlineChapterDoc> = {}) => ({
  id,
  title,
  summary: `about ${title}`,
  slide_keys: slides.map((n) => `aaaa0000_${String(n).padStart(3, '0')}`),
  context_keys: [],
  time_range: null,
  max_chars: 3000,
  refers_to: [],
  ...extra,
})

const outline = (chapters: OutlineChapterDoc[], skipped: string[] = []): OutlineDoc => ({
  lecture_title: 'Lecture',
  summary: '',
  glossary: [],
  chapters,
  skipped_keys: skipped,
})

const base = () => outline([chapter(1, 'Intro', [1, 2]), chapter(2, 'Graphs', [3, 4]), chapter(3, 'Trees', [5, 6])])
const titles = (doc: OutlineDoc) => doc.chapters.map((c) => c.title)

describe('outline editing', () => {
  it('renames one chapter and leaves the rest untouched', () => {
    const doc = renameChapter(base(), 2, 'Graph theory')
    expect(titles(doc)).toEqual(['Intro', 'Graph theory', 'Trees'])
    expect(doc.chapters[1].slide_keys).toEqual(base().chapters[1].slide_keys)
  })

  it('moves a chapter to a new position and keeps every slide with its chapter', () => {
    const doc = moveChapter(base(), 3, 0)
    expect(titles(doc)).toEqual(['Trees', 'Intro', 'Graphs'])
    expect(doc.chapters[0].slide_keys).toEqual(['aaaa0000_005', 'aaaa0000_006'])
    expect(titles(moveChapter(base(), 1, 2))).toEqual(['Graphs', 'Trees', 'Intro'])
  })

  it('ignores moves to the same or an out-of-range position', () => {
    const doc = base()
    expect(moveChapter(doc, 2, 1)).toBe(doc)
    expect(moveChapter(doc, 2, 9)).toBe(doc)
    expect(moveChapter(doc, 99, 0)).toBe(doc)
  })

  it('deletes a chapter and leaves its slides out of the note', () => {
    const doc = deleteChapter(base(), 2)
    expect(titles(doc)).toEqual(['Intro', 'Trees'])
    expect(doc.skipped_keys).toEqual(['aaaa0000_003', 'aaaa0000_004'])
  })

  it('stops cross-references and keeps the last chapter', () => {
    const doc = deleteChapter(
      outline([chapter(1, 'A', [1]), chapter(2, 'B', [2]), chapter(3, 'C', [3], { refers_to: [1, 2] })]),
      2,
    )
    expect(doc.chapters[1].refers_to).toEqual([1])

    const single = outline([chapter(1, 'Only', [1])])
    expect(deleteChapter(single, 1)).toBe(single)
  })

  it('merges a chapter with the next one: slides, summaries and time ranges are combined', () => {
    const doc = mergeWithNext(
      outline([
        chapter(1, 'Intro', [1, 2], { time_range: [0, 300] }),
        chapter(2, 'Graphs', [3], { time_range: [300, 700], max_chars: 2000 }),
        chapter(3, 'Trees', [4], { time_range: [700, 900], refers_to: [2] }),
      ]),
      1,
    )
    expect(titles(doc)).toEqual(['Intro', 'Trees'])
    expect(doc.chapters[0].slide_keys).toEqual(['aaaa0000_001', 'aaaa0000_002', 'aaaa0000_003'])
    expect(doc.chapters[0].time_range).toEqual([0, 700])
    expect(doc.chapters[0].summary).toBe('about Intro about Graphs')
    expect(doc.chapters[0].max_chars).toBe(5000)
    expect(doc.chapters[1].refers_to).toEqual([1]) // pointed at the merged-away chapter
  })

  it('cannot merge the last chapter', () => {
    const doc = base()
    expect(mergeWithNext(doc, 3)).toBe(doc)
  })

  it('adds a chapter after another by splitting its slides in two', () => {
    const doc = addChapterAfter(
      outline([chapter(1, 'Intro', [1, 2, 3, 4], { time_range: [0, 400], max_chars: 4000 }), chapter(2, 'B', [5])]),
      1,
      'New chapter',
    )
    expect(titles(doc)).toEqual(['Intro', 'New chapter', 'B'])
    expect(doc.chapters[0].slide_keys).toEqual(['aaaa0000_001', 'aaaa0000_002'])
    expect(doc.chapters[1].slide_keys).toEqual(['aaaa0000_003', 'aaaa0000_004'])
    expect(doc.chapters[0].time_range).toEqual([0, 200])
    expect(doc.chapters[1].time_range).toEqual([200, 400])
    expect(doc.chapters[0].max_chars + doc.chapters[1].max_chars).toBe(4000)
    expect(new Set(doc.chapters.map((c) => c.id)).size).toBe(3)
  })

  it('splits the recording range of a chapter with fewer than two slides', () => {
    const doc = addChapterAfter(
      outline([chapter(1, 'One', [1], { time_range: [600, 1200], max_chars: 4000 }), chapter(2, 'Talk', [])]),
      1,
      'New chapter',
    )
    expect(titles(doc)).toEqual(['One', 'New chapter', 'Talk'])
    expect(doc.chapters[0].slide_keys).toEqual(['aaaa0000_001'])
    expect(doc.chapters[1].slide_keys).toEqual([])
    expect(doc.chapters[0].time_range).toEqual([600, 900])
    expect(doc.chapters[1].time_range).toEqual([900, 1200])
    expect(doc.chapters[0].max_chars + doc.chapters[1].max_chars).toBe(4000)

    const talk = addChapterAfter(outline([chapter(1, 'Talk', [], { time_range: [0, 300] })]), 1, 'New chapter')
    expect(talk.chapters.map((c) => c.time_range)).toEqual([
      [0, 150],
      [150, 300],
    ])
  })

  it('cannot split a slides-only chapter with a single slide', () => {
    const doc = base()
    expect(canAddChapterAfter(chapter(1, 'One', [1]))).toBe(false)
    expect(addChapterAfter(outline([chapter(1, 'One', [1])]), 1, 'New')).toEqual(outline([chapter(1, 'One', [1])]))
    expect(addChapterAfter(doc, 99, 'New')).toBe(doc)
  })

  it('does not mutate its input', () => {
    const doc = base()
    const snapshot = JSON.stringify(doc)
    renameChapter(doc, 1, 'x')
    moveChapter(doc, 1, 2)
    deleteChapter(doc, 1)
    mergeWithNext(doc, 1)
    addChapterAfter(doc, 1, 'n')
    expect(JSON.stringify(doc)).toBe(snapshot)
  })

  it('flags blank chapter or lecture titles', () => {
    expect(outlineHasBlankTitle(base())).toBe(false)
    expect(outlineHasBlankTitle(renameChapter(base(), 2, '   '))).toBe(true)
    expect(outlineHasBlankTitle({ ...base(), lecture_title: ' ' })).toBe(true)
  })
})
