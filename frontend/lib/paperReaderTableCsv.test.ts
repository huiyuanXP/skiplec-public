import { describe, expect, it } from 'vitest'
import { tableHtmlToCsv } from './paperReaderTableCsv'

function parseCsv(csv: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < csv.length; index += 1) {
    const char = csv[index]
    if (quoted) {
      if (char === '"') {
        if (csv[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += char
      }
    } else if (char === '"') {
      quoted = true
    } else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += char
    }
  }
  row.push(field)
  rows.push(row)
  return rows
}

describe('tableHtmlToCsv', () => {
  it('keeps rowspan continuation cells in their column', () => {
    const csv = tableHtmlToCsv(`
      <table>
        <tr><th>Group</th><th>Model</th><th>Time</th></tr>
        <tr><td rowspan="2">X</td><td>small</td><td>9</td></tr>
        <tr><td>large</td><td>21</td></tr>
      </table>
    `)
    expect(csv.split('\n')).toEqual(['Group,Model,Time', 'X,small,9', ',large,21'])
    const parsed = parseCsv(csv)
    expect(parsed[2]).toEqual(['', 'large', '21'])
    expect(parsed[2][2]).toBe('21')
  })

  it('keeps a colspan cell in place and pads the covered fields', () => {
    const csv = tableHtmlToCsv(`
      <table>
        <tr><td colspan="2">Overall</td><td>21</td></tr>
      </table>
    `)
    expect(csv).toBe('Overall,,21')
    expect(parseCsv(csv)).toEqual([['Overall', '', '21']])
  })

  it('gives every row the same field count', () => {
    const csv = tableHtmlToCsv(`
      <table>
        <tr><th rowspan="2">Group</th><th colspan="2">Time</th></tr>
        <tr><th>ms</th><th>s</th></tr>
        <tr><td>X</td><td>large</td><td>21</td></tr>
      </table>
    `)
    expect(parseCsv(csv).map((row) => row.length)).toEqual([3, 3, 3])
  })

  it('escapes commas and quotes while collapsing whitespace', () => {
    expect(
      tableHtmlToCsv(`
        <table>
          <tr><td>a,b</td><td>say "hi"</td><td>line1
          line2</td></tr>
        </table>
      `),
    ).toBe('"a,b","say ""hi""",line1 line2')
  })

  it('returns an empty string for empty input or a table without rows', () => {
    expect(tableHtmlToCsv('')).toBe('')
    expect(tableHtmlToCsv('   ')).toBe('')
    expect(tableHtmlToCsv('<table></table>')).toBe('')
  })
})
