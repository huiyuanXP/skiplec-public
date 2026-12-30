import { NOTE_OVERLAY_SELECTOR } from '../../lib/noteOverlay'
import {
  collectRenderedText,
  escapeSearchText,
  locatePassage,
  rangeForOffsets,
} from '../../pages/HtmlNotes/renderedText'

export interface DocumentSearchRequest {
  query: string
  start?: number
  snippet?: string
  passage?: boolean
  requestId: number
}

export interface NoteSearchPositionRequest extends DocumentSearchRequest {
  noteId: string
}

export interface FindHitContext {
  before: string
  text: string
  after: string
}

export interface FindMatch {
  range: Range
  text: string
  start: number
  context?: FindHitContext
}

export interface FindMatchesOptions {
  /** Drops a rendered range whose text is not part of the searchable content. */
  ignore?: (range: Range) => boolean
  /** Attaches one line of surrounding text for result previews. */
  context?: boolean
}

const matchLimit = 2000

// Index snippets may contain Markdown delimiters and collapsed block separators.
function context(value: string) {
  return value.replace(/[\s*_~`#[\]()]/g, '')
}

function sharedLength(left: string, right: string, direction: 1 | -1) {
  let length = 0
  while (length < Math.min(left.length, right.length)) {
    if (
      left[direction === 1 ? length : left.length - length - 1] !==
      right[direction === 1 ? length : right.length - length - 1]
    )
      break
    length++
  }
  return length
}

function hitContext(source: string, index: number, length: number): FindHitContext {
  const lineStart = source.lastIndexOf('\n', index - 1) + 1
  const lineEndAt = source.indexOf('\n', index + length)
  const lineEnd = lineEndAt === -1 ? source.length : lineEndAt
  const radius = 48
  const from = Math.max(lineStart, index - radius)
  const to = Math.min(lineEnd, index + length + radius)
  const flatten = (value: string) => value.replace(/\s+/g, ' ')
  return {
    before: (from > lineStart ? '…' : '') + flatten(source.slice(from, index)).trimStart(),
    text: flatten(source.slice(index, index + length)),
    after: flatten(source.slice(index + length, to)).trimEnd() + (to < lineEnd ? '…' : ''),
  }
}

export function findMatches(
  root: HTMLElement,
  query: string,
  request?: DocumentSearchRequest,
  options?: FindMatchesOptions,
) {
  // Passage offsets come from the full rendered text, including read-only labels.
  const passage = request?.passage
  const editableOnly = !passage && root.getAttribute('contenteditable') === 'true'
  const rendered = query && collectRenderedText(root, editableOnly)
  const hits: FindMatch[] = []
  let index = 0
  if (rendered) {
    const selected = passage ? locatePassage(rendered, query, request?.start) : null
    if (passage && !selected) return { hits, index, truncated: false }
    const snippet = request?.snippet
    const matcher = selected
      ? new RegExp(selected.pattern, selected.folded ? 'giu' : 'gu')
      : new RegExp(snippet ? query.split(/\s+/).map(escapeSearchText).join('\\s+') : escapeSearchText(query), 'giu')
    const anchor = snippet && request?.start === undefined ? matcher.exec(snippet) : null
    matcher.lastIndex = 0
    const prefix = anchor ? context(anchor.input.slice(0, anchor.index)) : ''
    const suffix = anchor ? context(anchor.input.slice(anchor.index + anchor[0].length)) : ''
    let best = 0
    let match
    while ((match = matcher.exec(rendered.text))) {
      // Keep a captured passage even when an earlier match overlaps its first character.
      if (selected && match.index < selected.start && matcher.lastIndex > selected.start) {
        matcher.lastIndex = selected.start
        continue
      }
      const range = rangeForOffsets(rendered, match.index, match.index + match[0].length)
      if (!range || options?.ignore?.(range)) continue
      if (hits.length === matchLimit) {
        if (selected && selected.start >= match.index) {
          index = hits.length - 1
          hits[index] = selected
        }
        return { hits, index, truncated: true }
      }
      if (match.index === (selected?.start ?? request?.start)) index = hits.length
      if (anchor) {
        const end = match.index + match[0].length
        const before = context(rendered.text.slice(Math.max(0, match.index - 70), match.index))
        const after = context(rendered.text.slice(end, end + 70))
        const score = sharedLength(before, prefix, -1) + sharedLength(after, suffix, 1)
        if (score > best) {
          index = hits.length
          best = score
        }
      }
      const itemContext = options?.context
        ? hitContext(rendered.text, match.index, match[0].length)
        : undefined
      hits.push({ range, text: match[0], start: match.index, ...(itemContext ? { context: itemContext } : {}) })
    }
  }
  return { hits, index, truncated: false }
}

/** Interface labels and hidden translations sit inside the paper body but are not its text. */
export function isPaperUiRange(range: Range): boolean {
  for (const boundary of [range.startContainer, range.endContainer]) {
    const element = boundary.nodeType === Node.ELEMENT_NODE ? (boundary as Element) : boundary.parentElement
    if (!element) continue
    if (element.closest('[data-mineru-transient], [data-mineru-note]')) return true
    if (
      element.closest('[data-mineru-translation-id], .immersive-translate-target-wrapper') &&
      element.closest('[data-translations="hidden"]')
    )
      return true
  }
  return false
}

export function highlightMatches(
  root: HTMLElement,
  hits: ReturnType<typeof findMatches>['hits'],
  scroller?: HTMLElement,
) {
  const doc = root.ownerDocument
  const view = doc.defaultView as Window & typeof globalThis
  const registry = view.CSS?.highlights
  const style = doc.createElement('style')
  let themeObserver: MutationObserver | undefined
  if (registry && view.Highlight) {
    const rules = `
      ::highlight(note-search-all) { background-color: oklch(var(--note-find-all) / 0.38); }
      ::highlight(note-search-match) { background-color: oklch(var(--note-find-current)); color: oklch(var(--note-find-ink)); }
      ${NOTE_OVERLAY_SELECTOR} *::highlight(note-search-all),
      ${NOTE_OVERLAY_SELECTOR} *::highlight(note-search-match) { background-color: transparent; color: currentColor; }`
    if (doc === document) style.textContent = rules
    else {
      // CSS variables do not inherit across the note iframe boundary.
      const syncTheme = () => {
        const theme = getComputedStyle(document.documentElement)
        const tokens = ['--note-find-all', '--note-find-current', '--note-find-ink']
        style.textContent = `:root { ${tokens.map((key) => key + ':' + theme.getPropertyValue(key)).join(';')} }${rules}`
      }
      syncTheme()
      themeObserver = new MutationObserver(syncTheme)
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    }
    doc.head.appendChild(style)
    registry.set('note-search-all', new view.Highlight(...hits.map((hit) => hit.range)))
  }
  return {
    show(index: number, center: boolean) {
      const { range, text } = hits[index]
      if (registry && view.Highlight) registry.set('note-search-match', new view.Highlight(range))
      root.dataset.noteSearchMatch = text
      if (!center) return
      const rect =
        typeof range.getBoundingClientRect === 'function'
          ? range.getBoundingClientRect()
          : (range.getClientRects?.()[0] ?? { top: 0, height: 0, bottom: 0 })
      if (scroller) {
        const top = scroller.scrollTop + rect.top - scroller.getBoundingClientRect().top - scroller.clientHeight * 0.35
        if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top, behavior: 'instant' })
        else scroller.scrollTop = top
      } else {
        const top = view.scrollY + rect.top - view.innerHeight * 0.35
        if (typeof view.scrollTo === 'function') view.scrollTo({ top, behavior: 'instant' })
      }
    },
    clear() {
      registry?.delete('note-search-all')
      registry?.delete('note-search-match')
      themeObserver?.disconnect()
      style.remove()
      delete root.dataset.noteSearchMatch
    },
  }
}
