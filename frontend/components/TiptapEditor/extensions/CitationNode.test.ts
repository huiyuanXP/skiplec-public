import { describe, expect, it } from 'vitest'
import { resolveCitationPreviewPage } from './CitationNode'

describe('resolveCitationPreviewPage', () => {
  it('maps hash and local page to global preview page across multiple PDFs', () => {
    const pdfEntries = [
      { hash: 'h1', pages: 2 },
      { hash: 'h2', pages: 3 },
      { hash: 'h3', pages: 1 },
    ]

    expect(resolveCitationPreviewPage('h1', 2, pdfEntries)).toBe(2)
    expect(resolveCitationPreviewPage('h2', 1, pdfEntries)).toBe(3)
    expect(resolveCitationPreviewPage('h2', 3, pdfEntries)).toBe(5)
    expect(resolveCitationPreviewPage('h3', 1, pdfEntries)).toBe(6)
  })

  it('falls back to the given page when hash is unknown', () => {
    const pdfEntries = [{ hash: 'h1', pages: 2 }]
    expect(resolveCitationPreviewPage('missing', 4, pdfEntries)).toBe(4)
  })

  it('maps a kept citation old hash alias to the replaced PDF page in a multi-PDF note', () => {
    const pdfEntries = [
      { hash: 'appendix', pages: 2 },
      { hash: 'newSlides', pages: 3, aliases: ['oldSlides'] },
    ]

    expect(resolveCitationPreviewPage('oldSlides', 2, pdfEntries)).toBe(4)
    expect(resolveCitationPreviewPage('newSlides', 2, pdfEntries)).toBe(4)
  })
})
