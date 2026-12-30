import { describe, expect, it } from 'vitest'
import { buildPaperAnnotationsMarkdown } from './paperReaderAnnotationsExport'
import type { PaperReaderSelectionAnnotation } from './paperReaderLensWorkspace'

function annotation(
  id: string,
  overrides: Partial<PaperReaderSelectionAnnotation> = {},
): PaperReaderSelectionAnnotation {
  return {
    id,
    anchor: {
      start: { blockId: 'p1-b1', part: 'source', offset: 0, text: 'attention is all you nee' },
      end: { blockId: 'p1-b1', part: 'source', offset: 16, text: 'attention is all' },
    },
    blockIds: ['p1-b1'],
    selectedText: 'attention is all',
    selectedHtml: '<p>attention is all</p>',
    noteText: '',
    createdAt: 1,
    ...overrides,
  }
}

describe('buildPaperAnnotationsMarkdown', () => {
  it('writes one paper with page labels, highlight colors, quotes and notes', () => {
    const markdown = buildPaperAnnotationsMarkdown([
      {
        title: 'Attention Is All You Need',
        annotations: [
          annotation('b', { color: 'yellow', noteText: 'Key claim', createdAt: 2 }),
          annotation('a', { selectedText: 'first\nsecond', createdAt: 1, blockIds: ['p3-b2'] }),
        ],
        notes: { 'p1-b1': 'Defines the model', empty: '   ' },
        pageByBlockId: { 'p1-b1': 1, 'p3-b2': 3 },
      },
    ])

    expect(markdown).toBe(
      [
        '# Attention Is All You Need',
        '',
        '## Highlights and selection notes',
        '',
        '*p. 3*',
        '',
        '> first',
        '> second',
        '',
        '*p. 1 · yellow*',
        '',
        '> attention is all',
        '',
        'Key claim',
        '',
        '## Block notes',
        '',
        '- p. 1 · `p1-b1`: Defines the model',
        '',
      ].join('\n'),
    )
  })

  it('groups several papers under one heading and skips papers without annotations', () => {
    const markdown = buildPaperAnnotationsMarkdown([
      { title: 'Paper A', annotations: [annotation('a', { noteText: 'note A' })], notes: {} },
      { title: 'Empty', annotations: [], notes: { 'p1-b1': '  ' } },
      { title: 'Paper B', annotations: [], notes: { 'p2-b3': 'note B' } },
    ])

    expect(markdown.startsWith('# Paper annotations\n\n## Paper A\n\n### Highlights and selection notes')).toBe(true)
    expect(markdown).toContain('## Paper B\n\n### Block notes\n\n- `p2-b3`: note B')
    expect(markdown).not.toContain('Empty')
  })

  it('marks lost positions and leaves out their page', () => {
    const markdown = buildPaperAnnotationsMarkdown([
      {
        title: 'Reparsed paper',
        annotations: [
          annotation('null-anchor', { anchor: null, selectedText: 'first', color: 'yellow', createdAt: 1 }),
          annotation('changed-text', { selectedText: 'second', noteText: 'Still here', createdAt: 2 }),
          annotation('valid', { selectedText: 'third', createdAt: 3 }),
        ],
        notes: {},
        pageByBlockId: { 'p1-b1': 1 },
        lostAnnotationIds: new Set(['changed-text']),
      },
    ])

    expect(markdown).toBe(
      [
        '# Reparsed paper',
        '',
        '## Highlights and selection notes',
        '',
        '*position lost · yellow*',
        '',
        '> first',
        '',
        '*position lost*',
        '',
        '> second',
        '',
        'Still here',
        '',
        '*p. 1*',
        '',
        '> third',
        '',
      ].join('\n'),
    )
  })
})
