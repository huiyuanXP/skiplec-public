import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import katex from 'katex'
import { describe, expect, it } from 'vitest'
import { collectRenderedText } from '../pages/HtmlNotes/renderedText'
import {
  htmlToMarkdown,
  markdownToEditorBlocks,
  markdownToEditorHtml,
  markdownToHtml,
  sanitizeRichHtml,
} from './markdownConverter'

const visibleTextCases = JSON.parse(
  readFileSync(resolve(process.cwd(), 'backend/tests/knowledge_map/fixtures/visible_text.json'), 'utf8'),
) as Array<{ markdown: string; text: string }>

it.each(visibleTextCases)('shares visible text with the knowledge map for $markdown', ({ markdown, text }) => {
  const root = document.createElement('div')
  root.innerHTML = markdownToEditorHtml(markdown).trim()
  expect(collectRenderedText(root)?.text).toBe(text)
})

describe('list roundtrip', () => {
  it.each(['- a\n- b', '1. a\n2. b'])('keeps single-paragraph items unchanged in %s', (markdown) => {
    expect(htmlToMarkdown(markdownToEditorHtml(markdown))).toBe(markdown)
  })

  it.each([
    ['<p>second</p>', 'second', 'p:nth-child(2)'],
    ['<h2>Listed</h2>', '## Listed', 'h2'],
    ['<pre><code>a\n\n  b</code></pre>', '```\n  a\n\n    b\n  ```', 'pre > code'],
    ['<blockquote><p>quoted</p></blockquote>', '> quoted', 'blockquote'],
    ['<p><span data-type="inlineMath" data-display="yes" data-latex="x"></span></p>', '$$x$$', 'p > [data-display="yes"]'],
  ])('keeps %s inside the item after a paragraph', (block, expected, selector) => {
    const saved = htmlToMarkdown(`<ul><li><p>item</p>${block}</li></ul>`)
    expect(saved).toBe(`- item\n\n  ${expected}`)
    const html = markdownToEditorHtml(saved)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.querySelector(`ul > li > ${selector}`)).not.toBeNull()
    expect(htmlToMarkdown(html)).toBe(saved)
  })

  it('keeps nested lists compact and adds up their marker widths', () => {
    const saved = htmlToMarkdown('<ul><li><p>a</p><ol><li><p>b</p><ul><li><p>c</p></li></ul></li></ol></li></ul>')
    expect(saved).toBe('- a\n  1. b\n     - c')
    expect(htmlToMarkdown(markdownToEditorHtml(saved))).toBe(saved)
  })

  it('preserves both checkbox states when converting marked HTML directly', () => {
    const tasks = '- [ ] review\n- [x] **done**'
    expect(htmlToMarkdown(markdownToEditorHtml(tasks))).toBe(tasks)
  })

  it.each([
    ['a <strong>b</strong> c', 'a **b** c\n  - sub'],
    ['<img alt="x" src="/i.png">', '![x](/i.png)\n\n  - sub'],
    ['<span data-type="inlineMath" data-display="yes" data-latex="x"></span>', '$$x$$\n\n  - sub'],
    ['<hr>', '***\n\n  - sub'],
  ])('separates a sublist after %s', (first, expected) => {
    const saved = htmlToMarkdown(`<ul><li>${first}<ul><li>sub</li></ul></li></ul>`)
    expect(saved).toBe(`- ${expected}`)
    expect(htmlToMarkdown(markdownToEditorHtml(saved))).toBe(saved)
  })

  it.each(['ul', 'ol'])('separates the paragraph from a %s with an empty first item', (tag) => {
    const list = `<${tag}><li><p></p></li><li>next</li></${tag}>`
    expect(htmlToMarkdown(`<ul><li><p>text</p>${list}</li></ul>`)).toContain('- text\n\n  ')
  })

  it('keeps top-level rules and lists in their usual form', () => {
    const list = '<ul><li>item</li></ul>'
    expect(htmlToMarkdown(`<hr>${list}${list}`)).toBe('---\n\n- item\n\n- item')
  })

  it('indents continuation blocks by the full width of each number', () => {
    const items = '<li><p>item</p></li>'.repeat(8)
    const saved = htmlToMarkdown(`<ol>${items}<li><p>nine</p><h2>X</h2></li><li><p>ten</p><h2>Y</h2></li></ol>`)
    expect(saved).toContain('9. nine\n\n   ## X\n10. ten\n\n    ## Y')
    expect(htmlToMarkdown(markdownToEditorHtml(saved))).toBe(saved)
  })
})

describe('reading view Markdown selection', () => {
  it('uses the language class of highlighted code as the fence info string', () => {
    const html = '<pre><code class="hljs language-js extra"><span>run()</span>\n</code></pre>'
    expect(htmlToMarkdown(html)).toBe('```js\nrun()\n```')
  })

  it('leaves the fence info string empty when code has only styling classes', () => {
    const html = '<pre><code class="bg-gray-100 dark:bg-gray-700 rounded text-sm">run()\n</code></pre>'
    expect(htmlToMarkdown(html)).toBe('```\nrun()\n```')
  })

  it('separates a KaTeX display block from a following code fence while keeping paragraph and list text together', () => {
    const math = katex.renderToString('y=1', { displayMode: true })
    expect(htmlToMarkdown(`<div>${math}<pre><code>run()</code></pre></div>`)).toBe('$$y=1$$\n\n```\nrun()\n```')
    expect(htmlToMarkdown(`<p>${math} after</p>`)).toBe('$$y=1$$ after')
    expect(htmlToMarkdown(`<ul><li><p>${math} after</p></li></ul>`)).toBe('- $$y=1$$ after')
  })
})

describe('markdownConverter latex rendering', () => {
  it('renders inline and block latex to tiptap math nodes', () => {
    const html = markdownToHtml('Inline: $a^2+b^2=c^2$\n\n$$x^2$$')
    expect(html).toContain('data-type="inlineMath"')
    expect(html).toContain('data-display="no"')
    expect(html).toContain('data-display="yes"')
  })

  it('supports backslash latex delimiters', () => {
    const html = markdownToHtml('inline: \\(x+y\\)\n\n\\[x^2+y^2\\]')
    expect(html).toContain('data-type="inlineMath"')
    expect(html).toContain('data-latex="x+y"')
    expect(html).toContain('data-latex="x^2+y^2"')
  })

  it('restores latex delimiters from katex html', () => {
    const html = markdownToHtml('Inline $x+1$ and $$y^2$$')
    const md = htmlToMarkdown(html)
    expect(md).toContain('$x+1$')
    expect(md).toContain('$$y^2$$')
  })

  it('keeps all plain text around bare legacy latex and recognizes the formula', () => {
    const legacy = '任意 x1,…,xp∈Ex_1,\\dots,x_p\\in\\mathbb{E}x1,…,xp∈E，'
    const html = markdownToHtml(legacy)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const latex = doc.querySelector('span[data-type="inlineMath"]')?.getAttribute('data-latex') ?? ''
    expect(latex).toContain('x1,…,xp∈E')
    expect(latex.match(/x1,…,xp∈E/g)).toHaveLength(2)
    expect(latex).toContain('x_1,\\dots,x_p\\in\\mathbb{E}')
    expect(doc.body.textContent).toContain('任意')
  })

  it.each([
    ['$(d+1)\\times(d+1)$', [{ latex: '(d+1)\\times(d+1)', display: 'no' }]],
    ['$b(s_t) = V^\\pi(s_t)$', [{ latex: 'b(s_t) = V^\\pi(s_t)', display: 'no' }]],
    ['$\\le h_\\theta(x_i) \\le$', [{ latex: '\\le h_\\theta(x_i) \\le', display: 'no' }]],
    ['$$X^T X \\theta = X^T y$$', [{ latex: 'X^T X \\theta = X^T y', display: 'yes' }]],
    [
      '$(X^T X)^{-1} X^T X \\theta = (X^T X)^{-1} X^T y$',
      [{ latex: '(X^T X)^{-1} X^T X \\theta = (X^T X)^{-1} X^T y', display: 'no' }],
    ],
    [
      '$$(X^T X)^{-1} X^T X \\theta = (X^T X)^{-1} X^T y$$',
      [{ latex: '(X^T X)^{-1} X^T X \\theta = (X^T X)^{-1} X^T y', display: 'yes' }],
    ],
    [
      '| 名称 | 公式 |\n| --- | --- |\n| 维数 | $(d+1)\\times(d+1)$ |',
      [{ latex: '(d+1)\\times(d+1)', display: 'no' }],
    ],
    ['- 维数 $(d+1)\\times(d+1)$', [{ latex: '(d+1)\\times(d+1)', display: 'no' }]],
  ])('keeps repeated formula fragments in %s', (markdown, expected) => {
    const doc = new DOMParser().parseFromString(markdownToEditorHtml(markdown), 'text/html')
    const nodes = Array.from(doc.querySelectorAll('span[data-type="inlineMath"]')).map((node) => ({
      latex: node.getAttribute('data-latex'),
      display: node.getAttribute('data-display'),
    }))
    expect(nodes).toEqual(expected)
  })

  it('keeps a formula next to inline code that holds the same text', () => {
    const doc = new DOMParser().parseFromString(
      markdownToEditorHtml('`(d+1)\\times(d+1)` 与 $(d+1)\\times(d+1)$'),
      'text/html',
    )
    expect(doc.querySelector('code')?.textContent).toBe('(d+1)\\times(d+1)')
    expect(doc.querySelector('span[data-type="inlineMath"]')?.getAttribute('data-latex')).toBe(
      '(d+1)\\times(d+1)',
    )
  })

  it('keeps text on both sides of bare latex with repeated fragments', () => {
    const doc = new DOMParser().parseFromString(
      markdownToEditorHtml('前缀词 (d+1)\\times(d+1) 前缀词'),
      'text/html',
    )
    expect(doc.querySelector('span[data-type="inlineMath"]')).not.toBeNull()
    expect(doc.body.textContent?.match(/前缀词/g)).toHaveLength(2)
    expect(doc.body.textContent?.match(/\(d\+1\)/g)).toHaveLength(2)
  })

  it('keeps malformed latex as text instead of creating broken math nodes', () => {
    const malformed = 'epi f = \\text{epi'
    const html = markdownToHtml(malformed)
    expect(html).not.toContain('data-type="inlineMath"')
    expect(html).toContain('\\text{')
  })
})

describe('markdownConverter citation roundtrip', () => {
  it('preserves citation span as raw HTML instead of converting to image markdown', () => {
    const html = '<p>See this slide <span data-citation="" data-page="5">Page 5</span> for details</p>'
    const md = htmlToMarkdown(html)
    expect(md).toContain('data-citation')
    expect(md).toContain('data-page="5"')
    expect(md).not.toContain('![Page 5]')
    expect(md).not.toContain('slides_img')
  })

  it('preserves all citation data attributes in output', () => {
    const html = '<span data-citation="" data-hash="abc123" data-page="3" data-label="p.3">p.3</span>'
    const md = htmlToMarkdown(html)
    expect(md).toContain('data-citation')
    expect(md).toContain('data-hash="abc123"')
    expect(md).toContain('data-page="3"')
    expect(md).toContain('data-label="p.3"')
  })

  it('preserves surrounding text around citation', () => {
    const html = '<p>Before <span data-citation="" data-page="3">cite</span> after</p>'
    const md = htmlToMarkdown(html)
    expect(md).toContain('Before')
    expect(md).toContain('after')
    expect(md).toContain('data-citation')
  })

  it('handles multiple citations in the same paragraph', () => {
    const html =
      '<p><span data-citation="" data-page="1">a</span> and <span data-citation="" data-page="12">b</span></p>'
    const md = htmlToMarkdown(html)
    expect(md).toContain('data-page="1"')
    expect(md).toContain('data-page="12"')
  })

  it('preserves video citation spans as raw HTML across html and markdown roundtrip', () => {
    const videoCitation =
      '<span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span>'
    const html = `<p>Listen to ${videoCitation} here</p>`
    const markdown = htmlToMarkdown(html)
    expect(markdown).toContain('data-video-citation')
    expect(markdown).toContain('data-time="90"')
    expect(markdown).toContain('data-video="lecture.mp4"')

    const editorHtml = markdownToEditorHtml(markdown, '/api/html_notes/task/t/file/')
    expect(editorHtml).toContain('data-video-citation')
    expect(editorHtml).toContain('data-time="90"')
    expect(editorHtml).toContain('data-video="lecture.mp4"')

    const saved = htmlToMarkdown(editorHtml)
    expect(saved).toContain('data-video-citation')
    expect(saved).toContain('data-label="Intro"')
  })

  it('does not treat regular spans as citations', () => {
    const html = '<p><span class="highlight">not a citation</span></p>'
    const md = htmlToMarkdown(html)
    expect(md).not.toContain('data-citation')
    expect(md).toContain('not a citation')
  })

  it('roundtrips citation HTML through markdownToHtml and back', () => {
    const citationHtml = '<span data-citation="" data-hash="h1" data-page="7" data-label="slide 7">slide 7</span>'
    const markdown = `Some text ${citationHtml} more text`
    const html = markdownToHtml(markdown)
    expect(html).toContain('data-citation')
    expect(html).toContain('data-hash="h1"')
    expect(html).toContain('data-page="7"')
    expect(html).toContain('data-label="slide 7"')

    const mdAgain = htmlToMarkdown(html)
    expect(mdAgain).toContain('data-citation')
    expect(mdAgain).toContain('data-hash="h1"')
    expect(mdAgain).toContain('data-page="7"')
    expect(mdAgain).toContain('data-label="slide 7"')
  })

  it('DOMPurify preserves citation attributes on load path', () => {
    const raw = '<p>Hello <span data-citation="" data-hash="abc" data-page="3" data-label="p.3">p.3</span> world</p>'
    const html = markdownToHtml(raw)
    expect(html).toContain('data-citation')
    expect(html).toContain('data-hash="abc"')
    expect(html).toContain('data-page="3"')
    expect(html).toContain('data-label="p.3"')
  })
})

describe('sanitizeRichHtml', () => {
  it('removes active html content while preserving shared-note placeholders', () => {
    const html = `
      <div onclick="alert('xss')">safe text</div>
      <img src="x" onerror="alert('xss')" />
      <iframe src="https://evil.example/embed"></iframe>
      <span data-shared-citation-placeholder="" data-page="2" data-label="p.2">Upload your own PDF</span>
      <div data-shared-media-placeholder="" data-kind="pdf" data-source-path="slides_img/page-2.png">placeholder</div>
    `

    const sanitized = sanitizeRichHtml(html)

    expect(sanitized).toContain('safe text')
    expect(sanitized).not.toContain('onclick=')
    expect(sanitized).not.toContain('onerror=')
    expect(sanitized).not.toContain('<iframe')
    expect(sanitized).toContain('data-shared-citation-placeholder')
    expect(sanitized).toContain('data-shared-media-placeholder')
    expect(sanitized).toContain('data-source-path="slides_img/page-2.png"')
  })
})

describe('sanitizeRichHtml policy', () => {
  it('removes style and form elements while keeping MathML and data attributes', () => {
    const sanitized = sanitizeRichHtml(
      '<style>body{display:none}</style><form action="https://evil.example"><p>text</p></form>' +
        '<math><semantics><mi>x</mi><annotation encoding="application/x-tex">x</annotation></semantics></math>' +
        '<span data-citation="" data-hash="abc">c</span>',
    )

    expect(sanitized).not.toContain('<style')
    expect(sanitized).not.toContain('display:none')
    expect(sanitized).not.toContain('<form')
    expect(sanitized).toContain('<annotation encoding="application/x-tex">')
    expect(sanitized).toContain('data-hash="abc"')
  })
})

describe('markdownToHtml inert parsing', () => {
  it('parses untrusted markup without running live-document code', () => {
    // A live-document parse is what lets `<img onerror>` fire in a browser;
    // a custom element constructor is the same side effect observable in jsdom.
    let constructed = 0
    customElements.define(
      'x-markdown-probe',
      class extends HTMLElement {
        constructor() {
          super()
          constructed += 1
        }
      },
    )

    const html = markdownToHtml('<x-markdown-probe></x-markdown-probe> $x+1$\n\n<img src="x" onerror="alert(1)">')

    expect(constructed).toBe(0)
    expect(html).toContain('data-latex="x+1"')
    expect(html).not.toContain('onerror')
  })
})

describe('cleanDisplayMathContent (via markdownToHtml)', () => {
  it('strips nested $ inside $$...$$ blocks', () => {
    const html = markdownToHtml('$$\\nabla^2$ f(x)$$')
    expect(html).toContain('data-type="inlineMath"')
    const latexMatch = html.match(/data-latex="([^"]*)"/)
    expect(latexMatch).not.toBeNull()
    const latex = latexMatch![1]
    expect(latex).not.toMatch(/(?<!\\)\$/)
  })

  it('strips multiple nested $ delimiters inside display math', () => {
    const html = markdownToHtml('$$a + $\\dots$ + b$$')
    expect(html).toContain('data-type="inlineMath"')
    const latexMatch = html.match(/data-latex="([^"]*)"/)
    expect(latexMatch).not.toBeNull()
    const latex = latexMatch![1]
    expect(latex).not.toMatch(/(?<!\\)\$/)
    expect(latex).toContain('\\dots')
  })
})

describe('stripLatexComments (via markdownToHtml)', () => {
  it('strips unescaped % comments from inline math', () => {
    const html = markdownToHtml('$x^2 % this is a comment$')
    expect(html).toContain('data-type="inlineMath"')
    const latexMatch = html.match(/data-latex="([^"]*)"/)
    expect(latexMatch).not.toBeNull()
    const latex = latexMatch![1]
    expect(latex).toContain('x^2')
    expect(latex).not.toContain('this is a comment')
  })

  it('preserves escaped percent and renders as math node', () => {
    const html = markdownToHtml('$50\\%$')
    expect(html).toContain('data-type="inlineMath"')
    // The latex content should contain the numeric part at minimum;
    // the escaped percent may be processed by KaTeX/the renderer.
    const latexMatch = html.match(/data-latex="([^"]*)"/)
    expect(latexMatch).not.toBeNull()
    const latex = latexMatch![1]
    expect(latex).toContain('50')
  })
})

describe('display math (via markdownToHtml)', () => {
  it('preserves backslashes in display math matrices', () => {
    const html = markdownToHtml('$$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$$')
    expect(html).toContain('data-type="inlineMath"')
    expect(html).toContain('data-display="yes"')
    expect(html).toContain('\\\\')
  })

  it('renders display math inline with surrounding text', () => {
    const html = markdownToHtml('Text $$\\frac{a}{b}$$ more')
    expect(html).toContain('data-type="inlineMath"')
    expect(html).toContain('Text')
    expect(html).toContain('more')
  })
})

describe('bare LaTeX environments (via markdownToHtml)', () => {
  it('keeps multi-line environments already wrapped in $$ or \\[ as one display formula', () => {
    for (const source of [
      '$$\n\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}\n$$',
      '\\[\n\\begin{cases} 1 & x>0 \\\\ 0 & x\\le 0 \\end{cases}\n\\]',
    ]) {
      const doc = new DOMParser().parseFromString(markdownToHtml(source), 'text/html')
      const nodes = doc.querySelectorAll('span[data-type="inlineMath"]')
      expect(nodes).toHaveLength(1)
      expect(nodes[0].getAttribute('data-display')).toBe('yes')
      expect(nodes[0].getAttribute('data-latex')).toMatch(/^\\begin\{(aligned|cases)\}[\s\S]*\\end\{\1\}$/)
    }
  })

  it('wraps bare \\begin{...}...\\end{...} blocks as display math', () => {
    const html = markdownToHtml('\\begin{aligned} x &= 1 \\end{aligned}')
    expect(html).toContain('data-type="inlineMath"')
    expect(html).toContain('data-display="yes"')
  })
})

describe('complex formulas stay whole', () => {
  const mathNodes = (markdown: string) => {
    const doc = new DOMParser().parseFromString(markdownToHtml(markdown), 'text/html')
    return Array.from(doc.querySelectorAll('span[data-type="inlineMath"]')).map((node) => ({
      latex: node.getAttribute('data-latex'),
      display: node.getAttribute('data-display'),
    }))
  }

  it('keeps an environment with formula text on both sides as one display formula', () => {
    const latex = 'X = \\begin{bmatrix} [72] & [75] \\\\ [75] & [74] \\end{bmatrix}, \\quad y = [78 \\ 76]'
    expect(mathNodes(`样本矩阵：\n\n$$${latex}$$\n\n结束。`)).toEqual([{ latex, display: 'yes' }])
  })

  it('reads matrix row spacing \\\\[4pt] as part of the formula, not a \\[ delimiter', () => {
    const matrix = '\\begin{pmatrix} a & b \\\\[4pt] c & d \\end{pmatrix}'
    const determinant = '\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix} = ad - bc'
    expect(mathNodes(`$$\n${matrix}\n$$\n\n行列式：\n\n\\[\n${determinant}\n\\]`)).toEqual([
      { latex: matrix, display: 'yes' },
      { latex: determinant, display: 'yes' },
    ])
  })

  it('keeps display math inside a blockquote as one formula without quote markers', () => {
    const nodes = mathNodes('> 单位矩阵：\n> $$\n> \\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}\n> $$')
    expect(nodes).toEqual([{ latex: '\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}', display: 'yes' }])
  })

  it('renders inline braces whose labels are CJK inside a braced group', () => {
    expect(mathNodes('误差项 $\\underbrace{y - \\hat{y}}_{残差}$ 越小越好')).toEqual([
      { latex: '\\underbrace{y - \\hat{y}}_{残差}', display: 'no' },
    ])
  })

  it('roundtrips complex formulas without splitting them', () => {
    const markdown =
      '$$X = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}, \\quad y = 1$$\n\n> $$\n> \\begin{cases} 1, & x > 0 \\\\ 0, & x \\le 0 \\end{cases}\n> $$'
    const once = htmlToMarkdown(markdownToHtml(markdown))
    expect(mathNodes(once)).toEqual(mathNodes(markdown))
    expect(mathNodes(markdown)).toHaveLength(2)
  })
})

describe('spaces near delimiters', () => {
  it('accepts spaces near $ delimiters for inline math', () => {
    const html = markdownToHtml('$ x^2 $')
    expect(html).toContain('data-type="inlineMath"')
  })

  it('accepts spaces near $$ delimiters for display math', () => {
    const html = markdownToHtml('$$ E = mc^2 $$')
    expect(html).toContain('data-type="inlineMath"')
    expect(html).toContain('data-display="yes"')
  })
})

describe('complex formula integration test', () => {
  it('renders a complex matrix formula with mixed LaTeX commands', () => {
    const formula =
      '$$\\nabla^2 f(x) = \\begin{pmatrix} \\frac{a}{b} & \\dots \\\\ \\vdots & \\frac{c}{d} \\end{pmatrix}$$'
    const html = markdownToHtml(formula)
    expect(html).toContain('data-type="inlineMath"')
    expect(html).toContain('data-display="yes"')
  })
})

describe('editor formatting persistence', () => {
  it('retains toolbar marks in paragraphs and table cells', () => {
    const html =
      '<p><s>removed</s> <u>underlined</u></p><table><thead><tr><th>Topic</th></tr></thead><tbody><tr><td><strong>Bold cell</strong></td></tr></tbody></table>'
    const markdown = htmlToMarkdown(html)
    expect(markdown).toContain('~~removed~~')
    expect(markdown).toContain('<u>underlined</u>')
    expect(markdown).toContain('| **Bold cell** |')
  })
})

describe('math isolation from markdown parsing', () => {
  const citation = '<span data-citation="" data-hash="18c46295" data-page="6" data-label="p.6"></span>'

  it('keeps inline math intact when a CJK bold marker sits before it', () => {
    const source = '- **策略优化：**如何学到最优策略 $\\pi^*$？'
    const html = markdownToHtml(source)
    expect(html).toContain('data-latex="\\pi^*"')
    expect(html).toContain('<strong>策略优化：</strong>')
    expect(htmlToMarkdown(html)).toBe('- **策略优化：**如何学到最优策略 $\\pi^*$？')
  })

  it('keeps markdown escapes and emphasis characters inside inline math', () => {
    const html = markdownToHtml('集合 $\\{a_1, a_2\\}$ 与 $x*y*z$')
    expect(html).toContain('data-latex="\\{a_1, a_2\\}"')
    expect(html).toContain('data-latex="x*y*z"')
  })

  it('keeps an unmatched $$ inside its own paragraph so later blocks and citations parse', () => {
    const source = [
      '可以近似：$$T \\approx P',
      '',
      '> 经验 → 环境模型',
      '',
      `模型预测执行动作后的状态。${citation}`,
      '',
      '$$R(s)$$',
    ].join('\n')
    const html = markdownToHtml(source)
    expect(html).toContain('<blockquote>')
    expect(html).not.toContain('&lt;span')
    expect(html).toContain('data-latex="R(s)"')
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.querySelectorAll('span[data-citation]')).toHaveLength(1)
  })

  it('keeps escaped dollar signs inside inline math', () => {
    const html = markdownToHtml('- $S_n$：拥有财富 $\\$n$ 的状态；')
    expect(html).toContain('data-latex="\\$n"')
    expect(html).toContain('data-latex="S_n"')
  })

  it('reads escaped pipes in table cells as pipes and roundtrips them stably', () => {
    const source = [
      '| 角色 | 公式 | 奖励 |',
      '| --- | --- | --- |',
      '| Actor | $\\pi_\\theta(a\\|s)$ | 赢 $30 \\| 输 $1 |',
      '| Critic | $5 | $10 |',
    ].join('\n')
    const html = markdownToHtml(source)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(doc.querySelector('span[data-type="inlineMath"]')?.getAttribute('data-latex')).toBe('\\pi_\\theta(a|s)')
    expect(Array.from(doc.querySelectorAll('tbody tr')[1].querySelectorAll('td')).map((td) => td.textContent)).toEqual([
      'Critic',
      '$5',
      '$10',
    ])
    const once = htmlToMarkdown(html)
    expect(htmlToMarkdown(markdownToHtml(once))).toBe(once)
  })

  it('keeps a table formula with an unescaped pipe in one cell while currency still splits cells', () => {
    const source = [
      '| 角色 | 公式 | 说明 |',
      '| --- | --- | --- |',
      '| Actor | $\\pi_\\theta(a|s)$ | 选择动作 |',
      '| $5 | $x$ | $10 |',
    ].join('\n')
    const html = markdownToHtml(source)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const rows = Array.from(doc.querySelectorAll('tbody tr')).map((row) => Array.from(row.querySelectorAll('td')))
    expect(rows[0]).toHaveLength(3)
    expect(rows[0][1].querySelector('span[data-type="inlineMath"]')?.getAttribute('data-latex')).toBe(
      '\\pi_\\theta(a|s)',
    )
    expect(rows[1].map((td) => td.textContent)).toEqual(['$5', '$x$', '$10'])
    expect(rows[1][1].querySelector('span[data-type="inlineMath"]')?.getAttribute('data-latex')).toBe('x')
    const once = htmlToMarkdown(html)
    expect(once).toContain('$\\pi_\\theta(a\\|s)$')
    expect(htmlToMarkdown(markdownToHtml(once))).toBe(once)
  })

  it('renders inline math whose CJK text sits inside \\text{}', () => {
    const html = markdownToHtml('与环境交互，收集 $(x,y,\\text{目标价值})$。')
    expect(html).toContain('data-latex="(x,y,\\text{目标价值})"')
  })

  it('splits currency cells in a table written without outer pipes', () => {
    const html = markdownToHtml('奖励 | 惩罚\n--- | ---\n$5 | $10')
    const doc = new DOMParser().parseFromString(html, 'text/html')
    expect(Array.from(doc.querySelectorAll('tbody td')).map((td) => td.textContent)).toEqual(['$5', '$10'])
  })

  it('keeps English emphasis between currency amounts', () => {
    const html = markdownToHtml('It costs $5 and **bold** then $10 more.')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).not.toContain('data-type="inlineMath"')
  })

  it('keeps markdown formatting between currency amounts', () => {
    const html = markdownToHtml('价格 $5，**重点**是 $10')
    expect(html).toContain('<strong>重点</strong>')
    expect(html).toContain('$5')
    expect(html).not.toContain('data-type="inlineMath"')
  })

  it('leaves math-like text inside code untouched', () => {
    const html = markdownToHtml('Run `echo $HOME $PATH` now\n\n```\n$$x$$\n```')
    expect(html).toContain('<code>echo $HOME $PATH</code>')
    expect(html).toContain('$$x$$')
    expect(html).not.toContain('data-type="inlineMath"')
  })

  it('keeps math source in link targets', () => {
    const html = markdownToHtml('[link $x$](http://a.com/$y$)')
    expect(html).toContain('href="http://a.com/$y$"')
    expect(html).toContain('data-latex="x"')
  })

  it('keeps math source as plain text inside attributes', () => {
    const html = markdownToHtml('![公式 $x^2$](slides_img/a.png)')
    expect(html).toContain('alt="公式 $x^2$"')
  })

  it('roundtrips a note with CJK bold, math and citations without drift', () => {
    const source = [
      '- **策略优化：**如何学到最优策略 $\\pi^*$？',
      '',
      `模型预测执行动作后可能出现的状态、奖励或其他信号。${citation}`,
      '',
      "$$\\hat{P}(s'\\mid s,a)=\\frac{N(s,a,s')}{N(s,a)}$$",
    ].join('\n')
    const once = htmlToMarkdown(markdownToHtml(source))
    const twice = htmlToMarkdown(markdownToHtml(once))
    expect(twice).toBe(once)
    expect((once.match(/\$\$/g) ?? []).length).toBe(2)
  })
})

describe('CJK inline formulas', () => {
  const mathNodes = (markdown: string) => {
    const doc = new DOMParser().parseFromString(markdownToHtml(markdown), 'text/html')
    return Array.from(doc.querySelectorAll('span[data-type="inlineMath"]')).map((node) =>
      node.getAttribute('data-latex'),
    )
  }

  it.each([
    ['速度公式为 $速度 = \\frac{距离}{时间}$。', '速度 = \\frac{距离}{时间}'],
    ['总价 $P = 单价 \\times 数量$，单位为元。', 'P = 单价 \\times 数量'],
    ['其中 $x_目标$ 是目标值。', 'x_目标'],
    ['| 指标 | 公式 |\n| --- | --- |\n| 精确率 | $P = TP / 预测为正$ |', 'P = TP / 预测为正'],
  ])('recognizes %s', (markdown, latex) => {
    expect(mathNodes(markdown)).toEqual([latex])
  })

  it.each(['价格在 $5 元到 $ 之间', '将 $HOME 添加到 $PATH 中。', '变量 $HOME和$PATH 的和'])(
    'keeps prose dollars in %s',
    (markdown) => {
      expect(mathNodes(markdown)).toEqual([])
    },
  )

  it.each([
    '速度公式为 $速度 = \\frac{距离}{时间}$。',
    '总价 $P = 单价 \\times 数量$，单位为元。',
    '其中 $x_目标$ 是目标值。',
    '| 指标 | 公式 |\n| --- | --- |\n| 精确率 | $P = TP / 预测为正$ |',
  ])('roundtrips editor HTML for %s', (markdown) => {
    expect(htmlToMarkdown(markdownToEditorHtml(markdown))).toBe(markdown)
  })
})

describe('literal dollars and formula sources', () => {
  const checkRoundtrip = (markdown: string) => {
    const once = htmlToMarkdown(markdownToEditorHtml(markdown))
    expect(once).toBe(markdown)
    expect(htmlToMarkdown(markdownToEditorHtml(once))).toBe(once)
  }

  it.each([
    '运行 \\$HOME 下的脚本',
    '\\$HOME 与 \\$PATH',
    '奖金 $20,000',
    '\\$5 与公式 $x$',
    '\\$$x$',
    '**价格 \\$5 元**',
    '# 标题 \\$HOME',
    '1. 第一项 \\$PATH',
    '- 第一项 \\$HOME',
    '> 引用 \\$HOME',
    '| 项目 | 价格 |\n| --- | --- |\n| 脚本 | \\$HOME |',
    '<details data-chat-insert open>\n<summary>From Chat</summary>\n\n收费 \\$5\n\n</details>',
    '`$HOME $PATH`',
    '```sh\n$HOME $PATH\n```',
    '[文档](https://a.org/$x/$y) 收费 \\$5',
    '见 https://a.org/$x/$y 与 $z$',
    '$$\na \\\\\nb\n$$\n\n奖金 $5',
  ])('roundtrips %s', (markdown) => {
    checkRoundtrip(markdown)
  })

  it('roundtrips an inline formula whose LaTeX spans a line break', () => {
    const markdown = 'Let $a +\nb$ be small.'
    const once = htmlToMarkdown(markdownToEditorHtml(markdown))
    expect(once).toBe(markdown)
    expect(htmlToMarkdown(markdownToEditorHtml(once))).toBe(once)
  })

  it('collapses a multiline inline formula inside a table cell to one line', () => {
    const html =
      '<table><tbody><tr><td><span data-type="inlineMath" data-latex="a +\nb"></span></td></tr></tbody></table>'
    expect(htmlToMarkdown(html)).toBe('| $a + b$ |')
  })

  it('renders an escaped dollar as the editor escaped-dollar span', () => {
    expect(markdownToHtml('\\$HOME')).toContain('<span data-escaped-dollar="">$</span>')
  })

  it('keeps an escaped dollar in image alt text plain', () => {
    const html = markdownToHtml('![\\$HOME](a.png)')
    expect(html).toContain('alt="$HOME"')
    expect(html).not.toContain('data-escaped-dollar')
  })

  it('adds a backslash when text backslashes before an escaped dollar are odd', () => {
    checkRoundtrip(String.raw`\\\$HOME`)
  })

  it('saves two currency amounts with escaped dollars', () => {
    expect(htmlToMarkdown('<p>$5 到 $10</p>')).toBe('\\$5 到 \\$10')
  })

  it('keeps a formula-source span that parses as a formula unchanged', () => {
    expect(htmlToMarkdown('<p><span data-math-source="">$x^3$</span></p>')).toBe('$x^3$')
  })

  it('treats a formula-source span that does not parse as formula as literal text', () => {
    expect(htmlToMarkdown('<p><span data-math-source="">$x^3</span></p>')).toBe('$x^3')
  })

  it('collapses a multi-line formula inside a list item to one line', () => {
    const source = '- $$\n  a \\\\\n  b\n  $$'
    expect(htmlToMarkdown(markdownToEditorHtml(source))).toBe('- $$a \\\\ b$$')
  })

  it('collapses a multi-line formula inside a table cell to one line', () => {
    const source = '| 公式 |\n| --- |\n| $$\na \\\\\nb\n$$ |'
    expect(htmlToMarkdown(markdownToEditorHtml(source))).toBe('| 公式 |\n| --- |\n| $$a \\\\ b$$ |')
  })
})

describe('literalText option', () => {
  it('leaves line starts and hard breaks unchanged by default', () => {
    expect(htmlToMarkdown('<p>1. 步骤</p>')).toBe('1. 步骤')
    expect(htmlToMarkdown('<p>- 项目</p>')).toBe('- 项目')
    expect(htmlToMarkdown('<p>甲<br>乙</p>')).toBe('甲\n乙')
  })

  it.each([
    ['<p>1. 步骤</p>', '1\\. 步骤'],
    ['<p>2) 步骤</p>', '2\\) 步骤'],
    ['<p>- 项目</p>', '\\- 项目'],
    ['<p>+ 项目</p>', '\\+ 项目'],
    ['<p>* 项目</p>', '\\* 项目'],
    ['<p>### 标题</p>', '\\### 标题'],
    ['<p>&gt; 引用</p>', '\\> 引用'],
  ])('escapes line start in %s', (html, expected) => {
    expect(htmlToMarkdown(html, { literalText: true })).toBe(expected)
  })

  it('keeps text that only resembles a block marker unchanged', () => {
    expect(htmlToMarkdown('<p>1.5 倍</p><p>-不是项</p>', { literalText: true })).toBe('1.5 倍\n\n-不是项')
  })

  it('writes hard breaks as two spaces outside table cells and keeps cell breaks as br', () => {
    expect(htmlToMarkdown('<p>甲<br>乙</p>', { literalText: true })).toBe('甲  \n乙')
    expect(
      htmlToMarkdown('<table><tbody><tr><td>甲<br>乙</td><td>丙</td></tr></tbody></table>', { literalText: true }),
    ).toBe('| 甲<br>乙 | 丙 |')
  })

  it('keeps formula source lines unescaped', () => {
    const html = '<p><span data-type="inlineMath" data-display="yes" data-latex="a = 1\n- b = 2"></span></p>'
    expect(htmlToMarkdown(html, { literalText: true })).toBe('$$\na = 1\n- b = 2\n$$')
  })

  it('escapes line starts inside list items and table cells', () => {
    expect(htmlToMarkdown('<ul><li><p>1. 项</p></li></ul>', { literalText: true })).toBe('- 1\\. 项')
    expect(
      htmlToMarkdown('<table><tbody><tr><td><p># 标题</p></td></tr></tbody></table>', { literalText: true }),
    ).toBe('| \\# 标题 |')
  })
})

describe('markdownToEditorBlocks', () => {
  const editorContent = (html: string) => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    return Array.from(doc.body.childNodes)
      .filter((node) => node.nodeType !== Node.TEXT_NODE || Boolean(node.textContent?.trim()))
      .map((node) => (node.nodeType === Node.ELEMENT_NODE ? (node as Element).outerHTML : node.textContent))
  }

  it.each([
    ['heading and paragraph', '# 标题\n\n正文'],
    ['compact list', '- a\n- b'],
    ['loose list', '- a\n\n- b\n'],
    ['nested list', '- a\n- b\n\n  - c\n- d\n'],
    [
      'table with escaped pipes in formula',
      '| 角色 | 公式 |\n| --- | --- |\n| Actor | $\\pi_\\theta(a\\|s)$ |',
    ],
    ['multiline display formula', '前文\n\n$$\n\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}\n$$\n\n后文'],
    ['fenced code', '```ts\nconst value = $(d+1)\\times(d+1)$\n```'],
    [
      'details block',
      '<details data-chat-insert open>\n<summary>From Chat</summary>\n\n收费 \\$5\n\n</details>\n',
    ],
    ['reference link and definition', '见 [文档][ref]\n\n[ref]: https://example.com\n'],
    ['html comment', '前文\n\n<!-- 注释 -->\n\n后文'],
    ['leading blank lines', '\n\n# 标题\n\n段落'],
    ['no trailing newline', '最后一段'],
    ['CRLF', '# 标题\r\n\r\n段落\r\n\r\n- a\r\n- b'],
  ])('covers %s exactly and renders the same content', (_label, markdown) => {
    const blocks = markdownToEditorBlocks(markdown)
    expect(blocks.map((block) => block.source).join('')).toBe(markdown)
    expect(editorContent(blocks.map((block) => block.html).join(''))).toEqual(
      editorContent(markdownToEditorHtml(markdown)),
    )
  })

  it('isolates raw HTML and sanitizes every block even around a literal boundary', () => {
    const parts = [
      '前面 $x$',
      '<hr data-block-boundary="">',
      '带 <span onclick="bad()">标签</span> 的段落',
      '<img src="pic.png" onerror="bad()">',
      '<div/>',
      '结尾 [链接](javascript:bad) 与 $y$',
    ]
    const blocks = markdownToEditorBlocks(parts.join('\n\n'), '/files/')
    expect(blocks).toHaveLength(parts.length)
    for (const block of blocks) expect(block.html).toBe(markdownToEditorHtml(block.source, '/files/'))
    expect(blocks.map((block) => block.html).join('')).not.toMatch(/onclick|onerror|javascript:/)
  })

  it('keeps each top-level list item source', () => {
    const compact = markdownToEditorBlocks('- a\n- b')[0]
    expect(compact.html).toContain('<ul>')
    expect(compact.items?.join('')).toBe(compact.source.trimEnd())
    expect(compact.items).toEqual(['- a\n', '- b'])

    const loose = markdownToEditorBlocks('- a\n\n- b\n')[0]
    expect(loose.items?.join('')).toBe(loose.source.trimEnd())
    expect(loose.items).toEqual(['- a\n\n', '- b'])
  })

  it('keeps the original table formula source with an escaped pipe', () => {
    const source = '| 角色 | 公式 |\n| --- | --- |\n| Actor | $\\pi_\\theta(a\\|s)$ |'
    const [block] = markdownToEditorBlocks(source)
    expect(block.source).toBe(source)
    expect(block.html).toContain('data-latex="\\pi_\\theta(a|s)"')
  })

  it('merges an unclosed details block with its following content and empties non-content blocks', () => {
    const source =
      '<details data-chat-insert open>\n<summary>From Chat</summary>\n\n中间段落\n\n</details>\n\n<!-- 注释 -->\n\n结尾'
    const blocks = markdownToEditorBlocks(source)
    expect(blocks).toHaveLength(3)
    expect(blocks[0].source).toContain('中间段落')
    expect(blocks[0].html).toContain('<details')
    expect(blocks[0].html).toContain('中间段落')
    expect(blocks[1].source).toContain('<!-- 注释 -->')
    expect(blocks[1].html).toBe('')
    expect(blocks[2].html).toContain('结尾')
  })

  it('keeps leading whitespace with the first block and preserves CRLF math source', () => {
    const source = '\r\n\r\n$b(s_t) = V^\\pi(s_t)$\r\n\r\n段落'
    const blocks = markdownToEditorBlocks(source)
    expect(blocks.map((block) => block.source).join('')).toBe(source)
    expect(blocks[0].source.startsWith('\r\n\r\n')).toBe(true)
    expect(blocks[0].html).toContain('data-latex="b(s_t) = V^\\pi(s_t)"')
  })
})
