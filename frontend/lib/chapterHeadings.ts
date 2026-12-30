import type { Node as PMNode } from '@tiptap/pm/model'
import type { Element, ElementContent, Root, RootContent } from 'hast'
import { NOTE_OVERLAY_SELECTOR, queryNoteElements } from './noteOverlay'

// Markdown prefixes content inside these containers, so the server keeps it in the enclosing chapter.
const containers = {
  blockquote: ['blockquote'],
  ul: ['bulletList'],
  ol: ['orderedList'],
  table: ['noteTable', 'table'],
}
const editorContainers = new Set(Object.values(containers).flat())
const htmlContainers = new Set(Object.keys(containers))
const excludedContainers = [...htmlContainers, '[data-footnotes]', '.ProseMirror-widget'].join(',')
const decoration = [
  NOTE_OVERLAY_SELECTOR,
  '.ProseMirror-widget',
  '.ProseMirror-trailingBreak',
  '.ProseMirror-separator',
].join(',')

// An inline atom such as a formula can be the entire title.
function hasContent(text: string, hasInlineElement: boolean) {
  return text.trim() !== '' || hasInlineElement
}

interface ChapterHeading {
  pos: number
  title: string
  start: number
  end: number
}

export function chapterHeadings(doc: PMNode): ChapterHeading[] {
  const headings: ChapterHeading[] = []
  doc.descendants((node, pos) => {
    if (editorContainers.has(node.type.name)) return false
    if (node.type.name === 'heading' && node.attrs.level === 2) {
      const title = node.textContent.trim()
      if (hasContent(title, node.children.some((child) => !child.isText))) {
        const parent = doc.resolve(pos)
        const block = parent.depth === 0 ? pos : parent.before(1)
        const previous = headings[headings.length - 1]
        // Keep a disclosure together until a second chapter starts inside it.
        const start = previous && block <= previous.pos ? pos : block
        if (previous) previous.end = start
        headings.push({ pos, title, start, end: doc.content.size })
      }
    }
    return !node.isTextblock
  })
  return headings
}

export const isFootnotes = (node: RootContent) => node.type === 'element' && node.properties?.dataFootnotes !== undefined

function text(node: ElementContent): string {
  if (node.type === 'text') return node.value
  return node.type === 'element' ? node.children.map(text).join('') : ''
}

type Parent = Root | Element

export function hastChapterHeadings(tree: Root) {
  const headings: Array<{ node: Element; parent: Parent; top: number; title: string }> = []
  const visit = (parent: Parent, top: number | null) => {
    parent.children.forEach((node, index) => {
      if (node.type !== 'element' || htmlContainers.has(node.tagName)) return
      if (isFootnotes(node) || node.properties?.dataNoteOverlay !== undefined) return
      if (node.tagName !== 'h2') {
        visit(node, top ?? index)
        return
      }
      const title = text(node).trim()
      if (hasContent(title, node.children.some((child) => child.type === 'element'))) {
        headings.push({ node, parent, top: top ?? index, title })
      }
    })
  }
  visit(tree, null)
  return headings
}

export function domChapterHeadings(root: ParentNode) {
  const headings: Array<{ element: HTMLElement; title: string }> = []
  for (const element of queryNoteElements(root, 'h2')) {
    if (element.closest(excludedContainers)) continue
    let title = ''
    let hasInlineElement = false
    for (const child of element.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        if ((child as HTMLElement).matches(decoration)) continue
        hasInlineElement = true
      } else if (child.nodeType !== Node.TEXT_NODE) continue
      title += child.textContent ?? ''
    }
    if (hasContent(title, hasInlineElement)) headings.push({ element, title })
  }
  return headings
}
