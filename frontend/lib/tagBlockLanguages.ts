import { BLOCK_TAGS, SKIP_TAGS } from './rehypeBlockLanguages'
import { blockLanguage, type ContentLanguage } from './contentLanguage'
import { acceptsRuntimeLanguage, setRuntimeLanguage } from './interfaceLanguage'

const BLOCK_SELECTOR = [...BLOCK_TAGS].join(', ')
const IGNORED_SELECTOR = `${[...SKIP_TAGS].join(', ')}, [data-note-overlay]`

/** Marks each block of rich HTML whose text reads in another language than its container. */
export function tagBlockLanguages(html: string, language: ContentLanguage | undefined): string {
  const document = new DOMParser().parseFromString(html, 'text/html')
  const ownText = new Map<Element, string>()
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement
    if (!parent || parent.closest(IGNORED_SELECTOR)) continue
    const block = parent.closest(BLOCK_SELECTOR)
    if (!block) continue
    const boundary = parent.closest('[lang], [data-chat-insert]')
    if (boundary && block.contains(boundary)) continue
    ownText.set(block, (ownText.get(block) ?? '') + (node.textContent ?? ''))
  }

  for (const block of document.body.querySelectorAll<HTMLElement>(BLOCK_SELECTOR)) {
    if (block.closest(IGNORED_SELECTOR) || !acceptsRuntimeLanguage(block)) continue
    const text = ownText.get(block) ?? ''
    if (!text.trim()) continue
    const inherited = block.parentElement?.closest('[lang]')?.getAttribute('lang') ?? language
    setRuntimeLanguage(block, blockLanguage(text, inherited as ContentLanguage | undefined))
  }
  return document.body.innerHTML
}
