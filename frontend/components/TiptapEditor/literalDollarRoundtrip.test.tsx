import { render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Editor, type JSONContent } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import samples from '../../../backend/tests/llm/note_formulas.json'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { htmlToMarkdown, markdownToEditorHtml } from '@/utils/markdownConverter'
import { getDefaultExtensions } from './extensions'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

// jsdom has no IntersectionObserver; mounted image and lazy views subscribe to it.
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

interface FormulaSample {
  name: string
  markdown: string
  formulas: string[]
}

const SAMPLES = samples as FormulaSample[]
const editors: Editor[] = []

function openEditorHtml(html: string): Editor {
  const element = document.body.appendChild(document.createElement('div'))
  const editor = new Editor({
    element,
    extensions: getDefaultExtensions(),
    content: html,
  })
  editors.push(editor)
  return editor
}

function openEditor(markdown: string): Editor {
  return openEditorHtml(markdownToEditorHtml(markdown, '/files/'))
}

function save(editor: Editor): string {
  return htmlToMarkdown(editor.getHTML(), { imageBaseUrl: '/files/' })
}

function countEditorFormulas(editor: Editor): number {
  let count = 0
  const walk = (node: JSONContent) => {
    if (node.type === 'inlineMath') count += 1
    node.content?.forEach(walk)
  }
  walk(editor.getJSON())
  return count
}

function countParsedEditorFormulas(markdown: string): number {
  const doc = new DOMParser().parseFromString(markdownToEditorHtml(markdown, '/files/'), 'text/html')
  return doc.querySelectorAll('[data-type="inlineMath"]').length
}

function renderReadingView(markdown: string): { formulas: number; errors: number } {
  const { container, unmount } = render(<MarkdownRenderer content={markdown} baseImagePath="/files/" />)
  const result = {
    formulas: container.querySelectorAll('.katex').length,
    errors: container.querySelectorAll('.katex-error').length,
  }
  unmount()
  return result
}

afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy())
  document.body.innerHTML = ''
})

const ROUNDTRIP_CASES = [
  { name: 'paragraph with escaped HOME', markdown: '运行 \\$HOME 下的脚本' },
  { name: 'paragraph with escaped HOME and PATH', markdown: '\\$HOME 与 \\$PATH' },
  { name: 'paragraph with currency amount', markdown: '奖金 $20,000 的竞赛' },
  { name: 'paragraph with escaped price and formula', markdown: '\\$5 与 $x$' },
  { name: 'paragraph with formula and price', markdown: '$x$ 与 $5' },
  { name: 'escaped dollar before formula', markdown: '\\$$x$' },
  { name: 'bold escaped price', markdown: '**价格 \\$5 元**' },
  { name: 'italic escaped price', markdown: '*\\$5*' },
  { name: 'link with escaped price', markdown: '[价格 \\$5](https://a.org)' },
  { name: 'heading with escaped HOME and formula', markdown: '# 运行 \\$HOME 与 $x$' },
  {
    name: 'unordered list',
    markdown: ['- 运行 \\$HOME 与 $x$', '- 奖金 $20,000 的竞赛'].join('\n'),
  },
  {
    name: 'ordered list',
    markdown: ['1. 运行 \\$HOME 与 $x$', '2. 奖金 $5'].join('\n'),
  },
  { name: 'blockquote', markdown: '> 运行 \\$HOME 与 $x$' },
  {
    name: 'table with escaped price and formula on one row',
    markdown: ['| 价格 | 公式 |', '| --- | --- |', '| \\$5 | $x$ |'].join('\n'),
  },
  {
    name: 'chat insert block',
    markdown: [
      '<details data-chat-insert open>',
      '<summary>来自聊天</summary>',
      '',
      '运行 \\$HOME 与 $x$',
      '',
      '</details>',
    ].join('\n'),
  },
  { name: 'inline code with dollars', markdown: '运行 `$HOME $PATH` 与 $x$' },
  {
    name: 'fenced code block with dollars',
    markdown: ['```sh', 'echo $HOME $PATH', '```', '', '$x$'].join('\n'),
  },
  { name: 'link with dollar path and escaped price', markdown: '[文档](https://a.org/$x/$y) 与 \\$5' },
  { name: 'bare URL with dollar path and formula', markdown: '见 https://a.org/$x/$y 与 $z$' },
  { name: 'display formula on one line', markdown: '$$x^2$$' },
  {
    name: 'multiline display formula followed by currency paragraph',
    markdown: ['$$', 'a = b \\\\', 'c = d', '$$', '', '奖金 $5'].join('\n'),
  },
  { name: 'formula followed by a digit and unit', markdown: '延迟约 $\\sim$10 ms' },
  { name: 'formula with superscript before a digit', markdown: '$10^{-3}$2 次，范围 $1\\sim$5 层' },
  { name: 'digit with times operator before a digit', markdown: '$3\\times$3' },
  { name: 'CJK formula followed by punctuation and another formula', markdown: '优势是 $奖励 - 基线$，记 $A$' },
  { name: 'CJK formula followed by prose', markdown: '定义 $准确率$ 为正确数' },
  {
    name: 'table cell with approximation before a digit',
    markdown: ['| 公式 |', '| --- |', '| $\\approx$5 |'].join('\n'),
  },
  { name: 'image alt with escaped dollar and trailing price', markdown: '![\\$HOME 目录](a.png) 价格 \\$5' },
  { name: 'bare www URL with formula-like path', markdown: '见 www.a.org/$x 后文' },
  { name: 'punctuation inside a formula before prose', markdown: '取 $1,$ 则 $x$' },
  {
    name: 'punctuation inside formulas in table cells',
    markdown: ['| a | b |', '| --- | --- |', '| $1,$ | $X_1,$ |'].join('\n'),
  },
]

describe.each(ROUNDTRIP_CASES)('round trip: $name', ({ markdown }) => {
  it('saves the original markdown unchanged with the same formulas on the first and later saves', () => {
    const editor = openEditor(markdown)
    const documentFormulas = countEditorFormulas(editor)
    const first = save(editor)
    expect(first).toBe(markdown)
    expect(countParsedEditorFormulas(first)).toBe(documentFormulas)
    expect(renderReadingView(first)).toEqual({ formulas: documentFormulas, errors: 0 })

    const reopened = openEditor(first)
    expect(countEditorFormulas(reopened)).toBe(documentFormulas)
    const second = save(reopened)
    expect(second).toBe(first)

    const reopenedAgain = openEditor(second)
    expect(countEditorFormulas(reopenedAgain)).toBe(documentFormulas)
    expect(save(reopenedAgain)).toBe(first)
  })
})

const SPACED_FORMULA_CASES = [
  {
    name: 'relations around numbers',
    markdown: '置信度 $\\geq $ 95%，误差 $\\pm $ 2。',
    saved: '置信度 $\\geq$ 95%，误差 $\\pm$ 2。',
  },
  { name: 'leading and trailing spaces in a formula', markdown: '$ \\alpha $ 0.5', saved: '$\\alpha$ 0.5' },
  { name: 'operator with trailing space', markdown: '$3 \\times $ 3 卷积', saved: '$3 \\times$ 3 卷积' },
]

describe.each(SPACED_FORMULA_CASES)('spaced formulas: $name', ({ markdown, saved }) => {
  it('strips only the spaces inside delimiters and saves identically three times', () => {
    const editor = openEditor(markdown)
    const documentFormulas = countEditorFormulas(editor)
    const first = save(editor)
    expect(first).toBe(saved)
    expect(countParsedEditorFormulas(first)).toBe(documentFormulas)
    expect(renderReadingView(first)).toEqual({ formulas: documentFormulas, errors: 0 })

    const reopened = openEditor(first)
    expect(countEditorFormulas(reopened)).toBe(documentFormulas)
    const second = save(reopened)
    expect(second).toBe(saved)
    expect(renderReadingView(second)).toEqual({ formulas: documentFormulas, errors: 0 })

    const reopenedAgain = openEditor(second)
    expect(countEditorFormulas(reopenedAgain)).toBe(documentFormulas)
    expect(save(reopenedAgain)).toBe(saved)
  })
})

describe('bare LaTeX next to a literal dollar', () => {
  it.each([
    ['价格 3\\times$ 10', '价格 $3\\times$\\$ 10'],
    ['价格 $3\\times 10', '价格 \\$$3\\times$ 10'],
  ])('keeps the dollar of %s outside the formula', (markdown, saved) => {
    const first = save(openEditor(markdown))
    expect(first).toBe(saved)
    expect(renderReadingView(first)).toEqual({ formulas: 1, errors: 0 })
    expect(save(openEditor(first))).toBe(saved)
  })
})

describe('prose between dollars before a formula', () => {
  it('reopens with only the trailing formula intact', () => {
    const markdown = '$2 倍速度$，$x$'
    const editor = openEditor(markdown)
    expect(countEditorFormulas(editor)).toBe(1)
    const first = save(editor)
    expect(['\\$2 倍速度\\$，$x$', markdown]).toContain(first)
    expect(renderReadingView(first)).toEqual({ formulas: 1, errors: 0 })

    const reopened = openEditor(first)
    expect(countEditorFormulas(reopened)).toBe(1)
    const second = save(reopened)
    expect(second).toBe(first)

    const reopenedAgain = openEditor(second)
    expect(countEditorFormulas(reopenedAgain)).toBe(1)
    expect(save(reopenedAgain)).toBe(first)
  })
})

describe.each(SAMPLES)('note formula sample: $name', (sample) => {
  it('keeps both formula counts after save and saves identically three times', () => {
    const expectedEditor = sample.formulas.length
    const editor = openEditor(sample.markdown)
    expect(countEditorFormulas(editor)).toBe(expectedEditor)
    expect(renderReadingView(sample.markdown)).toEqual({ formulas: sample.formulas.length, errors: 0 })

    const first = save(editor)
    expect(countParsedEditorFormulas(first)).toBe(expectedEditor)
    expect(renderReadingView(first)).toEqual({ formulas: sample.formulas.length, errors: 0 })

    const reopened = openEditor(first)
    expect(countEditorFormulas(reopened)).toBe(expectedEditor)
    const second = save(reopened)
    expect(second).toBe(first)

    const reopenedAgain = openEditor(second)
    expect(countEditorFormulas(reopenedAgain)).toBe(expectedEditor)
    expect(save(reopenedAgain)).toBe(first)
  })
})

describe.each([
  {
    name: 'currency amount followed by Chinese comma',
    markdown: '从 $5 到 $10，$x$ 表示数量',
    saved: '从 \\$5 到 \\$10，$x$ 表示数量',
  },
  { name: 'currency amounts with k suffix', markdown: '$5k 到 $10k，$x^2$', saved: '\\$5k 到 \\$10k，$x^2$' },
  { name: 'currency amounts followed by ASCII commas', markdown: '价格 $5, $6, $x$', saved: '价格 \\$5, \\$6, $x$' },
  {
    name: 'variables followed by Chinese comma',
    markdown: '变量 $HOME 和 $PATH，$x$ 为数量',
    saved: '变量 \\$HOME 和 \\$PATH，$x$ 为数量',
  },
])('currency text before a formula: $name', ({ markdown, saved }) => {
  it('keeps the formula and saves identically three times', () => {
    const editor = openEditor(markdown)
    expect(countEditorFormulas(editor)).toBe(1)
    const first = save(editor)
    expect(first).toBe(saved)
    expect(countParsedEditorFormulas(first)).toBe(1)
    expect(renderReadingView(first)).toEqual({ formulas: 1, errors: 0 })

    const reopened = openEditor(first)
    expect(countEditorFormulas(reopened)).toBe(1)
    const second = save(reopened)
    expect(second).toBe(first)
    const reopenedAgain = openEditor(second)
    expect(countEditorFormulas(reopenedAgain)).toBe(1)
    expect(save(reopenedAgain)).toBe(first)
  })
})

const EDIT_CONTAINERS = [
  { name: 'paragraph', markdown: '运行 \\$HOME 与 $x$ 脚本' },
  {
    name: 'table cell',
    markdown: ['| 项目 | 值 |', '| --- | --- |', '| 脚本 | 运行 \\$HOME 与 $x$ 脚本 |'].join('\n'),
  },
]

const INSERTIONS = ['$HOME and $PATH', '$$']

describe.each(EDIT_CONTAINERS)('editing in $name', ({ markdown }) => {
  it.each(INSERTIONS)('keeps inserted %s literal on reopen without new formulas', (inserted) => {
    const editor = openEditor(markdown)
    const initialFormulas = countEditorFormulas(editor)
    const expectedText = `${editor.state.doc.textContent}${inserted}`
    const end = TextSelection.atEnd(editor.state.doc).from
    editor.view.dispatch(editor.state.tr.insertText(inserted, end))

    expect(editor.state.doc.textContent).toBe(expectedText)
    expect(countEditorFormulas(editor)).toBe(initialFormulas)

    const first = save(editor)
    const reopened = openEditor(first)
    expect(reopened.state.doc.textContent).toBe(expectedText)
    expect(countEditorFormulas(reopened)).toBe(initialFormulas)
    const second = save(reopened)
    expect(second).toBe(first)
    expect(save(openEditor(second))).toBe(first)
  })
})

function pressBackspace(editor: Editor): boolean {
  const event = new KeyboardEvent('keydown', { key: 'Backspace' })
  return editor.view.someProp('handleKeyDown', (handler) => handler(editor.view, event)) ?? false
}

describe('formula nodes followed by text', () => {
  it.each([
    ['2x', '5', '$2x$5', '$2x$5'],
    ['2', '5', '$2$5', '${}2$5'],
    ['准确率', 'abc', '$准确率$abc', '${}准确率$abc'],
  ])('keeps %s before %s as a formula across saves', (latex, after, source, saved) => {
    const editor = openEditorHtml(
      `<p><span data-type="inlineMath" data-latex="${latex}" data-display="no">${source}</span>${after}</p>`,
    )
    expect(countEditorFormulas(editor)).toBe(1)
    const first = save(editor)
    expect(first).toBe(saved)

    const reopened = openEditor(first)
    expect(countEditorFormulas(reopened)).toBe(1)
    const second = save(reopened)
    expect(second).toBe(saved)
    expect(save(openEditor(second))).toBe(saved)
  })

  it('reads currency before an inline formula as text and escapes it on save', () => {
    const editor = openEditor('费用 $5，其中 $x$ 是单价')
    expect(countEditorFormulas(editor)).toBe(1)
    expect(save(editor)).toBe('费用 \\$5，其中 $x$ 是单价')
  })
})

describe('expanded formula sources', () => {
  it('writes a multiline display formula expanded with Backspace as a fence', () => {
    const markdown = ['$$', 'a = b \\\\', 'c = d', '$$', '', '后文 $x$'].join('\n')
    const editor = openEditor(markdown)
    let displayEnd = -1
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'inlineMath' && node.attrs.display === 'yes') displayEnd = pos + node.nodeSize
      return true
    })
    expect(displayEnd).toBeGreaterThan(-1)
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, displayEnd)))
    expect(pressBackspace(editor)).toBe(true)

    const saved = save(editor)
    expect(saved).toBe(markdown)
    expect(renderReadingView(saved)).toEqual({ formulas: 2, errors: 0 })
    const reopened = openEditor(saved)
    expect(countEditorFormulas(reopened)).toBe(2)
    const second = save(reopened)
    expect(second).toBe(saved)
    expect(save(openEditor(second))).toBe(saved)
  })

  it('writes a multiline data-math-source paragraph as a fence', () => {
    const html = '<p><span data-math-source="">$$\na = b \\\\' + '\nc = d\n$$</span></p>'
    expect(htmlToMarkdown(html)).toBe('$$\na = b \\\\' + '\nc = d\n$$')
  })
})

describe('formulas next to each other', () => {
  it.each([
    ['$x$\n$y$', '$x$ $y$'],
    ['$$x$$$y$', '$$x$$ $y$'],
  ])('saves %j so that both formulas survive reopening', (markdown, expected) => {
    const first = save(openEditor(markdown))
    expect(first).toBe(expected)
    expect(renderReadingView(first)).toEqual({ formulas: 2, errors: 0 })
    const reopened = openEditor(first)
    expect(countEditorFormulas(reopened)).toBe(2)
    const second = save(reopened)
    expect(second).toBe(first)
    expect(save(openEditor(second))).toBe(first)
  })
})
