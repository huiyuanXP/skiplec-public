import { describe, expect, it } from 'vitest'
import { checkBlockText, checkFormulas, checkMarkdown, splitBlocks } from './markdownRender.ts'

const kinds = (text: string) => checkBlockText(text).map((issue) => issue.kind)

describe('splitBlocks', () => {
  it('splits on blank lines, keeps fences and open $$ together, and reassembles exactly', () => {
    const markdown = 'Intro $x$\n\n```py\na = 1\n\nb = 2\n```\n\n$$\na\n\nb $$\n\n\nLast\n'
    const blocks = splitBlocks(markdown)
    expect(blocks.map((block) => block.id)).toEqual(['b1', 'b2', 'b3', 'b4'])
    expect(blocks[1].text).toBe('```py\na = 1\n\nb = 2\n```')
    expect(blocks[2].text).toBe('$$\na\n\nb $$')
    expect(blocks.map((block) => block.text + block.gap).join('')).toBe(markdown)
  })

  it('stops an unclosed $$ at the next blank line', () => {
    const blocks = splitBlocks('$$ a + b\n\nplain text')
    expect(blocks.map((block) => block.text)).toEqual(['$$ a + b', 'plain text'])
  })
})

describe('checkBlockText', () => {
  it('accepts valid inline and display math, currency and code', () => {
    expect(kinds('Energy $E = mc^2$ costs $5 and $10, `$bad{` stays code.')).toEqual([])
    expect(kinds('$$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$$')).toEqual([])
    expect(kinds('```\n$\\frac{$\n```')).toEqual([])
  })

  it('reports KaTeX parse errors with the formula source', () => {
    const issues = checkBlockText('Bad $\\frac{a}{b$ here and $$\\left( x \\right]] \\badcmd$$')
    expect(issues.map((issue) => issue.kind)).toEqual(['katex', 'katex'])
    expect(issues.map((issue) => issue.source).sort()).toEqual(['$$\\left( x \\right]] \\badcmd$$', '$\\frac{a}{b$'])
    expect(issues.find((issue) => issue.source.startsWith('$$'))?.message).toMatch(/KaTeX parse error/)
  })

  it('reports markdown structure problems', () => {
    expect(kinds('```js\nconst a = 1')).toEqual(['unclosed_fence'])
    expect(kinds('$$\na + b\n$$')).toEqual(['multiline_display_math'])
    expect(kinds('price is $x and nothing closes')).toEqual(['odd_dollar'])
    expect(kinds('use \\(a+b\\) and \\[c\\]')).toEqual(['leftover_delimiter'])
    expect(kinds('| a | b |\n| --- | --- |\n| 1 | 2 | 3 |')).toEqual(['table_columns'])
    expect(kinds('| a | b |\n| --- | --- |\n| `x|y` | $\\pi(a\\|s)$ |')).toEqual([])
  })
})

describe('checkMarkdown', () => {
  it('returns blocks and issues tagged with block ids', () => {
    const result = checkMarkdown('ok $x$\n\nbad $\\frac{1}{$')
    expect(result.blocks.map((block) => block.id)).toEqual(['b1', 'b2'])
    expect(result.issues).toEqual([expect.objectContaining({ block_id: 'b2', kind: 'katex' })])
  })
})

describe('checkFormulas', () => {
  it('reports render status and MathML for each formula', () => {
    const [good, bad] = checkFormulas([
      { latex: '\\frac{a}{b}', display: true },
      { latex: '\\frac{a}{', display: false },
    ])
    expect(good.ok).toBe(true)
    expect(good.mathml).toContain('<mfrac>')
    expect(bad).toEqual(expect.objectContaining({ ok: false, mathml: '' }))
    expect(bad.error).toMatch(/KaTeX parse error/)
  })
})
