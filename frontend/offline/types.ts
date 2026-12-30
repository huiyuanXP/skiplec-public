export interface OfflinePdf {
  hash: string
  name: string
  pages: number
  aliases?: string[]
  data?: string
  file?: string
  pageOffset?: number
}

export interface OfflineNoteData {
  kind?: 'note'
  title: string
  content: string
  pdfs: OfflinePdf[]
  images: Record<string, string>
  bundleId?: string
  indexFile?: string
  htmlFile?: string
  catalog?: OfflineIndexData['notes']
}

export interface OfflineIndexData {
  kind: 'index'
  bundleId: string
  copyright: boolean
  notes: Array<{
    title: string
    htmlFile: string
    pdfFile: string
    content: string
    pdfText?: string
    pdfPages?: number
    pdfPageTexts?: string[]
  }>
}
