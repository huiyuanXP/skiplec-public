import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Editor, JSONContent } from '@tiptap/core'
import { htmlToMarkdown, markdownToEditorHtml } from './markdownConverter'
import { outline } from './noteOutline'
import { createNoteWriter } from './noteSource'
import {
  appendParagraph,
  appendToText,
  contentBlocks,
  deleteNodeAt,
  destroyEditors,
  expectNoPrivateUseCharacters,
  expectSameDocument,
  expectSavedSource,
  insertInTextblock,
  openEditor,
  optionsFor,
  save,
  swapTopLevel,
  topLevelNodes,
  topLevelTextblocks,
} from './noteSourceTestHelpers'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

vi.stubGlobal(
  'IntersectionObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  },
)

const NOTE = [
  '# 一级 标题',
  '',
  '1\\. 不是列表',
  '',
  '* 星号项一',
  '* 星号项二',
  '',
  '1) 序号一',
  '2) 序号二',
  '',
  '| 左 | 中 | 右 |',
  '| :--- | :---: | ---: |',
  '| a | b | c |',
  '| d | e | f |',
  '',
  '行内公式 $(d+1)\\times(d+1)$ 和行尾',
  '',
  '$$',
  'a = b \\\\',
  'c = d',
  '$$',
  '',
  '> 引用一行',
  '',
  '<details data-chat-insert open>',
  '<summary>来自聊天</summary>',
  '',
  '内部段落',
  '',
  '</details>',
  '',
  '```ts',
  'const x = 1',
  '```',
  '',
  '跳到[中文锚点](#中文锚点)',
  '',
  '见 [引用][ref]',
  '',
  '[ref]: https://example.com',
  '',
  '<!-- 注释 -->',
  '',
  '硬换行第一行  ',
  '第二行',
].join('\n')

afterEach(() => {
  destroyEditors()
  document.body.innerHTML = ''
})

function stripEscapedDollarMarks(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripEscapedDollarMarks)
  if (!node || typeof node !== 'object') return node
  const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) }
  if (Array.isArray(copy.marks)) {
    const marks = (copy.marks as Array<{ type?: string }>).filter((mark) => mark.type !== 'escapedDollar')
    if (marks.length) copy.marks = marks
    else delete copy.marks
  }
  if (Array.isArray(copy.content)) {
    const content = stripEscapedDollarMarks(copy.content) as Array<Record<string, unknown>>
    const merged: Array<Record<string, unknown>> = []
    for (const child of content) {
      const nested = Array.isArray(child.content) ? (child.content as Array<Record<string, unknown>>) : null
      const emptyParagraph =
        child.type === 'paragraph' &&
        (!nested?.length || nested.every((item) => item.type === 'text' && !String(item.text ?? '').trim()))
      if (emptyParagraph) continue
      const previous = merged[merged.length - 1]
      if (
        previous?.type === 'text' &&
        child.type === 'text' &&
        JSON.stringify(previous.marks ?? []) === JSON.stringify(child.marks ?? [])
      ) {
        previous.text = `${String(previous.text ?? '')}${String(child.text ?? '')}`
      } else {
        merged.push({ ...child })
      }
    }
    copy.content = merged
  }
  return copy
}

function insertInsideNode(editor: ReturnType<typeof openEditor>, match: string, nodeType: string, text: string): void {
  let targetPos = -1
  let targetSize = 0
  editor.state.doc.descendants((node, pos) => {
    if (targetPos < 0 && node.type.name === nodeType && node.textContent === match) {
      targetPos = pos
      targetSize = node.nodeSize
    }
  })
  if (targetPos < 0) throw new Error(`missing ${nodeType} ${match}`)
  const paragraph = editor.schema.nodes.paragraph.create(null, editor.schema.text(text))
  const node =
    nodeType === 'listItem'
      ? editor.schema.nodes.bulletList.create(null, editor.schema.nodes.listItem.create(null, paragraph))
      : paragraph
  editor.view.dispatch(editor.state.tr.insert(targetPos + targetSize - 1, node))
}

function insertParagraphInListItem(editor: ReturnType<typeof openEditor>, match: string, text: string): void {
  let targetPos = -1
  let targetSize = 0
  editor.state.doc.descendants((node, pos) => {
    if (targetPos < 0 && node.type.name === 'listItem' && node.textContent === match) {
      targetPos = pos
      targetSize = node.nodeSize
    }
  })
  if (targetPos < 0) throw new Error(`missing list item ${match}`)
  const paragraph = editor.schema.nodes.paragraph.create(null, editor.schema.text(text))
  editor.view.dispatch(editor.state.tr.insert(targetPos + targetSize - 1, paragraph))
}

function textStart(editor: ReturnType<typeof openEditor>, needle: string): number {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    if (found >= 0 || !node.isText || !node.text) return
    const index = node.text.indexOf(needle)
    if (index >= 0) found = pos + index
  })
  if (found < 0) throw new Error(`missing text ${needle}`)
  return found
}

function nodesOfType(node: JSONContent, type: string): JSONContent[] {
  const result: JSONContent[] = []
  const visit = (child: JSONContent) => {
    if (child.type === type) result.push(child)
    child.content?.forEach(visit)
  }
  visit(node)
  return result
}

function inlineLatex(node: JSONContent): string[] {
  return nodesOfType(node, 'inlineMath').map((child) => String(child.attrs?.latex ?? ''))
}

function countHardBreaks(node: JSONContent): number {
  return nodesOfType(node, 'hardBreak').length
}

describe('note writer', () => {
  it('uses the same keys as a whole editor load across mixed and seeded random notes', () => {
    const options = optionsFor(openEditor(''))
    const writer = createNoteWriter(options)
    const check = (source: string) => {
      const root = document.createElement('div')
      root.innerHTML = options.toEditorHtml(markdownToEditorHtml(source, options.imageBaseUrl))
      expect(writer.keys(source), source).toEqual(Array.from(root.children, outline).filter((keys) => keys.pair))
    }
    const pieces = [
      '# 标题',
      '第一行  \n第二行 $x_1$ 与 $y$',
      '![图片](a.png "图")',
      '见 [链接][id]',
      '[id]: https://example.com',
      '---',
      '> 引用\n>\n> * 子项',
      '- [x] 完成\n- [ ] 继续',
      '3. 甲\n4. 乙',
      '| 甲 | 乙 |\n| --- | --- |\n| $x$ | **乙** |',
      '~~~js\n$5\n~~~',
      '前<span data-citation="" data-page="1"></span>后',
      '$$\nx+y\n$$',
      '金钱 \\$5',
    ]
    for (const source of [
      NOTE,
      '',
      '\r\n',
      pieces.join('\n\n'),
      '开头 <span>\n\n下一段\n\n</span>',
      '前面\n\n<div>\n\n**段落**',
      '<!-- 注释 -->\n\n> 一\n\n> 二',
      '<div/>\n\n下一段',
      '公式 $x$ 和 &#57344;0&#57345;',
      '公式 $z$ 和 &#57344;0&#57345;',
    ])
      check(source)
    let seed = 394
    const pick = () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return pieces[seed % pieces.length]
    }
    for (let i = 0; i < 40; i++) check(Array.from({ length: 7 }, pick).join(i % 2 ? '\n\n' : '\r\n'))
  })

  it('allows formula line joining only on reopen and keeps spaces within a line significant', () => {
    const writer = createNoteWriter(optionsFor(openEditor('')))
    const [multiline] = writer.keys('前 $$a +\n  b$$ 后')
    const [joined] = writer.keys('前 $$a + b$$ 后')
    const [double] = writer.keys('前 $$a +  b$$ 后')
    expect(multiline.pair).not.toBe(joined.pair)
    expect(multiline.check).toBe(joined.check)
    expect(double.check).not.toBe(joined.check)
  })

  it('matches a fresh writer through edits, undo, a failed save and a server reload', () => {
    const original = '* 甲\n* 乙\n\n> 引用\n\n末段 $x$ [链接][ref]\n\n[ref]: https://example.com\n'
    const editor = openEditor(original)
    const writer = createNoteWriter(optionsFor(editor))
    const check = (source: string) => {
      const result = writer.markdown(editor.getHTML(), source)
      expect(result).toBe(save(editor, source))
      return result
    }
    writer.prepare(original)
    appendToText(editor, '末段', '一')
    const saved = check(original)
    appendToText(editor, '甲', '二')
    check(saved)
    appendToText(editor, '引用', '三')
    const retried = check(saved)
    expect(editor.commands.undo()).toBe(true)
    check(retried)
    const server = original.replace('$x$', '$y$').replace('example.com', 'example.org').replaceAll('* ', '+ ')
    editor.commands.setContent(markdownToEditorHtml(server, '/files/'))
    expect(check(server)).toBe(server)
    appendToText(editor, '乙', '四')
    check(server)
  })
})

// List start, task state, code language and image metadata need node commands because the toolbar
// offers no direct controls for them, link titles, image dimensions, highlighting, color or alignment.
describe('changing only an attribute', () => {
  function check(before: string, after: string, edit: (editor: Editor) => void, verify = expectSameDocument) {
    const tail = '\n\n[目录](#中文)\n\n末段\n'
    const source = before + tail
    const editor = openEditor(source, { lazyImages: true })
    const writer = createNoteWriter(optionsFor(editor))
    edit(editor)
    const saved = writer.markdown(editor.getHTML(), source)
    expect(saved).toBe(after + tail)
    verify(saved, editor)
    appendToText(editor, '末段', '加')
    expect(writer.markdown(editor.getHTML(), saved)).toBe(saved.replace('末段', '末段加'))
  }

  it.each([
    ['https://example.org/search?q=C++', 'https://example.org/search?q=C%2B%2B'],
    ['https://example.org/lesson%23notes', 'https://example.org/lesson#notes'],
    ['https://example.org/?page=1&lang=zh', 'https://example.org/?page=2&lang=zh'],
    ['https://example.org/?i=sin(x)', 'https://example.org/?i=sin(cos(x))'],
    ['#第一章', '#第二章'],
  ])('changes a link from %s to %s', (before, after) => {
    const list = (href: string) => `- [课程](${href}) 与 $x$\n- 乙`
    check(
      list(before),
      list(after),
      (editor) => {
        editor
          .chain()
          .setTextSelection(textStart(editor, '课程') + 1)
          .extendMarkRange('link')
          .setLink({ href: after })
          .run()
      },
      (saved, editor) => {
        if (!after.startsWith('#')) return expectSameDocument(saved, editor)
        // Marked encodes the Chinese fragment that the toolbar stored verbatim.
        const reopened = openEditor(saved, { lazyImages: true })
        reopened.commands.setTextSelection(textStart(reopened, '课程') + 1)
        expect(reopened.getAttributes('link').href).toBe(encodeURI(editor.getAttributes('link').href))
      },
    )
  })

  it.each([
    ['inline LaTeX', '$x$ 的值', '$x^2$ 的值', 'x^2', 'no'],
    ['display LaTeX', '$$x$$', '$$y$$', 'y', 'yes'],
    ['formula display', '$x$', '$$x$$', 'x', 'yes'],
    ['formula indentation', '$$\na +\nb\n$$', '$$\na +\n  b\n$$', 'a +\n  b', 'yes'],
    ['LaTeX spacing', '$\\text{a b}$', '$\\text{a  b}$', '\\text{a  b}', 'no'],
  ])('changes %s', (_, before, after, latex, display) => {
    check(before, after, (editor) => {
      editor
        .chain()
        .setNodeSelection(1)
        .insertContent({ type: 'inlineMath', attrs: { latex, display, evaluate: 'no' } })
        .run()
    })
  })

  it.each(['\u3000', '\u00a0'])('changes a space to %j', (space) => {
    check('甲 乙', '甲' + space + '乙', (e) => e.view.dispatch(e.state.tr.insertText(space, 2, 3)))
  })

  it.each(['甲 乙', '甲[ ](#old)乙'])('links the space in %s to a new target', (before) => {
    check(before, '甲[ ](#new)乙', (e) =>
      e.chain().setTextSelection({ from: 2, to: 3 }).setLink({ href: '#new' }).run(),
    )
  })

  it('underlines a space', () => {
    check('甲 乙', '甲<u> </u>乙', (e) => e.chain().setTextSelection({ from: 2, to: 3 }).toggleUnderline().run())
  })

  it('extends a link to the following space', () => {
    check('[甲](#here) 乙', '[甲 ](#here)乙', (e) =>
      e.chain().setTextSelection({ from: 1, to: 3 }).setLink({ href: '#here' }).run(),
    )
  })

  it('extends bold to the following space', () => {
    check('**甲** 乙', '**甲 **乙', (e) => e.view.dispatch(e.state.tr.addMark(2, 3, e.schema.marks.bold.create())))
  })

  it('changes a paragraph to a code block', () => {
    check(
      '课',
      '```\n课\n```',
      (editor) => editor.commands.toggleCodeBlock(),
      (saved, editor) => {
        // Marked includes the newline before the closing fence in the reopened code.
        const block = editor.state.doc.child(0)
        expect(openEditor(saved, { lazyImages: true }).state.doc.child(0).toJSON()).toEqual({
          ...block.toJSON(),
          content: [{ type: 'text', text: block.textContent + '\n' }],
        })
      },
    )
  })

  const chat = '<details data-chat-insert open>\n<summary>来自聊天</summary>\n\n段落\n\n</details>'
  const image = '![说明](a.png "标题")'
  const changeImage = (attrs: Record<string, string>) => (editor: Editor) =>
    editor.chain().setNodeSelection(1).updateAttributes('image', attrs).run()
  const cases: [string, string, string, (editor: Editor) => void][] = [
    ['heading level', '# 课', '## 课', (e) => e.commands.toggleHeading({ level: 2 })],
    ['ordered list start', '3. 课', '7. 课', (e) => e.commands.updateAttributes('orderedList', { start: 7 })],
    ['bullet to ordered list', '- 课', '1. 课', (e) => e.commands.toggleOrderedList()],
    ['ordered to bullet list', '1. 课', '- 课', (e) => e.commands.toggleBulletList()],
    [
      'task state',
      '- [ ] 课',
      '- [x] 课',
      (e) => e.chain().setNodeSelection(3).updateAttributes('taskCheckbox', { checked: true }).run(),
    ],
    ['blockquote', '课', '> 课', (e) => e.commands.toggleBlockquote()],
    [
      'add link',
      '课程',
      '[课程](#start)',
      (e) => e.chain().setTextSelection({ from: 1, to: 3 }).extendMarkRange('link').setLink({ href: '#start' }).run(),
    ],
    [
      'remove link',
      '[课程](#start)',
      '课程',
      (e) => e.chain().setTextSelection(2).extendMarkRange('link').unsetLink().run(),
    ],
    ['code language', '```js\nx\n```', '```ts\nx\n```', (e) => e.commands.setCodeBlock({ language: 'ts' })],
    ['image URL', image, '![说明](b.png "标题")', changeImage({ src: '/files/b.png' })],
    ['image alt', image, '![新图](a.png "标题")', changeImage({ alt: '新图' })],
    ['image title', image, '![说明](a.png "新标题")', changeImage({ title: '新标题' })],
    ['chat disclosure', chat, chat.replace(' open', ''), (e) => e.view.dom.querySelector('summary')?.click()],
    [
      'Mermaid source',
      '```mermaid\ngraph LR\nA-->B\n```',
      '```mermaid\ngraph LR\nA-->C\n```',
      (e) => e.chain().setNodeSelection(0).updateAttributes('mermaidBlock', { source: 'graph LR\nA-->C\n' }).run(),
    ],
  ]
  it.each(cases)('changes %s', (_, before, after, edit) => check(before, after, edit))

  it.each([
    ['toggleBold', '**课程**'],
    ['toggleItalic', '*课程*'],
    ['toggleStrike', '~~课程~~'],
    ['toggleUnderline', '<u>课程</u>'],
    ['toggleCode', '`课程`'],
  ] as const)('%s adds and removes the mark', (command, marked) => {
    const toggle = (editor: Editor) => editor.chain().setTextSelection({ from: 1, to: 3 })[command]().run()
    check('课程', marked, toggle)
    check(marked, '课程', toggle)
  })

  it('keeps an untouched multi-line formula verbatim when its list item is edited', () => {
    const source = '1. 甲文\n\n   $$\n   (a)\n     (b)\n   $$\n\n   * 子项\n2. 二\n'
    const editor = openEditor(source)
    appendToText(editor, '甲文', '加')
    expect(save(editor, source)).toBe(source.replace('甲文', '甲文加'))
  })

  const wraps = [
    '[课程](@) 例题',
    '- [课程](@) 例题\n- 乙',
    '| [课程](@) 例题 | 乙 |\n| - | - |',
    '例题 $x$ [课程](@) 与 $y$',
  ]
  it.each([
    'f(x)',
    'sin(cos(x))',
    'a(b(c(d)))',
    'sin(x))',
    'a(b',
    'a+b c',
    '(a b',
    '\\(',
    '$x$_a_',
    '$5_b',
    'C%2B%2B',
    '#中文',
    'a<b>',
    'a(\\',
    '>$&amp;$',
    '中$&amp;$',
  ])('keeps the address %s through both kinds of edit', (target) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const href = target.startsWith('#') ? target : 'https://example.org/?q=' + target
      for (const wrap of wraps) {
        let source = wrap.replace('@', '#old') + '\n\n末段\n'
        let editor = openEditor(source)
        editor
          .chain()
          .setTextSelection(textStart(editor, '课程') + 1)
          .extendMarkRange('link')
          .setLink({ href })
          .run()
        for (const text of ['', '末段', '例题', '末段']) {
          if (text) appendToText(editor, text, '加')
          source = save(editor, source)
          const reopened = openEditor(source)
          reopened.commands.setTextSelection(textStart(reopened, '课程') + 1)
          expect(reopened.getAttributes('link').href, source).toBe(encodeURI(href).replace(/%25/g, '%'))
          expect(reopened.state.doc.textContent).toBe(editor.state.doc.textContent)
          expect(inlineLatex(reopened.getJSON())).toEqual(inlineLatex(editor.getJSON()))
          expect(warn).not.toHaveBeenCalled()
          editor = reopened
        }
      }
    } finally {
      warn.mockRestore()
    }
  })

  it('preserves an untouched Chinese fragment verbatim', () => {
    const source = '[目录](#中文)\n\n相邻段\n\n末段\n'
    const editor = openEditor(source)
    appendToText(editor, '末段', '加')
    expect(save(editor, source)).toBe(source.replace('末段', '末段加'))
  })
})

describe('saving unchanged notes', () => {
  it('writes the source verbatim', () => {
    const editor = openEditor(NOTE)
    expect(save(editor, NOTE)).toBe(NOTE)
  })

  it('keeps CRLF and the trailing newline verbatim', () => {
    const source = `${NOTE.replace(/\n/g, '\r\n')}\r\n`
    const editor = openEditor(source)
    expect(save(editor, source)).toBe(source)
  })
})

describe('editing one top-level text block', () => {
  it('keeps every other block verbatim and reproduces the edited document', () => {
    const sources = contentBlocks(NOTE)
    const probe = openEditor(NOTE)
    const textblocks = topLevelTextblocks(probe)
    expect(sources.length).toBe(topLevelNodes(probe).length)
    expect(textblocks.length).toBeGreaterThan(3)

    for (const block of textblocks) {
      const editor = openEditor(NOTE)
      const target = topLevelTextblocks(editor)[textblocks.indexOf(block)]
      editor.view.dispatch(editor.state.tr.insertText('改', target.pos + target.size - 1))
      const saved = save(editor, NOTE)

      let cursor = -1
      sources.forEach((source, index) => {
        if (index === block.index) return
        const text = source.source.trimEnd()
        const at = saved.indexOf(text, cursor + 1)
        expect(at, `edited ${block.index}: block ${index} missing after ${cursor}`).toBeGreaterThan(cursor)
        cursor = at
      })
      expectSameDocument(saved, editor, `edited block ${block.index}`)
    }
  })
})

describe('editing a list or table', () => {
  it('keeps other list items and their markers verbatim when one item changes', () => {
    const unordered = openEditor(NOTE)
    insertInTextblock(unordered, '星号项二', '改')
    const unorderedSaved = save(unordered, NOTE)
    expect(unorderedSaved).toContain('* 星号项一\n')
    expect(unorderedSaved).toContain('* 星号项二改')
    expect(unorderedSaved).not.toContain('- 星号项')

    const ordered = openEditor(NOTE)
    insertInTextblock(ordered, '序号二', '改')
    const orderedSaved = save(ordered, NOTE)
    expect(orderedSaved).toContain('1) 序号一\n')
    expect(orderedSaved).toContain('2) 序号二改')
    expectSameDocument(orderedSaved, ordered)
  })

  it('keeps consecutive numbering after inserting an ordered item in the middle', () => {
    const editor = openEditor(NOTE)
    const list = topLevelNodes(editor).find((entry) => entry.node.type.name === 'orderedList')
    const first = list?.node.firstChild
    if (!list || !first) throw new Error('missing ordered list')
    const inserted = editor.schema.nodes.listItem.create(
      null,
      editor.schema.nodes.paragraph.create(null, editor.schema.text('插入项')),
    )
    editor.view.dispatch(editor.state.tr.insert(list.pos + 1 + first.nodeSize, inserted))

    const saved = save(editor, NOTE)
    expect(saved).toContain('1) 序号一')
    expect(saved).toContain('2) 插入项')
    expect(saved).toContain('3) 序号二')
    expectSameDocument(saved, editor)
  })

  it('numbers from the list start and reindents items when the digit width changes', () => {
    const source = ['8. 甲', '', '   第二段', '9. 乙', '', '   $$', '   (d+1)\\times(d+1)', '   $$'].join('\n')
    const editor = openEditor(source)
    const list = topLevelNodes(editor).find((entry) => entry.node.type.name === 'orderedList')
    if (!list) throw new Error('missing ordered list')
    const inserted = editor.schema.nodes.listItem.create(
      null,
      editor.schema.nodes.paragraph.create(null, editor.schema.text('新项')),
    )
    editor.view.dispatch(editor.state.tr.insert(list.pos + 1, inserted))
    const saved = save(editor, source)
    expect(saved).toContain('8. 新项')
    expect(saved).toContain('9. 甲')
    expect(saved).toContain('10. 乙')
    expect(saved).toContain('(d+1)\\times(d+1)')
    expectSameDocument(saved, editor)
  })

  it('keeps all-1 ordered markers when positions do not change', () => {
    const source = '1. 甲\n1. 乙'
    const editor = openEditor(source)
    insertInTextblock(editor, '甲', '改')
    expect(save(editor, source)).toBe('1. 甲改\n1. 乙')
  })

  it('keeps untouched table rows and the alignment row verbatim when one cell changes', () => {
    const editor = openEditor(NOTE)
    insertInTextblock(editor, 'd', 'x')
    const saved = save(editor, NOTE)
    expect(saved).toContain('| 左 | 中 | 右 |')
    expect(saved).toContain('| :--- | :---: | ---: |')
    expect(saved).toContain('| a | b | c |')
    expect(saved).toContain('| dx | e | f |')
    expectSameDocument(saved, editor)
  })
})

describe('structural edits', () => {
  it('omits a deleted block while keeping the reference definition', () => {
    const editor = openEditor(NOTE)
    deleteNodeAt(editor, 1)
    const saved = save(editor, NOTE)
    expect(saved).not.toContain('1. 不是列表')
    expect(saved).toContain('# 一级 标题')
    expect(saved).toContain('[ref]: https://example.com')
    expectSameDocument(saved, editor)
  })

  it('reorders swapped blocks and keeps them verbatim', () => {
    const editor = openEditor(NOTE)
    swapTopLevel(editor, 1, 7)
    const saved = save(editor, NOTE)
    const quote = saved.indexOf('> 引用一行')
    const escaped = saved.indexOf('1\\. 不是列表')
    expect(quote).toBeGreaterThanOrEqual(0)
    expect(escaped).toBeGreaterThan(quote)
    expect(saved).toContain('# 一级 标题')
    expectSameDocument(saved, editor)
  })

  it('writes new paragraphs before and after the source blocks', () => {
    const editor = openEditor(NOTE)
    appendParagraph(editor, '开头新增', true)
    appendParagraph(editor, '结尾新增')
    const saved = save(editor, NOTE)
    expect(saved.startsWith('开头新增')).toBe(true)
    expect(saved.endsWith('结尾新增')).toBe(true)
    expect(saved).toContain('# 一级 标题')
    expectSameDocument(saved, editor)
  })

  it('closes an unclosed fence before a new trailing paragraph', () => {
    const source = '# 标题\n\n```ts\nconst x = 1'
    const editor = openEditor(source)
    appendParagraph(editor, '后加段落')
    const saved = save(editor, source)
    expect(saved).toContain('```ts\nconst x = 1\n```')
    expect(saved.endsWith('后加段落')).toBe(true)
    expectSameDocument(saved, editor)
  })

  it('keeps a leading comment and definition before the first block', () => {
    const source = '<!-- 开头注释 -->\n\n[ref]: https://example.com\n\n段落'
    const editor = openEditor(source)
    expect(save(editor, source)).toBe(source)
  })

  it('keeps a comment after the block it follows when that block is edited', () => {
    const source = '甲\n\n<!-- 注释 -->\n\n乙'
    const editor = openEditor(source)
    editor.view.dispatch(editor.state.tr.insertText('改', 2))
    expect(save(editor, source)).toBe('甲改\n\n<!-- 注释 -->\n\n乙')
  })

  it('keeps the reference definition after deleting the paragraph before it', () => {
    const source = '见 [引用][ref]\n\n[ref]: https://example.com\n\n后文'
    const editor = openEditor(source)
    deleteNodeAt(editor, 0)
    const saved = save(editor, source)
    expect(saved).not.toContain('见 [引用][ref]')
    expect(saved).toContain('[ref]: https://example.com')
    expect(saved).toContain('后文')
    expectSameDocument(saved, editor)
  })
})

describe('missing or unrelated source', () => {
  it('falls back to htmlToMarkdown when source is undefined', () => {
    const editor = openEditor(NOTE)
    expect(save(editor, undefined)).toBe(
      htmlToMarkdown(editor.getHTML(), { imageBaseUrl: '/files/', literalText: true }),
    )
  })

  it('falls back to htmlToMarkdown when source shares no blocks', () => {
    const editor = openEditor(NOTE)
    const source = '完全无关的一段\n\n另一段无关文字'
    expect(save(editor, source)).toBe(htmlToMarkdown(editor.getHTML(), { imageBaseUrl: '/files/', literalText: true }))
  })
})

describe('literal paragraphs and hard line breaks', () => {
  it('keeps escaping a step paragraph when it is the only block', () => {
    const source = '1\\. 步骤'
    const editor = openEditor(source)
    insertInTextblock(editor, '1. 步骤', '改')
    const saved = save(editor, source)
    expect(saved).toBe('1\\. 步骤改')
    expectSameDocument(saved, editor)
  })

  it('keeps the hard line break when a paragraph is edited', () => {
    const source = '第一行  \n第二行'
    const editor = openEditor(source)
    appendToText(editor, '第二行', '改')
    const saved = save(editor, source)
    expect(saved).toBe('第一行  \n第二行改')
    expectSameDocument(saved, editor)
  })

  it('keeps the hard line break inside an edited list item', () => {
    const source = '- 第一行  \n  第二行\n- 另一项\n\n结尾'
    const editor = openEditor(source)
    appendToText(editor, '第二行', '改')
    const saved = save(editor, source)
    expect(saved).toBe('- 第一行  \n  第二行改\n- 另一项\n\n结尾')
    expectSameDocument(saved, editor)
  })
})

describe('literal dollars in edited lists and tables', () => {
  it('keeps $5 in the edited list item and the untouched item', () => {
    const source = '* 价格 $5\n* 其他项'
    const editor = openEditor(source)
    appendToText(editor, '价格', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'list item with $5')
    expectSameDocument(saved, editor, 'list item with $5')
  })

  it('keeps an escaped dollar in an untouched table cell', () => {
    const source = '| 名称 | 价格 |\n| --- | --- |\n| 书 | \\$10 |'
    const editor = openEditor(source)
    appendToText(editor, '书', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'table with escaped dollar')
    expectSameDocument(saved, editor, 'table with escaped dollar')
  })

  it('keeps variable names and inline math in an edited list item', () => {
    const source = '* 变量 $X_MAX 和 $Y_MAX，$x$ 为数量\n* 其他项'
    const editor = openEditor(source)
    appendToText(editor, '数量', '补充。')
    const saved = save(editor, source)
    expect(saved).toBe('* 变量 \\$X_MAX 和 \\$Y_MAX，$x$ 为数量补充。\n* 其他项')
    expectNoPrivateUseCharacters(saved, 'list item with variables and inline math')
    const reopened = openEditor(saved)
    expect(stripEscapedDollarMarks(reopened.getJSON())).toEqual(stripEscapedDollarMarks(editor.getJSON()))
    expect(save(reopened, saved)).toBe(saved)
  })

  it('keeps variable names and inline math verbatim in an untouched second item', () => {
    const source = '* 第一项\n* 变量 $X_MAX 和 $Y_MAX，$x$ 为数量'
    const editor = openEditor(source)
    appendToText(editor, '第一项', '补充。')
    const saved = save(editor, source)
    expect(saved).toBe('* 第一项补充。\n* 变量 $X_MAX 和 $Y_MAX，$x$ 为数量')
    expectSameDocument(saved, editor, 'untouched second item with variables')
  })
})

describe('emoji headings and CRLF', () => {
  const source = ['# 重点📚', '', '* 甲', '* 乙', '', '$$', '(d+1)\\times(d+1)', '$$', '', '末段'].join('\n')

  it('rewrites only the edited last paragraph when the heading contains an emoji', () => {
    const editor = openEditor(source)
    appendToText(editor, '末段', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'emoji heading')
    expectSameDocument(saved, editor, 'emoji heading')
  })

  it('keeps CRLF and every untouched block when the heading contains an emoji', () => {
    const crlf = source.replace(/\n/g, '\r\n')
    const editor = openEditor(crlf)
    appendToText(editor, '末段', '补充。')
    const saved = save(editor, crlf)
    expectSavedSource(saved, crlf, '补充。', 'emoji heading with CRLF')
    expectSameDocument(saved, editor, 'emoji heading with CRLF')
  })
})

describe('indented top-level paragraphs', () => {
  it('keeps an indented later paragraph verbatim when the first paragraph changes', () => {
    const source = '第一段\n\n  维度 \\(x+y\\)\n\n末段'
    const editor = openEditor(source)
    appendToText(editor, '第一段', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'indented middle paragraph')
    expectSameDocument(saved, editor, 'indented middle paragraph')
  })

  it('keeps an indented first paragraph verbatim when the last paragraph changes', () => {
    const source = '  维度 \\(x+y\\)\n\n第一段\n\n末段'
    const editor = openEditor(source)
    appendToText(editor, '末段', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'indented first paragraph')
    expectSameDocument(saved, editor, 'indented first paragraph')
  })

  it('keeps the indented paragraph separate after deleting the paragraph before it', () => {
    const source = '- 甲\n\n中间段\n\n  缩进段'
    const editor = openEditor(source)
    deleteNodeAt(editor, 1)
    const saved = save(editor, source)
    expectNoPrivateUseCharacters(saved, 'indented paragraph after delete')
    expectSameDocument(saved, editor, 'indented paragraph after delete')
  })
})

describe('blockquote edits', () => {
  it('keeps the unedited formula paragraph in the same blockquote', () => {
    const source = '> 第一句\n>\n> $$\n> (d+1)\\times(d+1)\n> $$\n\n结尾'
    const editor = openEditor(source)
    appendToText(editor, '第一句', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'blockquote formula paragraph')
    expectSameDocument(saved, editor, 'blockquote formula paragraph')
  })

  it('keeps a blockquote written without a space after the marker', () => {
    const source = '>第一句\n>\n>$$\n>(d+1)\\times(d+1)\n>$$\n\n结尾'
    const editor = openEditor(source)
    appendToText(editor, '第一句', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'tight blockquote marker')
    expectSameDocument(saved, editor, 'tight blockquote marker')
  })

  it('keeps a list inside a blockquote when its first paragraph changes', () => {
    const source = '> 引用首段\n>\n> * 甲\n> * 乙\n>\n> 引用末段\n\n结尾'
    const editor = openEditor(source)
    appendToText(editor, '引用首段', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'blockquote with list')
    expectSameDocument(saved, editor, 'blockquote with list')
  })

  it('keeps an inner blockquote and formula when its paragraph changes', () => {
    const source = '> 外层首句\n>\n> > 内层首句\n> >\n> > $$\n> > (d+1)\\times(d+1)\n> > $$\n\n结尾'
    const editor = openEditor(source)
    appendToText(editor, '内层首句', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'nested blockquote')
    expectSameDocument(saved, editor, 'nested blockquote')
  })
})

describe('list items with multiple blocks', () => {
  const source = ['1. 甲', '', '   $$', '   (d+1)\\times(d+1)', '   $$', '', '   * 子项一', '   * 子项二'].join('\n')

  it('keeps the formula and nested list when the item paragraph changes', () => {
    const editor = openEditor(source)
    appendToText(editor, '甲', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'multi-block list item')
    expectSameDocument(saved, editor, 'multi-block list item')
  })

  it('keeps the item paragraph, formula and sibling nested item when a nested item changes', () => {
    const editor = openEditor(source)
    appendToText(editor, '子项二', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'nested list item')
    expectSameDocument(saved, editor, 'nested list item')
  })
})

describe('chat insert blocks', () => {
  const source = [
    '<details data-chat-insert open>',
    '<summary>来自聊天</summary>',
    '',
    '第一段内容',
    '',
    '第二段内容',
    '',
    '* 甲',
    '* 乙',
    '',
    '$$',
    '(d+1)\\times(d+1)',
    '$$',
    '',
    '</details>',
  ].join('\n')

  it('keeps the other paragraph, list markers and formula when one paragraph changes', () => {
    const editor = openEditor(source)
    appendToText(editor, '第一段内容', '补充。')
    const saved = save(editor, source)
    expect(saved).toContain('第一段内容补充。')
    expectNoPrivateUseCharacters(saved, 'chat insert block')
    expectSameDocument(saved, editor, 'chat insert block')
  })
})

describe('line prefixes, tabs, lazy continuation and source pairing', () => {
  it('writes a leading-space nested item inside a tight blockquote with a spaced marker', () => {
    const source = '>- 甲\n\n结尾'
    const editor = openEditor(source)
    insertInsideNode(editor, '甲', 'listItem', '乙')
    const saved = save(editor, source)
    expect(saved).toContain('>- 甲')
    expect(saved).toContain('>   - 乙')
    expectSameDocument(saved, editor, 'tight blockquote nested item')
  })

  it('indents a new list item paragraph with content-width spaces and leaves blank lines empty', () => {
    const source = '1. 甲\n2. 乙'
    const editor = openEditor(source)
    insertParagraphInListItem(editor, '甲', '新段')
    const saved = save(editor, source)
    expect(saved).toBe('1. 甲\n\n   新段\n2. 乙')
    expectSameDocument(saved, editor, 'new paragraph in list item')
  })

  it('keeps the nested item when its parent item changes', () => {
    const source = '1. 甲\n\t* 子项'
    const editor = openEditor(source)
    appendToText(editor, '甲', '改')
    const saved = save(editor, source)
    expect(saved).toContain('1. 甲改')
    expect(saved).toContain('子项')
    expectSameDocument(saved, editor, 'tab-indented nested item')
  })

  it('keeps a lazy continuation paragraph when only the first paragraph changes', () => {
    const source = '- 甲\n\n  第二段\n惰性续行'
    const editor = openEditor(source)
    appendToText(editor, '甲', '改')
    const saved = save(editor, source)
    expect(saved).toContain('甲改')
    expect(saved).toContain('第二段')
    expectSameDocument(saved, editor, 'lazy continuation line')
  })

  it('keeps the edited blockquote content when the first blockquote is deleted', () => {
    const source = '> 甲\n\n>乙首句\n>\n>$$\n>(d+1)\\times(d+1)\n>$$\n\n结尾'
    const editor = openEditor(source)
    deleteNodeAt(editor, 0)
    appendToText(editor, '乙首句', '补充。')
    const saved = save(editor, source)
    expect(saved).toContain('乙首句补充。')
    expect(saved).toContain('结尾')
    expectSameDocument(saved, editor, 'edited second blockquote')
  })
})

describe('compact lists and trailing newlines', () => {
  it('keeps a single newline between a paragraph and a compact list', () => {
    const source = '段落\n* 甲\n* 乙'
    const editor = openEditor(source)
    appendToText(editor, '段落', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'compact list after paragraph')
    expectSameDocument(saved, editor, 'compact list after paragraph')
  })

  it('keeps the trailing newline when the last paragraph changes', () => {
    const source = '第一段\n\n末段\n'
    const editor = openEditor(source)
    appendToText(editor, '末段', '补充。')
    const saved = save(editor, source)
    expectSavedSource(saved, source, '补充。', 'trailing newline')
    expectSameDocument(saved, editor, 'trailing newline')
  })

  it('keeps the trailing newline after editing the final list', () => {
    const source = '* 甲\n* 乙\n'
    const editor = openEditor(source)
    appendToText(editor, '乙', '改')
    const saved = save(editor, source)
    expect(saved).toBe('* 甲\n* 乙改\n')
    expectSameDocument(saved, editor, 'trailing newline after list')
  })

  it('keeps the trailing newline after editing the final blockquote', () => {
    const source = '> 甲\n'
    const editor = openEditor(source)
    appendToText(editor, '甲', '改')
    const saved = save(editor, source)
    expect(saved).toBe('> 甲改\n')
    expectSameDocument(saved, editor, 'trailing newline after blockquote')
  })
})

describe('list first-line and continuation role changes', () => {
  function deleteFirstParagraph(source: string, fromText: string, toText: string): string {
    const editor = openEditor(source)
    const from = textStart(editor, fromText)
    const to = textStart(editor, toText)
    editor.view.dispatch(editor.state.tr.delete(from, to))
    return save(editor, source)
  }

  function insertHardBreakAtStart(source: string, startText: string, added: string): string {
    const editor = openEditor(source)
    const at = textStart(editor, startText)
    editor.view.dispatch(editor.state.tr.insertText(added, at))
    editor.commands.setTextSelection(at + added.length)
    editor.commands.setHardBreak()
    return save(editor, source)
  }

  it('keeps the ordered marker when the continuation paragraph becomes the first paragraph', () => {
    for (const [source, expected] of [
      ['10. 甲\n\n    乙 $x$\n11. 丙', '10. 乙 $x$\n11. 丙'],
      ['1. 甲\n\n   乙 $x$\n2. 丙', '1. 乙 $x$\n2. 丙'],
    ]) {
      const saved = deleteFirstParagraph(source, '甲', '乙')
      expect(saved).toBe(expected)
      const reopened = openEditor(saved).getJSON()
      expect(nodesOfType(reopened, 'listItem')).toHaveLength(2)
      expect(inlineLatex(reopened)).toEqual(['x'])
    }
  })

  it('keeps the ordered marker and hard break when text is added before the first line', () => {
    const source = '1. 第一步 $x$\n2. 第二步'
    const saved = insertHardBreakAtStart(source, '第', '说明')
    expect(saved).toBe('1. 说明  \n   第一步 $x$\n2. 第二步')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'listItem')).toHaveLength(2)
    expect(inlineLatex(reopened)).toEqual(['x'])
    expect(countHardBreaks(reopened)).toBe(1)
  })

  it('keeps the unordered marker when the continuation paragraph becomes the first paragraph', () => {
    const source = '* 甲\n\n  乙 $x$\n* 丙'
    const saved = deleteFirstParagraph(source, '甲', '乙')
    expect(saved).toBe('* 乙 $x$\n* 丙')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'listItem')).toHaveLength(2)
    expect(inlineLatex(reopened)).toEqual(['x'])
  })

  it('keeps the unordered marker and hard break when text is added before the first line', () => {
    const source = '* 第一步 $x$\n* 第二步'
    const saved = insertHardBreakAtStart(source, '第', '说明')
    expect(saved).toBe('* 说明  \n  第一步 $x$\n* 第二步')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'listItem')).toHaveLength(2)
    expect(inlineLatex(reopened)).toEqual(['x'])
    expect(countHardBreaks(reopened)).toBe(1)
  })

  it('keeps the marker when deleting the first paragraph of a list item inside a blockquote', () => {
    const inner = '10. 甲\n\n    乙 $x$\n11. 丙'
    const source = inner
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n')
    const saved = deleteFirstParagraph(source, '甲', '乙')
    expect(saved).toBe('> 10. 乙 $x$\n> 11. 丙')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'listItem')).toHaveLength(2)
    expect(nodesOfType(reopened, 'blockquote')).toHaveLength(1)
    expect(inlineLatex(reopened)).toEqual(['x'])
  })

  it('keeps the marker and hard break when editing the first line of a list item inside a blockquote', () => {
    const source = '> 1. 第一步 $x$\n> 2. 第二步'
    const saved = insertHardBreakAtStart(source, '第', '说明')
    expect(saved).toBe('> 1. 说明  \n>    第一步 $x$\n> 2. 第二步')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'listItem')).toHaveLength(2)
    expect(nodesOfType(reopened, 'blockquote')).toHaveLength(1)
    expect(inlineLatex(reopened)).toEqual(['x'])
    expect(countHardBreaks(reopened)).toBe(1)
  })
})

describe('reopening the joined document', () => {
  function splitFirstItemAt(editor: ReturnType<typeof openEditor>, text: string): void {
    editor.commands.setTextSelection(textStart(editor, text))
    expect(editor.commands.splitListItem('listItem')).toBe(true)
  }

  function replaceText(editor: ReturnType<typeof openEditor>, from: string, to: string): void {
    let found = -1
    let end = -1
    editor.state.doc.descendants((node, pos) => {
      if (found >= 0 || !node.isText || !node.text?.includes(from)) return
      found = pos + node.text.indexOf(from)
      end = found + from.length
    })
    if (found < 0) throw new Error(`missing text ${from}`)
    editor.view.dispatch(editor.state.tr.insertText(to, found, end))
  }

  it('separates a paragraph from a compact list whose first item is emptied', () => {
    for (const [source, expected, listType] of [
      ['步骤\n- 甲\n- 乙 $x$', '步骤\n\n-\n- 甲\n- 乙 $x$', 'bulletList'],
      ['步骤\n- 甲\n- 乙 $x$\n', '步骤\n\n-\n- 甲\n- 乙 $x$\n', 'bulletList'],
      ['步骤\n1. 甲\n2. 乙 $x$', '步骤\n\n1.\n2. 甲\n3. 乙 $x$', 'orderedList'],
      ['步骤\n1. 甲\n2. 乙 $x$\n', '步骤\n\n1.\n2. 甲\n3. 乙 $x$\n', 'orderedList'],
    ]) {
      const editor = openEditor(source)
      splitFirstItemAt(editor, '甲')
      const saved = save(editor, source)
      expect(saved).toBe(expected)
      const reopened = openEditor(saved).getJSON()
      const firstNode = reopened.content?.[0] as { type?: string; content?: Array<{ text?: string }> } | undefined
      expect(firstNode?.type).toBe('paragraph')
      expect(firstNode?.content?.[0]?.text).toBe('步骤')
      expect(nodesOfType(reopened, 'heading')).toHaveLength(0)
      expect(nodesOfType(reopened, listType)).toHaveLength(1)
      expect(nodesOfType(reopened, 'listItem')).toHaveLength(3)
      expect(inlineLatex(reopened)).toEqual(['x'])
    }
  })

  it('separates a paragraph from a compact list whose first item text is cleared', () => {
    for (const [source, expected, listType] of [
      ['步骤\n- 甲\n- 乙 $x$', '步骤\n\n-\n- 乙 $x$', 'bulletList'],
      ['步骤\n1. 甲\n2. 乙 $x$', '步骤\n\n1.\n2. 乙 $x$', 'orderedList'],
    ]) {
      const editor = openEditor(source)
      replaceText(editor, '甲', '')
      const saved = save(editor, source)
      expect(saved).toBe(expected)
      const reopened = openEditor(saved).getJSON()
      const firstNode = reopened.content?.[0] as { type?: string; content?: Array<{ text?: string }> } | undefined
      expect(firstNode?.type).toBe('paragraph')
      expect(firstNode?.content?.[0]?.text).toBe('步骤')
      expect(nodesOfType(reopened, 'heading')).toHaveLength(0)
      expect(nodesOfType(reopened, listType)).toHaveLength(1)
      expect(nodesOfType(reopened, 'listItem')).toHaveLength(2)
      expect(inlineLatex(reopened)).toEqual(['x'])
    }
  })

  it('keeps a single newline before a blockquote or heading when either block changes', () => {
    for (const [source, from, to] of [
      ['步骤\n> 引用', '步骤', '改为'],
      ['步骤\n# 标题', '步骤', '改为'],
      ['步骤\n> 引用', '引用', '别的'],
      ['步骤\n# 标题', '标题', '别的'],
    ]) {
      const editor = openEditor(source)
      replaceText(editor, from, to)
      const saved = save(editor, source)
      expect(saved).toBe(source.replace(from, to))
      expectSameDocument(saved, editor)
    }
  })

  it('separates a paragraph from a compact list inside a blockquote and a list item', () => {
    const quoteSource = '> 步骤\n> - 甲\n> - 乙 $x$'
    const quoteEditor = openEditor(quoteSource)
    splitFirstItemAt(quoteEditor, '甲')
    const quoteSaved = save(quoteEditor, quoteSource)
    const quoteReopened = openEditor(quoteSaved).getJSON()
    expect(nodesOfType(quoteReopened, 'heading')).toHaveLength(0)
    expect(nodesOfType(quoteReopened, 'blockquote')).toHaveLength(1)
    expect(nodesOfType(quoteReopened, 'listItem')).toHaveLength(3)
    expect(inlineLatex(quoteReopened)).toEqual(['x'])
    expectSameDocument(quoteSaved, quoteEditor)

    const listSource = '- 步骤\n  - 甲\n  - 乙 $x$'
    const listEditor = openEditor(listSource)
    splitFirstItemAt(listEditor, '甲')
    const listSaved = save(listEditor, listSource)
    expect(listSaved).toBe('- 步骤\n\n  -\n  - 甲\n  - 乙 $x$')
    const listReopened = openEditor(listSaved).getJSON()
    expect(nodesOfType(listReopened, 'heading')).toHaveLength(0)
    expect(nodesOfType(listReopened, 'listItem')).toHaveLength(4)
    expect(inlineLatex(listReopened)).toEqual(['x'])
    expectSameDocument(listSaved, listEditor)
  })

  it('keeps the other reference-style list items verbatim when one item changes', () => {
    const source = '* 甲\n* [课程][ref]\n* 维度 \\(x+y\\)\n\n[ref]: https://example.com\n\n末段'
    const editor = openEditor(source)
    insertInTextblock(editor, '甲', '改')
    const saved = save(editor, source)
    expect(saved).toBe('* 甲改\n* [课程][ref]\n* 维度 \\(x+y\\)\n\n[ref]: https://example.com\n\n末段')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'listItem')).toHaveLength(3)
    expect(inlineLatex(reopened)).toEqual(['x+y'])
    expectSameDocument(saved, editor)
  })

  it('keeps a blockquote formula verbatim when its first sentence changes', () => {
    const source = '> 第一句 [参考][1]\n>\n> $$\n> (d+1)\\times(d+1)\n> $$\n\n[1]: https://example.com'
    const editor = openEditor(source)
    appendToText(editor, '第一句', '补充。')
    const saved = save(editor, source)
    expect(saved).toContain('> $$\n> (d+1)\\times(d+1)\n> $$')
    expect(saved).toContain('\n\n[1]: https://example.com')
    expect(saved).not.toContain('$ (d+1)')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'blockquote')).toHaveLength(1)
    expect(inlineLatex(reopened)).toEqual(['(d+1)\\times(d+1)'])
    expectSameDocument(saved, editor)
  })
})

describe('reopening scoring and harmless differences', () => {
  it.each([
    ['list with title', '- $$\n  a +\n  b\n  $$', '- [课程](https://example.org "提示")'],
    ['list with literal stars', '- $$\n  a +\n  b\n  $$', '- \\*重点\\*'],
    ['quote', '> $$\n> a +\n> b\n> $$', '>\n> [课程](https://example.org "提示")'],
    ['nested list', '- 父项\n  - $$\n    a +\n    b\n    $$', '  - \\*重点\\*'],
  ])('keeps the sibling verbatim across saves after flattening a formula in a %s', (_, formula, sibling) => {
    const source = [formula, sibling, '', '末段'].join('\n')
    const editor = openEditor(source)
    const writer = createNoteWriter(optionsFor(editor))
    insertInTextblock(editor, '', '。')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const saved = writer.markdown(editor.getHTML(), source)
      expect(saved).toContain('$$a + b$$。\n' + sibling + '\n\n末段')
      const reopened = openEditor(saved)
      expect(inlineLatex(reopened.getJSON())).toEqual(['a + b'])
      const lastParagraph = (e: Editor) => nodesOfType(e.state.doc.child(0).toJSON(), 'paragraph').at(-1)
      expect(lastParagraph(reopened)).toEqual(lastParagraph(editor))
      appendToText(editor, '末段', '加')
      expect(writer.markdown(editor.getHTML(), saved)).toBe(saved + '加')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('rewrites the container when a hard break is added at the start of a table cell', () => {
    const source = '> 引 $5\n> - 点\n> - 面\n| a | b |\n| - | - |\n| $x$ | \\$1 |'
    const editor = openEditor(source)
    let cellStart = -1
    editor.state.doc.descendants((node, pos) => {
      if (
        cellStart < 0 &&
        node.isTextblock &&
        node.firstChild?.type.name === 'inlineMath' &&
        node.firstChild.attrs.latex === 'x'
      ) {
        cellStart = pos + 1
      }
    })
    expect(cellStart).toBeGreaterThanOrEqual(0)
    editor.commands.setTextSelection(cellStart)
    expect(editor.commands.setHardBreak()).toBe(true)
    const saved = save(editor, source)
    expect(saved).toContain('引 $5')
    expect(saved).toContain('$x$')
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'blockquote')).toHaveLength(1)
    expect(nodesOfType(reopened, 'noteTable')).toHaveLength(1)
    expect(nodesOfType(reopened, 'noteTableRow')).toHaveLength(2)
    expect(inlineLatex(reopened)).toEqual(['x'])
  })

  it('keeps a space and stays at level 0 when adjacent formulas are edited together', () => {
    const source = '前 $x$ $y$ 后'
    const editor = openEditor(source)
    const formulas: number[] = []
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'inlineMath') formulas.push(pos)
    })
    expect(formulas).toHaveLength(2)
    editor.view.dispatch(editor.state.tr.delete(formulas[0] + 1, formulas[1]))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const saved = save(editor, source)
      expect(saved).toBe('前 $x$ $y$ 后')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps a chat insert followed directly by an ordered list verbatim', () => {
    const source =
      '<details data-chat-insert open>\n<summary>来自聊天</summary>\n\n段\n- 一\n- 二\n\n</details>\n10. 甲\n\n    乙 $x$\n11. 丙\n'
    const editor = openEditor(source)
    expect(save(editor, source)).toBe(source)
  })

  it('keeps a single newline between an edited code block and a compact heading', () => {
    const source = '```\ncode\n```\n# 题'
    const editor = openEditor(source)
    appendToText(editor, 'code', '补')
    const saved = save(editor, source)
    expect(saved).toBe('```\ncode补\n```\n# 题')
    expectSameDocument(saved, editor)
  })
})

describe('report samples and rewrite levels', () => {
  it('keeps content when an indented paragraph follows an edited list', () => {
    const source = '1. 甲\n\n  维度 \\(x+y\\)\n\n末段'
    const editor = openEditor(source)
    appendToText(editor, '甲', '改')
    const saved = save(editor, source)
    expect(saved).toContain('1. 甲改')
    expectSameDocument(saved, editor)
  })

  it('keeps a blockquote whose items contain dollar text verbatim', () => {
    const source = '> * $5\n> * $X_MAX\n\n末段'
    const editor = openEditor(source)
    appendToText(editor, '末段', '补充。')
    const saved = save(editor, source)
    expect(saved).toContain('> * $5\n> * $X_MAX')
    expectNoPrivateUseCharacters(saved)
    expectSameDocument(saved, editor)
  })

  it('keeps citation spans when an emoji heading and the last paragraph are edited', () => {
    const source = [
      '# 重点📚',
      '',
      '前',
      '',
      '<span data-citation="" data-hash="abc" data-page="2" data-label="p.2">p.2</span>',
      '',
      '末段',
    ].join('\n')
    const editor = openEditor(source)
    appendToText(editor, '末段', '补充。')
    const saved = save(editor, source)
    expect(saved).toContain('<span data-citation="" data-hash="abc" data-page="2" data-label="p.2">p.2</span>')
    expectSavedSource(saved, source, '补充。', 'emoji citation')
  })

  it('keeps a chat insert followed directly by an ordered list and trailing newline verbatim', () => {
    const source =
      '<details data-chat-insert open>\n<summary>来自聊天</summary>\n\n段\n\n</details>\n10. 甲\n\n    乙 $x$\n11. 丙\n'
    const editor = openEditor(source)
    expect(save(editor, source)).toBe(source)
  })

  it('rewrites the edited block with its neighbor at level 2', () => {
    const source = '开头\n\n```ts\nconst x = 1'
    const editor = openEditor(source)
    appendParagraph(editor, '后加段落')
    const saved = save(editor, source)
    expect(saved).toContain('```ts\nconst x = 1\n```')
    expect(saved).toContain('后加段落')
    expectSameDocument(saved, editor)
  })

  it('rewrites the whole note at level 3 when neighbors around the edit still merge', () => {
    const source = '段落\n- 甲\n- 乙\n\n+ 丙\n\n* 丁'
    const editor = openEditor(source)
    editor.commands.setTextSelection(textStart(editor, '甲'))
    expect(editor.commands.splitListItem('listItem')).toBe(true)
    const saved = save(editor, source)
    expectSameDocument(saved, editor)
    const reopened = openEditor(saved).getJSON()
    expect(nodesOfType(reopened, 'bulletList')).toHaveLength(3)
  })

  it('rewrites only the table and warns without note text when a cell cannot hold paragraphs', () => {
    const before = '表格前的段落'
    const after = '表格后的段落'
    const source = `${before}\n\n| 列 |\n| --- |\n| 甲 |\n\n${after}`
    const editor = openEditor(source)
    let cellPos = -1
    let cellSize = 0
    editor.state.doc.descendants((node, pos) => {
      if (cellPos < 0 && node.type.name === 'noteTableCell') {
        cellPos = pos
        cellSize = node.nodeSize
      }
    })
    expect(cellPos).toBeGreaterThanOrEqual(0)
    const paragraph = editor.schema.nodes.paragraph.create(null, editor.schema.text('乙'))
    editor.view.dispatch(editor.state.tr.insert(cellPos + cellSize - 1, paragraph))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const saved = save(editor, source)
      expect(saved.startsWith(`${before}\n\n`)).toBe(true)
      expect(saved.endsWith(`\n\n${after}`)).toBe(true)
      expect(saved).toContain('甲')
      expect(saved).toContain('乙')
      expect(warn).toHaveBeenCalledTimes(1)
      const message = warn.mock.calls
        .flat()
        .map((part) => String(part))
        .join(' ')
      expect(message).toContain('table')
      expect(message).toContain('level')
      expect(message).not.toContain(before)
      expect(message).not.toContain(after)
      expect(message).not.toContain('甲')
      expect(message).not.toContain('乙')
    } finally {
      warn.mockRestore()
    }
  })
})
