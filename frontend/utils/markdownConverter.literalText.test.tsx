import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Editor } from '@tiptap/core'
import { htmlToMarkdown } from './markdownConverter'
import { appendToText, destroyEditors, documentOutline, openEditor } from './noteSourceTestHelpers'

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

afterEach(() => {
  destroyEditors()
  document.body.innerHTML = ''
})

function save(editor: Editor): string {
  return htmlToMarkdown(editor.getHTML(), { imageBaseUrl: '/files/', literalText: true })
}

function expectRoundTrip(editor: Editor, label: string): string {
  const saved = save(editor)
  expect(saved, label).not.toMatch(/[\uE000-\uF8FF]/)
  const reopened = openEditor(saved)
  expect(documentOutline(reopened), `${label}\nsaved:\n${saved}`).toBe(documentOutline(editor))
  return saved
}

function textblockRange(editor: Editor, match: string): { start: number; end: number } {
  let range: { start: number; end: number } | undefined
  editor.state.doc.descendants((node, pos) => {
    if (!range && node.isTextblock && node.textContent === match) {
      range = { start: pos + 1, end: pos + 1 + node.content.size }
    }
  })
  expect(range, `missing textblock ${match}`).toBeDefined()
  return range as { start: number; end: number }
}

function replaceTextblockLines(editor: Editor, match: string, lines: readonly string[]): void {
  const { start, end } = textblockRange(editor, match)
  const tr = editor.state.tr.delete(start, end)
  let at = start
  lines.forEach((line, index) => {
    if (index > 0) {
      tr.insert(at, editor.schema.nodes.hardBreak.create())
      at += 1
    }
    if (line) {
      tr.insertText(line, at)
      at += line.length
    }
  })
  editor.view.dispatch(tr)
}

describe('literalText empty list items', () => {
  it.each([
    ['unordered first', '-\n- 乙', '乙', '-\n- 乙补'],
    ['unordered middle', '- 甲\n-\n- 乙', '甲', '- 甲补\n-\n- 乙'],
    ['unordered last', '- 甲\n-', '甲', '- 甲补\n-'],
    ['ordered first', '1.\n2. 乙', '乙', '1.\n2. 乙补'],
    ['ordered middle', '1. 甲\n2.\n3. 乙', '甲', '1. 甲补\n2.\n3. 乙'],
    ['ordered last', '1. 甲\n2.', '甲', '1. 甲补\n2.'],
    ['nested', '- 甲\n\n  -\n  - 乙', '甲', '- 甲补\n\n  -\n  - 乙'],
    ['inside quote', '> 引\n> \n> -\n> - 乙', '引', '> 引补\n> \n> -\n> - 乙'],
    ['after paragraph', '甲\n\n-\n- 乙', '甲', '甲补\n\n-\n- 乙'],
  ])('writes %s without a trailing space and reopens it', (_name, source, target, expected) => {
    const editor = openEditor(source)
    appendToText(editor, target, '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe(expected)
    expect(saved).not.toMatch(/^(?:-|\d+[.)])[ \t]+$/m)
  })

  it.each([
    ['-', '甲\n\n-', '甲补\n\n-'],
    ['1.', '甲\n\n1.', '甲补\n\n1.'],
  ])('writes a lone empty %s item as a list', (_marker, source, expected) => {
    const editor = openEditor(source)
    appendToText(editor, '甲', '补')
    expect(expectRoundTrip(editor, source)).toBe(expected)
  })
})

describe('literalText adjacent lists', () => {
  it.each([
    ['unordered top level', '- 甲 $x$\n\n* 乙 $y$', '- 甲补 $x$\n\n* 乙 $y$', '甲'],
    ['unordered three', '- 甲\n\n* 乙\n\n- 丙', '- 甲补\n\n* 乙\n\n- 丙', '甲'],
    ['ordered top level', '1. 甲 $x$\n\n1) 乙 $y$', '1. 甲补 $x$\n\n1) 乙 $y$', '甲'],
    ['unordered in quote', '> - 甲 $x$\n> \n> * 乙 $y$', '> - 甲补 $x$\n> \n> * 乙 $y$', '甲'],
    ['ordered in quote', '> 1. 甲 $x$\n> \n> 1) 乙 $y$', '> 1. 甲补 $x$\n> \n> 1) 乙 $y$', '甲'],
  ])('alternates markers between %s lists', (_name, source, expected, target) => {
    const editor = openEditor(source)
    appendToText(editor, target, '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe(expected)
    const reopened = openEditor(saved)
    const outline = JSON.parse(documentOutline(reopened)) as unknown[][]
    const lists = source.includes('> ')
      ? (outline.find((node) => node[0] === 'blockquote') as unknown[][]).slice(1)
      : outline.slice(1)
    const expectedType = source.startsWith('1') || source.startsWith('> 1') ? 'orderedList' : 'bulletList'
    expect(lists.map((node) => node[0])).toEqual(lists.map(() => expectedType))
    expect(lists).toHaveLength(source.includes('> ') ? 2 : source.split('\n\n').length)
  })
})

const CITATION = '<span data-citation="" data-hash="cc81d06e" data-page="3" data-label="p.3"></span>'
const VIDEO_CITATION = '<span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span>'
const SHARED_CITATION = '<span data-shared-citation-placeholder="slide">Shared slide</span>'

describe('literalText initial inline syntax', () => {
  it.each([
    ['bold', '**粗体**内容'],
    ['italic', '*斜体*内容'],
    ['bold italic', '***粗斜体***内容'],
    ['strikethrough', '~~删除线~~内容'],
    ['inline code', '`code`内容'],
    ['inline code starting with a backtick', '`` `code `` 内容'],
    ['inline code starting with two backticks', '``` ``code ``` 内容'],
    ['inline code with an inner backtick run', '``a`b`` 内容'],
    ['link', '[链接](https://example.com) 内容'],
    ['image', '![图片](img.png) 内容'],
    ['formula', '$x+1$ 内容'],
    ['underline', '<u>下划线</u>内容'],
    ['citation span', `${CITATION} 内容`],
    ['video citation span', `${VIDEO_CITATION} 内容`],
    ['shared citation placeholder', `${SHARED_CITATION} 内容`],
  ])('keeps a paragraph starting with %s unchanged after an edit and reopen', (_name, source) => {
    const editor = openEditor(source)
    appendToText(editor, '内容', '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe(`${source}补`)
  })

  it.each([
    ['bold', '- **粗体**内容'],
    ['italic', '- *斜体*内容'],
    ['underline', '- <u>下划线</u>内容'],
    ['inline code', '- `code`内容'],
    ['citation span', `- ${CITATION} 内容`],
    ['literal tag', '- \\<div>字面'],
    ['literal inline tag', '- \\<u>\\</u>字面'],
  ])('keeps a list item starting with %s unchanged after an edit and reopen', (_name, source) => {
    const target = source.includes('内容') ? '内容' : '字面'
    const editor = openEditor(source)
    appendToText(editor, target, '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe(`${source}补`)
  })

  it.each([
    ['bold', '> **粗体**内容'],
    ['underline', '> <u>下划线</u>内容'],
    ['citation span', `> ${CITATION} 内容`],
    ['literal tag', '> \\<div>字面'],
  ])('keeps a quoted paragraph starting with %s unchanged after an edit and reopen', (_name, source) => {
    const target = source.includes('内容') ? '内容' : '字面'
    const editor = openEditor(source)
    appendToText(editor, target, '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe(`${source}补`)
  })

  it.each([
    ['bold', '# **粗体**内容'],
    ['underline', '# <u>下划线</u>内容'],
    ['citation span', `# ${CITATION} 内容`],
    ['literal tag', '# \\<div>字面'],
  ])('keeps a heading starting with %s unchanged after an edit and reopen', (_name, source) => {
    const target = source.includes('内容') ? '内容' : '字面'
    const editor = openEditor(source)
    appendToText(editor, target, '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe(`${source}补`)
  })
})

describe('literalText angle brackets in text', () => {
  it.each([
    ['paragraph start', '\\<div>字面', '字面'],
    ['paragraph middle', '前 \\<div> 后', '后'],
    ['list item', '- 前 \\<div> 后', '后'],
    ['multiple tags', '前 \\<div> 和 \\<span> 和 \\<!-- 注释 -->', '注释'],
  ])('escapes a literal tag in %s and reopens as text', (_name, source, target) => {
    const editor = openEditor(source)
    appendToText(editor, target, '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toContain('\\<')
    expect(openEditor(saved).state.doc.textContent).toContain('<div>')
  })

  it('keeps inequalities without changing the angle bracket', () => {
    const source = 'a < b 且 1<2'
    const editor = openEditor(source)
    appendToText(editor, 'b', '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe('a < b补 且 1<2')
  })

  it('keeps a letter right after < as text', () => {
    const editor = openEditor('x<y')
    appendToText(editor, 'y', '补')
    const saved = expectRoundTrip(editor, 'x<y')
    expect(saved).toBe('x\\<y补')
  })

  it('keeps a backslash typed before a literal tag', () => {
    const editor = openEditor('前\n\n占位')
    replaceTextblockLines(editor, '占位', ['\\<div>'])
    const saved = expectRoundTrip(editor, 'literal backslash tag')
    expect(saved).toBe('前\n\n\\\\\\<div>')
  })

  it('leaves literal tags in inline code, code blocks and formulas untouched', () => {
    const inline = openEditor('`<div>` 内容')
    appendToText(inline, '内容', '补')
    expect(expectRoundTrip(inline, 'inline code tag')).toBe('`<div>` 内容补')

    const fenced = openEditor('```\n<div>\n```')
    expect(expectRoundTrip(fenced, 'code block tag')).toBe('```\n<div>\n```')

    const formula = openEditor('$a<b$ 内容')
    appendToText(formula, '内容', '补')
    expect(expectRoundTrip(formula, 'formula tag')).toBe('$a<b$ 内容补')
  })
})

describe('literalText heading hard breaks', () => {
  it.each([
    ['# 甲<br>乙', '# 甲<br>乙补', ['# 甲', '乙补']],
    ['### 甲 $x$<br>乙 $y$', '### 甲 $x$<br>乙补 $y$', ['### 甲 $x$', '乙补 $y$']],
  ])('writes %s with br and reopens as a heading', (source, expected, defaultLines) => {
    const editor = openEditor(source)
    const editTarget = source.includes('乙 $y$') ? '乙' : '乙'
    appendToText(editor, editTarget, '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe(expected)
    const reopened = openEditor(saved)
    expect(JSON.parse(documentOutline(reopened)) as unknown[]).toContainEqual(expect.arrayContaining(['heading']))
    expect(htmlToMarkdown(editor.getHTML())).toBe(defaultLines.join('\n'))
  })
})

describe('literalText block-looking paragraph text', () => {
  it.each([
    ['***', ['\\***']],
    ['---', ['\\---']],
    ['===', ['\\===']],
    ['___', ['\\___']],
    ['-', ['\\-']],
    ['1.', ['1\\.']],
    ['+', ['\\+']],
    ['#', ['\\#']],
    ['```', ['\\```']],
    ['~~~', ['\\~~~']],
    ['<div>字面', ['\\<div>字面']],
    ['<!-- 注释 -->', ['\\<!-- 注释 -->']],
    [' '.repeat(4) + '缩进', ['&#32;' + ' '.repeat(3) + '缩进']],
    ['| a | b |\n| - | - |', ['| a | b |  ', '| \\- | - |']],
    ['a | b\n--- | ---', ['a | b  ', '\\--- | ---']],
    ['甲\n***', ['甲  ', '\\***']],
  ])('escapes paragraph text %j and reopens as a paragraph', (text, expectedLines) => {
    const editor = openEditor('前\n\n占位')
    replaceTextblockLines(editor, '占位', text.split('\n'))
    const saved = expectRoundTrip(editor, text)
    expect(saved).toBe(`前\n\n${expectedLines.join('\n')}`)
    const first = openEditor(saved).state.doc.child(0)
    expect(first.type.name).toBe('paragraph')
    expect(openEditor(saved).state.doc.child(1).type.name).toBe('paragraph')
  })
  it('keeps a literal backslash before a dollar as text', () => {
    const editor = openEditor('前\n\n占位')
    replaceTextblockLines(editor, '占位', ['\\$1'])
    const saved = expectRoundTrip(editor, 'literal backslash dollar')
    expect(saved).toBe('前\n\n\\\\$1')
  })
})

describe('literalText link targets', () => {
  it.each([
    ['a?i=sin(cos(tan(x)))', 'a?i=sin(cos(tan(x)))'],
    ['a(b', '<a(b>'],
    ['a)b(', '<a)b(>'],
    ['a(\\', '<a(%5C>'],
    ['a\nb', '<a%0Ab>'],
    ['a b(c)', '<a b(c)>'],
    ['a<b>\\(', '<a%3Cb%3E%5C(>'],
  ])('writes %s as %s for links and images', (target, written) => {
    const link = `<p><a href="${target}">课</a></p>`
    const image = `<p><img src="${target}" alt="图"></p>`
    expect(htmlToMarkdown(link, { literalText: true })).toBe(`[课](${written})`)
    expect(htmlToMarkdown(image, { literalText: true })).toBe(`![图](${written})`)
    expect(htmlToMarkdown(link)).toBe(`[课](${target})`)
    expect(htmlToMarkdown(image)).toBe(`![图](${target})`)
  })
})

describe('literalText code fences', () => {
  it('lengthens the fence around code that contains three backticks', () => {
    const source = '````\nconst marker = "```"\n````'
    const editor = openEditor(source)
    appendToText(editor, 'marker', '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe('````\nconst marker补 = "```"\n````')
    expect(openEditor(saved).state.doc.child(0).type.name).toBe('codeBlock')
  })

  it('uses one more backtick than the longest run in the code', () => {
    const source = '`````\na\n```\n````\nb\n`````'
    const editor = openEditor(source)
    appendToText(editor, 'a', '补')
    const saved = expectRoundTrip(editor, source)
    expect(saved).toBe('`````\na补\n```\n````\nb\n`````')
  })
})

describe('literalText touching formulas', () => {
  it('writes one space between neighbouring formulas and reopens as edited', () => {
    const editor = openEditor('$x$ $y$')
    let gap = { from: -1, to: -1 }
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === ' ') gap = { from: pos, to: pos + node.nodeSize }
    })
    expect(gap.from).toBeGreaterThan(0)
    editor.view.dispatch(editor.state.tr.delete(gap.from, gap.to))
    const saved = expectRoundTrip(editor, 'touching formulas')
    expect(saved).toBe('$x$ $y$')
    expect(htmlToMarkdown(editor.getHTML())).toBe('$x$ $y$')
  })

  it('separates touching inline and display formulas with one space', () => {
    const editor = openEditor('$x$\\[y\\]')
    const saved = expectRoundTrip(editor, 'touching inline and display formulas')
    expect(saved).toBe('$x$ $$y$$')
  })
})

describe('literalText leaves default output unchanged', () => {
  it('keeps the default output of empty items, adjacent lists, heading breaks, block-looking text and code fences', () => {
    expect(htmlToMarkdown('<ul><li><p></p></li><li><p>b</p></li></ul>')).toBe('- \n- b')
    expect(htmlToMarkdown('<ul><li><p>a</p></li></ul><ul><li><p>b</p></li></ul>')).toBe('- a\n\n- b')
    expect(htmlToMarkdown('<h1>甲<br>乙</h1>')).toBe('# 甲\n乙')
    expect(htmlToMarkdown('<p>***</p>')).toBe('***')
    expect(htmlToMarkdown('<p>    x</p><p>y</p>')).toBe('x\n\ny')
    expect(htmlToMarkdown('<p>&lt;div&gt;x</p>')).toBe('<div>x')
    expect(htmlToMarkdown('<pre><code>a\n```\nb</code></pre>')).toBe('```\na\n```\nb\n```')
  })
})
