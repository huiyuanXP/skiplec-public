import type { Element, Root, RootContent } from 'hast'
import { blockLanguage, type ContentLanguage } from './contentLanguage'
import { runtimeLanguage } from './interfaceLanguage'

/** The blocks whose text takes a language of its own. */
export const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'th', 'td', 'blockquote'])
/** Elements whose text keeps the surrounding language. */
export const SKIP_TAGS = new Set(['pre', 'code', 'math', 'summary'])

function tagBlocks(parent: Root | Element, inherited: ContentLanguage | undefined): void {
  const nested: Element[] = []
  const parts: string[] = []
  function collect(node: RootContent): void {
    if (node.type === 'text') parts.push(node.value)
    if (node.type !== 'element') return
    if (node.properties.lang != null || node.properties.dataNoteOverlay != null || SKIP_TAGS.has(node.tagName)) return
    if (BLOCK_TAGS.has(node.tagName) || node.properties.dataChatInsert != null) nested.push(node)
    else node.children.forEach(collect)
  }
  parent.children.forEach(collect)

  const [first] = nested
  // A single paragraph inside a list item, cell or quote shares the outer block's boundary.
  if (
    parent.type === 'element' &&
    nested.length === 1 &&
    first.tagName === 'p' &&
    !parts.join('').trim() &&
    BLOCK_TAGS.has(parent.tagName)
  ) {
    nested.pop()
    first.children.forEach(collect)
  }

  const lang = parent.type === 'element' ? blockLanguage(parts.join(''), inherited) : undefined
  if (lang && parent.type === 'element') Object.assign(parent.properties, runtimeLanguage(lang))
  for (const child of nested) tagBlocks(child, lang ?? inherited)
}

/** Collect inline prose after sanitizing, before math, translations and chapter controls add text. */
export function rehypeBlockLanguages(language?: ContentLanguage) {
  return (tree: Root) => tagBlocks(tree, language)
}
