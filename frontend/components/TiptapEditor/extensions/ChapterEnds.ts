import { Extension } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { chapterHeadings } from '@/lib/chapterHeadings'
import { MAX_CHAPTERS } from '@/lib/chapterProgress'
import {
  CHAPTER_END_TAG,
  CHAPTER_INDEX_ATTRIBUTE,
  CHAPTER_KEY_ATTRIBUTE,
  WHOLE_NOTE_KEY,
  chapterKey,
} from '@/lib/noteOverlay'

/**
 * An empty container after the last block of each chapter (before the next H2, and at the end of
 * the note) for what belongs to a chapter but not to the note, such as its Quick Check card.
 *
 * Containers are widget decorations: they never enter the document, `getHTML()` or saved markdown,
 * and the editor leaves the events inside them alone. A chapter keeps its container element while
 * the note around it is edited, so what is drawn inside keeps its state.
 */

interface Chapter {
  key: string
  title: string
  /** Position of the chapter's H2; null for the single chapter of a note without H2. */
  heading: number | null
  /** Position of the container. */
  end: number
}

interface PluginState {
  chapters: Chapter[]
  decorations: DecorationSet
}

const chapterEndsKey = new PluginKey<PluginState>('chapterEnds')

/** The chapters of `doc`, each keeping the key of the chapter it was before `tr`. */
function readChapters(doc: PMNode, previous: Chapter[], tr?: Transaction): Chapter[] {
  const headings = chapterHeadings(doc)
  if (headings.length === 0) {
    // An empty document (one empty paragraph) has no chapter.
    return doc.content.size > 2 ? [{ key: WHOLE_NOTE_KEY, title: '', heading: null, end: doc.content.size }] : []
  }

  const moved = new Map<number, string>()
  for (const chapter of previous) {
    if (chapter.heading === null || !tr) continue
    const mapped = tr.mapping.mapResult(chapter.heading, 1)
    if (!mapped.deleted) moved.set(mapped.pos, chapter.key)
  }
  const keys: Array<string | undefined> = headings.map((heading) => moved.get(heading.pos))
  const taken = new Set(keys.filter((key): key is string => key !== undefined))
  const reserved = new Set(previous.map((chapter) => chapter.key))
  return headings.map((heading, index) => {
    let key = keys[index]
    if (!key) {
      // A heading that was replaced (regeneration, reload) keeps the key of its title.
      key =
        previous.find((chapter) => chapter.title === heading.title && !taken.has(chapter.key))?.key ??
        chapterKey(heading.title, new Set([...taken, ...reserved]))
      taken.add(key)
    }
    return { key, title: heading.title, heading: heading.pos, end: heading.end }
  })
}

export const ChapterEnds = Extension.create({
  name: 'chapterEnds',

  addProseMirrorPlugins() {
    const elements = new Map<string, HTMLElement>()
    const elementFor = (key: string, index: number) => {
      let element = elements.get(key)
      if (!element) {
        element = document.createElement(CHAPTER_END_TAG)
        element.setAttribute('data-note-overlay', '')
        element.setAttribute('contenteditable', 'false')
        element.setAttribute(CHAPTER_KEY_ATTRIBUTE, key)
        elements.set(key, element)
      }
      element.setAttribute(CHAPTER_INDEX_ATTRIBUTE, String(index))
      return element
    }

    const build = (doc: PMNode, chapters: Chapter[]): PluginState => ({
      chapters,
      decorations: DecorationSet.create(
        doc,
        chapters.slice(0, MAX_CHAPTERS).map((chapter, index) =>
          Decoration.widget(chapter.end, () => elementFor(chapter.key, index), {
            key: `chapter-end:${chapter.key}`,
            side: -1,
            ignoreSelection: true,
            stopEvent: () => true,
          }),
        ),
      ),
    })

    // A widget that keeps its key is not redrawn, so a chapter's new number is written here.
    const renumber = (view: EditorView) => {
      chapterEndsKey.getState(view.state)?.chapters.slice(0, MAX_CHAPTERS).forEach((chapter, index) => {
        elementFor(chapter.key, index)
      })
    }

    return [
      new Plugin<PluginState>({
        key: chapterEndsKey,
        state: {
          init: (_config, state) => build(state.doc, readChapters(state.doc, [])),
          apply: (tr, value) => (tr.docChanged ? build(tr.doc, readChapters(tr.doc, value.chapters, tr)) : value),
        },
        view: () => ({ update: renumber }),
        props: {
          decorations: (state) => chapterEndsKey.getState(state)?.decorations,
        },
      }),
    ]
  },
})
