import { describe, expect, it } from 'vitest'
import type { MineruLayoutBlock } from '../services/api/types'
import { expandPaperReaderTable } from './paperReaderTableGrid'
import {
  createPaperReaderTableCellTranslationId,
  extractPaperReaderTableCellTranslationBlocks,
} from './paperReaderTableTranslations'

function parseHtml(html: string): ParentNode {
  return new DOMParser().parseFromString(html, 'text/html')
}

function gridText(html: string): Array<Array<string | null>> {
  return expandPaperReaderTable(parseHtml(html)).map((row) =>
    row.map((cell) => (cell ? (cell.cell.textContent ?? '').trim() : null)),
  )
}

describe('paperReaderTableGrid', () => {
  it('fills the rowspan slot on continuation rows', () => {
    expect(
      gridText(`
        <table>
          <tr><th>Group</th><th>Model</th><th>Time</th></tr>
          <tr><td rowspan="2">X</td><td>small</td><td>9</td></tr>
          <tr><td>large</td><td>21</td></tr>
        </table>
      `),
    ).toEqual([
      ['Group', 'Model', 'Time'],
      ['X', 'small', '9'],
      [null, 'large', '21'],
    ])
  })

  it('fills the colspan slots to the right of the origin cell', () => {
    expect(
      gridText(`
        <table>
          <tr><td colspan="2">Overall</td><td>21</td></tr>
        </table>
      `),
    ).toEqual([['Overall', null, '21']])
  })

  it('expands one cell spanning both rows and columns', () => {
    expect(
      gridText(`
        <table>
          <tr><td rowspan="2" colspan="2">A</td><td>B</td></tr>
          <tr><td>C</td></tr>
        </table>
      `),
    ).toEqual([
      ['A', null, 'B'],
      [null, null, 'C'],
    ])
  })

  it('expands multi-level headers and keeps body rows aligned', () => {
    expect(
      gridText(`
        <table>
          <thead>
            <tr><th rowspan="2">Group</th><th colspan="2">Time</th></tr>
            <tr><th>ms</th><th>s</th></tr>
          </thead>
          <tbody>
            <tr><td>X</td><td>1</td><td>2</td></tr>
          </tbody>
        </table>
      `),
    ).toEqual([
      ['Group', 'Time', null],
      [null, 'ms', 's'],
      ['X', '1', '2'],
    ])
  })

  it('handles adjacent rowspans of different lengths', () => {
    expect(
      gridText(`
        <table>
          <tr><td rowspan="3">A</td><td rowspan="2">B</td><td>C</td></tr>
          <tr><td>D</td></tr>
          <tr><td>E</td><td>F</td></tr>
        </table>
      `),
    ).toEqual([
      ['A', 'B', 'C'],
      [null, null, 'D'],
      [null, 'E', 'F'],
    ])
  })

  it('truncates a rowspan that runs past the last row', () => {
    expect(
      gridText(`
        <table>
          <tr><td rowspan="5">A</td><td>B</td></tr>
          <tr><td>C</td></tr>
        </table>
      `),
    ).toEqual([
      ['A', 'B'],
      [null, 'C'],
    ])
  })

  it('keeps a thead rowspan inside the thead', () => {
    expect(
      gridText(`
        <table>
          <thead><tr><th rowspan="2">H</th><th>T</th></tr></thead>
          <tbody><tr><td>1</td><td>2</td></tr></tbody>
        </table>
      `),
    ).toEqual([
      ['H', 'T'],
      ['1', '2'],
    ])
  })

  it('treats rowspan 0 as running to the end of the row group and invalid spans as 1', () => {
    expect(
      gridText(`
        <table>
          <tbody>
            <tr><td rowspan="0">A</td><td colspan="-1">B</td><td>C</td></tr>
            <tr><td>D</td><td>E</td></tr>
          </tbody>
        </table>
      `),
    ).toEqual([
      ['A', 'B', 'C'],
      [null, 'D', 'E'],
    ])
  })

  it('returns an empty grid for a table without rows', () => {
    expect(expandPaperReaderTable(parseHtml('<table></table>'))).toEqual([])
  })

  it('matches translation cell ids with original indices and text', () => {
    const html = `
      <table>
        <thead>
          <tr><th rowspan="2">Group</th><th colspan="2">Time</th></tr>
          <tr><th>ms</th><th>s</th></tr>
        </thead>
        <tbody>
          <tr><td rowspan="2">X</td><td>small</td><td>9</td></tr>
          <tr><td>large</td><td>21</td></tr>
          <tr><td>Y</td><td>tiny</td><td>5</td></tr>
        </tbody>
      </table>
    `
    const grid = expandPaperReaderTable(parseHtml(html))
    const gridCells = grid.flat().filter((cell): cell is NonNullable<typeof cell> => cell !== null)
    const gridById = Object.fromEntries(
      gridCells.map(({ cell, rowIndex, columnIndex }) => [
        createPaperReaderTableCellTranslationId('table-1', rowIndex, columnIndex),
        (cell.textContent ?? '').trim(),
      ]),
    )
    const block: MineruLayoutBlock = {
      id: 'table-1',
      pageIndex: 0,
      type: 'table',
      bbox: [0, 0, 100, 100],
      text: '',
      html,
    }
    const translationBlocks = extractPaperReaderTableCellTranslationBlocks(block, undefined, {
      translateTables: true,
      tableSkipWordThreshold: 0,
      forceTranslateTableHeaderEdges: true,
    })
    expect(gridById).toEqual(Object.fromEntries(translationBlocks.map(({ id, text }) => [id, text])))

    const large = gridCells.find(({ cell }) => cell.textContent?.trim() === 'large')
    expect(large && { rowIndex: large.rowIndex, columnIndex: large.columnIndex }).toEqual({
      rowIndex: 3,
      columnIndex: 0,
    })
    const twentyOne = gridCells.find(({ cell }) => cell.textContent?.trim() === '21')
    expect(twentyOne && { rowIndex: twentyOne.rowIndex, columnIndex: twentyOne.columnIndex }).toEqual({
      rowIndex: 3,
      columnIndex: 1,
    })
    expect(grid[3][2]?.cell.textContent?.trim()).toBe('21')
  })
})
