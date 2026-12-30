/**
 * What is drawn inside a note's rendered body without being part of the note, such as the Quick
 * Check card at the end of a chapter. Everything that reads the note's text, headings or selection
 * from the DOM goes through these helpers, so the note reads the same with and without them.
 */

export const NOTE_OVERLAY_SELECTOR = '[data-note-overlay]'

/** The element that ends a chapter; the editor draws it as a widget, the reader renders it after sanitizing. */
export const CHAPTER_END_TAG = 'note-chapter-end'
/** 0-based chapter index, numbered as the reading tracker and the server number chapters. */
export const CHAPTER_INDEX_ATTRIBUTE = 'data-quiz-chapter'
/** Identity of the chapter that holds while the note around it changes. */
export const CHAPTER_KEY_ATTRIBUTE = 'data-quiz-key'
/** Key of the single chapter of a note without H2 headings. */
export const WHOLE_NOTE_KEY = 'note'

/** A chapter key from its heading: the title and which of the equally titled chapters it is. */
export function chapterKey(title: string, taken: ReadonlySet<string>): string {
  let occurrence = 1
  while (taken.has(`${title}#${occurrence}`)) occurrence++
  return `${title}#${occurrence}`
}

export function isInNoteOverlay(node: Node | null | undefined): boolean {
  const element = node instanceof Element ? node : node?.parentElement
  return Boolean(element?.closest(NOTE_OVERLAY_SELECTOR))
}

/** The note's own elements matching `selector`, in document order. */
export function queryNoteElements<T extends Element = HTMLElement>(root: ParentNode, selector: string): T[] {
  return Array.from(root.querySelectorAll<T>(selector)).filter((element) => !element.closest(NOTE_OVERLAY_SELECTOR))
}

/** Keep the note content, excluding overlays and ProseMirror's inline caret images. */
export function cloneNoteContents(range: Range): DocumentFragment {
  const fragment = range.cloneContents()
  fragment
    .querySelectorAll(`${NOTE_OVERLAY_SELECTOR}, img.ProseMirror-separator`)
    .forEach((element) => element.remove())
  return fragment
}
