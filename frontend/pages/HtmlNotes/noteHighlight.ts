import type { NoteHighlight } from '../../services/api/types'
import { collectRenderedText, locatePassage, type StudyPassage } from './renderedText'

/** Longest quote the highlights API stores, counted in code points. */
export const MAX_NOTE_HIGHLIGHT_QUOTE = 2000
export const MAX_NOTE_HIGHLIGHT_CONTEXT = 32

export class HighlightQuoteTooLongError extends Error {
  constructor() {
    super('Highlight selection exceeds the 2000 character limit')
    this.name = 'HighlightQuoteTooLongError'
  }
}

export interface NoteHighlightAnchor {
  quote: string
  start: number
  prefix: string
  suffix: string
}

/** Turn note selection passages into stored quotes, rendered-text offsets and context; null when all are empty. */
export function highlightAnchor(passages: StudyPassage[]): NoteHighlightAnchor[] | null {
  const anchors: NoteHighlightAnchor[] = []
  let total = 0
  for (const passage of passages) {
    const quote = passage.text.trim()
    if (!quote) continue
    total += Array.from(quote).length
    if (passage.truncated || total > MAX_NOTE_HIGHLIGHT_QUOTE) throw new HighlightQuoteTooLongError()
    anchors.push({
      quote,
      start: Math.max(0, Math.trunc(passage.start ?? 0)),
      prefix: Array.from(passage.prefix ?? '')
        .slice(-MAX_NOTE_HIGHLIGHT_CONTEXT)
        .join(''),
      suffix: Array.from(passage.suffix ?? '')
        .slice(0, MAX_NOTE_HIGHLIGHT_CONTEXT)
        .join(''),
    })
  }
  return anchors.length ? anchors : null
}

export function rangesOverlap(a: Range, b: Range): boolean {
  return a.compareBoundaryPoints(Range.START_TO_END, b) > 0 && b.compareBoundaryPoints(Range.START_TO_END, a) > 0
}

/** Stored highlights whose located range intersects any of the selected text ranges. */
export function highlightsOverlappingRange(
  root: HTMLElement,
  selection: Range[],
  highlights: NoteHighlight[],
): NoteHighlight[] {
  const active = selection.filter((range) => !range.collapsed)
  if (!active.length) return []
  const rendered = collectRenderedText(root)
  if (!rendered) return []
  return highlights.filter((highlight) => {
    const found = locatePassage(rendered, highlight.quote, {
      start: highlight.start,
      prefix: highlight.prefix ?? '',
      suffix: highlight.suffix ?? '',
    })
    return !!found && active.some((range) => rangesOverlap(found.range, range))
  })
}
