import { describe, expect, it } from 'vitest'
import { prepareCheatSheetMarkdown } from './cheatSheetMarkdown'

describe('prepareCheatSheetMarkdown', () => {
  it('shows the zone code after the chapter title and removes the column marker', () => {
    const prepared = prepareCheatSheetMarkdown('# Sheet\n\n# [1,Q] Quick reference\n\n# [2,D1] Paging\n\n# [1] Plain')

    expect(prepared).toBe('# Sheet\n\n# Quick reference · Q\n\n# Paging · D1\n\n# Plain')
  })

  it('drops column width hints before tables', () => {
    const prepared = prepareCheatSheetMarkdown('<!-- widths: .2 .5 .3 -->\n| a | b |\n|---|---|\n| 1 | 2 |')

    expect(prepared).toBe('| a | b |\n|---|---|\n| 1 | 2 |')
  })

  it('leaves fenced code untouched', () => {
    const source = '```\n# [1,Q] not a chapter\n<!-- widths: .5 .5 -->\n```'

    expect(prepareCheatSheetMarkdown(source)).toBe(source)
  })

  it('keeps ordinary headings and links that look like markers', () => {
    const source = '## [x] lookup\n# Title [1,Q]\n[1,Q] text'

    expect(prepareCheatSheetMarkdown(source)).toBe(source)
  })
})
