import type { MineruLayoutBlock, PaperReaderTranslationBlockRequest } from '../services/api/types'
import {
  DEFAULT_PAPER_READER_TRANSLATION_SETTINGS,
  countEnglishWhitespaceWords,
  type PaperReaderTranslationSettings,
} from './paperReaderTranslationSettings'

export interface PaperReaderTranslationSkipLog {
  id: string
  type: string
  reason: string
  textPreview?: string
  rowIndex?: number
  columnIndex?: number
}

export interface PaperReaderTableCellTranslationBlock extends PaperReaderTranslationBlockRequest {
  rowIndex: number
  columnIndex: number
}

export interface PaperReaderTableTranslationOptions {
  translateTables?: boolean
  tableSkipWordThreshold?: number
  forceTranslateTableHeaderEdges?: boolean
}

function getDomParser(): typeof DOMParser | null {
  if (typeof DOMParser !== 'undefined') return DOMParser
  if (typeof window !== 'undefined' && window.DOMParser) return window.DOMParser
  return null
}

function normalizeCellText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function escapeUnescapedDollars(text: string): string {
  let result = ''
  let backslashes = 0
  for (const char of text) {
    if (char === '\\') {
      backslashes += 1
      result += char
      continue
    }
    if (char === '$' && backslashes % 2 === 0) {
      result += '\\$'
    } else {
      result += char
    }
    backslashes = 0
  }
  return result
}

export function buildTableCellTranslationText(cell: Element): string {
  let output = ''
  let previousWasFormula = false
  const append = (chunk: string, formula: boolean): void => {
    if (!chunk) return
    if (output) {
      const last = output[output.length - 1]
      const first = chunk[0]
      const needsSpace = formula
        ? previousWasFormula || /\d/.test(last)
        : previousWasFormula && /\d/.test(first)
      if (needsSpace) output += ' '
    }
    output += chunk
    previousWasFormula = formula
  }
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const collapsed = escapeUnescapedDollars(node.textContent ?? '').replace(/\s+/g, ' ')
      append(collapsed, false)
      return
    }
    if (node.nodeType !== 1) return
    const element = node as Element
    if (element.tagName.toLowerCase() === 'eq') {
      const latex = (element.textContent ?? '').trim()
      if (latex) append(`$${latex}$`, true)
      return
    }
    Array.from(node.childNodes).forEach(walk)
  }
  Array.from(cell.childNodes).forEach(walk)
  return output.replace(/^ +| +$/g, '')
}

function textPreview(text: string): string {
  return text.length > 120 ? `${text.slice(0, 120)}...` : text
}

function normalizeSkipWordThreshold(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.tableSkipWordThreshold
  return Math.max(0, Math.floor(value ?? DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.tableSkipWordThreshold))
}

export function createPaperReaderTableCellTranslationId(
  blockId: string,
  rowIndex: number,
  columnIndex: number,
): string {
  return `${blockId}:cell:${rowIndex}:${columnIndex}`
}

function shouldTranslateTableCell(
  text: string,
  rowIndex: number,
  columnIndex: number,
  settings: PaperReaderTranslationSettings,
): boolean {
  if (!text) return false
  if (settings.forceTranslateTableHeaderEdges && (rowIndex === 0 || columnIndex === 0)) return true
  return countEnglishWhitespaceWords(text) > settings.tableSkipWordThreshold
}

export function extractPaperReaderTableCellTranslationBlocks(
  block: MineruLayoutBlock,
  onSkip?: (skip: PaperReaderTranslationSkipLog) => void,
  options: PaperReaderTableTranslationOptions = {},
): PaperReaderTableCellTranslationBlock[] {
  if (block.type !== 'table') return []
  const settings: PaperReaderTranslationSettings = {
    ...DEFAULT_PAPER_READER_TRANSLATION_SETTINGS,
    translateTables: options.translateTables ?? DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.translateTables,
    tableSkipWordThreshold: normalizeSkipWordThreshold(options.tableSkipWordThreshold),
    forceTranslateTableHeaderEdges:
      options.forceTranslateTableHeaderEdges ??
      DEFAULT_PAPER_READER_TRANSLATION_SETTINGS.forceTranslateTableHeaderEdges,
  }
  if (!settings.translateTables) {
    onSkip?.({ id: block.id, type: block.type, reason: 'table_translation_disabled' })
    return []
  }
  if (!block.html?.trim()) {
    onSkip?.({ id: block.id, type: block.type, reason: 'table_missing_html' })
    return []
  }

  const Parser = getDomParser()
  if (!Parser) {
    onSkip?.({ id: block.id, type: block.type, reason: 'dom_parser_unavailable' })
    return []
  }

  const document = new Parser().parseFromString(block.html, 'text/html')
  const rows = Array.from(document.querySelectorAll('tr'))
  if (rows.length === 0) {
    onSkip?.({ id: block.id, type: block.type, reason: 'table_missing_rows' })
    return []
  }

  const translationBlocks: PaperReaderTableCellTranslationBlock[] = []
  rows.forEach((row, rowIndex) => {
    Array.from(row.querySelectorAll('th,td')).forEach((cell, columnIndex) => {
      const text = normalizeCellText(cell.textContent ?? '')
      const id = createPaperReaderTableCellTranslationId(block.id, rowIndex, columnIndex)
      if (!shouldTranslateTableCell(text, rowIndex, columnIndex, settings)) {
        onSkip?.({
          id,
          type: `${block.type}-cell`,
          reason: text ? 'table_cell_below_word_threshold' : 'empty_table_cell',
          textPreview: textPreview(text),
          rowIndex,
          columnIndex,
        })
        return
      }
      translationBlocks.push({
        id,
        text: buildTableCellTranslationText(cell),
        rowIndex,
        columnIndex,
      })
    })
  })

  return translationBlocks
}

export function annotatePaperReaderTableHtmlCells(html: string, blockId: string): string {
  const Parser = getDomParser()
  if (!Parser) return html

  const document = new Parser().parseFromString(`<div>${html}</div>`, 'text/html')
  document.querySelectorAll('tr').forEach((row, rowIndex) => {
    row.querySelectorAll('th,td').forEach((cell, columnIndex) => {
      cell.setAttribute(
        'data-mineru-table-cell-id',
        createPaperReaderTableCellTranslationId(blockId, rowIndex, columnIndex),
      )
    })
  })

  return document.body.innerHTML
}
