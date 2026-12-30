import type { Element, Root } from 'hast'
import { hastChapterHeadings, isFootnotes } from './chapterHeadings'
import { MAX_CHAPTERS } from './chapterProgress'
import {
  CHAPTER_END_TAG,
  CHAPTER_INDEX_ATTRIBUTE,
  CHAPTER_KEY_ATTRIBUTE,
  WHOLE_NOTE_KEY,
  chapterKey,
} from './noteOverlay'

function chapterEnd(index: number, key: string): Element {
  return {
    type: 'element',
    tagName: CHAPTER_END_TAG,
    properties: {
      dataNoteOverlay: '',
      contentEditable: 'false',
      [CHAPTER_INDEX_ATTRIBUTE]: String(index),
      [CHAPTER_KEY_ATTRIBUTE]: key,
    },
    children: [],
  }
}

/**
 * Puts one empty chapter-end element after the last block of each chapter (before the next H2,
 * and at the end of the note). Runs after sanitizing, so note HTML cannot forge the element.
 * The reader renders the same containers the editor draws as widgets.
 */
export function rehypeChapterEnds() {
  return (tree: Root) => {
    const headings = hastChapterHeadings(tree)

    const footnotes = tree.children.findIndex(isFootnotes)
    const noteEnd = footnotes < 0 ? tree.children.length : footnotes
    if (headings.length === 0) {
      const body = tree.children.slice(0, noteEnd)
      if (body.some((child) => child.type === 'element' || (child.type === 'text' && child.value.trim()))) {
        tree.children.splice(noteEnd, 0, chapterEnd(0, WHOLE_NOTE_KEY))
      }
      return
    }

    const taken = new Set<string>()
    const keys = headings.map((heading) => {
      const key = chapterKey(heading.title, taken)
      taken.add(key)
      return key
    })
    // Last chapter first: inserting after a position leaves the earlier positions in place.
    for (let index = Math.min(headings.length, MAX_CHAPTERS) - 1; index >= 0; index--) {
      const element = chapterEnd(index, keys[index])
      const next = headings[index + 1]
      if (!next) tree.children.splice(noteEnd, 0, element)
      else if (next.top > headings[index].top) tree.children.splice(next.top, 0, element)
      else next.parent.children.splice(next.parent.children.indexOf(next.node), 0, element)
    }
  }
}
