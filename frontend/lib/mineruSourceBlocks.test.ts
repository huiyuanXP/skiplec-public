import type { Element, ElementContent, Root, RootContent } from 'hast'
import rehypeRaw from 'rehype-raw'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'
import type { MineruLayoutBlock } from '../services/api/types'
import {
  prepareMineruSourceBlocks,
  rehypeMineruLiteralTags,
  rehypeMineruSourceBlocks,
  shiftMineruSourceLineRanges,
  type MineruSourceLineRange,
} from './mineruSourceBlocks'

const block = (
  id: string,
  pageIndex: number,
  text: string,
  extra: Partial<MineruLayoutBlock> = {},
): MineruLayoutBlock => ({
  id,
  pageIndex,
  type: 'text',
  bbox: [0, 0, 10, 10],
  text,
  ...extra,
})

function sourcePage(pageNumber: number, lines: string[]): string {
  return [`<!-- page ${pageNumber} -->`, '', ...lines.flatMap((line) => [line, ''])].join('\n')
}

function runPlugin(markdown: string, lineRanges: MineruSourceLineRange[]): Root {
  const processor = unified()
    .use(remarkParse)
    .use(remarkMath)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeMineruSourceBlocks, lineRanges)
  return processor.runSync(processor.parse(markdown)) as Root
}

function elements(nodes: Root['children']): Element[] {
  return nodes.filter((node): node is Element => node.type === 'element')
}

function blockId(element: Element): unknown {
  return element.properties?.dataMineruBlockId
}

function runId(element: Element): unknown {
  return element.properties?.dataMineruBlockRun
}

describe('prepareMineruSourceBlocks', () => {
  it('leaves lines before the first page marker without a block', () => {
    const blocks = [block('p0-b0', 0, 'First paragraph.')]
    const result = prepareMineruSourceBlocks(
      ['# Automatic Paper Title', '', sourcePage(1, ['First paragraph.'])].join('\n'),
      blocks,
    )

    expect(result.lineRanges).toEqual([{ blockId: 'p0-b0', startLine: 5, endLine: 5 }])
    const lines = result.markdown.split('\n')
    expect(lines[0]).toBe('# Automatic Paper Title')
    expect(lines[4]).toBe('First paragraph.')
  })

  it('aligns repeated texts in reading order', () => {
    const blocks = [block('p0-b0', 0, 'The same paragraph.'), block('p0-b1', 0, 'The same paragraph.')]
    const result = prepareMineruSourceBlocks(sourcePage(1, ['The same paragraph.', 'The same paragraph.']), blocks)

    expect(result.lineRanges.map(({ blockId }) => blockId)).toEqual(['p0-b0', 'p0-b1'])
    expect(result.lineRanges.map(({ startLine, endLine }) => startLine === endLine)).toEqual([true, true])
    expect(result.lineRanges[0].startLine).toBeLessThan(result.lineRanges[1].startLine)
  })

  it('gives lines that do not equal a block text no block id', () => {
    const blocks = [block('p0-b0', 0, 'First paragraph.')]
    const result = prepareMineruSourceBlocks(
      sourcePage(1, ['Unmatched sentence about other work.', 'First paragraph.']),
      blocks,
    )

    expect(result.lineRanges).toEqual([{ blockId: 'p0-b0', startLine: 5, endLine: 5 }])
    const lines = result.markdown.split('\n')
    expect(lines[2]).toBe('Unmatched sentence about other work.')
  })

  it('switches to the blocks of the page marker and keeps each page cursor separate', () => {
    const blocks = [block('p0-b0', 0, 'Repeated line.'), block('p1-b0', 1, 'Repeated line.')]
    const content = [sourcePage(1, ['Repeated line.']), sourcePage(2, ['Repeated line.'])].join('\n')
    const result = prepareMineruSourceBlocks(content, blocks)

    expect(result.lineRanges.map(({ blockId }) => blockId)).toEqual(['p0-b0', 'p1-b0'])
    expect(result.lineRanges[0].startLine).toBeLessThan(result.lineRanges[1].startLine)
  })

  it('gives every line no block id without a page marker', () => {
    const blocks = [block('p0-b0', 0, 'First paragraph.')]
    const result = prepareMineruSourceBlocks('First paragraph.', blocks)

    expect(result.lineRanges).toEqual([])
    expect(result.markdown).toContain('First paragraph.')
  })

  it('skips image and table blocks when aligning', () => {
    const blocks = [
      block('p0-img', 0, 'Figure 1: A cell', { type: 'image' }),
      block('p0-tbl', 0, 'Table 1: Yields', { type: 'table' }),
      block('p0-b0', 0, 'Figure 1: A cell'),
    ]
    const result = prepareMineruSourceBlocks(sourcePage(1, ['Figure 1: A cell', 'Table 1: Yields']), blocks)

    expect(result.lineRanges).toEqual([{ blockId: 'p0-b0', startLine: 3, endLine: 3 }])
  })

  it('keeps adjacent list blocks apart with an HTML comment and blank lines', () => {
    const blocks = [block('p0-b0', 0, '- First item'), block('p0-b1', 0, '- Second item')]
    const result = prepareMineruSourceBlocks(sourcePage(1, ['- First item', '- Second item']), blocks)
    const lines = result.markdown.split('\n')
    const separator = lines.indexOf('<!-- mineru-block-end -->')
    expect(separator).toBeGreaterThan(0)
    expect(lines[separator - 1]).toBe('')
    expect(lines[separator + 1]).toBe('')
    expect(result.lineRanges).toEqual([
      { blockId: 'p0-b0', startLine: 3, endLine: 3 },
      { blockId: 'p0-b1', startLine: 8, endLine: 8 },
    ])
  })
})

describe('prepareMineruSourceBlocks formulas', () => {
  it('preprocesses the same formula inline in one block and display in another', () => {
    const formula = 'x + y = 1'
    const first = 'We use the relation x + y = 1 here.'
    const second = 'We display the relation x + y = 1 below.'
    const blocks = [
      block('p0-b0', 0, first, { mathSpans: [{ type: 'inline_equation', text: formula }] }),
      block('p0-b1', 0, second, { mathSpans: [{ type: 'interline_equation', text: formula }] }),
    ]
    const result = prepareMineruSourceBlocks(
      sourcePage(1, ['We use the relation x + y = 1 here.', 'We display the relation x + y = 1 below.']),
      blocks,
    )
    const lines = result.markdown.split('\n')
    expect(lines.slice(result.lineRanges[0].startLine - 1, result.lineRanges[0].endLine)).toEqual([
      'We use the relation $x + y = 1$ here.',
    ])
    const secondLines = lines.slice(result.lineRanges[1].startLine - 1, result.lineRanges[1].endLine)
    expect(secondLines).toContain('$$')
    expect(secondLines.join('\n')).toContain('x + y = 1')
    expect(secondLines.join('\n')).not.toContain('$x + y = 1$')
  })

  it('handles an inline and a display formula inside the same block', () => {
    const inline = 'a + b = 1'
    const display = 'c + d = 2'
    const text = 'First a + b = 1 then c + d = 2.'
    const blocks = [
      block('p0-b0', 0, text, {
        mathSpans: [
          { type: 'inline_equation', text: inline },
          { type: 'interline_equation', text: display },
        ],
      }),
    ]
    const result = prepareMineruSourceBlocks(sourcePage(1, [text]), blocks)
    const lines = result.markdown.split('\n')
    const blockLines = lines.slice(result.lineRanges[0].startLine - 1, result.lineRanges[0].endLine)

    expect(blockLines[0].trim()).toBe('First $a + b = 1$ then')
    expect(blockLines).toContain('$$')
    expect(blockLines).toContain('c + d = 2')
  })

  it('leaves a single-letter math span as prose when the block has no markdown', () => {
    const text = 'The delay of a window of length w is given by D.'
    const blocks = [block('p0-b0', 0, text, { mathSpans: [{ type: 'inline_equation', text: 'w' }] })]
    const result = prepareMineruSourceBlocks(sourcePage(1, [text]), blocks)

    expect(result.markdown).toContain(text)
    expect(result.markdown).not.toContain('$w$')
  })

  it('keeps currency-like dollar values as text', () => {
    const text = 'The cost is $5 per sample.'
    const blocks = [block('p0-b0', 0, text)]
    const result = prepareMineruSourceBlocks(sourcePage(1, [text]), blocks)

    expect(result.markdown).toContain(text)
    expect(result.markdown).not.toContain('\\$5')
  })

  it('keeps escaped dollars from block markdown', () => {
    const text = 'The cost is $5 per sample.'
    const markdown = 'The cost is \\$5 per sample.'
    const blocks = [block('p0-b0', 0, text, { markdown })]
    const result = prepareMineruSourceBlocks(sourcePage(1, [text]), blocks)

    expect(result.markdown).toContain(markdown)
  })
})

describe('prepareMineruSourceBlocks boundaries', () => {
  function renderedBlockIds(tree: Root): string[] {
    const ids: string[] = []
    const visit = (node: RootContent | ElementContent): void => {
      if (node.type !== 'element') return
      const id = blockId(node) ?? runId(node)
      if (typeof id === 'string') ids.push(id)
      for (const child of node.children) visit(child)
    }
    tree.children.forEach(visit)
    return ids
  }

  it('returns empty output for empty content and leaves content without blocks unaligned', () => {
    expect(prepareMineruSourceBlocks('', [])).toEqual({ markdown: '', lineRanges: [] })
    const content = sourcePage(1, ['First paragraph.'])
    const result = prepareMineruSourceBlocks(content, [])
    expect(result.lineRanges).toEqual([])
    expect(result.markdown).toBe(content)
  })

  it('aligns CRLF content and writes LF output', () => {
    const blocks = [block('p0-b0', 0, 'First paragraph.'), block('p0-b1', 0, 'Second paragraph.')]
    const result = prepareMineruSourceBlocks(
      sourcePage(1, ['First paragraph.', 'Second paragraph.']).replace(/\n/g, '\r\n'),
      blocks,
    )

    expect(result.lineRanges.map(({ blockId }) => blockId)).toEqual(['p0-b0', 'p0-b1'])
    expect(result.markdown).not.toContain('\r')
  })

  const prefixes: Array<[string, boolean]> = [
    ['# Heading', true],
    ['> Quote', true],
    ['1. Numbered', true],
    ['- Bullet', true],
    ['```python', true],
    ['~~~python', true],
    ['    indented code', true],
    ['---', true],
    ['[1]: http://example.com', false],
    ['|a|b|', true],
    ['$$', true],
    ['<pre>', true],
  ]

  it.each(prefixes)('keeps the following block its own id after a block starting with %s', (prefix, rendersOwn) => {
    const blocks = [block('p0-b0', 0, prefix), block('p0-b1', 0, 'Following paragraph.')]
    const { markdown, lineRanges } = prepareMineruSourceBlocks(sourcePage(1, [prefix, 'Following paragraph.']), blocks)
    const tree = runPlugin(markdown, lineRanges)
    const ids = renderedBlockIds(tree)

    expect(lineRanges.map(({ blockId }) => blockId)).toEqual(['p0-b0', 'p0-b1'])
    expect(ids.filter((id) => id === 'p0-b1')).toHaveLength(1)
    if (rendersOwn) expect(ids).toEqual(['p0-b0', 'p0-b1'])
  })

  it.each([
    [
      'a dollar sign in a formula',
      block('p0-b0', 0, 'We use a $ b here.', {
        markdown: 'We use $a $ b$ here.',
        mathSpans: [{ type: 'inline_equation', text: 'a $ b' }],
      }),
    ],
    [
      'a blank line in a formula',
      block('p0-b0', 0, 'Before a = b c = d After', {
        markdown: 'Before\n\n$$\na = b\n\nc = d\n$$\n\nAfter',
        mathSpans: [{ type: 'interline_equation', text: 'a = b\n\nc = d' }],
      }),
    ],
    [
      'a line break in a formula',
      block('p0-b0', 0, 'Aligned a b end.', {
        markdown: 'Aligned $$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$$ end.',
        mathSpans: [{ type: 'interline_equation', text: '\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}' }],
      }),
    ],
  ])('keeps the next block its own id when a formula has %s', (_, first) => {
    const blocks = [first, block('p0-b1', 0, 'Following paragraph.')]
    const { markdown, lineRanges } = prepareMineruSourceBlocks(
      sourcePage(1, [first.text, 'Following paragraph.']),
      blocks,
    )
    const tree = runPlugin(markdown, lineRanges)

    expect(renderedBlockIds(tree)).toEqual(['p0-b0', 'p0-b1'])
  })
})

describe('rehypeMineruSourceBlocks', () => {
  it('sets block ids directly on simple paragraphs and headings', () => {
    const blocks = [block('p0-b0', 0, '## A heading.'), block('p0-b1', 0, 'A simple paragraph.')]
    const content = sourcePage(1, ['## A heading.', 'A simple paragraph.'])
    const { markdown, lineRanges } = prepareMineruSourceBlocks(content, blocks)
    const tree = runPlugin(markdown, lineRanges)
    const [heading, paragraph] = elements(tree.children)

    expect(heading.tagName).toBe('h2')
    expect(blockId(heading)).toBe('p0-b0')
    expect(paragraph.tagName).toBe('p')
    expect(blockId(paragraph)).toBe('p0-b1')
  })

  it('leaves the automatic title without a block id', () => {
    const blocks = [block('p0-b0', 0, 'A paragraph.')]
    const content = ['# Automatic Title', '', sourcePage(1, ['A paragraph.'])].join('\n')
    const { markdown, lineRanges } = prepareMineruSourceBlocks(content, blocks)
    const tree = runPlugin(markdown, lineRanges)
    const [title, paragraph] = elements(tree.children)

    expect(title.tagName).toBe('h1')
    expect(blockId(title)).toBeUndefined()
    expect(blockId(paragraph)).toBe('p0-b0')
  })

  it('wraps a block split by display formula in one block run', () => {
    const formula = 'x + y = 1'
    const text = `We take ${formula} and start.`
    const blocks = [block('p0-b0', 0, text, { mathSpans: [{ type: 'interline_equation', text: formula }] })]
    const { markdown, lineRanges } = prepareMineruSourceBlocks(sourcePage(1, [text]), blocks)
    const tree = runPlugin(markdown, lineRanges)
    const [wrapper] = elements(tree.children)

    expect(wrapper.tagName).toBe('div')
    expect(runId(wrapper)).toBe('p0-b0')
    expect(wrapper.children.filter((child) => child.type === 'element').map((child) => (child as Element).tagName)).toEqual([
      'p',
      'pre',
      'p',
    ])
  })

  it('wraps a block that contains raw HTML', () => {
    const text = 'Alex Morgan<sup>∗</sup> author@example.test'
    const blocks = [block('p0-b0', 0, text)]
    const { markdown, lineRanges } = prepareMineruSourceBlocks(sourcePage(1, [text]), blocks)
    const tree = runPlugin(markdown, lineRanges)
    const [wrapper] = elements(tree.children)

    expect(wrapper.tagName).toBe('div')
    expect(runId(wrapper)).toBe('p0-b0')
  })

  it('keeps adjacent list blocks as separate lists with their own block runs', () => {
    const blocks = [block('p0-b0', 0, '- First item'), block('p0-b1', 0, '- Second item')]
    const { markdown, lineRanges } = prepareMineruSourceBlocks(sourcePage(1, ['- First item', '- Second item']), blocks)
    const tree = runPlugin(markdown, lineRanges)
    const [first, second] = elements(tree.children)

    expect(first.tagName).toBe('div')
    expect(runId(first)).toBe('p0-b0')
    expect(elements(first.children).map((child) => child.tagName)).toEqual(['ul'])
    expect(second.tagName).toBe('div')
    expect(runId(second)).toBe('p0-b1')
    expect(elements(second.children).map((child) => child.tagName)).toEqual(['ul'])
  })
})

describe('rehypeMineruLiteralTags', () => {
  function renderPaper(markdown: string, lineRanges: MineruSourceLineRange[] = []): Root {
    const processor = unified()
      .use(remarkParse)
      .use(remarkMath)
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(rehypeMineruLiteralTags)
      .use(rehypeMineruSourceBlocks, lineRanges)
      .use(rehypeRaw)
    return processor.runSync(processor.parse(markdown)) as Root
  }

  it('shows non-typesetting tags as text and keeps typesetting tags as HTML', () => {
    const text = 'Use List<T> and Map<K, V> with x<sup>2</sup>'
    const plain = 'Use List<T> values'
    const blocks = [block('p0-b0', 0, text), block('p0-b1', 0, plain)]
    const { markdown, lineRanges } = prepareMineruSourceBlocks(sourcePage(1, [text, plain]), blocks)
    const tree = renderPaper(markdown, lineRanges)
    const [wrapper, directParagraph] = elements(tree.children)

    expect(wrapper.tagName).toBe('div')
    expect(runId(wrapper)).toBe('p0-b0')
    const paragraph = elements(wrapper.children).find((child) => child.tagName === 'p')!
    const supers = paragraph.children.filter(
      (child): child is Element => child.type === 'element' && child.tagName === 'sup',
    )
    expect(supers).toHaveLength(1)
    expect(supers[0].children.map((child) => (child.type === 'text' ? child.value : '')).join('')).toBe('2')
    const textContent = paragraph.children
      .map((child) => {
        if (child.type === 'text') return child.value
        if (child.type !== 'element') return ''
        return child.children.map((grandchild) => (grandchild.type === 'text' ? grandchild.value : '')).join('')
      })
      .join('')
    expect(textContent).toBe('Use List<T> and Map<K, V> with x2')
    expect(directParagraph.tagName).toBe('p')
    expect(blockId(directParagraph)).toBe('p0-b1')
    expect(directParagraph.children.map((child) => (child.type === 'text' ? child.value : '')).join('')).toBe(
      'Use List<T> values',
    )
  })

  it('keeps table HTML and splits a mixed block raw node into text and typesetting tags', () => {
    const tree = renderPaper('<table><tr><td>98</td></tr></table>\n\n<div>Use <T> and <b>bold</b></div>')
    const [table, paragraph] = elements(tree.children)

    expect(table.tagName).toBe('table')
    expect(paragraph.tagName).toBe('p')
    const bold = paragraph.children.find(
      (child): child is Element => child.type === 'element' && child.tagName === 'b',
    )
    expect(bold?.children.map((child) => (child.type === 'text' ? child.value : '')).join('')).toBe('bold')
    const paragraphText = paragraph.children
      .map((child) => {
        if (child.type === 'text') return child.value
        if (child.type !== 'element') return ''
        return child.children.map((grandchild) => (grandchild.type === 'text' ? grandchild.value : '')).join('')
      })
      .join('')
    expect(paragraphText).toBe('<div>Use <T> and bold</div>')
  })
})

describe('shiftMineruSourceLineRanges', () => {
  it('moves ranges past inserted artifact lines', () => {
    const lineSources = [0, 0, 1, 2, 3, 0, 0, 0, 4, 5]
    const ranges = [
      { blockId: 'p0-b0', startLine: 1, endLine: 2 },
      { blockId: 'p0-b1', startLine: 4, endLine: 5 },
    ]

    expect(shiftMineruSourceLineRanges(ranges, lineSources)).toEqual([
      { blockId: 'p0-b0', startLine: 3, endLine: 4 },
      { blockId: 'p0-b1', startLine: 9, endLine: 10 },
    ])
  })
})
