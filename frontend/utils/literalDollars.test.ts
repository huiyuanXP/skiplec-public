import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { LITERAL_DOLLAR, writeLiteralDollars } from './literalDollars'

const L = LITERAL_DOLLAR
const markdownProcessor = unified().use(remarkParse).use(remarkGfm).use(remarkMath)

interface MarkdownNode {
  type?: string
  children?: MarkdownNode[]
}

function hasMath(markdown: string): boolean {
  const stack: MarkdownNode[] = [markdownProcessor.parse(markdown) as unknown as MarkdownNode]
  while (stack.length > 0) {
    const node = stack.pop()
    if (!node) continue
    if (node.type === 'inlineMath' || node.type === 'math') return true
    if (node.children) stack.push(...node.children)
  }
  return false
}

const cases: { name: string; input: string; output: string }[] = [
  {
    name: 'keeps a lone currency amount bare',
    input: `奖金 ${L}20,000 的竞赛`,
    output: '奖金 $20,000 的竞赛',
  },
  { name: 'escapes two amounts that delimit math in one line', input: `${L}5 到 ${L}10`, output: '\\$5 到 \\$10' },
  { name: 'escapes an amount paired with an escaped dollar', input: `${L}5 or \\$10`, output: '\\$5 or \\$10' },
  { name: 'escapes two currency-like words in one line', input: `${L}HOME 和 ${L}PATH`, output: '\\$HOME 和 \\$PATH' },
  {
    name: 'escapes an amount before an inline formula',
    input: `费用 ${L}5，其中 $x$ 是单价`,
    output: '费用 \\$5，其中 $x$ 是单价',
  },
  {
    name: 'keeps an amount after a closed inline formula bare',
    input: `$x$ 的价格是 ${L}5`,
    output: '$x$ 的价格是 $5',
  },
  {
    name: 'escapes two amounts in a numbered list',
    input: `${L}200，第 1 名 ${L}8,000`,
    output: '\\$200，第 1 名 \\$8,000',
  },
  {
    name: 'keeps a formula before an amount and leaves the amount bare',
    input: `延迟 $\\sim$10 与 ${L}5`,
    output: '延迟 $\\sim$10 与 $5',
  },
  { name: 'escapes adjacent literal dollars', input: `${L}${L}`, output: '\\$\\$' },
  { name: 'escapes a literal dollar before an opening delimiter', input: `${L}$x$`, output: '\\$$x$' },
  { name: 'escapes a literal dollar after a closing delimiter', input: `$x$${L}5`, output: '$x$\\$5' },
  { name: 'keeps one amount per paragraph bare', input: `a ${L}1\n\nb ${L}2`, output: 'a $1\n\nb $2' },
  { name: 'escapes two amounts spanning lines in one paragraph', input: `a ${L}1\nb ${L}2`, output: 'a \\$1\nb \\$2' },
  {
    name: 'keeps a currency amount in each table cell bare',
    input: `| a | b |\n| --- | --- |\n| ${L}5 | ${L}10 |`,
    output: '| a | b |\n| --- | --- |\n| $5 | $10 |',
  },
  {
    name: 'escapes cell amounts that the editor spans across a table row',
    input: `| a | b |\n| --- | --- |\n| ${L}a_1 | ${L}b_2 |`,
    output: '| a | b |\n| --- | --- |\n| \\$a_1 | \\$b_2 |',
  },
  {
    name: 'does not pair an inline code dollar with a literal dollar',
    input: `${L}5 与 \`echo $HOME\``,
    output: '\\$5 与 `echo $HOME`',
  },
  {
    name: 'does not pair a fenced code dollar with a later literal dollar',
    input: `\`\`\`\necho $HOME\n\`\`\`\n\n${L}5`,
    output: '```\necho $HOME\n```\n\n$5',
  },
  {
    name: 'keeps a literal dollar after a link destination bare',
    input: `[docs](https://a.org/$x) 收费 ${L}5`,
    output: '[docs](https://a.org/$x) 收费 $5',
  },
  {
    name: 'escapes a literal dollar before a URL dollar and keeps the URL intact',
    input: `${L}5 见 https://a.org/$x`,
    output: '\\$5 见 https://a.org/$x',
  },
  { name: 'treats a literal dollar after an odd backslash as already escaped', input: `\\${L}`, output: '\\$' },
]

function reliteralize(input: string, output: string): string {
  let result = ''
  let outputIndex = 0
  for (let inputIndex = 0; inputIndex < input.length; inputIndex += 1) {
    const char = input[inputIndex]
    if (char !== L) {
      expect(output[outputIndex]).toBe(char)
      result += char
      outputIndex += 1
      continue
    }
    if (output[outputIndex] === '\\') {
      expect(output[outputIndex + 1]).toBe('$')
      result += '\\$'
      outputIndex += 2
    } else {
      expect(output[outputIndex]).toBe('$')
      result += L
      outputIndex += 1
    }
  }
  expect(outputIndex).toBe(output.length)
  return result
}

describe('writeLiteralDollars', () => {
  it.each(cases)('$name', ({ input, output }) => {
    expect(writeLiteralDollars(input)).toBe(output)
  })

  it('returns markdown without placeholders untouched', () => {
    const markdown = '$x$ 与 \\$5 and `echo $HOME`'
    expect(writeLiteralDollars(markdown)).toBe(markdown)
  })

  it.each(cases)('is stable when bare literals in output are marked again: $name', ({ input, output }) => {
    expect(writeLiteralDollars(reliteralize(input, output))).toBe(output)
  })

  it.each([`${L}5 与 \`echo $HOME\``, `[docs](https://a.org/$x) 收费 ${L}5`, `${L}5 见 https://a.org/$x`])(
    'leaves no formula after writing %s',
    (input) => {
      expect(hasMath(writeLiteralDollars(input))).toBe(false)
    },
  )
})
