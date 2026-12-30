import React, { useEffect, useRef, useState } from 'react'
import ReactDOM from 'react-dom/client'
import MarkdownRenderer from '../frontend/components/MarkdownRenderer'
import { SidebarPdfViewer } from '../frontend/components/SidebarPdfViewer/SidebarPdfViewer'
import citationNavigationNote from '../backend/tests/fixtures/citation-navigation-note.md?raw'
import '../frontend/index.css'

const root = document.getElementById('root')
const smallPdfUrl = new URL('../backend/tests/fixtures/sample-slides.pdf', import.meta.url).href
// `?largePages=<count>` shows a PDF of that many pages, served by the smoke, and adds a citation of its last page.
// `?panelWidth=<pixels>` narrows the PDF column; by default it fills the width left of the note.
// `?startPage=<page>` opens the PDF with that page as the initial jump request.
// Dispatching `pdf-smoke-reload` on `window` with `{ pages?, url? }` remounts the viewer to load its PDF again,
// so load-failure checks run several fresh document loads without reloading the whole page.
const search = new URLSearchParams(window.location.search)
const largePages = Number(search.get('largePages'))
const requestedPanelWidth = Number(search.get('panelWidth'))
const requestedStartPage = Number(search.get('startPage'))
const pdfColumn = requestedPanelWidth > 0 ? `${requestedPanelWidth}px` : 'minmax(0, 1fr)'
const initialPageCount = largePages || 4
const initialPdfUrl = largePages ? '/large-smoke.pdf' : smallPdfUrl

function noteWithLastPages(pageCount: number) {
  const thirdFromLastPage = pageCount - 2
  return `${citationNavigationNote}\n\nThird-from-last <span data-citation="" data-hash="be1eb014" data-page="${thirdFromLastPage}" data-label="p.${thirdFromLastPage}"></span> and last <span data-citation="" data-hash="be1eb014" data-page="${pageCount}" data-label="p.${pageCount}"></span>.`
}

if (!root) {
  throw new Error('PDF smoke root element is missing')
}

export function CitationPdfSmoke() {
  const requestIdRef = useRef(0)
  const [jumpRequest, setJumpRequest] = useState<{ page: number; requestId: number } | null>(
    requestedStartPage > 0 ? { page: requestedStartPage, requestId: 0 } : null,
  )
  const [source, setSource] = useState({
    pages: initialPageCount,
    url: initialPdfUrl,
    lastPageNote: Boolean(largePages),
    revision: 0,
  })

  useEffect(() => {
    const handleCitationJump = (event: Event) => {
      const detail = (event as CustomEvent<{ hash?: string; page?: number }>).detail
      if (detail?.hash !== 'be1eb014') return
      requestIdRef.current += 1
      setJumpRequest({ page: Number(detail.page) || 1, requestId: requestIdRef.current })
    }
    const handleReload = (event: Event) => {
      const detail = (event as CustomEvent<{ pages?: number; url?: string }>).detail
      setSource((previous) => {
        const pages = typeof detail?.pages === 'number' && detail.pages > 0 ? detail.pages : previous.pages
        const url = typeof detail?.url === 'string' && detail.url.length > 0 ? detail.url : previous.url
        return {
          pages,
          url,
          lastPageNote: previous.lastPageNote || detail?.pages !== undefined,
          revision: previous.revision + 1,
        }
      })
    }

    window.addEventListener('citation-jump', handleCitationJump)
    window.addEventListener('pdf-smoke-reload', handleReload)
    return () => {
      window.removeEventListener('citation-jump', handleCitationJump)
      window.removeEventListener('pdf-smoke-reload', handleReload)
    }
  }, [])

  return (
    <main
      style={{
        display: 'grid',
        gridTemplateColumns: `360px ${pdfColumn}`,
        gap: '24px',
        height: '800px',
        width: '1100px',
      }}
    >
      <section aria-label="Imported citation test note" style={{ padding: '24px', overflow: 'auto' }}>
        <MarkdownRenderer
          content={source.lastPageNote ? noteWithLastPages(source.pages) : citationNavigationNote}
          baseImagePath="/fixtures/"
          pdfEntries={[
            {
              hash: 'be1eb014',
              originalName: 'sample-slides.pdf',
              hashName: 'be1eb014.pdf',
              pages: source.pages,
            },
          ]}
        />
      </section>
      <SidebarPdfViewer key={source.revision} pdfUrl={source.url} jumpRequest={jumpRequest} />
    </main>
  )
}

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <CitationPdfSmoke />
  </React.StrictMode>,
)
