import katex from 'katex'
import { describe, expect, it } from 'vitest'
import {
  normalizeMineruLatexSource,
  prepareMineruMathContent,
  prepareMineruTranslationContent,
} from './mineruMath'

describe('prepareMineruMathContent', () => {
  it('keeps an inline matrix formula intact inside its dollar delimiters', () => {
    const content = '$\\theta=\\begin{bmatrix}69.5\\\\3.6\\end{bmatrix}$'

    expect(prepareMineruMathContent(content, [])).toBe(content)
  })

  it('keeps several inline matrices and the following inline formula as written', () => {
    const content =
      'column picture rewrites the same system as $x\\begin{bmatrix}2\\\\-1\\end{bmatrix}+y\\begin{bmatrix}-1\\\\2\\end{bmatrix}=\\begin{bmatrix}0\\\\3\\end{bmatrix}$, so solving means $Ax=b$'

    expect(prepareMineruMathContent(content, [])).toBe(content)
  })

  it('keeps an inline matrix that spans a line break inside one math span', () => {
    const content = '$M = \\begin{bmatrix}\n1 & 2 \\\\\n3 & 4\n\\end{bmatrix}$'

    expect(prepareMineruMathContent(content, [])).toBe(content)
  })

  it('leaves environments inside display math as a single layer of dollar delimiters', () => {
    const inline = '$$\\begin{bmatrix}1\\\\2\\end{bmatrix}$$'
    const multiline = '$$\n\\begin{bmatrix}\n1 \\\\\n2\n\\end{bmatrix}\n$$'

    expect(prepareMineruMathContent(inline, [])).toBe(inline)
    expect(prepareMineruMathContent(multiline, [])).toBe(multiline)
  })

  it('wraps a bare environment in display math delimiters', () => {
    const environment = '\\begin{bmatrix}1\\\\2\\end{bmatrix}'
    const content = `before ${environment} after`

    expect(prepareMineruMathContent(content, [])).toBe(`before \n\n$$\n${environment}\n$$\n\n after`)
  })

  it('wraps a bare environment after an escaped dollar amount', () => {
    const environment = '\\begin{bmatrix}1\\\\2\\end{bmatrix}'
    const content = `Cost is \\$5 and ${environment}`

    expect(prepareMineruMathContent(content, [])).toBe(`Cost is \\$5 and \n\n$$\n${environment}\n$$\n\n`)
  })

  it('keeps an escaped dollar outside math while recognizing a following inline formula', () => {
    const content = 'Cost is \\$5 and $a+b$ total'

    expect(prepareMineruMathContent(content, [])).toBe(content)
  })

  it('wraps a bare matrix after a lone dollar amount and keeps the later inline formula', () => {
    const content =
      'The house costs $5.\nThe matrix is \\begin{bmatrix}1\\\\2\\end{bmatrix}\nand the loss is $L$ here.'

    expect(prepareMineruMathContent(content, [])).toBe(
      'The house costs $5.\nThe matrix is \n\n$$\n\\begin{bmatrix}1\\\\2\\end{bmatrix}\n$$\n\n\nand the loss is $L$ here.',
    )
  })

  it('keeps a spaced dollar formula as written', () => {
    const content = '$ \\theta $'

    expect(prepareMineruMathContent(content, [])).toBe(content)
  })

  it('leaves two dollar amounts that are not formulas as plain text', () => {
    const content = '$5 and $6'

    expect(prepareMineruMathContent(content, [])).toBe(content)
  })

  it('keeps an inline matrix with theta inside its single dollar delimiters', () => {
    const content = '$\\theta=\\begin{bmatrix}1\\\\2\\end{bmatrix}$'

    expect(prepareMineruMathContent(content, [])).toBe(content)
  })

  it('matches a bare inline formula in product markdown against its math span', () => {
    const content = '3.1 Forward process and L _ { T }'
    const block = {
      id: 'p2-b8',
      pageIndex: 2,
      type: 'title',
      bbox: [105, 379, 236, 391] as [number, number, number, number],
      text: content,
      mathSpans: [{ type: 'inline_equation' as const, text: 'L  _  { T }' }],
    }

    expect(prepareMineruMathContent(content, [block])).toBe('3.1 Forward process and $L_{T}$')
  })

  it('keeps an inline array span inside its paragraph', () => {
    const array =
      '\\begin{array} { r } { \\sigma _ { t } ^ { 2 } = \\beta _ { t } } \\end{array}'
    const content = `We set ${array} to constants.`
    const block = {
      id: 'p2-b11',
      pageIndex: 2,
      type: 'text',
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: content,
      mathSpans: [{ type: 'inline_equation' as const, text: array }],
    }

    const prepared = prepareMineruMathContent(content, [block])
    expect(prepared).not.toContain('\n')
    expect(prepared).toMatch(/^We set \$\\begin\{array\}.*\$ to constants\.$/)
    renderPreparedFormulas(prepared)
  })

  it('replaces a math span whose whitespace differs from the paragraph text', () => {
    const array =
      '\\begin{array} { r } { { 1 } _ { T  \\infty } \\frac { R ( T ) } { T } = 0 } \\end{array}'
    const content =
      'Thus, lim \\begin{array} { r } { { 1 } _ { T \\infty } \\frac { R ( T ) } { T } = 0 } \\end{array}'
    const block = {
      id: 'p3-b11',
      pageIndex: 3,
      type: 'text',
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: content,
      mathSpans: [{ type: 'inline_equation' as const, text: array }],
    }

    const prepared = prepareMineruMathContent(content, [block])
    expect(prepared).not.toContain('\n')
    expect(prepared).toMatch(/^Thus, lim \$\\begin\{array\}.*\$/)
    renderPreparedFormulas(prepared)
  })

  it('decodes HTML entities inside table equation sources', () => {
    expect(normalizeMineruLatexSource('t &gt; 1')).toBe('t > 1')
  })

  it('keeps numeric entities outside the Unicode range as written', () => {
    expect(normalizeMineruLatexSource('&#x10ffff; &#x110000; &#1114112;')).toBe('\u{10ffff} &#x110000; &#1114112;')
  })

  it('renders a nested array span as one display formula when its whitespace differs', () => {
    const span =
      '\\begin{array}{c} p _ {\\theta} (\\mathbf {x} _ {0} | \\mathbf {x} _ {1}) = \\delta _ {+} (x) \\\\ \\delta _ {+} (x) = \\left\\{ \\begin{array}{l l} \\infty & \\text {if x = 1} \\\\ x + \\frac {1}{2 5 5} & \\text {if x <   1} \\end{array} \\right. \\end{array}\\tag{13}'
    const content =
      '\\begin{array}{c} p _ {\\theta} (\\mathbf {x} _ {0} | \\mathbf {x} _ {1}) = \\delta _ {+} (x) \\\\ \\delta _ {+} (x) = \\left\\{ \\begin{array}{l l} \\infty & \\text {if x = 1} \\\\ x + \\frac {1}{2 5 5} & \\text {if x < 1} \\end{array} \\right. \\end{array}\\tag{13}'
    const block = {
      id: 'p3-b9',
      pageIndex: 3,
      type: 'interline_equation',
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: content,
      mathSpans: [{ type: 'interline_equation' as const, text: span }],
    }

    const prepared = prepareMineruMathContent(content, [block])
    const match = prepared.match(/\$\$\n([\s\S]+?)\n\$\$/)
    expect(match).not.toBeNull()
    expect(() =>
      katex.renderToString(match![1], { displayMode: true, throwOnError: true, strict: false }),
    ).not.toThrow()
  })
})

function renderPreparedFormulas(content: string): void {
  let foundFormula = false
  const displayPattern = /\$\$\n([\s\S]+?)\n\$\$/g
  const withoutDisplay = content.replace(displayPattern, (_match, latex: string) => {
    foundFormula = true
    katex.renderToString(latex, { displayMode: true, throwOnError: true, strict: false })
    return ''
  })
  const inlinePattern = /\$([^$\n]+)\$/g
  for (const match of withoutDisplay.matchAll(inlinePattern)) {
    foundFormula = true
    katex.renderToString(match[1], { throwOnError: true, strict: false })
  }
  expect(foundFormula).toBe(true)
}

describe('normalizeMineruLatexSource', () => {
  it('separates the ellipsis command from a following letter', () => {
    expect(normalizeMineruLatexSource('w = x_1...x_n')).toBe('w = x_1\\ldots x_n')
    expect(normalizeMineruLatexSource('x_1..., x_n')).toBe('x_1\\ldots, x_n')
    expect(normalizeMineruLatexSource('{x_1...}')).toBe('{x_1\\ldots}')
  })

  it('keeps word spacing in text and mathrm arguments and merges spaced single letters', () => {
    expect(normalizeMineruLatexSource('P(\\text{false positive})')).toBe('P(\\text{false positive})')
    expect(normalizeMineruLatexSource('\\mathrm{false positive}')).toBe('\\mathrm{false positive}')
    expect(normalizeMineruLatexSource('\\text{t h i n k}')).toBe('\\text{think}')
    expect(normalizeMineruLatexSource('\\mathrm{F I D}')).toBe('\\mathrm{FID}')
  })
})

describe('prepareMineruTranslationContent', () => {
  it('normalizes MinerU inline LaTeX and renders it with KaTeX', () => {
    const content = prepareMineruTranslationContent(
      '输出为 $\\mathrm { s o f t m a x } ( h _ { t } )$ 的结果',
    )

    expect(content).toBe('输出为 $\\mathrm{softmax} ( h_{t} )$ 的结果')
    renderPreparedFormulas(content)
  })

  it('renders tagged translations as standalone display math', () => {
    const content = prepareMineruTranslationContent('公式 $\\alpha _ { t } \\tag {1}$ 结束')

    expect(content).toBe('公式 \n\n$$\n\\alpha_{t} \\tag{1}\n$$\n\n 结束')
    renderPreparedFormulas(content)
  })

  it('renders double-dollar translations as standalone display math', () => {
    const content = prepareMineruTranslationContent('前 $$\\sum _ { i } x _ { i }$$ 后')

    expect(content).toBe('前 \n\n$$\n\\sum_{i} x_{i}\n$$\n\n 后')
    renderPreparedFormulas(content)
  })

  it('matches prepareMineruMathContent for stored translations without delimiters', () => {
    const block = {
      id: 'p1-b1',
      pageIndex: 0,
      type: 'text',
      bbox: [0, 0, 10, 10] as [number, number, number, number],
      text: '',
      mathSpans: [{ type: 'inline_equation' as const, text: '\\mathcal { E } ^ { S }' }],
    }
    const stored = '消息内容 \\mathbf { M } 与 \\mathcal { E } ^ { S } 尚未映射。'

    expect(prepareMineruTranslationContent(stored)).toBe(prepareMineruMathContent(stored, []))
    expect(prepareMineruTranslationContent(stored, [block])).toBe(prepareMineruMathContent(stored, [block]))
    expect(prepareMineruTranslationContent('Cost is \\$5 and $a+b$ total')).toBe(
      'Cost is \\$5 and $a+b$ total',
    )
  })
})
