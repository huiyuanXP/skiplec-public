import { expandPaperReaderTable } from './paperReaderTableGrid'

/** Convert a MinerU table block's sanitized HTML into an RFC 4180 CSV string. */
export function tableHtmlToCsv(html: string): string {
  if (!html.trim()) return ''
  const parser = new DOMParser()
  const document = parser.parseFromString(html, 'text/html')
  return expandPaperReaderTable(document)
    .map((row) =>
      row
        .map((gridCell) => {
          const text = (gridCell?.cell.textContent ?? '').replace(/\s+/g, ' ').trim()
          return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
        })
        .join(','),
    )
    .join('\n')
}
