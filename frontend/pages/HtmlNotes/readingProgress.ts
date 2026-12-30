import type { Node as PMNode } from '@tiptap/pm/model'
import { domChapterHeadings } from '@/lib/chapterHeadings'
import { MAX_CHAPTERS } from '@/lib/chapterProgress'
import { CHAPTER_END_TAG } from '@/lib/noteOverlay'
import { viewportTop, type ReadingSurface } from './noteReadingPosition'

/** One look at the reader's viewport. */
export interface ReadingMeasurement {
  /** Immutable editor document behind the measured headings, when editing. */
  doc?: PMNode
  /** Scroll position, 0 at the top and 1 at the bottom of the note. */
  position: number
  /** How far down the note the viewport bottom has reached, 0-1. */
  furthest: number
  /** Text of each chapter's heading, in chapter order; a note without H2 headings has one empty title. */
  titles: string[]
  /** Chapters the viewport is on, with how far its bottom has entered each (0-1); chapters out of view are left out. */
  chapters: Array<{ index: number; read: number }>
}

/** Clamp a reading fraction to 0-1. */
export const clampReadingFraction = (value: number) => Math.min(Math.max(value, 0), 1)

/** How far down a scroll container the viewport bottom has reached, 0-1; a container that fits counts as read. */
export function furthestReadingFraction({ scroller }: Pick<ReadingSurface, 'scroller'>): number {
  const { scrollTop, scrollHeight, clientHeight } = scroller
  return scrollHeight > 0 ? clampReadingFraction((scrollTop + clientHeight) / scrollHeight) : 1
}

/**
 * Measure the reader's progress from the same surface the reading-position tracker follows.
 * A chapter only counts as read where the viewport has been, so jumping ahead through the
 * outline leaves the chapters it skipped unread.
 */
export function measureReadingProgress({ root, scroller }: Pick<ReadingSurface, 'root' | 'scroller'>): ReadingMeasurement {
  const { scrollTop, scrollHeight, clientHeight } = scroller
  const scrollable = scrollHeight - clientHeight
  const position = scrollable > 0 ? clampReadingFraction(scrollTop / scrollable) : 1
  const furthest = furthestReadingFraction({ scroller })

  const line = viewportTop(scroller)
  const headings = domChapterHeadings(root).slice(0, MAX_CHAPTERS)
  const titles = headings.length > 0 ? headings.map(({ title }) => title) : ['']
  // Viewport-relative top of each chapter; the note's end closes the last one.
  const tops = headings.length > 0 ? headings.map(({ element }) => element.getBoundingClientRect().top - line) : [-scrollTop]
  const noteEnd = scrollHeight - scrollTop
  // What a chapter's end container holds is not text to read, so the chapter's text ends where it starts.
  const endTops = Array.from(root.querySelectorAll<HTMLElement>(CHAPTER_END_TAG), (element) => {
    const rect = element.getBoundingClientRect()
    // A container inside a closed disclosure has no box and no place in the note.
    return rect.width || rect.height ? rect.top - line : null
  }).filter((top): top is number => top !== null)

  const chapters: ReadingMeasurement['chapters'] = []
  tops.forEach((top, index) => {
    const nextTop = index + 1 < tops.length ? tops[index + 1] : noteEnd
    const end = endTops.reduce((found, endTop) => (endTop > top && endTop < found ? endTop : found), nextTop)
    if (top >= clientHeight || end <= 0 || end <= top) return
    chapters.push({ index, read: clampReadingFraction((clientHeight - top) / (end - top)) })
  })
  return { position, furthest, titles, chapters }
}
