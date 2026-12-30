import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { MineruLayoutBlock } from '../services/api/types'
import { extractPaperReaderTableCellTranslationBlocks } from './paperReaderTableTranslations'

function tableBlock(html: string): MineruLayoutBlock {
  return {
    id: 'table-1',
    pageIndex: 0,
    type: 'table',
    bbox: [0, 0, 100, 100],
    text: '',
    html,
  }
}

describe('paperReaderTableTranslations', () => {
  it('agrees with the server on the source of each translation unit', () => {
    const fixture = JSON.parse(
      readFileSync(resolve(process.cwd(), 'backend/tests/paper_reader/fixtures/translation_source_text.json'), 'utf8'),
    ) as { blocks: MineruLayoutBlock[]; expected: Record<string, string> }
    const sources = fixture.blocks.flatMap((block) =>
      block.type === 'table'
        ? extractPaperReaderTableCellTranslationBlocks(block, undefined, {
            translateTables: true,
            tableSkipWordThreshold: 0,
            forceTranslateTableHeaderEdges: true,
          }).map(({ id, text }) => [id, text])
        : [[block.id, block.markdown ?? block.text]],
    )
    expect(Object.fromEntries(sources)).toEqual(fixture.expected)
  })

  it('force-translates first row and first column while skipping short middle cells by word count', () => {
    const onSkip = vi.fn()
    const cells = extractPaperReaderTableCellTranslationBlocks(
      tableBlock(`
        <table>
          <tr><th>A</th><th>Model Name</th></tr>
          <tr><td>X</td><td>high accuracy score</td></tr>
          <tr><td>Y</td><td>short text</td></tr>
        </table>
      `),
      onSkip,
      {
        translateTables: true,
        tableSkipWordThreshold: 2,
        forceTranslateTableHeaderEdges: true,
      },
    )

    expect(cells.map((cell) => cell.id)).toEqual([
      'table-1:cell:0:0',
      'table-1:cell:0:1',
      'table-1:cell:1:0',
      'table-1:cell:1:1',
      'table-1:cell:2:0',
    ])
    expect(onSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'table-1:cell:2:1',
        reason: 'table_cell_below_word_threshold',
      }),
    )
  })

  it('applies the word threshold to all cells when header-edge forcing is disabled', () => {
    const cells = extractPaperReaderTableCellTranslationBlocks(
      tableBlock(`
        <table>
          <tr><th>Metric Name</th><th>A</th></tr>
          <tr><td>Task</td><td>high accuracy score</td></tr>
        </table>
      `),
      undefined,
      {
        translateTables: true,
        tableSkipWordThreshold: 1,
        forceTranslateTableHeaderEdges: false,
      },
    )

    expect(cells.map((cell) => cell.id)).toEqual(['table-1:cell:0:0', 'table-1:cell:1:1'])
  })

  it('writes <eq> cell content as trimmed dollar-delimited formulas with decoded entities', () => {
    const cells = extractPaperReaderTableCellTranslationBlocks(
      tableBlock(`
        <table>
          <tr><td>3: <eq>\\mathbf{z}</eq> if <eq>t &gt; 1</eq></td></tr>
        </table>
      `),
      undefined,
      { translateTables: true, tableSkipWordThreshold: 0, forceTranslateTableHeaderEdges: true },
    )

    expect(cells.map((cell) => cell.text)).toEqual(['3: $\\mathbf{z}$ if $t > 1$'])
  })

  it('separates adjacent formulas and digits while keeping other spacing', () => {
    const cells = extractPaperReaderTableCellTranslationBlocks(
      tableBlock(`
        <table>
          <tr>
            <td><eq>a</eq><eq>b</eq></td>
            <td>2<eq>x</eq>3</td>
            <td>Human (expert)<eq>^{\\dagger}</eq></td>
            <td>2: <eq>t</eq></td>
          </tr>
        </table>
      `),
      undefined,
      { translateTables: true, tableSkipWordThreshold: 0, forceTranslateTableHeaderEdges: true },
    )

    expect(cells.map((cell) => cell.text)).toEqual([
      '$a$ $b$',
      '2 $x$ 3',
      'Human (expert)$^{\\dagger}$',
      '2: $t$',
    ])
  })

  it('escapes literal dollars in cell text and collapses whitespace', () => {
    const cells = extractPaperReaderTableCellTranslationBlocks(
      tableBlock(`
        <table>
          <tr>
            <td>Costs $5 for <eq> x </eq></td>
            <td>Already \\$5</td>
            <td>  line
              <eq>x</eq>   text </td>
            <td>Literal \\$<eq>y</eq></td>
          </tr>
        </table>
      `),
      undefined,
      { translateTables: true, tableSkipWordThreshold: 0, forceTranslateTableHeaderEdges: true },
    )

    expect(cells.map((cell) => cell.text)).toEqual([
      'Costs \\$5 for $x$',
      'Already \\$5',
      'line $x$ text',
      'Literal \\$$y$',
    ])
  })

  it('uses plain textContent for the word threshold and skip preview', () => {
    const onSkip = vi.fn()
    const cells = extractPaperReaderTableCellTranslationBlocks(
      tableBlock(`
        <table>
          <tr>
            <td><eq>alpha</eq> <eq>beta</eq></td>
            <td><eq>alpha</eq></td>
          </tr>
        </table>
      `),
      onSkip,
      { translateTables: true, tableSkipWordThreshold: 1, forceTranslateTableHeaderEdges: false },
    )

    expect(cells.map((cell) => cell.text)).toEqual(['$alpha$ $beta$'])
    expect(onSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'table-1:cell:0:1',
        reason: 'table_cell_below_word_threshold',
        textPreview: 'alpha',
      }),
    )
  })
})
