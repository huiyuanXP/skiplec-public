import { expect } from 'vitest'
import { Editor, createDocument, getHTMLFromFragment, type JSONContent } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { getDefaultExtensions, type ExtensionOptions } from '@/components/TiptapEditor/extensions'
import { markdownToEditorBlocks, markdownToEditorHtml } from './markdownConverter'
import { noteMarkdown } from './noteSource'

export const editors: Editor[] = []

export function openEditor(markdown: string, options?: ExtensionOptions): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  const editor = new Editor({
    element,
    extensions: getDefaultExtensions(options),
    content: markdownToEditorHtml(markdown, '/files/'),
  })
  editors.push(editor)
  return editor
}

export function optionsFor(editor: Editor) {
  return {
    imageBaseUrl: '/files/',
    toEditorHtml: (html: string) =>
      getHTMLFromFragment(createDocument(html, editor.schema, editor.options.parseOptions).content, editor.schema),
  }
}

export function save(editor: Editor, source: string | undefined): string {
  return noteMarkdown(editor.getHTML(), source, optionsFor(editor))
}

export function insertInTextblock(editor: Editor, match: string, text: string): void {
  let target = -1
  editor.state.doc.descendants((node, pos) => {
    if (target < 0 && node.isTextblock && node.textContent === match) target = pos + node.nodeSize - 1
  })
  expect(target).toBeGreaterThanOrEqual(0)
  editor.view.dispatch(editor.state.tr.insertText(text, target))
}

export function appendToText(editor: Editor, match: string, text: string): void {
  let target = -1
  editor.state.doc.descendants((node, pos) => {
    if (target < 0 && node.isText && node.text?.includes(match)) {
      target = pos + node.text.indexOf(match) + match.length
    }
  })
  expect(target).toBeGreaterThanOrEqual(0)
  editor.view.dispatch(editor.state.tr.insertText(text, target))
}

export function topLevelTextblocks(editor: Editor): Array<{ index: number; pos: number; size: number }> {
  const blocks: Array<{ index: number; pos: number; size: number }> = []
  let nodeIndex = 0
  editor.state.doc.forEach((node, pos) => {
    if (node.isTextblock && node.type.name !== 'codeBlock' && node.textContent.trim())
      blocks.push({ index: nodeIndex, pos, size: node.nodeSize })
    nodeIndex += 1
  })
  return blocks
}

export function stripHeadingIds(node: JSONContent): JSONContent {
  const copy: JSONContent = { ...node }
  if (copy.type === 'heading' && copy.attrs) {
    const attrs = { ...copy.attrs }
    delete attrs.id
    delete attrs['data-toc-id']
    delete attrs.dataTocId
    copy.attrs = attrs
  }
  if (copy.content) copy.content = copy.content.map(stripHeadingIds)
  return copy
}

export function contentBlocks(markdown: string) {
  return markdownToEditorBlocks(markdown, '/files/').filter((block) => block.html.trim() !== '')
}

export function topLevelNodes(editor: Editor): Array<{ node: PMNode; pos: number; size: number }> {
  const elements: Array<{ node: PMNode; pos: number; size: number }> = []
  editor.state.doc.forEach((node, pos) => elements.push({ node, pos, size: node.nodeSize }))
  return elements
}

export function appendParagraph(editor: Editor, text: string, atStart = false): void {
  const paragraph = editor.schema.nodes.paragraph.create(null, editor.schema.text(text))
  const pos = atStart ? 0 : editor.state.doc.content.size
  editor.view.dispatch(editor.state.tr.insert(pos, paragraph))
}

export function deleteNodeAt(editor: Editor, index: number): void {
  const target = topLevelNodes(editor)[index]
  editor.view.dispatch(editor.state.tr.delete(target.pos, target.pos + target.size))
}

export function swapTopLevel(editor: Editor, a: number, b: number): void {
  const nodes = topLevelNodes(editor).map((entry) => entry.node)
  ;[nodes[a], nodes[b]] = [nodes[b], nodes[a]]
  const doc = editor.state.doc.type.create(editor.state.doc.attrs, nodes)
  editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, doc.content))
}

function normalizeDocument(node: JSONContent): JSONContent {
  const stripped = stripHeadingIds(node)
  if (!stripped.content) return stripped
  const content = stripped.content
    .map(normalizeDocument)
    .filter((child) => !(child.type === 'paragraph' && isParagraphEmpty(child)))
  return { ...stripped, content }
}

function isParagraphEmpty(node: JSONContent): boolean {
  const content = node.content ?? []
  if (!content.length) return true
  return content.every((child) => child.type === 'text' && !(child.text ?? '').trim())
}

export function expectSameDocument(saved: string, edited: Editor, label = ''): void {
  const reopened = openEditor(saved, { lazyImages: edited.schema.nodes.image.isInline })
  expect(normalizeDocument(reopened.getJSON()), label).toEqual(normalizeDocument(edited.getJSON()))
}

export function expectNoPrivateUseCharacters(saved: string, label = ''): void {
  expect(saved, `${label}\nprivate-use character in saved markdown:\n${saved}`).not.toMatch(/[\uE000-\uF8FF]/)
}

export function expectSavedSource(saved: string, source: string, added: string, label = ''): void {
  expect(saved, `${label}\nadded text missing in saved markdown:\n${saved}`).toContain(added)
  expectNoPrivateUseCharacters(saved, label)
  expect(saved.replace(added, ''), `${label}\nsaved markdown after removing added text:\n${saved}`).toBe(source)
}

// Text, formatting and structure as a reader sees them; Markdown-insensitive whitespace, empty paragraphs, editor ids and internal dollar marks are left out.
export function documentOutline(editor: Editor): string {
  const marksOf = (node: JSONContent): string[] =>
    (node.marks ?? [])
      .filter((mark) => mark.type !== 'escapedDollar' && mark.type !== 'mathSource')
      .map((mark) => {
        if (mark.type !== 'link') return mark.type
        const href = String(mark.attrs?.href ?? '')
        const title = mark.attrs?.title
        return typeof title === 'string' && title ? `link:${href} ${title}` : `link:${href}`
      })
      .sort()
  const attrsOf = (node: JSONContent): Record<string, unknown> | undefined => {
    if (node.type === 'heading') return { level: Number(node.attrs?.level ?? 1) }
    if (node.type === 'orderedList') return { start: Number(node.attrs?.start ?? 1) }
    if (node.type === 'codeBlock') return { language: String(node.attrs?.language ?? '') }
    if (node.type === 'image') {
      return {
        src: String(node.attrs?.src ?? ''),
        alt: String(node.attrs?.alt ?? ''),
        title: node.attrs?.title ?? null,
      }
    }
    if (node.type === 'chatInsert')
      return { label: String(node.attrs?.label ?? ''), open: Boolean(node.attrs?.open ?? true) }
    return undefined
  }
  const formulaText = (node: JSONContent): string =>
    `[${node.attrs?.display === 'yes' ? 'display:' : ''}${String(node.attrs?.latex).replace(/\s+/g, '')}]`
  const inline = (children: readonly JSONContent[]): string => {
    let text = ''
    let open: string | undefined
    const push = (part: string, marks: string[]) => {
      const key = marks.length ? marks.join(',') : undefined
      if (key !== open) {
        if (open !== undefined) text += '\u0003'
        if (key !== undefined) text += `\u0001${key}\u0002`
        open = key
      }
      text += part
    }
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]
      if (
        child.type === 'text' &&
        !(child.text ?? '').trim() &&
        children[index - 1]?.attrs?.latex !== undefined &&
        children[index + 1]?.attrs?.latex !== undefined
      ) {
        continue
      }
      const marks = marksOf(child)
      if (child.type === 'text') {
        const value = child.text ?? ''
        const leading = value.match(/^\s*/)?.[0] ?? ''
        const trailing = value.slice(leading.length).match(/\s*$/)?.[0] ?? ''
        const core = value.slice(leading.length, value.length - trailing.length)
        if (leading) push(leading, [])
        if (core) push(core, marks)
        if (trailing) push(trailing, [])
      } else if (child.type === 'hardBreak') {
        push('\n', [])
      } else if (child.attrs?.latex !== undefined) {
        push(formulaText(child), marks)
      } else if (child.type === 'image') {
        push(JSON.stringify(attrsOf(child)), marks)
      } else {
        push(`[${child.type}]`, marks)
      }
    }
    if (open !== undefined) text += '\u0003'
    return text
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ ?\n ?/g, '\n')
      .trim()
  }
  const outline = (node: JSONContent): unknown => {
    if (node.type === 'text') return node.text
    if (node.type === 'paragraph' || node.type === 'heading') {
      const text = inline(node.content ?? [])
      if (!text) return ''
      const attrs = attrsOf(node)
      return [node.type, ...(attrs ? [attrs] : []), text]
    }
    if (node.attrs?.latex !== undefined) {
      const marks = marksOf(node)
      return [node.type, ...(marks.length ? [{ marks }] : []), formulaText(node)]
    }
    const attrs = attrsOf(node)
    const children = (node.content ?? []).map(outline).filter(Boolean)
    return [node.type, ...(attrs ? [attrs] : []), ...children]
  }
  return JSON.stringify(outline(editor.getJSON() as JSONContent), null, 1)
}

export function destroyEditors(): void {
  editors.splice(0).forEach((editor) => editor.destroy())
}
