import type { OutlineChapterDoc, OutlineDoc } from '../../services/api'

/**
 * Pure edit operations of the outline review. Each returns a new outline (the input is never mutated) and the
 * same object when the edit does not apply. Every slide always stays in exactly one chapter or in `skipped_keys`,
 * which is the contract the server validates when the outline is submitted.
 */

const indexOfChapter = (doc: OutlineDoc, id: number) => doc.chapters.findIndex((c) => c.id === id)

const withChapters = (doc: OutlineDoc, chapters: OutlineChapterDoc[]): OutlineDoc => ({ ...doc, chapters })

function unionRange(a: [number, number] | null, b: [number, number] | null): [number, number] | null {
  if (!a || !b) return a ?? b
  return [Math.min(a[0], b[0]), Math.max(a[1], b[1])]
}

export function renameChapter(doc: OutlineDoc, id: number, title: string): OutlineDoc {
  return withChapters(
    doc,
    doc.chapters.map((c) => (c.id === id ? { ...c, title } : c)),
  )
}

/** Move the chapter to `toIndex` of the resulting list (drag and drop, move up/down). */
export function moveChapter(doc: OutlineDoc, id: number, toIndex: number): OutlineDoc {
  const from = indexOfChapter(doc, id)
  if (from < 0 || toIndex === from || toIndex < 0 || toIndex >= doc.chapters.length) return doc
  const chapters = [...doc.chapters]
  const [moved] = chapters.splice(from, 1)
  chapters.splice(toIndex, 0, moved)
  return withChapters(doc, chapters)
}

/** Remove a chapter; its slides leave the note. The last chapter stays. */
export function deleteChapter(doc: OutlineDoc, id: number): OutlineDoc {
  const target = doc.chapters.find((c) => c.id === id)
  if (!target || doc.chapters.length < 2) return doc
  return {
    ...doc,
    chapters: doc.chapters
      .filter((c) => c.id !== id)
      .map((c) => ({ ...c, refers_to: c.refers_to.filter((ref) => ref !== id) })),
    skipped_keys: [...doc.skipped_keys, ...target.slide_keys],
  }
}

/** Merge the chapter with the chapter after it: the first keeps its title, sources and ranges are combined. */
export function mergeWithNext(doc: OutlineDoc, id: number): OutlineDoc {
  const at = indexOfChapter(doc, id)
  if (at < 0 || at >= doc.chapters.length - 1) return doc
  const first = doc.chapters[at]
  const second = doc.chapters[at + 1]
  const merged: OutlineChapterDoc = {
    ...first,
    summary: [first.summary, second.summary].filter(Boolean).join(' '),
    slide_keys: [...first.slide_keys, ...second.slide_keys],
    time_range: unionRange(first.time_range, second.time_range),
    max_chars: first.max_chars + second.max_chars,
    refers_to: [...new Set([...first.refers_to, ...second.refers_to])].filter(
      (ref) => ref !== first.id && ref !== second.id,
    ),
  }
  const chapters = doc.chapters
    .filter((c) => c.id !== second.id)
    .map((c) =>
      c.id === first.id
        ? merged
        : { ...c, refers_to: [...new Set(c.refers_to.map((ref) => (ref === second.id ? first.id : ref)))] },
    )
  return {
    ...doc,
    chapters,
    glossary: doc.glossary.map((g) => (g.first_chapter === second.id ? { ...g, first_chapter: first.id } : g)),
  }
}

/** A chapter splits when it has two slides to divide, or a recording range to cut in half. */
export function canAddChapterAfter(chapter: OutlineChapterDoc): boolean {
  const range = chapter.time_range
  return chapter.slide_keys.length >= 2 || (range !== null && range[1] > range[0])
}

/**
 * Add a chapter after `id`: the chapter is split in two and the second part becomes the new chapter. Two or more
 * slides split at half the slides, with the recording range and length budget in the same proportion; fewer slides
 * split the recording range in half and the slides stay in the first part.
 */
export function addChapterAfter(doc: OutlineDoc, id: number, title: string): OutlineDoc {
  const at = indexOfChapter(doc, id)
  if (at < 0 || !canAddChapterAfter(doc.chapters[at])) return doc
  const source = doc.chapters[at]
  const total = source.slide_keys.length
  const half = total >= 2 ? Math.ceil(total / 2) : total
  const share = total >= 2 ? half / total : 0.5
  const [start, end] = source.time_range ?? [0, 0]
  const middle = start + (end - start) * share
  const budget = Math.round(source.max_chars * share)
  const added: OutlineChapterDoc = {
    id: Math.max(...doc.chapters.map((c) => c.id)) + 1,
    title,
    summary: '',
    slide_keys: source.slide_keys.slice(half),
    context_keys: [],
    time_range: source.time_range ? [middle, end] : null,
    max_chars: source.max_chars - budget,
    refers_to: [],
  }
  const kept: OutlineChapterDoc = {
    ...source,
    slide_keys: source.slide_keys.slice(0, half),
    time_range: source.time_range ? [start, middle] : null,
    max_chars: budget,
  }
  const chapters = [...doc.chapters]
  chapters.splice(at, 1, kept, added)
  return withChapters(doc, chapters)
}

/** True when the lecture title or any chapter title is blank; the server rejects such an outline. */
export function outlineHasBlankTitle(doc: OutlineDoc): boolean {
  return !doc.lecture_title.trim() || doc.chapters.some((c) => !c.title.trim())
}
