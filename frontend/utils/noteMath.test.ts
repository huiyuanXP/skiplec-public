import { describe, expect, it } from 'vitest'
import { protectMath, readFormulaSource, readInlineFormula } from './noteMath'

describe('protectMath escaped and literal dollars', () => {
  it('recognizes a formula right after an escaped dollar', () => {
    const { math } = protectMath('\\$$x$')
    expect(math).toEqual([{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }])
  })

  it('keeps an escaped dollar from joining a display delimiter', () => {
    const { math } = protectMath('\\$$x$ 和 $$y$$')
    expect(math).toContainEqual({ type: 'inline', value: 'x', source: '$x$', raw: '$x$' })
    expect(math).toContainEqual({ type: 'display', value: 'y', source: '$$y$$', raw: '$$y$$' })
    expect(math).toHaveLength(2)
  })

  it('leaves currency amounts as text', () => {
    expect(protectMath('$5 and $10').math).toEqual([])
  })

  it('keeps dollars inside prose URLs literal', () => {
    const { text, math } = protectMath('https://a.org/$x$/b 与 $y$')
    expect(math).toEqual([{ type: 'inline', value: 'y', source: '$y$', raw: '$y$' }])
    expect(text).toContain('https://a.org/$x$/b')
  })

  it('keeps a URL inside \\href inside the formula', () => {
    const { math } = protectMath('$\\href{https://a.org/x}{y}$')
    expect(math).toEqual([
      { type: 'inline', value: '\\href{https://a.org/x}{y}', source: '$\\href{https://a.org/x}{y}$', raw: '$\\href{https://a.org/x}{y}$' },
    ])
  })

  it('recognizes formulas next to an escaped amount in a table cell', () => {
    const source = ['| 值 | 说明 |', '| --- | --- |', '| \\$5$x$ | 文本 |'].join('\n')
    const { text, math } = protectMath(source)
    expect(math).toEqual([{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }])
    expect(text).toContain('\\$5')
  })

  it('keeps the raw table formula text with escaped pipes', () => {
    const source = ['| 公式 |', '| --- |', '| $\\pi_\\theta(a\\|s)$ |'].join('\n')
    expect(protectMath(source).math).toEqual([
      {
        type: 'inline',
        value: '\\pi_\\theta(a|s)',
        source: '$\\pi_\\theta(a|s)$',
        raw: '$\\pi_\\theta(a\\|s)$',
      },
    ])
  })
})

describe('inline formula recognition matching reading mode', () => {
  it.each([
    ['$\\sim$10 ms', '\\sim'],
    ['$p<$0.05', 'p<'],
    ['$准确率$ 为', '准确率'],
    ['$奖励 - 基线$，记 $A$', '奖励 - 基线'],
  ])('recognizes %s as a formula', (source, value) => {
    expect(protectMath(source).math[0]).toMatchObject({ type: 'inline', value })
  })

  it('recognizes consecutive formulas followed by digits and CJK', () => {
    expect(protectMath('$\\pm$0.5 与 $\\approx$3%').math).toEqual([
      { type: 'inline', value: '\\pm', source: '$\\pm$', raw: '$\\pm$' },
      { type: 'inline', value: '\\approx', source: '$\\approx$', raw: '$\\approx$' },
    ])
    expect(protectMath('$x$2 与 $y$').math).toEqual([
      { type: 'inline', value: 'x', source: '$x$', raw: '$x$' },
      { type: 'inline', value: 'y', source: '$y$', raw: '$y$' },
    ])
    expect(protectMath('$\\times$2，延迟 $\\pm$0.5').math).toEqual([
      { type: 'inline', value: '\\times', source: '$\\times$', raw: '$\\times$' },
      { type: 'inline', value: '\\pm', source: '$\\pm$', raw: '$\\pm$' },
    ])
    expect(protectMath('- $\\leq$100 ms\n- $\\geq$3').math).toEqual([
      { type: 'inline', value: '\\leq', source: '$\\leq$', raw: '$\\leq$' },
      { type: 'inline', value: '\\geq', source: '$\\geq$', raw: '$\\geq$' },
    ])
  })

  it.each([
    ['置信度 $\\geq $ 95%，误差 $\\pm $ 2。', 2],
    ['当 $n = $ 5 时，$m$ 取 1。', 2],
    ['$ \\alpha $ 0.5', 1],
    ['$k \\leq $ 10 时', 1],
    ['$3 \\times $ 3 卷积', 1],
    ['$10^{-3}$2 次，范围 $1\\sim$5 层', 2],
    ['$2^n$3', 1],
    ['$0.5\\pm$0.1', 1],
    ['$2x$5', 1],
    ['$3\\times$3', 1],
    ['$x $ 5', 1],
    ['$a，b$', 1],
    ['$2 倍速度$，$x$', 1],
  ])('recognizes %s with %i formula(s)', (source, count) => {
    expect(protectMath(source).math).toHaveLength(count)
  })

  it.each([
    '$5 到 $10',
    '$5 and $10',
    '$ 5 and $ 10',
    'US$5–US$10',
    '$5k-$10k',
    'x=$5 and y=$10',
    '奖金 $200 到 $8,000',
    '$HOME 和 $PATH',
    '$HOME costs $5',
    '$10$20',
    '$HOME和$PATH',
    '将 $HOME 添加到 $PATH 中。',
    '价格在 $5 元到 $ 之间',
    '获 $200，其他人；第 1 名 $8,000、第 2 名 $3,500',
  ])('leaves %s without a formula', (source) => {
    expect(protectMath(source).math).toEqual([])
  })

  it('finds the formula after a rejected closing dollar', () => {
    expect(protectMath('费用 $5，其中 $x$ 是单价').math).toEqual([{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }])
    expect(protectMath('从 $5 到 $10，公式 $x^2$，变量 $HOME 和 $PATH').math).toEqual([
      { type: 'inline', value: 'x^2', source: '$x^2$', raw: '$x^2$' },
    ])
  })

  it('holds parenthesized inline math without currency checks', () => {
    expect(protectMath('\\(2x\\)5').math).toEqual([{ type: 'inline', value: '2x', source: '\\(2x\\)', raw: '\\(2x\\)' }])
  })

  it('keeps table cell math next to currency amounts', () => {
    const source = ['| 公式 | 金额 |', '| --- | --- |', '| $\\approx$5 | $5 |'].join('\n')
    expect(protectMath(source).math).toEqual([{ type: 'inline', value: '\\approx', source: '$\\approx$', raw: '$\\approx$' }])
  })
})

describe('currency amounts followed by punctuation', () => {
  it.each([
    ['从 $5 到 $10，$x$ 表示数量', [{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }]],
    ['$5k 到 $10k，$x^2$', [{ type: 'inline', value: 'x^2', source: '$x^2$', raw: '$x^2$' }]],
    ['价格 $5, $6, $x$', [{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }]],
    ['$5 到 $1,000。$x$', [{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }]],
    [
      '$10$，$x$',
      [
        { type: 'inline', value: '10', source: '$10$', raw: '$10$' },
        { type: 'inline', value: 'x', source: '$x$', raw: '$x$' },
      ],
    ],
    ['$a，b$', [{ type: 'inline', value: 'a，b', source: '$a，b$', raw: '$a，b$' }]],
    ['$1,2$', [{ type: 'inline', value: '1,2', source: '$1,2$', raw: '$1,2$' }]],
    ['$5!$', [{ type: 'inline', value: '5!', source: '$5!$', raw: '$5!$' }]],
    ['$AB，$ 与', [{ type: 'inline', value: 'AB，', source: '$AB，$', raw: '$AB，$' }]],
  ])('recognizes only the formulas in %s', (source, expected) => {
    expect(protectMath(source).math).toEqual(expected)
  })

  it.each([
    [
      '取 $1,$ 则 $x$',
      [
        { type: 'inline', value: '1,', source: '$1,$', raw: '$1,$' },
        { type: 'inline', value: 'x', source: '$x$', raw: '$x$' },
      ],
    ],
    [
      '$0.95,$ and $x$',
      [
        { type: 'inline', value: '0.95,', source: '$0.95,$', raw: '$0.95,$' },
        { type: 'inline', value: 'x', source: '$x$', raw: '$x$' },
      ],
    ],
    [
      'for $1,$ $2,$ and $3$',
      [
        { type: 'inline', value: '1,', source: '$1,$', raw: '$1,$' },
        { type: 'inline', value: '2,', source: '$2,$', raw: '$2,$' },
        { type: 'inline', value: '3', source: '$3$', raw: '$3$' },
      ],
    ],
    [
      '比例 $3:$ $x$',
      [
        { type: 'inline', value: '3:', source: '$3:$', raw: '$3:$' },
        { type: 'inline', value: 'x', source: '$x$', raw: '$x$' },
      ],
    ],
    ['（$1,2,$）', [{ type: 'inline', value: '1,2,', source: '$1,2,$', raw: '$1,2,$' }]],
    [
      '取 $X_1,$ 则 $x$',
      [
        { type: 'inline', value: 'X_1,', source: '$X_1,$', raw: '$X_1,$' },
        { type: 'inline', value: 'x', source: '$x$', raw: '$x$' },
      ],
    ],
    [
      '取 $X_N,$ 则 $x$',
      [
        { type: 'inline', value: 'X_N,', source: '$X_N,$', raw: '$X_N,$' },
        { type: 'inline', value: 'x', source: '$x$', raw: '$x$' },
      ],
    ],
  ])('keeps punctuation inside the formula in %s', (source, expected) => {
    expect(protectMath(source).math).toEqual(expected)
  })

  it('keeps an absolute value after a price with punctuation', () => {
    expect(protectMath('从 $5 到 $10，$|x|$ 表示距离').math).toEqual([
      { type: 'inline', value: '|x|', source: '$|x|$', raw: '$|x|$' },
    ])
  })

  it.each([
    ['变量 $HOME 和 $PATH，$x$ 为数量'],
    ['成本 $5，变量 $HOME，$x$'],
    ['变量 $X_MAX 和 $Y_MAX，$x$ 为数量'],
    ['变量 $N_GPU 和 $X_MAX，$x$ 为数量'],
  ])('recognizes only the formula in %s', (source) => {
    expect(protectMath(source).math).toEqual([{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }])
  })

  it('reads an amount or variable with trailing punctuation as text before another dollar', () => {
    expect(readInlineFormula('10，', '$x$')).toBeNull()
    expect(readInlineFormula(' 5k, ')).toBeNull()
    expect(readInlineFormula('1,000。', '$x$')).toBeNull()
    expect(readInlineFormula('PATH，', '$x$')).toBeNull()
    expect(readInlineFormula('X_MAX，', '$x$')).toBeNull()
    expect(readInlineFormula('N_GPU，', '$x$')).toBeNull()
    expect(readInlineFormula('5!')).toBe('5!')
    expect(readInlineFormula('10，')).toBe('10，')
    expect(readInlineFormula('1,000。')).toBe('1,000。')
    expect(readInlineFormula('AB，', ' 与')).toBe('AB，')
    expect(readInlineFormula('X_1,', '$x$')).toBe('X_1,')
    expect(readInlineFormula('X_N,', '$x$')).toBe('X_N,')
  })
})

describe('multiline inline math', () => {
  it('recognizes an inline formula across a line break', () => {
    expect(protectMath('Let $a +\nb$ be small.').math).toEqual([
      { type: 'inline', value: 'a +\nb', source: '$a +\nb$', raw: '$a +\nb$' },
    ])
  })

  it('strips quote markers from continuation lines', () => {
    expect(protectMath('> $a +\n> b$').math).toEqual([{ type: 'inline', value: 'a +\nb', source: '$a +\n> b$', raw: '$a +\n> b$' }])
  })

  it.each([
    ['list items', '- 价格 $5\n- 单价 $x_1'],
    ['a blank line', '$a\n\nb$'],
    ['a heading', '$a\n# b$'],
    ['a blockquote continuation', '$a\n> b$'],
    ['currency amounts', '$5 起，\n到 $10'],
  ])('keeps text without a formula across %s', (_label, source) => {
    expect(protectMath(source).math).toEqual([])
  })

  it('finds the formula after an unmatched dollar on an earlier line', () => {
    expect(protectMath('第一行 $HOME\n第二行 $x$').math).toEqual([{ type: 'inline', value: 'x', source: '$x$', raw: '$x$' }])
  })
})

describe('readInlineFormula', () => {
  it('returns cleaned LaTeX for a formula', () => {
    expect(readInlineFormula('x^2')).toBe('x^2')
    expect(readInlineFormula(' x^2 ')).toBe('x^2')
    expect(readInlineFormula('x^2 % comment')).toBe('x^2')
  })

  it('returns null for prose between dollars', () => {
    expect(readInlineFormula('5 到 ')).toBeNull()
    expect(readInlineFormula('5 到')).toBeNull()
  })

  it('uses the following text to distinguish currency from formulas', () => {
    expect(readInlineFormula('p<', '0.05')).toBe('p<')
    expect(readInlineFormula('5', '10')).toBeNull()
    expect(readInlineFormula('5', ' 元')).toBe('5')
    expect(readInlineFormula('x ', '10')).toBe('x')
    expect(readInlineFormula('x ', ' 10')).toBe('x')
    expect(readInlineFormula('xy ', '10')).toBeNull()
    expect(readInlineFormula('HOME costs ', '5')).toBeNull()
  })

  it('reads content starting with Chinese punctuation as text', () => {
    expect(readInlineFormula('，x')).toBeNull()
  })
})

describe('readFormulaSource', () => {
  it('returns the formula only when the whole text is one formula', () => {
    expect(readFormulaSource('$x^2$')).toEqual({ type: 'inline', value: 'x^2', source: '$x^2$', raw: '$x^2$' })
    expect(readFormulaSource('$$y$$')).toEqual({ type: 'display', value: 'y', source: '$$y$$', raw: '$$y$$' })
    expect(readFormulaSource('\\(x+y\\)')).toEqual({ type: 'inline', value: 'x+y', source: '\\(x+y\\)', raw: '\\(x+y\\)' })
    expect(readFormulaSource('\\$$x$')).toBeNull()
    expect(readFormulaSource('a $x$')).toBeNull()
    expect(readFormulaSource('$x$ $y$')).toBeNull()
    expect(readFormulaSource('$5 and $10')).toBeNull()
    expect(readFormulaSource('x^2')).toBeNull()
  })
})
