import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { measureReadingProgress } from '@/pages/HtmlNotes/readingProgress'
import { chapterIds } from '@/pages/HtmlNotes/readingProgressStore'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { htmlToMarkdown, markdownToEditorHtml, markdownToHtml } from '@/utils/markdownConverter'
import { getDefaultExtensions } from '.'
import { ChapterEnds } from './ChapterEnds'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

const NOTE = '<h1>Lecture</h1><h2>Intro</h2><p>a</p><h3>Detail</h3><p>a2</p><h2>Graphs</h2><p>b</p>'

const editors: Editor[] = []

function createEditor(content: string, chapterEnds = true): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  const extensions = chapterEnds ? [StarterKit, ChapterEnds] : [StarterKit]
  const editor = new Editor({ element, extensions, content })
  editors.push(editor)
  return editor
}

/** Each container as `index key after:<text of the block before it>`. */
function containers(root: ParentNode): string[] {
  return [...root.querySelectorAll('note-chapter-end')].map((element) => {
    let previous = element.previousElementSibling
    while (previous?.tagName === 'NOTE-CHAPTER-END') previous = previous.previousElementSibling
    return `${element.getAttribute('data-quiz-chapter')} ${element.getAttribute('data-quiz-key')} after:${previous?.textContent?.trim()}`
  })
}

const elements = (editor: Editor) => [...editor.view.dom.querySelectorAll('note-chapter-end')]

function positionOf(editor: Editor, text: string): number {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text?.includes(text)) found = pos + node.text.indexOf(text)
    return found < 0
  })
  return found
}

afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy())
  document.body.innerHTML = ''
})

describe.each([
  ['two chapters', '# Lecture\n\n## Intro\n\na\n\n## Graphs\n\nb', ['0 Intro#1 after:a', '1 Graphs#1 after:b']],
  ['no H2', '# Lecture\n\nonly text', ['0 note after:only text']],
  ['H2 inside a code block', '## Intro\n\n```\n## not a chapter\n```\n\nafter code', ['0 Intro#1 after:after code']],
  ['H2 inside a blockquote', '## Intro\n\n> ## quoted\n\nafter quote', ['0 Intro#1 after:after quote']],
  ['equal titles', '## Same\n\nfirst\n\n## Same\n\nsecond', ['0 Same#1 after:first', '1 Same#2 after:second']],
])('chapter containers with %s', (_, markdown, expected) => {
  it('sit at the same places in the editor and in the reader', () => {
    const editor = createEditor(markdownToHtml(markdown))
    expect(containers(editor.view.dom)).toEqual(expected)

    const reader = render(createElement(MarkdownRenderer, { content: markdown, baseImagePath: '/files/', chapterEnds: true }))
    expect(containers(reader.container)).toEqual(expected)
  })
})

// The server numbers chapters from the Markdown itself and is held to these cases too (test_chapters.py).
const headingCases: Array<{ name: string; markdown: string; chapters: string[] }> = JSON.parse(
  readFileSync(resolve(process.cwd(), 'backend/tests/learning/chapter_heading_cases.json'), 'utf8'),
)

/** The H2 titles behind the containers; a note without H2 has one container and no title. */
const chapterTitles = (root: ParentNode) =>
  [...root.querySelectorAll('note-chapter-end')]
    .map((element) => element.getAttribute('data-quiz-key') ?? '')
    .filter((key) => key !== 'note')
    .map((key) => key.replace(/#\d+$/, '').replace(/\s+/g, ' '))

describe.each(headingCases)('chapter headings: $name', ({ markdown, chapters }) => {
  it('are the same in the note editor and in the reader', () => {
    const element = document.body.appendChild(document.createElement('div'))
    const extensions = getDefaultExtensions({ chapterEnds: true })
    const editor = new Editor({ element, extensions, content: markdownToEditorHtml(markdown) })
    editors.push(editor)
    expect.soft(chapterTitles(editor.view.dom)).toEqual(chapters)

    const reader = render(createElement(MarkdownRenderer, { content: markdown, baseImagePath: '/files/', chapterEnds: true }))
    expect.soft(chapterTitles(reader.container)).toEqual(chapters)
    for (const root of [editor.view.dom, reader.container]) {
      const { titles } = measureReadingProgress({ root, scroller: root })
      expect.soft(titles.map((title) => title.trim().replace(/\s+/g, ' '))).toEqual(chapters.length ? chapters : [''])
    }
    expect(chapterIds(editor.state.doc)).toHaveLength(chapters.length || 1)

    const saved = htmlToMarkdown(editor.getHTML())
    editor.commands.setContent(markdownToEditorHtml(saved))
    expect.soft(chapterTitles(editor.view.dom)).toEqual(chapters)
    expect.soft(chapterIds(editor.state.doc)).toHaveLength(chapters.length || 1)
    expect(htmlToMarkdown(editor.getHTML())).toBe(saved)
  })
})

describe('lists in the note editor', () => {
  function listEditor(markdown: string) {
    const editor = new Editor({
      extensions: getDefaultExtensions({ lazyImages: true }),
      content: markdownToEditorHtml(markdown),
    })
    editors.push(editor)
    return editor
  }

  it.each([
    ['nested lists', '- a\n  1. b\n     - c\n  2. d\n- e'],
    ['multiple paragraphs', '- first\n\n  second\n- next'],
    ['ordered start', '3. first\n\n   second\n4. next'],
    ['two-digit number', '9. first\n10. next\n\n    second'],
    ['nested ordered start', '- item\n\n  3. three\n  4. four'],
    ['tasks', '- [ ] pending\n- [x] done'],
    ['nested tasks', '- [ ] pending\n  - [x] done'],
    ['multiple paragraphs in a task', '- [x] first\n\n  second'],
    ['formatted tasks', '- [x] first\n\n  second\n- [ ] **next**'],
    ['fenced code', '- item\n\n  ```js\n  a()\n\n    b()\n  ```'],
    ['inline and display math', '- inline $x^2$\n\n  $$y^2$$'],
    ['image', '- item\n\n  ![Graph](images/graph.png)'],
    ['inline image', '- before ![Graph](images/graph.png) after'],
    ['image with a title', '- ![Graph](images/graph.png "The \\"first\\" graph")'],
    ['table', '- item\n\n  | a | b |\n  | --- | --- |\n  | c | d |'],
    ['quote', '- item\n\n  > quoted\n  > \n  > again'],
    ['quote before a numbered list', '- > quoted\n\n  2. second'],
    ['code before a list', '- ```js\n    a()\n\n    b()\n  ```\n\n  - child'],
    ['image before a list', '- ![Graph](images/graph.png)\n\n  - child'],
    ['consecutive images', '- ![a](/a.png)\n\n  ![b](/b.png)'],
    ['adjacent bullet lists', '- - one\n\n  * two\n\n  - three'],
    ['rule under a star bullet', '- - one\n\n  *\n    ***'],
    ['adjacent ordered lists', '- 1. one\n\n  1) two\n\n  3. three'],
  ])('preserves %s across two saves', (_, markdown) => {
    const editor = listEditor(markdown)
    const saved = htmlToMarkdown(editor.getHTML())
    expect(saved).toBe(markdown)
    const reloaded = listEditor(saved)
    expect(reloaded.getJSON()).toEqual(editor.getJSON())
    expect(htmlToMarkdown(reloaded.getHTML())).toBe(saved)
  })

  it('keeps the steps after a table in the same item in the editor and reader', () => {
    const markdown = `# 笔记

- 实验步骤

  1. 准备数据

  | 名称 | 数值 |
  | --- | --- |
  | x | 1 |

  2. 执行 \`cat data | sort | uniq\`
  3. 记录结果
- 小结`
    const saved = htmlToMarkdown(listEditor(markdown).getHTML())
    const reloaded = listEditor(saved)
    expect(htmlToMarkdown(reloaded.getHTML())).toBe(saved)
    const reader = render(createElement(MarkdownRenderer, { content: saved, baseImagePath: '/files/' }))
    for (const root of [reloaded.view.dom, reader.container]) {
      expect(root.querySelectorAll('ul > li')).toHaveLength(2)
      const item = root.querySelector('ul > li')
      expect(item?.querySelectorAll('table tr')).toHaveLength(2)
      expect(item?.querySelectorAll(':scope > ol')).toHaveLength(2)
      const steps = item?.querySelector(':scope > ol[start="2"]')
      expect(steps?.querySelectorAll(':scope > li')).toHaveLength(2)
      expect(steps?.querySelector('code')?.textContent).toBe('cat data | sort | uniq')
    }
  })

  it('keeps the text of an ordered sublist written without a blank line', () => {
    const editor = listEditor('- item\n  3. three')
    expect(htmlToMarkdown(editor.getHTML())).toBe('- item\n\n  3. three')
  })

  it.each(['## Head', '| a |\n  | --- |\n  | b |', '***'])('loads the paragraph after %s without leading space', (block) => {
    const markdown = `- ${block}\n\n  text`
    const editor = listEditor(markdown)
    expect(editor.view.dom.querySelector('li > p')?.textContent).toBe('text')
    expect(htmlToMarkdown(editor.getHTML())).toBe(markdown)
  })

  it('keeps a paragraph before an empty nested item', () => {
    const editor = listEditor('- text\n\n  -')
    const saved = htmlToMarkdown(editor.getHTML())
    expect(saved).toBe('- text\n\n  -')
    const reloaded = listEditor(saved)
    expect(reloaded.view.dom.querySelector('li > p')?.textContent).toBe('text')
    expect(reloaded.view.dom.querySelector('li > ul > li')).not.toBeNull()
    expect(reloaded.getJSON()).toEqual(editor.getJSON())
  })

  it('roundtrips 60 combinations of blocks in nested list items', () => {
    const seed = 31025
    let state = seed
    function random(limit: number) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return Math.floor(state / 2 ** 32 * limit)
    }

    let serial = 0
    const id = () => `word${++serial}`
    function block(depth: number): string {
      switch (random(depth < 3 ? 10 : 8)) {
        case 0: return `<p>${id()}</p>`
        case 1: return `<table><thead><tr><th>${id()}</th></tr></thead><tbody><tr><td><code>${id()}</code></td></tr></tbody></table>`
        case 2: return `<blockquote><p>${id()}</p></blockquote>`
        // The Markdown parser includes the line break immediately before the closing fence.
        case 3: return `<pre><code class="language-js">${id()}\n\n  ${id()}\n</code></pre>`
        case 4: return `<p><span data-type="inlineMath" data-display="yes" data-latex="x=${id()}"></span></p>`
        case 5: return `<img src="/i.png" alt="${id()}">`
        case 6: return `<h2>${id()}</h2>`
        case 7: return '<hr>'
        case 8: return list(depth + 1, false)
        default: return list(depth + 1, true)
      }
    }
    function list(depth: number, ordered: boolean): string {
      const items = Array.from({ length: random(5) === 0 ? 2 : 1 }, () => {
        const blocks = Array.from({ length: random(4) + 1 }, () => block(depth))
        return `<li>${blocks.join('')}</li>`
      }).join('')
      return ordered ? `<ol start="${random(12) + 1}">${items}</ol>` : `<ul>${items}</ul>`
    }

    // Unique heading text gives stable outline ids across the two editor loads.
    const extensions = getDefaultExtensions({ chapterEnds: true }).map((extension) =>
      extension.name === 'tableOfContents' ? extension.configure({ getId: (text: string) => text }) : extension,
    )
    const editor = new Editor({ extensions })
    editors.push(editor)
    for (let i = 0; i < 60; i++) {
      const html = list(1, random(2) === 1)
      editor.commands.setContent(html)
      const before = editor.getJSON()
      const saved = htmlToMarkdown(editor.getHTML())
      const context = `seed=${seed} sample=${i}\n${saved}`
      editor.commands.setContent(markdownToEditorHtml(saved))
      const again = htmlToMarkdown(editor.getHTML())
      expect(again, context).toBe(saved)
      expect(editor.getJSON(), context).toEqual(before)
      expect(again.match(/word\d+/g), context).toEqual(html.match(/word\d+/g))
    }
  })

  it('starts a list with a paragraph in an empty editor', () => {
    const editor = listEditor('')
    editor.commands.toggleBulletList()
    expect(editor.getHTML()).toContain('<ul><li><p></p></li></ul>')
  })

  it.each(['- ', '3. '])('keeps multiline formulas stable inside a %s item', (marker) => {
    const indent = ' '.repeat(marker.length)
    const editor = listEditor(`${marker}inline $a +\n${indent}b$\n\n${indent}$$\n${indent}c + d\n${indent}$$`)
    const saved = htmlToMarkdown(editor.getHTML())
    expect(saved).toBe(`${marker}inline $a + b$\n\n${indent}$$c + d$$`)
    const reloaded = listEditor(saved)
    const doc = new DOMParser().parseFromString(reloaded.getHTML(), 'text/html')
    const math = doc.querySelectorAll('li [data-type="inlineMath"]')
    expect(Array.from(math, (el) => el.getAttribute('data-display'))).toEqual(['no', 'yes'])
    expect(htmlToMarkdown(reloaded.getHTML())).toBe(saved)
  })

  it.each([
    ['Enter', '- ab', '- a\n- b'],
    ['Backspace', '- a\n- b', '- a\n\nb'],
    ['Tab', '- a\n- b', '- a\n  - b'],
    ['Shift-Tab', '- a\n  - b', '- a\n- b'],
  ])('handles %s in a list item', (key, markdown, expected) => {
    const editor = listEditor(markdown)
    editor.commands.setTextSelection(positionOf(editor, 'b'))
    editor.commands.keyboardShortcut(key)
    expect(htmlToMarkdown(editor.getHTML())).toBe(expected)
  })
})

describe('ChapterEnds in the editor', () => {
  it('splits a disclosure at its first block and then at the next heading inside it', () => {
    const editor = new Editor({
      extensions: getDefaultExtensions({ chapterEnds: true }),
      content: '<h2>A</h2><details data-chat-insert><summary>Chat</summary><p>Intro</p><h2>B</h2>' +
        '<blockquote><h2>Quoted</h2></blockquote><h2>C</h2><p>End</p></details><h2>D</h2>',
    })
    editors.push(editor)
    const ids = chapterIds(editor.state.doc)
    expect(ids).toHaveLength(4)
    expect(ids[0]).not.toContain('Intro')
    expect(ids[1]).toContain('Intro')
    expect(ids[1]).toContain('Quoted')
    expect(ids[1]).not.toContain('End')
    expect(ids[2]).toContain('End')
  })

  it('leaves the document and its HTML as they are', () => {
    const plain = createEditor(NOTE, false)
    const withEnds = createEditor(NOTE)

    expect(elements(withEnds)).toHaveLength(2)
    expect(withEnds.getHTML()).toBe(plain.getHTML())
    expect(withEnds.getJSON()).toEqual(plain.getJSON())
    for (const element of elements(withEnds)) {
      expect(element).toHaveAttribute('data-note-overlay')
      expect(element).toHaveAttribute('contenteditable', 'false')
    }
  })

  it('keeps each container while its chapter is edited, renamed or moved down', () => {
    const editor = createEditor(NOTE)
    const [intro, graphs] = elements(editor)

    editor.commands.insertContentAt(positionOf(editor, 'a2'), 'more ')
    editor.commands.insertContentAt(positionOf(editor, 'Graphs'), 'Directed ')
    expect(elements(editor)).toEqual([intro, graphs])
    expect(graphs).toHaveAttribute('data-quiz-key', 'Graphs#1')

    editor.commands.insertContentAt(positionOf(editor, 'Intro') - 1, '<h2>Preface</h2><p>p</p>')

    expect(elements(editor).slice(1)).toEqual([intro, graphs])
    expect(elements(editor).map((element) => element.getAttribute('data-quiz-chapter'))).toEqual(['0', '1', '2'])
  })

  it('keeps what a container holds while the note around it is typed in', () => {
    const editor = createEditor(NOTE)
    const [intro] = elements(editor)
    const card = intro.appendChild(document.createElement('input'))
    card.value = 'half typed'

    editor.commands.insertContentAt(positionOf(editor, 'b'), 'typed elsewhere ')

    expect(elements(editor)[0].querySelector('input')).toBe(card)
    expect(card.value).toBe('half typed')
  })
})
