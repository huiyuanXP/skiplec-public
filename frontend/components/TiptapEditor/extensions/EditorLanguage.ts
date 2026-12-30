import { Extension, getChangedRanges } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { blockLanguage, contentLanguage, type ContentLanguage } from '@/lib/contentLanguage'
import { runtimeLanguage } from '@/lib/interfaceLanguage'

/** The document's text outside code, which is what tells its language. */
function proseText(doc: ProseMirrorNode): string {
  const parts: string[] = []
  doc.descendants((node) => {
    if (node.type.spec.code) return false
    if (node.isBlock) parts.push('\n')
    else if (node.text && !node.marks.some((mark) => mark.type.spec.code)) parts.push(node.text)
    return true
  })
  return parts.join('')
}

/** How long typing has to pause before the editor re-reads its language. */
const LANGUAGE_DELAY_MS = 500

interface LanguageState {
  language: ContentLanguage | undefined
  decorations: DecorationSet
}

const key = new PluginKey<LanguageState>('editorLanguage')

/** Paragraphs and headings also hold the prose in lists, tables, quotes and Chat inserts. */
function decorate(
  doc: ProseMirrorNode,
  language: ContentLanguage | undefined,
  edit?: { tr: Transaction; previous: DecorationSet },
) {
  let mapped = edit ? edit.previous.map(edit.tr.mapping, doc) : DecorationSet.empty
  const ranges = edit ? getChangedRanges(edit.tr).map((change) => change.newRange) : [{ from: 0, to: doc.content.size }]
  const additions: Decoration[] = []
  const seen = new Set<number>()
  for (const { from, to } of ranges) {
    doc.nodesBetween(from, to, (node, pos) => {
      if (node.type.spec.code) return false
      if (!node.isTextblock) return true
      if (seen.has(pos)) return false
      seen.add(pos)
      // A point inside the block excludes decorations on either neighbour.
      if (edit) mapped = mapped.remove(mapped.find(pos + 1, pos + 1))
      const lang = blockLanguage(proseText(node), language)
      if (lang) additions.push(Decoration.node(pos, pos + node.nodeSize, runtimeLanguage(lang)))
      return false
    })
  }
  return mapped.add(doc, additions)
}

export const EditorLanguage = Extension.create({
  name: 'editorLanguage',
  addProseMirrorPlugins: () => [
    new Plugin<LanguageState>({
      key,
      state: {
        init: (_, { doc }) => {
          const language = contentLanguage(proseText(doc))
          return { language, decorations: decorate(doc, language) }
        },
        apply: (tr, previous) => {
          const updated = tr.getMeta(key) as LanguageState | undefined
          if (updated) return updated
          if (!tr.docChanged) return previous
          return {
            language: previous.language,
            decorations: decorate(tr.doc, previous.language, { tr, previous: previous.decorations }),
          }
        },
      },
      props: {
        attributes: (state): Record<string, string> => {
          const lang = key.getState(state)?.language
          return lang ? { lang } : {}
        },
        decorations: (state) => key.getState(state)?.decorations,
      },
      view: () => {
        let timer: ReturnType<typeof setTimeout> | undefined
        return {
          update: (view, previous) => {
            if (view.state.doc === previous.doc) return
            clearTimeout(timer)
            timer = setTimeout(() => {
              const { state } = view
              const language = contentLanguage(proseText(state.doc))
              if (language === key.getState(state)?.language) return
              view.dispatch(state.tr.setMeta(key, { language, decorations: decorate(state.doc, language) }))
            }, LANGUAGE_DELAY_MS)
          },
          destroy: () => clearTimeout(timer),
        }
      },
    }),
  ],
})
