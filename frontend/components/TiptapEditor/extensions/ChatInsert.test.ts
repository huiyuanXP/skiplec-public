import { afterEach, describe, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { htmlToMarkdown, markdownToEditorHtml } from '../../../utils/markdownConverter'
import { ChatInsert } from './ChatInsert'

let editor: Editor | null = null

function createEditor(markdown: string): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  editor = new Editor({ element, extensions: [StarterKit, ChatInsert], content: markdownToEditorHtml(markdown) })
  return editor
}

const STORED = [
  'Before.',
  '',
  '<details data-chat-insert open>',
  '<summary>From Chat</summary>',
  '',
  'Entropy measures **disorder**.',
  '',
  '- one',
  '- two',
  '',
  '</details>',
  '',
  'After.',
].join('\n')

afterEach(() => {
  editor?.destroy()
  editor = null
  document.body.innerHTML = ''
})

describe('ChatInsert', () => {
  it('loads a stored source-marker block as one node holding the inserted blocks', () => {
    const e = createEditor(STORED)
    const blocks = e.getJSON().content ?? []
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'chatInsert', 'paragraph'])
    expect(blocks[1].attrs).toMatchObject({ label: 'From Chat', open: true })
    expect(blocks[1].content?.map((block) => block.type)).toEqual(['paragraph', 'bulletList'])
  })

  it('round-trips through markdown unchanged', () => {
    const e = createEditor(STORED)
    expect(htmlToMarkdown(e.getHTML())).toBe(STORED)
  })

  it('tags the label with its own language on screen and keeps the stored form', () => {
    const e = createEditor(STORED.replace('From Chat', '来自 Chat'))
    expect(e.view.dom.querySelector('summary')).toHaveAttribute('lang', 'zh-CN')
    expect(e.getHTML()).not.toContain('lang=')
  })

  it('keeps a collapsed block collapsed after save and reload', () => {
    const collapsed = STORED.replace('<details data-chat-insert open>', '<details data-chat-insert>')
    const e = createEditor(collapsed)
    expect(e.getJSON().content?.[1].attrs?.open).toBe(false)
    expect(htmlToMarkdown(e.getHTML())).toBe(collapsed)
  })

  it('renders a non-editable summary with the label and toggles open state when it is clicked', () => {
    const e = createEditor(STORED)
    const summary = e.view.dom.querySelector('details[data-chat-insert] > summary') as HTMLElement
    expect(summary.textContent).toBe('From Chat')
    expect(summary.getAttribute('contenteditable')).toBe('false')
    expect(e.view.dom.querySelector('details')?.hasAttribute('open')).toBe(true)

    summary.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(e.getJSON().content?.[1].attrs?.open).toBe(false)
    expect(e.view.dom.querySelector('details')?.hasAttribute('open')).toBe(false)
    expect(htmlToMarkdown(e.getHTML())).toContain('<details data-chat-insert>')
  })

  it('keeps a custom label and escapes markup in it', () => {
    const e = createEditor('<details data-chat-insert open>\n<summary>来自聊天 &amp; 笔记</summary>\n\nBody\n\n</details>')
    expect(e.getJSON().content?.[0].attrs?.label).toBe('来自聊天 & 笔记')
    expect(htmlToMarkdown(e.getHTML())).toContain('<summary>来自聊天 &amp; 笔记</summary>')
  })
})
