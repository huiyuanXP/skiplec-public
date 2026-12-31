import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import JSZip from 'jszip'
import katex from 'katex'
import { marked } from 'marked'
import { describe, expect, it, vi } from 'vitest'
import type { MineruLayoutBlock } from '../services/api/types'
import {
  buildPaperReaderExportHtml,
  buildPaperReaderExportMarkdown,
  createPaperReaderExportArchive,
  createPaperReaderExportFiles,
} from './paperReaderExport'
import { extractPaperReaderTableCellTranslationBlocks } from './paperReaderTableTranslations'

// Vitest reads stylesheets as empty strings; the export inlines both stylesheets.
vi.mock('../styles/fontStacks.css?raw', async () => {
  const { readFileSync } = await import('node:fs')
  return { default: readFileSync('frontend/styles/fontStacks.css', 'utf8') }
})

vi.mock('katex/dist/katex.min.css?raw', async () => {
  const { readFileSync } = await import('node:fs')
  return { default: readFileSync('node_modules/katex/dist/katex.min.css', 'utf8') }
})

const blocks: MineruLayoutBlock[] = [
  {
    id: 'p1-b1',
    pageIndex: 0,
    type: 'text',
    bbox: [0, 0, 10, 10],
    text: 'Original paragraph.',
  },
  {
    id: 'p1-b2',
    pageIndex: 0,
    type: 'table',
    bbox: [0, 10, 10, 20],
    text: '',
    html: '<table><tr><th>Metric</th><th>Score</th></tr><tr><td>Accuracy</td><td>95</td></tr></table>',
  },
  {
    id: 'p1-b3',
    pageIndex: 0,
    type: 'image',
    bbox: [0, 20, 100, 100],
    text: 'Figure 1',
    imagePath: 'images/figure.png',
  },
]

const translations = {
  'p1-b1': '译文段落。',
  'p1-b2:cell:0:0': '指标',
  'p1-b2:cell:0:1': '分数',
  'p1-b2:cell:1:0': '准确率',
}

function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(blob)
  })
}

function parseMarkdownTable(markdown: string): string[][] {
  return markdown
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim().replace(/\\\|/g, '|')),
    )
    .filter((row) => !row.every((cell) => /^:?-+:?$/.test(cell)))
}

const mergedTableHtml = `
  <table>
    <tr><th>Group</th><th>Model</th><th>Time</th></tr>
    <tr><td rowspan="2">X</td><td>small</td><td>9</td></tr>
    <tr><td>large</td><td>21</td></tr>
  </table>
`

const figureTypes = ['image', 'chart', 'figure', 'fig'] as const

function figureBlocksWithCaptions(): MineruLayoutBlock[] {
  return figureTypes.map((type, index) => ({
    id: `fig-${type}`,
    pageIndex: index,
    type,
    bbox: [0, 0, 10, 10] as [number, number, number, number],
    text: `Caption ${type}`,
    markdown: type === 'image' ? 'Caption image with $x_i$' : `Caption ${type}`,
    imagePath: `figures/${type}.png`,
  }))
}

describe('paperReaderExport', () => {
  it('keeps source and translation adjacent in Markdown exports', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Paper Title',
      blocks,
      figures: [
        {
          blockId: 'p1-b3',
          path: 'images/figure-1.png',
          content: new Blob(['figure'], { type: 'image/png' }),
        },
      ],
      translations,
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    expect(markdown).toContain('# Paper Title')
    expect(markdown).toContain('Original paragraph.\n\n> 译文段落。')
    expect(markdown).toContain('![Figure 1](images/figure-1.png)\n\nFigure 1')
    expect(markdown).not.toContain('/api/')
    expect(markdown).toContain('指标')
    expect(markdown).toContain('准确率')
  })

  it('links the server image when the caller ships no figure files', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Paper Title',
      blocks: [
        {
          id: 'p1-b3',
          pageIndex: 0,
          type: 'image',
          bbox: [0, 0, 10, 10],
          text: 'Figure 1',
          imagePath: 'images/fig.png',
        },
      ],
      translations: {},
      baseImagePath: 'https://skiplec.test/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    expect(markdown).toContain(
      '![Figure 1](https://skiplec.test/api/paper_reader/task/task-paper/file/images/fig.png)\n\nFigure 1',
    )
  })

  it('expands rowspan cells in Markdown tables so values keep their columns', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Merged',
      blocks: [{ id: 'tbl', pageIndex: 0, type: 'table', bbox: [0, 0, 10, 10], text: '', html: mergedTableHtml }],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })

    const table = parseMarkdownTable(markdown)
    expect(table).toEqual([
      ['Group', 'Model', 'Time'],
      ['X', 'small', '9'],
      ['', 'large', '21'],
    ])
    expect(table[2][2]).toBe('21')
  })

  it('expands colspan cells in Markdown tables so values keep their columns', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Merged',
      blocks: [
        {
          id: 'tbl',
          pageIndex: 0,
          type: 'table',
          bbox: [0, 0, 10, 10],
          text: '',
          html: '<table><tr><td colspan="2">Overall</td><td>21</td></tr></table>',
        },
      ],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })

    expect(parseMarkdownTable(markdown)).toEqual([['Overall', '', '21']])
  })

  it('places merged-table translations with the original cell indices in both modes', () => {
    const block: MineruLayoutBlock = {
      id: 'tbl',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 10, 10],
      text: '',
      html: mergedTableHtml,
    }
    const cellBlocks = extractPaperReaderTableCellTranslationBlocks(block, undefined, {
      translateTables: true,
      tableSkipWordThreshold: 0,
      forceTranslateTableHeaderEdges: true,
    })
    const tableTranslations = Object.fromEntries(cellBlocks.map((cell) => [cell.id, `译${cell.text}`]))
    const build = (languageMode: 'both' | 'translation') =>
      buildPaperReaderExportMarkdown({
        title: 'Merged',
        blocks: [block],
        translations: tableTranslations,
        baseImagePath: '/files/',
        languageMode,
      })

    expect(parseMarkdownTable(build('both'))).toEqual([
      ['Group<br>译Group', 'Model<br>译Model', 'Time<br>译Time'],
      ['X<br>译X', 'small<br>译small', '9<br>译9'],
      ['', 'large<br>译large', '21<br>译21'],
    ])
    expect(parseMarkdownTable(build('translation'))).toEqual([
      ['译Group', '译Model', '译Time'],
      ['译X', '译small', '译9'],
      ['', '译large', '译21'],
    ])
  })

  it('writes table cell equations as dollar-delimited Markdown', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Formula Table',
      blocks: [
        {
          id: 'tbl',
          pageIndex: 0,
          type: 'table',
          bbox: [0, 0, 10, 10],
          text: '',
          html: '<table><tr><th>Expression</th></tr><tr><td><eq>x^2</eq></td></tr></table>',
        },
      ],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })

    expect(parseMarkdownTable(markdown)).toEqual([['Expression'], ['$x^2$']])
    expect(markdown).not.toContain('<eq>')
  })

  it('writes a table caption before the table once in Markdown and HTML', () => {
    const block: MineruLayoutBlock = {
      id: 'tbl-caption',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 10, 10],
      text: 'Table 1. Accuracy by model.',
      html: '<table><tr><th>Metric</th><th>Score</th></tr><tr><td>Accuracy</td><td>95</td></tr></table>',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Captions',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const captionIndex = markdown.indexOf('Table 1. Accuracy by model.')
    const tableIndex = markdown.indexOf('| Metric | Score |')
    expect(captionIndex).toBeGreaterThan(-1)
    expect(captionIndex).toBeLessThan(tableIndex)
    expect(markdown.match(/Table 1\. Accuracy by model\./g)).toHaveLength(1)

    const html = buildPaperReaderExportHtml({
      title: 'Captions',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(html.match(/Table 1\. Accuracy by model\./g)).toHaveLength(1)
    expect(html.indexOf('Table 1. Accuracy by model.')).toBeLessThan(html.indexOf('<table'))
    expect(document.querySelectorAll('table')).toHaveLength(1)
  })

  it('renders formulas in a table caption for Markdown and HTML', () => {
    const block: MineruLayoutBlock = {
      id: 'tbl-math-caption',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 10, 10],
      text: 'Table 1. Values of x^2',
      markdown: 'Table 1. Values of $x^2$',
      mathSpans: [{ type: 'inline_equation', text: 'x^2' }],
      html: '<table><tr><td>Value</td></tr></table>',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Caption Math',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    expect(markdown).toContain('Table 1. Values of $x^2$')
    expect(markdown.indexOf('$x^2$')).toBeLessThan(markdown.indexOf('| Value |'))

    const html = buildPaperReaderExportHtml({
      title: 'Caption Math',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    const captionBlock = document.querySelector('.export-block')
    expect(captionBlock?.textContent).toContain('Values of')
    expect(captionBlock?.querySelector('.katex annotation')?.textContent).toBe('x^2')
    expect(document.querySelectorAll('.katex')).toHaveLength(1)
  })

  it('escapes < and & in a table caption for HTML exports', () => {
    const html = buildPaperReaderExportHtml({
      title: 'Escaping',
      blocks: [
        {
          id: 'tbl-escape',
          pageIndex: 0,
          type: 'table',
          bbox: [0, 0, 10, 10],
          text: 'Table 1. Check A < B & C.',
          html: '<table><tr><td>Value</td></tr></table>',
        },
      ],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })

    expect(html).toContain('Check A &lt; B &amp; C.')
    expect(html).not.toContain('Check A < B & C.')
  })

  it('keeps an identical table caption from the table HTML only once', () => {
    const block: MineruLayoutBlock = {
      id: 'tbl-existing-caption',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 10, 10],
      text: 'Table 1. Results',
      html: '<table><caption>Table 1.\n    Results</caption><tr><td>Value</td></tr></table>',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Existing Caption',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    expect(markdown.match(/Table 1\. Results/g)).toHaveLength(1)

    const html = buildPaperReaderExportHtml({
      title: 'Existing Caption',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(document.querySelectorAll('caption')).toHaveLength(1)
    expect(document.body.textContent?.replace(/\s+/g, ' ').match(/Table 1\. Results/g)).toHaveLength(1)
  })

  it('renders table captions in every language mode and tags their languages', () => {
    const block: MineruLayoutBlock = {
      id: 'tbl-language',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 10, 10],
      text: 'Table 1. Results',
      html: '<table><tr><td>Value</td></tr></table>',
    }
    const captionTranslations = { 'tbl-language': '表 1. 结果' }
    const base = { title: 'Caption Languages', blocks: [block], baseImagePath: '/files/' }
    const buildMarkdown = (languageMode: 'source' | 'translation' | 'both') =>
      buildPaperReaderExportMarkdown({ ...base, translations: captionTranslations, languageMode })
    const buildHtml = (languageMode: 'source' | 'translation' | 'both') =>
      buildPaperReaderExportHtml({ ...base, translations: captionTranslations, languageMode })

    const sourceMarkdown = buildMarkdown('source')
    expect(sourceMarkdown).toContain('Table 1. Results')
    expect(sourceMarkdown).not.toContain('表 1. 结果')
    const translationMarkdown = buildMarkdown('translation')
    expect(translationMarkdown).toContain('表 1. 结果')
    expect(translationMarkdown).not.toContain('Table 1. Results')
    const bothMarkdown = buildMarkdown('both')
    expect(bothMarkdown).toContain('Table 1. Results\n\n> 表 1. 结果')

    const sourceDocument = new DOMParser().parseFromString(buildHtml('source'), 'text/html')
    const sourceCaption = sourceDocument.querySelector('.export-block.source')
    expect(sourceCaption?.textContent?.trim()).toBe('Table 1. Results')
    expect(sourceCaption?.getAttribute('lang')).toBe('en')
    expect(sourceDocument.body.textContent).not.toContain('表 1. 结果')

    const translationDocument = new DOMParser().parseFromString(buildHtml('translation'), 'text/html')
    const translationCaption = translationDocument.querySelector('.export-block.translation')
    expect(translationCaption?.textContent?.trim()).toBe('表 1. 结果')
    expect(translationCaption?.getAttribute('lang')).toBe('zh-CN')
    expect(translationDocument.body.textContent).not.toContain('Table 1. Results')

    const bothDocument = new DOMParser().parseFromString(buildHtml('both'), 'text/html')
    expect(bothDocument.querySelector('.export-block > .source')?.textContent?.trim()).toBe('Table 1. Results')
    expect(bothDocument.querySelector('.export-block > .translation')?.textContent?.trim()).toBe('表 1. 结果')
  })

  it('falls back to the source table caption in translation-only exports', () => {
    const block: MineruLayoutBlock = {
      id: 'tbl-untranslated-caption',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 10, 10],
      text: 'Table 1. Results',
      html: '<table><tr><td>Value</td></tr></table>',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Fallback Caption',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'translation',
    })
    expect(markdown.indexOf('Table 1. Results')).toBeGreaterThan(-1)
    expect(markdown.indexOf('Table 1. Results')).toBeLessThan(markdown.indexOf('| Value |'))

    const html = buildPaperReaderExportHtml({
      title: 'Fallback Caption',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'translation',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    const caption = document.querySelector('.export-block.source')
    expect(caption?.textContent?.trim()).toBe('Table 1. Results')
    expect(caption?.getAttribute('lang')).toBe('en')
  })

  it('leaves a table without caption text unchanged', () => {
    const block: MineruLayoutBlock = {
      id: 'tbl-empty-caption',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 10, 10],
      text: '',
      html: '<table><tr><th>Metric</th></tr><tr><td>Accuracy</td></tr></table>',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Empty Caption',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    expect(markdown).toBe('# Empty Caption\n\n| Metric |\n| --- |\n| Accuracy |\n')

    const html = buildPaperReaderExportHtml({
      title: 'Empty Caption',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(document.querySelectorAll('.export-block')).toHaveLength(1)
    expect(document.querySelector('.export-block')?.classList.contains('table-block')).toBe(true)
  })

  it('places the caption of the fixture table block before its table', () => {
    const cases = JSON.parse(
      readFileSync(resolve(process.cwd(), 'backend/tests/paper_reader/fixtures/mineru_paper_source.json'), 'utf8'),
    ) as Array<{ name: string; layout: { pages: Array<{ blocks: MineruLayoutBlock[] }> } }>
    const tableCase = cases.find((item) => item.name === 'review4-real')
    const block = tableCase?.layout.pages[0].blocks.find((item) => item.type === 'table')
    if (!block) throw new Error('review4-real table block is missing from the fixture')
    expect(block.text).toBe('We find x y 1 in data.')

    const markdown = buildPaperReaderExportMarkdown({
      title: 'Fixture Table',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    expect(markdown).toContain('We find x y 1 in data.\n\n| k | review4-real-0-2 |')

    const html = buildPaperReaderExportHtml({
      title: 'Fixture Table',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    expect(html.indexOf('We find x y 1 in data.')).toBeGreaterThan(-1)
    expect(html.indexOf('We find x y 1 in data.')).toBeLessThan(html.indexOf('<table'))
  })

  it('embeds relative figure paths with captions for every figure type in every language mode', () => {
    const figureBlocks = figureBlocksWithCaptions()
    const figures = figureBlocks.map((block, index) => ({
      blockId: block.id,
      path: `images/figure-${index + 1}.png`,
      content: new Blob([`figure-${index + 1}`], { type: 'image/png' }),
    }))
    for (const languageMode of ['source', 'translation', 'both'] as const) {
      const markdown = buildPaperReaderExportMarkdown({
        title: 'Figures',
        blocks: figureBlocks,
        figures,
        translations: {},
        baseImagePath: '/api/paper_reader/task/task-paper/file/',
        languageMode,
      })

      expect(markdown).not.toContain('/api/')
      expect(markdown).not.toContain('blob:')
      expect(markdown).toContain('![Caption image](images/figure-1.png)\n\nCaption image with $x_i$')
      for (const [index, block] of figureBlocks.slice(1).entries()) {
        expect(markdown).toContain(`![${block.text}](images/figure-${index + 2}.png)\n\n${block.text}`)
      }
    }
  })

  it('escapes Markdown special characters in figure alt text', () => {
    const captions = ['Figure 1. Results from [12].', 'Figure 1. x in [0,1].', 'Figure 1. path C:\\data']
    for (const caption of captions) {
      const markdown = buildPaperReaderExportMarkdown({
        title: 'Figures',
        blocks: [
          {
            id: 'fig-brackets',
            pageIndex: 0,
            type: 'image',
            bbox: [0, 0, 10, 10],
            text: caption,
          },
        ],
        figures: [
          {
            blockId: 'fig-brackets',
            path: 'images/figure-1.jpg',
            content: new Blob(['figure'], { type: 'image/jpeg' }),
          },
        ],
        translations: {},
        baseImagePath: '/api/paper_reader/task/task-paper/file/',
        languageMode: 'source',
      })

      const html = marked.parse(markdown, { async: false }) as string
      const document = new DOMParser().parseFromString(html, 'text/html')
      const images = document.querySelectorAll('img')
      expect(images).toHaveLength(1)
      expect(images[0].getAttribute('src')).toBe('images/figure-1.jpg')
      expect(images[0].getAttribute('alt')).toBe(caption)
    }
  })

  it('uses a page-based alt and omits the caption paragraph for a figure without caption', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Figures',
      blocks: [
        {
          id: 'fig-blank',
          pageIndex: 2,
          type: 'image',
          bbox: [0, 0, 10, 10],
          text: '',
          imagePath: 'figures/blank.png',
        },
      ],
      figures: [
        {
          blockId: 'fig-blank',
          path: 'images/figure-1.jpg',
          content: new Blob(['figure'], { type: 'image/jpeg' }),
        },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    expect(markdown).toContain('![Figure from page 3](images/figure-1.jpg)')
    expect(markdown.trimEnd().endsWith('![Figure from page 3](images/figure-1.jpg)')).toBe(true)
  })

  it('marks every figure type without bytes and keeps its caption', () => {
    for (const type of figureTypes) {
      const block: MineruLayoutBlock = {
        id: `fig-${type}`,
        pageIndex: 1,
        type,
        bbox: [0, 0, 10, 10],
        text: `Missing ${type}`,
        imagePath: `blob:figure-${type}`,
      }
      const markdown = buildPaperReaderExportMarkdown({
        title: 'Figures',
        blocks: [block],
        figures: [{ blockId: block.id, path: null, content: null }],
        translations: {},
        baseImagePath: '/api/paper_reader/task/task-paper/file/',
        languageMode: 'source',
      })

      expect(markdown).toContain('*Figure on page 2 could not be included.*\n\nMissing ' + type)
      expect(markdown).not.toContain('/api/')
      expect(markdown).not.toContain('blob:')
    }
  })

  it('keeps the caption of a figure without a server image when the caller ships no figure files', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Figures',
      blocks: figureBlocksWithCaptions().map((block) => ({ ...block, imagePath: undefined })),
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    for (const type of figureTypes) expect(markdown).toContain(`Caption ${type}`)
    expect(markdown).not.toContain('![')
    expect(markdown).not.toContain('could not be included')
  })

  it('adds figure images to the export files and archive with matching bytes', async () => {
    const figureOne = new Blob(['png-bytes'], { type: 'image/png' })
    const figureTwo = new Blob(['jpeg-bytes'], { type: 'image/jpeg' })
    const files = await createPaperReaderExportFiles({
      title: 'Paper Title',
      taskId: 'task-paper',
      blocks: [
        { id: 't1', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Body.' },
        { id: 'f1', pageIndex: 0, type: 'image', bbox: [0, 0, 10, 10], text: 'First', imagePath: 'a.png' },
        { id: 'f2', pageIndex: 0, type: 'chart', bbox: [0, 0, 10, 10], text: 'Second', imagePath: 'b.jpg' },
        { id: 'f3', pageIndex: 0, type: 'figure', bbox: [0, 0, 10, 10], text: 'Broken', imagePath: 'c.png' },
      ],
      figures: [
        { blockId: 'f1', path: 'images/figure-1.png', content: figureOne },
        { blockId: 'f2', path: 'images/figure-2.jpg', content: figureTwo },
        { blockId: 'f3', path: null, content: null },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
      formats: ['markdown'],
    })

    expect(files.map((file) => file.fileName)).toEqual([
      'Paper Title.md',
      'images/figure-1.png',
      'images/figure-2.jpg',
    ])
    expect(files[1].mimeType).toBe('image/png')
    expect(files[2].mimeType).toBe('image/jpeg')
    const markdown = await readBlobText(files[0].content)
    const referenced = Array.from(markdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g), (match) => match[1])
    expect(referenced).toEqual(['images/figure-1.png', 'images/figure-2.jpg'])

    const archive = await createPaperReaderExportArchive(files, 'Paper Title')
    const zip = await JSZip.loadAsync(await readBlobBytes(archive.content))
    for (const path of referenced) {
      const entry = zip.file(path)
      if (!entry) throw new Error(`Missing archive entry ${path}`)
      const archivedBytes = await entry.async('uint8array')
      const original = files.find((file) => file.fileName === path)
      if (!original) throw new Error(`Missing export file ${path}`)
      expect(archivedBytes).toEqual(await readBlobBytes(original.content))
    }
  })

  it('returns only the Markdown file when there are no figures', async () => {
    const files = await createPaperReaderExportFiles({
      title: 'Plain Paper',
      taskId: 'task-paper',
      blocks: [{ id: 't1', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Body.' }],
      figures: [],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
      formats: ['markdown'],
    })

    expect(files).toHaveLength(1)
    expect(files[0].fileName).toBe('Plain Paper.md')
  })

  const exportedFileNames = async (title: string): Promise<string[]> => {
    const files = await createPaperReaderExportFiles({
      title,
      taskId: 'task-paper',
      blocks: [{ id: 't1', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Body.' }],
      figures: [],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
      formats: ['markdown'],
    })
    return files.map((file) => file.fileName)
  }

  it.each([
    ['量子/"注意力" 🚀', '量子__注意力_ 🚀.md'],
    ['Plain Paper', 'Plain Paper.md'],
    ['A\nB\tC', 'A_B_C.md'],
    ['  ..Title: with? *stars*..  ', 'Title_ with_ _stars_.md'],
    ['<>:"/\\|?*', 'paper-reader-export.md'],
    ['...', 'paper-reader-export.md'],
    [' . _ . ', 'paper-reader-export.md'],
    ['', 'paper-reader-export.md'],
  ])('sanitizes the export file name for %j', async (title, expected) => {
    expect(await exportedFileNames(title)).toEqual([expected])
  })

  it('truncates a long title to 235 UTF-8 bytes at a character boundary', async () => {
    const title = '中'.repeat(100)
    const [name] = await exportedFileNames(title)
    expect(name).toBe(`${'中'.repeat(78)}.md`)
    expect(new TextEncoder().encode(name.slice(0, -'.md'.length)).length).toBe(234)
  })

  it('keeps an emoji that fits and drops the whole family emoji at the byte boundary', async () => {
    const family = '👨‍👩‍👧'
    const familyBytes = new TextEncoder().encode(family).length
    expect(familyBytes).toBe(18)
    const fitsTitle = `${'a'.repeat(235 - familyBytes)}${family}`
    expect(await exportedFileNames(fitsTitle)).toEqual([`${fitsTitle}.md`])
    const splitsTitle = `${'a'.repeat(220)}${family}`
    expect(await exportedFileNames(splitsTitle)).toEqual([`${'a'.repeat(220)}.md`])
  })

  it('trims trailing spaces and dots left by truncation', async () => {
    expect(await exportedFileNames(`${'a'.repeat(234)} tail`)).toEqual([`${'a'.repeat(234)}.md`])
    expect(await exportedFileNames(`${'a'.repeat(234)}.txt`)).toEqual([`${'a'.repeat(234)}.md`])
  })

  it('uses the sanitized title stem for Markdown, HTML, PDF and archive files', async () => {
    const renderPdf = vi.fn().mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }))
    const files = await createPaperReaderExportFiles({
      title: '量子/"注意力" 🚀',
      taskId: 'task-paper',
      blocks: [{ id: 't1', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Body.' }],
      figures: [],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
      formats: ['markdown', 'html', 'pdf'],
      renderPdf,
    })

    expect(files.map((file) => file.fileName)).toEqual([
      '量子__注意力_ 🚀.md',
      '量子__注意力_ 🚀.html',
      '量子__注意力_ 🚀.pdf',
    ])
    const archive = await createPaperReaderExportArchive(files, '量子/"注意力" 🚀')
    expect(archive.fileName).toBe('量子__注意力_ 🚀.zip')
  })

  it('exports only the selected language for text blocks', () => {
    const source = buildPaperReaderExportMarkdown({
      title: 'Paper Title',
      blocks,
      translations,
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })
    const translation = buildPaperReaderExportMarkdown({
      title: 'Paper Title',
      blocks,
      translations,
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'translation',
    })

    expect(source).toContain('Original paragraph.')
    expect(source).not.toContain('译文段落。')
    expect(translation).toContain('译文段落。')
    expect(translation).not.toContain('Original paragraph.')
  })

  it('creates standalone HTML with resolved image links and bilingual blocks', () => {
    const html = buildPaperReaderExportHtml({
      title: 'Paper Title',
      blocks,
      translations,
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    expect(html).toContain('<!doctype html>')
    expect(html).toContain('<div class="source" lang="en"><p>Original paragraph.</p>')
    expect(html).toContain('<div class="translation" lang="zh-CN"><p>译文段落。</p>')
    expect(html).toContain('src="/api/paper_reader/task/task-paper/file/images/figure.png"')
    expect(html).toContain('指标')
  })

  it('names the Simplified Chinese fonts and tags source and translation with their languages', () => {
    const html = buildPaperReaderExportHtml({
      title: '通信图研究',
      blocks: [
        { id: 'en', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'We study communication graphs.' },
        { id: 'ja', pageIndex: 0, type: 'text', bbox: [0, 10, 10, 20], text: 'これは日本語の段落です。' },
        {
          id: 'table',
          pageIndex: 0,
          type: 'table',
          bbox: [0, 20, 10, 30],
          text: '',
          html: '<table><tr><td>これは表のセルです</td></tr></table>',
        },
      ],
      translations: {
        en: '我们研究多智能体系统中的通信图结构，并在若干公开基准数据集上报告平均准确率与推理开销。',
        ja: '这是一个日文段落。',
        'table:cell:0:0': '这是表格单元格',
      },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    const languages = (selector: string) =>
      Array.from(document.querySelectorAll(selector), (element) => element.getAttribute('lang'))
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(languages('.export-block > .source')).toEqual(['en', 'ja'])
    expect(languages('td > .source')).toEqual(['ja'])
    expect(languages('.translation')).toEqual(['zh-CN', 'zh-CN', 'zh-CN'])
    const css = document.querySelector('style')?.textContent ?? ''
    for (const font of ["'PingFang SC'", "'Microsoft YaHei'", "'Noto Sans CJK SC'", "'Noto Serif CJK SC'"]) {
      expect(css).toContain(font)
    }
    expect(css).toContain('body { font-family: var(--font-sans);')
    expect(css).toContain('h1 { font-family: var(--font-serif);')
    expect(css).not.toContain('The one font list')
  })

  it('keeps shared kanji in Japanese and tags Simplified Chinese separately', () => {
    const html = buildPaperReaderExportHtml({
      title: '研究概要',
      blocks: [
        { id: 'heading', pageIndex: 0, type: 'title', bbox: [0, 0, 10, 10], text: '実験結果' },
        {
          id: 'body',
          pageIndex: 0,
          type: 'text',
          bbox: [0, 10, 10, 20],
          text: 'この手法はとても有効であることがわかった。',
        },
        { id: 'zh', pageIndex: 0, type: 'text', bbox: [0, 20, 10, 30], text: '这是中文笔记：直骨关海复起角令刃每次' },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(document.documentElement.lang).toBe('ja')
    expect(Array.from(document.querySelectorAll('h1, .source'), (element) => element.getAttribute('lang'))).toEqual([
      'ja',
      'ja',
      'ja',
      'zh-CN',
    ])
  })

  it('declares English for an export without Chinese, Japanese or Korean text', () => {
    const html = buildPaperReaderExportHtml({
      title: 'Paper Title',
      blocks,
      translations,
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    expect(html).toContain('<html lang="en">')
  })

  it('renders Markdown and shows non-typesetting HTML tags as text in HTML/PDF export content', () => {
    const html = buildPaperReaderExportHtml({
      title: 'Paper Title',
      blocks: [
        {
          id: 'p1-markdown',
          pageIndex: 0,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: '## Section\n\n- one\n- two\n\n<div class="callout">Rendered HTML</div>',
        },
      ],
      translations: { 'p1-markdown': '**译文**' },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    expect(html).toContain('<h2>Section</h2>')
    expect(html).toContain('<li>one</li>')
    expect(html).toContain('&lt;div class="callout"&gt;Rendered HTML&lt;/div&gt;')
    expect(html).toContain('<strong>译文</strong>')
    expect(html).not.toContain('<div class="callout">Rendered HTML</div>')
  })

  it('shows type tags as text and keeps superscripts in HTML exports', () => {
    const html = buildPaperReaderExportHtml({
      title: 'Type Tags',
      blocks: [
        {
          id: 'p1-types',
          pageIndex: 0,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: 'Use List<T> and Map<K, V> with x<sup>2</sup>',
        },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    const block = document.querySelector('.export-block.source')
    expect(block?.textContent?.trim()).toBe('Use List<T> and Map<K, V> with x2')
    expect(block?.querySelector('sup')?.textContent).toBe('2')
  })

  it('renders MinerU table equations and matching translated formulas as KaTeX', () => {
    const formula = '\\mathcal{G} = (\\mathcal{V}, \\mathcal{E}) \\subseteq \\mathbb{R}'
    const html = buildPaperReaderExportHtml({
      title: 'Math Table Paper',
      blocks: [
        {
          id: 'table-math',
          pageIndex: 0,
          type: 'table',
          bbox: [0, 0, 10, 10],
          text: '',
          html: `<table><tr><th>Notation</th></tr><tr><td><eq>${formula}</eq></td></tr></table>`,
        },
      ],
      translations: { 'table-math:cell:1:0': `通信图 ${formula}` },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    const residualTableText = Array.from(document.querySelectorAll('td,th'))
      .flatMap((cell) => Array.from(cell.querySelectorAll('*')))
      .flatMap((element) => Array.from(element.childNodes))
      .filter((node) => node.nodeType === Node.TEXT_NODE && !node.parentElement?.closest('.katex'))
      .map((node) => node.textContent ?? '')
      .join(' ')

    expect(document.querySelectorAll('td .katex')).toHaveLength(2)
    expect(residualTableText).not.toMatch(/\\(?:mathcal|mathbb|subseteq)\b/)
  })

  it('pre-renders LaTeX as styled KaTeX markup for standalone HTML and PDF input', () => {
    const html = buildPaperReaderExportHtml({
      title: 'Math Paper',
      blocks: [
        {
          id: 'p1-math',
          pageIndex: 0,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: 'Inline $E = mc^2$ and display $$L = \\frac{1}{n}\\sum_{i=1}^{n} x_i$$',
        },
      ],
      translations: {
        'p2-braces':
          '其中，\\(v_i = \\left\\{\\text {Base}_i, \\text {Role}_i, \\text {State}_i, \\text {Plugins}_i \\right\\}\\)，(1)',
      },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    expect(html).toContain('class="katex"')
    expect(html).toContain('https://cdn.jsdelivr.net/npm/katex@0.16.27/dist/katex.min.css')
    expect(html).toContain('url(fonts/KaTeX_AMS-Regular.woff2)')
    expect(html).not.toContain('url(data:font/')
    expect(html).toContain('inline CSS (https://github.com/KaTeX/KaTeX)')
    expect(html).toContain('Copyright (c) 2013-2020 Khan Academy and other contributors')
    expect(html).toContain('Permission is hereby granted, free of charge')
    expect(html).toContain('.katex .katex-mathml')
    expect(html).not.toContain('data-type="inlineMath"')
    expect(html).not.toContain('$$L =')
  })

  it('uses MinerU equation spans just like the PaperReader markdown renderer', () => {
    const equation = '(\\mathcal {R}, a _ {T}) = A _ {\\text { think }} (q, \\mathcal {D})\\tag{1}'
    const html = buildPaperReaderExportHtml({
      title: 'MinerU Math Paper',
      blocks: [
        {
          id: 'p2-b8',
          pageIndex: 1,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: equation,
          mathSpans: [{ type: 'interline_equation', text: equation }],
        },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    expect(html).toContain('class="katex-display"')
    expect(html).toContain('application/x-tex')
    expect(html).not.toContain('\\mathcal {R}')
  })

  it('preserves escaped braces in MinerU display equations', () => {
    const equation =
      'v_i = \\left\\{\\text {Base}_i, \\text {Role}_i, \\text {State}_i, \\text {Plugins}_i \\right\\},\\tag{1}'
    const html = buildPaperReaderExportHtml({
      title: 'Delimited Math Paper',
      blocks: [
        {
          id: 'p2-braces',
          pageIndex: 1,
          type: 'interline_equation',
          bbox: [0, 0, 10, 10],
          text: equation,
          mathSpans: [{ type: 'interline_equation', text: equation }],
        },
      ],
      translations: { 'p2-equation': equation },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    expect(html).not.toContain('katex-error')
    expect(html).toContain('class="katex-display"')
    expect(html).toContain('\\left\\{')
  })

  it('renders bare LaTeX in translations like the PaperReader center renderer', () => {
    const html = buildPaperReaderExportHtml({
      title: 'OCR Fallback Paper',
      blocks: [
        {
          id: 'p2-fallback',
          pageIndex: 1,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: 'Message notation.',
        },
      ],
      translations: { 'p2-fallback': '消息内容 \\mathbf { M } 尚未映射。' },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'translation',
    })

    expect(html).not.toContain('katex-error')
    expect(html).toContain('class="katex"')
    expect(html).not.toContain('\\mathbf { M }')
  })

  it('reuses MinerU math spans for translations and joins detached equation tags', () => {
    const inlineFormula = '\\mathcal { E } ^ { S } \\subseteq \\mathcal { V }'
    const taggedFormula = '\\forall (v_i, v_j), I(v_i) < I(v_j),\\tag{3}'
    const html = buildPaperReaderExportHtml({
      title: 'Translated Math Paper',
      blocks: [
        {
          id: 'p2-inline',
          pageIndex: 1,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: `Edges ${inlineFormula} are retained.`,
          mathSpans: [{ type: 'inline_equation', text: inlineFormula }],
        },
        {
          id: 'p2-tagged',
          pageIndex: 1,
          type: 'interline_equation',
          bbox: [0, 10, 10, 20],
          text: taggedFormula,
          mathSpans: [{ type: 'interline_equation', text: taggedFormula }],
        },
      ],
      translations: {
        'p2-inline': `保留边 ${inlineFormula}。`,
        'p2-tagged': '对任意 \\(v_i, v_j\\)，\\(I(v_i) < I(v_j)\\)，\\tag{3}',
      },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    const residualLatex = Array.from(document.body.querySelectorAll('*'))
      .flatMap((element) => Array.from(element.childNodes))
      .filter((node) => node.nodeType === Node.TEXT_NODE && !node.parentElement?.closest('.katex'))
      .map((node) => node.textContent ?? '')
      .join(' ')

    expect(document.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(4)
    expect(html).not.toContain('katex-error')
    expect(residualLatex).not.toMatch(/\\(?:mathcal|subseteq|tag)\b/)
  })

  it('keeps complete LaTeX environments intact when MinerU also reports shorter spans', () => {
    const equation = '\\begin{array}{r} |\\mathbf{S}|^{*} = \\sum_i \\sigma_i \\end{array}'
    const html = buildPaperReaderExportHtml({
      title: 'Environment Paper',
      blocks: [
        {
          id: 'environment-math',
          pageIndex: 1,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: equation,
          mathSpans: [{ type: 'inline_equation', text: '\\mathbf{S}' }],
        },
      ],
      translations: { 'environment-math': `说明 ${equation} 与 \\textit{reference}。` },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    const residualText = Array.from(document.body.querySelectorAll('*'))
      .flatMap((element) => Array.from(element.childNodes))
      .filter((node) => node.nodeType === Node.TEXT_NODE && !node.parentElement?.closest('.katex'))
      .map((node) => node.textContent ?? '')
      .join(' ')

    expect(document.querySelectorAll('.katex-display')).toHaveLength(2)
    expect(residualText).not.toMatch(/\\(?:begin|end|sum|textit)\b/)
  })

  it('repairs a stray opening inline delimiter inside a tagged display equation', () => {
    const equation = '\\( p_{\\mathbf{S}} = \\prod_i \\mathbb{1}_{e_i \\in \\mathcal{E}} \\tag{10}'
    const html = buildPaperReaderExportHtml({
      title: 'Malformed Delimiter Paper',
      blocks: [{ id: 'stray-delimiter', pageIndex: 1, type: 'text', bbox: [0, 0, 10, 10], text: equation }],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    const residualText = Array.from(document.body.querySelectorAll('*'))
      .flatMap((element) => Array.from(element.childNodes))
      .filter((node) => node.nodeType === Node.TEXT_NODE && !node.parentElement?.closest('.katex'))
      .map((node) => node.textContent ?? '')
      .join(' ')
    expect(document.querySelectorAll('.katex-display')).toHaveLength(1)
    expect(residualText).not.toMatch(/\\(?:mathbf|prod|mathbb|tag)\b/)
  })

  it('creates selected export files without including the source PDF', async () => {
    const files = await createPaperReaderExportFiles({
      title: 'Paper Title',
      taskId: 'task-paper',
      blocks,
      figures: [],
      translations,
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
      formats: ['markdown', 'html'],
    })

    expect(files).toHaveLength(2)
    expect(files.map((file) => file.fileName).sort()).toEqual(['Paper Title.html', 'Paper Title.md'])
    expect(files.some((file) => file.fileName.endsWith('.pdf'))).toBe(false)
  })

  it('passes rendered HTML through the self-contained image renderer', async () => {
    const selfContainedHtml = new Blob(['embedded-html'], { type: 'text/html;charset=utf-8' })
    const renderHtml = vi.fn().mockResolvedValue(selfContainedHtml)

    const files = await createPaperReaderExportFiles({
      title: 'Paper Title',
      taskId: 'task-paper',
      blocks,
      figures: [],
      translations,
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
      formats: ['html'],
      renderHtml,
    })

    expect(renderHtml).toHaveBeenCalledOnce()
    expect(renderHtml.mock.calls[0][0]).toContain('class="export-block"')
    expect(files[0].content).toBe(selfContainedHtml)
  })

  it('converts KaTeX formulas to self-contained SVG images before PDF rendering', async () => {
    const renderPdf = vi.fn().mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }))

    await createPaperReaderExportFiles({
      title: 'Math Paper',
      taskId: 'task-paper',
      figures: [],
      blocks: [
        {
          id: 'p1-math',
          pageIndex: 0,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: 'Inline $E = mc^2$ and display $$L = \\frac{1}{n}\\sum_{i=1}^{n} x_i$$',
        },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
      formats: ['pdf'],
      renderPdf,
    })

    const pdfHtml = renderPdf.mock.calls[0][0] as string
    expect(pdfHtml).toContain('class="export-math-inline"')
    expect(pdfHtml).toContain('class="export-math-display"')
    expect(pdfHtml).toContain('data:image/svg+xml;base64,')
    const svg = atob(pdfHtml.match(/data:image\/svg\+xml;base64,([^"]+)/)?.[1] ?? '')
    expect(svg).toContain('Generated with MathJax 3.2.2 (https://github.com/mathjax/MathJax-src, Apache-2.0)')
    expect(svg).toContain('<path')
    expect(pdfHtml).toContain('Copyright (c) 2013-2020 Khan Academy and other contributors')
    expect(pdfHtml).not.toContain('class="katex"')
  })

  it('converts MinerU table equations to SVG before PDF rendering', async () => {
    const formula = '82.65_{\\uparrow 0.51}'
    const renderPdf = vi.fn().mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }))

    await createPaperReaderExportFiles({
      title: 'Math Table Paper',
      taskId: 'task-paper',
      figures: [],
      blocks: [
        {
          id: 'table-math',
          pageIndex: 0,
          type: 'table',
          bbox: [0, 0, 10, 10],
          text: '',
          html: `<table><tr><td><eq>${formula}</eq></td></tr></table>`,
        },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
      formats: ['pdf'],
      renderPdf,
    })

    const renderedHtml = renderPdf.mock.calls[0][0] as string
    const document = new DOMParser().parseFromString(renderedHtml, 'text/html')
    expect(renderedHtml).toContain('data:image/svg+xml;base64,')
    expect(document.querySelector('td')?.textContent).not.toContain('82.65_{\\uparrow 0.51}')
  })

  it('converts tagged MinerU formulas to SVG before PDF rendering', async () => {
    const equation =
      '\\mathcal {N} ^ {\\mathcal {T}} (v _ {i}) = \\{v _ {j} \\mid (j, i) \\in \\mathcal {E} ^ {\\mathcal {T}} \\}, \\mathcal {N} ^ {\\mathcal {S}} (v _ {i}) = \\{v _ {j} \\mid (j, i) \\in \\mathcal {E} ^ {\\mathcal {S}} \\}.\\tag{2}'
    const noisySpan = equation.replace('}, \\mathcal', '},   \\mathcal')
    const renderPdf = vi.fn().mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }))

    await createPaperReaderExportFiles({
      title: 'Fallback Math Paper',
      taskId: 'task-paper',
      figures: [],
      blocks: [
        {
          id: 'p2-equation',
          pageIndex: 1,
          type: 'interline_equation',
          bbox: [0, 0, 10, 10],
          text: equation,
          mathSpans: [{ type: 'interline_equation', text: noisySpan }],
        },
      ],
      translations: { 'p2-equation': equation },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'both',
      formats: ['pdf'],
      renderPdf,
    })

    const renderedHtml = renderPdf.mock.calls[0][0] as string
    expect(renderedHtml.match(/data:image\/svg\+xml;base64,/g)).toHaveLength(2)
    expect(renderedHtml).not.toContain('\\mathcal {N}')
    expect(renderedHtml).not.toContain('class="katex"')
  })

  it('emits crop coordinates and available layout sizes for figures with or without imagePath', () => {
    const html = buildPaperReaderExportHtml({
      title: 'Figures Paper',
      pageSizes: { 1: { width: 400, height: 240 } },
      blocks: [
        {
          id: 'p1-img',
          pageIndex: 0,
          type: 'image',
          bbox: [10, 20, 210, 140],
          text: 'Figure 1 stored',
          imagePath: 'images/fig1.jpg',
        },
        {
          id: 'p2-chart',
          pageIndex: 1,
          type: 'chart',
          bbox: [30, 40, 330, 240],
          text: 'Figure 2 chart without path',
        },
        {
          id: 'p2-invalid',
          pageIndex: 1,
          type: 'figure',
          bbox: [50, 50, 50, 50],
          text: 'Empty degenerate bbox',
        },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
    })

    const doc = new DOMParser().parseFromString(html, 'text/html')
    const images = Array.from(doc.querySelectorAll('figure img'))
    expect(images).toHaveLength(2)

    expect(images[0].getAttribute('src')).toBe('/api/paper_reader/task/task-paper/file/images/fig1.jpg')
    expect(images[0].getAttribute('data-pdf-page')).toBe('0')
    expect(images[0].getAttribute('data-pdf-bbox')).toBe('10,20,210,140')
    expect(images[0].hasAttribute('data-pdf-page-size')).toBe(false)

    expect(images[1].getAttribute('src')).toBe('#pdf-figure')
    expect(images[1].getAttribute('data-pdf-page')).toBe('1')
    expect(images[1].getAttribute('data-pdf-bbox')).toBe('30,40,330,240')
    expect(images[1].getAttribute('data-pdf-page-size')).toBe('400,240')
    expect(images[1].getAttribute('alt')).toBe('Figure 2 chart without path')
  })

  it('preserves figure crop coordinates and layout sizes across math conversion for PDF rendering', async () => {
    const renderPdf = vi.fn().mockResolvedValue(new Blob(['pdf'], { type: 'application/pdf' }))

    await createPaperReaderExportFiles({
      title: 'Figure And Math Paper',
      taskId: 'task-paper',
      figures: [],
      pageSizes: { 2: { width: 612, height: 792 } },
      blocks: [
        {
          id: 'p1-math',
          pageIndex: 0,
          type: 'text',
          bbox: [0, 0, 100, 30],
          text: 'Formula $E = mc^2$.',
        },
        {
          id: 'p1-chart',
          pageIndex: 2,
          type: 'figure',
          bbox: [25, 60, 425, 310],
          text: 'Figure 3',
        },
      ],
      translations: {},
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'source',
      formats: ['pdf'],
      renderPdf,
    })

    const renderedHtml = renderPdf.mock.calls[0][0] as string
    const doc = new DOMParser().parseFromString(renderedHtml, 'text/html')
    const figureImg = doc.querySelector('figure img')
    expect(figureImg).not.toBeNull()
    expect(figureImg?.getAttribute('src')).toBe('#pdf-figure')
    expect(figureImg?.getAttribute('data-pdf-page')).toBe('2')
    expect(figureImg?.getAttribute('data-pdf-bbox')).toBe('25,60,425,310')
    expect(figureImg?.getAttribute('data-pdf-page-size')).toBe('612,792')
    expect(renderedHtml).toContain('data:image/svg+xml;base64,')
  })

  it('renders dollar-delimited translated formulas once in text blocks and table cells', () => {
    const inlineFormula = 'h _ { t }'
    const taggedFormula = '\\alpha _ { t } \\tag {1}'
    const html = buildPaperReaderExportHtml({
      title: 'Delimited Translation Paper',
      blocks: [
        {
          id: 'p1-text',
          pageIndex: 0,
          type: 'text',
          bbox: [0, 0, 10, 10],
          text: 'Source text.',
        },
        {
          id: 'p1-table',
          pageIndex: 0,
          type: 'table',
          bbox: [0, 10, 10, 20],
          text: '',
          html: '<table><tr><td>Cell</td></tr></table>',
        },
      ],
      translations: {
        'p1-text': `译文包含 $${inlineFormula}$ 与 $${taggedFormula}$。`,
        'p1-table:cell:0:0': `单元格 $${inlineFormula}$`,
      },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'translation',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(html).not.toContain('katex-error')
    expect(document.querySelectorAll('.export-block.translation .katex')).toHaveLength(2)
    expect(document.querySelectorAll('.export-block.translation .katex-display')).toHaveLength(1)
    expect(document.querySelectorAll('td .katex')).toHaveLength(1)
    expect(document.body.textContent).not.toContain('$')
    expect(document.querySelector('td annotation')?.textContent).toBe('h_{t}')
  })

  it('keeps the parser reading order on a two-column page', () => {
    const twoColumnBlocks: MineruLayoutBlock[] = [
      { id: 'L1', pageIndex: 0, type: 'text', bbox: [10, 20, 300, 170], text: 'Left one.' },
      { id: 'L2', pageIndex: 0, type: 'text', bbox: [10, 180, 300, 330], text: 'Left two.' },
      { id: 'R1', pageIndex: 0, type: 'text', bbox: [310, 40, 600, 140], text: 'Right one.' },
      { id: 'R2', pageIndex: 0, type: 'text', bbox: [310, 150, 600, 260], text: 'Right two.' },
    ]
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Two Columns',
      blocks: twoColumnBlocks,
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const html = buildPaperReaderExportHtml({
      title: 'Two Columns',
      blocks: twoColumnBlocks,
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    const htmlOrder = Array.from(document.querySelectorAll('.export-block'), (element) =>
      element.textContent?.trim(),
    )
    expect(htmlOrder).toEqual(['Left one.', 'Left two.', 'Right one.', 'Right two.'])
    const markdownOrder = ['Left one.', 'Left two.', 'Right one.', 'Right two.'].map((text) => markdown.indexOf(text))
    expect(markdownOrder).toEqual([...markdownOrder].sort((a, b) => a - b))
  })

  it('sorts blocks by page and keeps the given order inside each page', () => {
    const outOfOrderPages: MineruLayoutBlock[] = [
      { id: 'p2', pageIndex: 1, type: 'text', bbox: [10, 10, 100, 20], text: 'Second page.' },
      { id: 'p1-a', pageIndex: 0, type: 'text', bbox: [310, 200, 600, 260], text: 'First page right.' },
      { id: 'p1-b', pageIndex: 0, type: 'text', bbox: [10, 10, 300, 70], text: 'First page left.' },
    ]
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Pages',
      blocks: outOfOrderPages,
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const html = buildPaperReaderExportHtml({
      title: 'Pages',
      blocks: outOfOrderPages,
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(
      Array.from(document.querySelectorAll('.export-block'), (element) => element.textContent?.trim()),
    ).toEqual(['First page right.', 'First page left.', 'Second page.'])
    const markdownOrder = ['First page right.', 'First page left.', 'Second page.'].map((text) =>
      markdown.indexOf(text),
    )
    expect(markdownOrder).toEqual([...markdownOrder].sort((a, b) => a - b))
  })

  it('keeps a standalone equation once in every language mode', () => {
    const formulaBlock: MineruLayoutBlock = {
      id: 'p0-b1',
      pageIndex: 0,
      type: 'interline_equation',
      bbox: [40, 127, 572, 206],
      text: 'x + y = 1',
      markdown: '$$x + y = 1$$',
      mathSpans: [{ type: 'interline_equation', text: 'x + y = 1' }],
    }
    for (const languageMode of ['source', 'translation', 'both'] as const) {
      const markdown = buildPaperReaderExportMarkdown({
        title: 'Formula',
        blocks: [formulaBlock],
        translations: {},
        baseImagePath: '/files/',
        languageMode,
      })
      expect(markdown.match(/x \+ y = 1/g)).toHaveLength(1)
      expect(markdown).toContain('$$')
      const html = buildPaperReaderExportHtml({
        title: 'Formula',
        blocks: [formulaBlock],
        translations: {},
        baseImagePath: '/files/',
        languageMode,
      })
      const document = new DOMParser().parseFromString(html, 'text/html')
      expect(document.querySelectorAll('.katex-display')).toHaveLength(1)
    }
  })

  it('keeps valid LaTeX source for equations with ellipses and text arguments', () => {
    const equations = [
      { id: 'eq-ellipsis', source: 'w = x_1...x_n', expected: 'w = x_1\\ldots x_n' },
      { id: 'eq-text', source: 'P(\\text{false positive})', expected: 'P(\\text{false positive})' },
    ]
    const formulaBlocks: MineruLayoutBlock[] = equations.map((equation, index) => ({
      id: equation.id,
      pageIndex: 0,
      type: 'interline_equation',
      bbox: [40, 127 + index * 80, 572, 206 + index * 80],
      text: equation.source,
      markdown: `$$${equation.source}$$`,
      mathSpans: [{ type: 'interline_equation', text: equation.source }],
    }))

    for (const languageMode of ['translation', 'both'] as const) {
      const markdown = buildPaperReaderExportMarkdown({
        title: 'Formula Source',
        blocks: formulaBlocks,
        translations: {},
        baseImagePath: '/files/',
        languageMode,
      })
      for (const equation of equations) {
        expect(markdown).toContain(equation.expected)
      }
      const formulas = Array.from(markdown.matchAll(/\$\$\n([\s\S]+?)\n\$\$/g), (match) => match[1])
      expect(formulas).toHaveLength(2)
      for (const latex of formulas) {
        expect(() => katex.renderToString(latex, { throwOnError: true })).not.toThrow()
      }
    }
  })

  it('emits a formula-skipped block without translation in translation-only exports', () => {
    const formulaBlock: MineruLayoutBlock = {
      id: 'p0-b2',
      pageIndex: 0,
      type: 'text',
      bbox: [40, 214, 572, 293],
      text: 'x + z = 1',
      markdown: '$$x + z = 1$$',
      translationSkipReason: 'formula',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Formula',
      blocks: [formulaBlock],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'translation',
    })
    expect(markdown).toContain('$$')
    expect(markdown).toContain('x + z = 1')
    const html = buildPaperReaderExportHtml({
      title: 'Formula',
      blocks: [formulaBlock],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'translation',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(document.querySelectorAll('.katex-display')).toHaveLength(1)
  })

  it('adds display delimiters to equation blocks without markdown or math spans', () => {
    const formulaBlock: MineruLayoutBlock = {
      id: 'eq',
      pageIndex: 0,
      type: 'equation',
      bbox: [0, 0, 10, 10],
      text: 'a = b',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Equation',
      blocks: [formulaBlock],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    expect(markdown).toContain('$$')
    expect(markdown).toContain('a = b')
    const html = buildPaperReaderExportHtml({
      title: 'Equation',
      blocks: [formulaBlock],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(document.querySelectorAll('.katex-display')).toHaveLength(1)
  })

  it('uses MinerU markdown delimiters for inline formulas in source and translations', () => {
    const inlineBlock: MineruLayoutBlock = {
      id: 'inline',
      pageIndex: 0,
      type: 'text',
      bbox: [0, 0, 10, 10],
      text: 'Let x_i be real',
      markdown: 'Let $x_i$ be real',
    }
    const base = {
      title: 'Inline',
      blocks: [inlineBlock],
      baseImagePath: '/files/',
    }
    const source = buildPaperReaderExportMarkdown({ ...base, translations: {}, languageMode: 'source' })
    const both = buildPaperReaderExportMarkdown({
      ...base,
      translations: { inline: '设 $x_i$ 为实数' },
      languageMode: 'both',
    })
    const translation = buildPaperReaderExportMarkdown({
      ...base,
      translations: { inline: '设 $x_i$ 为实数' },
      languageMode: 'translation',
    })
    expect(source).toContain('Let $x_i$ be real')
    expect(both).toContain('Let $x_i$ be real')
    expect(both).toContain('> 设 $x_i$ 为实数')
    expect(translation).toContain('设 $x_i$ 为实数')
    expect(translation).not.toContain('Let')
    const html = buildPaperReaderExportHtml({
      ...base,
      translations: { inline: '设 $x_i$ 为实数' },
      languageMode: 'translation',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(document.querySelectorAll('.katex')).toHaveLength(1)
    expect(document.querySelector('.translation annotation')?.textContent).toBe('x_i')
    expect(document.body.textContent).not.toContain('Let')
  })

  it('skips a plain paragraph without a translation in translation-only exports', () => {
    const block: MineruLayoutBlock = {
      id: 'plain',
      pageIndex: 0,
      type: 'text',
      bbox: [0, 0, 10, 10],
      text: 'Untranslated paragraph.',
    }
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Plain',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'translation',
    })
    const html = buildPaperReaderExportHtml({
      title: 'Plain',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'translation',
    })
    expect(markdown).not.toContain('Untranslated paragraph.')
    expect(html).not.toContain('Untranslated paragraph.')
  })

  it('prefixes every line of a quoted translation containing a display formula', () => {
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Quoted',
      blocks: [{ id: 'q', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Source paragraph.' }],
      translations: { q: '译文$$x + y = 1$$' },
      baseImagePath: '/files/',
      languageMode: 'both',
    })
    const quoted = markdown.slice(markdown.indexOf('> ')).trimEnd()
    expect(quoted.split('\n').every((line) => line.startsWith('>'))).toBe(true)
    expect(quoted).toContain('> $$\n> x + y = 1\n> $$')
    expect(quoted).toContain('> 译文\n>\n> $$')
  })

  it('exports the nested fixture formula with delimiters', () => {
    const cases = JSON.parse(
      readFileSync(resolve(process.cwd(), 'backend/tests/paper_reader/fixtures/mineru_paper_source.json'), 'utf8'),
    ) as Array<{ name: string; layout: { pages: Array<{ blocks: MineruLayoutBlock[] }> } }>
    const nested = cases.find((item) => item.name === 'review3-nested')
    const block = nested?.layout.pages[0].blocks.find((item) => item.id === 'p0-b1')
    if (!block) throw new Error('review3-nested p0-b1 is missing from the fixture')
    expect(block.markdown).toBe('$$x + y = 1$$')
    const markdown = buildPaperReaderExportMarkdown({
      title: 'Nested',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    expect(markdown).toContain('$$\nx + y = 1\n$$')
    const html = buildPaperReaderExportHtml({
      title: 'Nested',
      blocks: [block],
      translations: {},
      baseImagePath: '/files/',
      languageMode: 'source',
    })
    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(document.querySelectorAll('.katex-display')).toHaveLength(1)
  })

  it('keeps stored translations without delimiters on the existing render path', () => {
    const translation = '消息内容 \\mathbf { M } 尚未映射。'
    const html = buildPaperReaderExportHtml({
      title: 'Stored Translation Paper',
      blocks: [{ id: 'p1-stored', pageIndex: 0, type: 'text', bbox: [0, 0, 10, 10], text: 'Message notation.' }],
      translations: { 'p1-stored': translation },
      baseImagePath: '/api/paper_reader/task/task-paper/file/',
      languageMode: 'translation',
    })

    const document = new DOMParser().parseFromString(html, 'text/html')
    expect(html).not.toContain('katex-error')
    expect(document.querySelectorAll('.export-block.translation .katex')).toHaveLength(1)
    expect(document.querySelector('.export-block.translation annotation')?.textContent).toBe('\\mathbf{M}')
    expect(document.body.textContent).not.toContain('$')
  })
})
