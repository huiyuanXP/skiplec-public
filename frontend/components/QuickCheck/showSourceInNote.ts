import { highlightMatches } from '@/components/DocumentFind/documentSearch'
import { collectRenderedText, locatePassage, type RenderedText } from '@/pages/HtmlNotes/renderedText'

const MIN_SEGMENT_LENGTH = 6

const plain = (markdown: string) =>
  markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|[-*+]|\d+\.|>)\s+/gm, '')
    .replace(/\*+|__|~~|`/g, '')

/** The quote as written, without Markdown marks, and its longest stretch outside math. */
function quoteCandidates(sentence: string): string[] {
  const segment = sentence
    .split(/\$\$?[^$]*\$\$?/)
    .map((part) => plain(part).trim())
    .sort((a, b) => b.length - a.length)[0]
  return [sentence, plain(sentence), segment.length >= MIN_SEGMENT_LENGTH ? segment : '']
}

/**
 * Scrolls the note to a sentence a question rests on and highlights it, preferring the
 * occurrence in the chapter that ends at `chapterEnd`. Returns the highlight's remover, or
 * null when the current text no longer holds the sentence.
 */
export function showSourceInNote(chapterEnd: Element, scroller: HTMLElement, sentence: string): (() => void) | null {
  const root = chapterEnd.closest<HTMLElement>('.tiptap, .markdown-renderer')
  const rendered = root && collectRenderedText(root)
  if (!root || !rendered) return null
  const end =
    rendered.nodes.find(({ node }) => chapterEnd.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
      ?.start ?? rendered.text.length
  const above: RenderedText = {
    text: rendered.text.slice(0, end),
    nodes: rendered.nodes.filter((entry) => entry.start < end),
  }
  for (const scope of [above, rendered]) {
    for (const candidate of quoteCandidates(sentence)) {
      const hit = locatePassage(scope, candidate, scope.text.length)
      if (!hit) continue
      const highlight = highlightMatches(root, [hit], scroller)
      highlight.show(0, true)
      return highlight.clear
    }
  }
  return null
}
