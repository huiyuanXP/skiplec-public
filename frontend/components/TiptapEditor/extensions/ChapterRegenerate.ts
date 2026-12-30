import { Extension, type Editor } from '@tiptap/core'
import type { Fragment, Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { currentInterfaceLanguageTag, setRuntimeLanguage } from '@/lib/interfaceLanguage'

/**
 * Per-chapter regeneration affordances for chaptered notes (one H2 per chapter).
 *
 * - Every top-level H2 gets a small regenerate button at the end of its line, shown on hover or keyboard
 *   focus (`.chapter-regenerate-button` in `index.css`), once a handler is set with
 *   `setChapterRegenerateHandler`.
 * - `addChapterPanel` mounts a caller-owned element under a heading (the live chapter card) and tracks
 *   that heading's position through edits; the heading's button is hidden meanwhile. When the heading
 *   is deleted the panel moves to the end of the note so its result and message stay viewable.
 * - `replaceChapterSection` swaps a chapter (its H2 up to the next H1/H2, or the end) for new content.
 *
 * Buttons and panels are decorations: they never enter the document, `getHTML()` or saved markdown.
 */

export interface ChapterRegenerateRequest {
  /** Position of the chapter H2 in the document. */
  pos: number
  /** Text of the H2 as the editor shows it. */
  title: string
  /** 1-based position among the document's top-level H2s. */
  index: number
  /** Text of every top-level H2 in order. */
  headings: string[]
}

type RequestHandler = (request: ChapterRegenerateRequest) => void

interface Panel {
  id: string
  /** Mapped position of the heading; null once the heading was deleted. */
  pos: number | null
  dom: HTMLElement
}

interface PluginState {
  enabled: boolean
  panels: Panel[]
  decorations: DecorationSet
}

type Meta = { enabled: boolean } | { add: Panel } | { remove: string }

interface ChapterRegenerateStorage {
  onRequest: RequestHandler | null
  label: string
}

const chapterRegenerateKey = new PluginKey<PluginState>('chapterRegenerate')

const isChapterHeading = (node: PMNode | null | undefined): node is PMNode =>
  node?.type.name === 'heading' && node.attrs.level === 2

const endsSection = (node: PMNode) => node.type.name === 'heading' && node.attrs.level <= 2

function storageOf(editor: Editor): ChapterRegenerateStorage | undefined {
  return (editor.storage as unknown as Record<string, ChapterRegenerateStorage> | undefined)?.chapterRegenerate
}

/** 1-based position of the H2 at `pos` and every top-level H2 title in order. */
function chapterPosition(doc: PMNode, pos: number): { index: number; headings: string[] } {
  const headings: string[] = []
  let index = 0
  doc.forEach((node, offset) => {
    if (!isChapterHeading(node)) return
    headings.push(node.textContent.trim())
    if (offset <= pos) index = headings.length
  })
  return { index, headings }
}

function buttonWidget(storage: ChapterRegenerateStorage) {
  return (view: { state: EditorState }, getPos: () => number | undefined) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'chapter-regenerate-button'
    button.contentEditable = 'false'
    button.setAttribute('aria-label', storage.label)
    // The label changes with the interface language, and a new label redraws the button.
    setRuntimeLanguage(button, currentInterfaceLanguageTag())
    button.setAttribute('data-tooltip', '')
    // lucide RotateCw, drawn inline so the widget stays framework-free.
    button.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>'
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      const at = getPos()
      if (at === undefined) return
      const $at = view.state.doc.resolve(at)
      const heading = $at.parent
      if (!isChapterHeading(heading) || $at.depth !== 1) return
      const pos = $at.before()
      const { index, headings } = chapterPosition(view.state.doc, pos)
      storage.onRequest?.({ pos, title: heading.textContent.trim(), index, headings })
    })
    return button
  }
}

function buildDecorations(doc: PMNode, state: Omit<PluginState, 'decorations'>, storage: ChapterRegenerateStorage) {
  const decorations: Decoration[] = []
  const busy = new Set(state.panels.map((panel) => panel.pos))
  doc.forEach((node, offset) => {
    if (!state.enabled || !isChapterHeading(node) || busy.has(offset)) return
    decorations.push(
      Decoration.widget(offset + node.nodeSize - 1, buttonWidget(storage), {
        side: 1,
        key: `chapter-regenerate-button:${storage.label}`,
        ignoreSelection: true,
        stopEvent: () => true,
      }),
    )
  })
  for (const panel of state.panels) {
    const node = panel.pos === null ? null : doc.nodeAt(panel.pos)
    const orphaned = panel.pos === null || !isChapterHeading(node)
    const at = orphaned ? doc.content.size : panel.pos! + node!.nodeSize
    decorations.push(
      Decoration.widget(at, () => panel.dom, {
        side: orphaned ? 1 : -1,
        key: `chapter-regenerate-panel:${panel.id}`,
        ignoreSelection: true,
        stopEvent: () => true,
      }),
    )
  }
  return DecorationSet.create(doc, decorations)
}

function mapPanel(panel: Panel, tr: Transaction): Panel {
  if (panel.pos === null) return panel
  const result = tr.mapping.mapResult(panel.pos, 1)
  const pos = result.deleted || !isChapterHeading(tr.doc.nodeAt(result.pos)) ? null : result.pos
  return { ...panel, pos }
}

export const ChapterRegenerate = Extension.create<Record<string, never>, ChapterRegenerateStorage>({
  name: 'chapterRegenerate',

  addStorage() {
    return { onRequest: null, label: '' }
  },

  addProseMirrorPlugins() {
    const storage = this.storage
    return [
      new Plugin<PluginState>({
        key: chapterRegenerateKey,
        state: {
          init: (_config, state) => ({ enabled: false, panels: [], decorations: DecorationSet.create(state.doc, []) }),
          apply: (tr, value) => {
            const meta = tr.getMeta(chapterRegenerateKey) as Meta | undefined
            if (!meta && !tr.docChanged) return value
            let { enabled, panels } = value
            if (tr.docChanged) panels = panels.map((panel) => mapPanel(panel, tr))
            if (meta && 'enabled' in meta) enabled = meta.enabled
            if (meta && 'add' in meta) panels = [...panels.filter((p) => p.id !== meta.add.id), meta.add]
            if (meta && 'remove' in meta) panels = panels.filter((p) => p.id !== meta.remove)
            return { enabled, panels, decorations: buildDecorations(tr.doc, { enabled, panels }, storage) }
          },
        },
        props: {
          decorations: (state) => chapterRegenerateKey.getState(state)?.decorations,
        },
      }),
    ]
  },
})

function dispatchMeta(editor: Editor, meta: Meta) {
  if (editor.isDestroyed || !storageOf(editor)) return
  editor.view.dispatch(editor.state.tr.setMeta(chapterRegenerateKey, meta))
}

/** Show the H2 buttons calling `onRequest` (with `label` as accessible name and tooltip); null hides them. */
export function setChapterRegenerateHandler(editor: Editor, onRequest: RequestHandler | null, label: string) {
  const storage = storageOf(editor)
  if (!storage) return
  storage.onRequest = onRequest
  storage.label = label
  dispatchMeta(editor, { enabled: !!onRequest })
}

/** Mount `dom` under the H2 at `pos` and track that heading as `id`. */
export function addChapterPanel(editor: Editor, id: string, pos: number, dom: HTMLElement) {
  dom.contentEditable = 'false'
  dom.classList.add('chapter-regenerate-panel')
  dispatchMeta(editor, { add: { id, pos, dom } })
}

export function removeChapterPanel(editor: Editor, id: string) {
  dispatchMeta(editor, { remove: id })
}

/** Current position of the heading tracked as `id`; null when it was deleted or nothing is tracked. */
export function chapterPanelPosition(editor: Editor, id: string): number | null {
  if (editor.isDestroyed) return null
  return chapterRegenerateKey.getState(editor.state)?.panels.find((panel) => panel.id === id)?.pos ?? null
}

export interface ChapterSection {
  /** Position of the chapter H2. */
  from: number
  /** Position after the chapter's last block. */
  to: number
  /** Blocks from the H2 through the end of the chapter. */
  content: Fragment
}

/** The section from the top-level H2 at `pos` through the next H1/H2 or the end, or null when `pos` is not an H2. */
export function chapterSection(doc: PMNode, pos: number): ChapterSection | null {
  if (!isChapterHeading(doc.nodeAt(pos)) || doc.resolve(pos).depth !== 0) return null
  let to = doc.content.size
  doc.forEach((node, offset) => {
    if (offset > pos && offset < to && endsSection(node)) to = offset
  })
  return { from: pos, to, content: doc.slice(pos, to).content }
}

/** Strip heading anchor ids, which TableOfContents rewrites without a user edit. */
function withoutHeadingAnchors(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutHeadingAnchors)
  if (!value || typeof value !== 'object') return value
  const copy = { ...(value as Record<string, unknown>) }
  if (copy.attrs && typeof copy.attrs === 'object') {
    const attrs = { ...(copy.attrs as Record<string, unknown>) }
    delete attrs.id
    delete attrs['data-toc-id']
    copy.attrs = attrs
  }
  if (Array.isArray(copy.content)) copy.content = copy.content.map(withoutHeadingAnchors)
  return copy
}

/** Whether two chapter fragments carry the same content; heading anchor ids are ignored. */
export function chapterContentEquals(a: Fragment, b: Fragment): boolean {
  if (a.eq(b)) return true
  const shape = (fragment: Fragment) => fragment.content.map((node) => withoutHeadingAnchors(node.toJSON()))
  return JSON.stringify(shape(a)) === JSON.stringify(shape(b))
}

/** Replace the chapter whose H2 is at `pos` (through the next H1/H2 or the end) with `html`. */
export function replaceChapterSection(editor: Editor, pos: number, html: string): boolean {
  const section = chapterSection(editor.state.doc, pos)
  if (!section) return false
  return editor.chain().insertContentAt({ from: section.from, to: section.to }, html).run()
}
