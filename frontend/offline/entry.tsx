import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { FileText, BookOpen } from 'lucide-react'
import { GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist'
import { MarkdownRenderer } from '../components/MarkdownRenderer'
import { resolveCitationPdfEntry } from '../components/TiptapEditor/extensions/CitationNode'
import { SidebarPdfViewer } from '../components/SidebarPdfViewer/SidebarPdfViewer'
import { PdfSwitcher } from '../components/SidebarPdfViewer/PdfSwitcher'
import { Tooltip } from '../components/ui/Tooltip'
import { PROJECT_URL } from './help'
import { PDF_WORKER_URL } from './pdfWorker'
import { decodeBase64, getDocument, normalizeUnicode } from './pdfjs'
import type { OfflineIndexData, OfflineNoteData, OfflinePdf } from './types'
import {
  readOfflinePdf,
  beginOfflinePdfImport,
  saveOfflinePdf,
  getOfflinePdfSaveMode,
  validateOfflinePdf,
} from './pdfStorage'
import { extractPdfPageTexts, renderOfflineIndex } from './index'
import { offlineSearchText } from './searchText'
import { contentLabel } from '../lib/contentLabel'
import '../index.css'
import './reader.css'

GlobalWorkerOptions.workerSrc = PDF_WORKER_URL

type LoadPdf = (hash: string) => Promise<PDFDocumentProxy> | undefined
type SearchScope = 'notes' | 'pdf' | 'global'

function PdfThumbnail({ hash, page, loadPdf }: { hash: string; page: number; loadPdf: LoadPdf }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    setError(false)
    let disposed = false
    let cancel: (() => void) | undefined
    async function render() {
      const document = await loadPdf(hash)
      if (!document) {
        if (!disposed) setError(true)
        return
      }
      if (disposed || !canvas.current) return
      const pdfPage = await document.getPage(Math.max(1, Math.min(page, document.numPages)))
      if (disposed || !canvas.current) return
      const viewport = pdfPage.getViewport({ scale: 260 / pdfPage.getViewport({ scale: 1 }).width })
      const context = canvas.current.getContext('2d')
      if (!context) return
      canvas.current.width = viewport.width
      canvas.current.height = viewport.height
      const task = pdfPage.render({ canvasContext: context, viewport })
      cancel = () => task.cancel()
      await task.promise
    }
    void render().catch(() => {
      if (!disposed) setError(true)
    })
    return () => {
      disposed = true
      cancel?.()
    }
  }, [hash, page, loadPdf])
  return error ? (
    <p>此页预览暂不可用</p>
  ) : (
    <canvas ref={canvas} aria-label={`PDF page ${page} preview`} className="citation-preview-image" />
  )
}

// PDFs merged into one file share replacement state, so notices are scoped by file.
function pdfScope(pdf?: OfflineNoteData['pdfs'][number]): string | null {
  return pdf ? (pdf.file ?? pdf.hash) : null
}

export function OfflineReader({ data }: { data: OfflineNoteData }) {
  const [activeHash, setActiveHash] = useState(() => {
    const hash = new URLSearchParams(window.location.search).get('hash')
    return (hash ? resolveCitationPdfEntry(hash, data.pdfs)?.hash : undefined) ?? data.pdfs[0]?.hash ?? ''
  })
  const [split, setSplit] = useState(43)
  const [jumpRequest, setJumpRequest] = useState<{ page: number; requestId: number } | null>(() => {
    const page = Number(new URLSearchParams(window.location.search).get('page'))
    return Number.isInteger(page) && page > 0 ? { page, requestId: 0 } : null
  })
  const frameRef = useRef<HTMLDivElement>(null)
  const requestId = useRef(0)
  const [urls, setUrls] = useState<Record<string, string>>({})
  // An import notice belongs to the imported file; a null scope applies to every PDF tab.
  const [pdfError, setPdfError] = useState<{ message: string; scope: string | null } | null>(null)
  const [pdfStatuses, setPdfStatuses] = useState<Record<string, 'disk' | 'session' | 'pending'>>({})
  const importingPdf = useRef(false)
  const [isLoadingPdf, setIsLoadingPdf] = useState(false)
  const [query, setQuery] = useState(() => new URLSearchParams(window.location.search).get('q') ?? '')
  const [searchScope, setSearchScope] = useState<SearchScope>(() => {
    const parameters = new URLSearchParams(window.location.search)
    return parameters.get('scope') === 'pdf' || Number(parameters.get('page')) > 0 ? 'pdf' : 'notes'
  })
  const [catalogPageTexts, setCatalogPageTexts] = useState<Record<string, string[]>>({})
  const [catalogPageOrigins, setCatalogPageOrigins] = useState<Record<string, Array<{ hash: string; page: number }>>>(
    {},
  )
  const [isSearchingCatalog, setIsSearchingCatalog] = useState(false)
  const linkedPdfSearch = useRef({
    page: Number(new URLSearchParams(window.location.search).get('page')),
    query: (new URLSearchParams(window.location.search).get('q') ?? '').trim().toLocaleLowerCase(),
  })
  const [searchCount, setSearchCount] = useState(0)
  const [currentMatch, setCurrentMatch] = useState(0)
  const [pdfMatches, setPdfMatches] = useState<Array<{ hash: string; page: number }>>([])
  const [resultsCollapsed, setResultsCollapsed] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLElement>(null)
  const pdfBodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', focusSearch)
    return () => window.removeEventListener('keydown', focusSearch)
  }, [])
  const [pdfSearchStatus, setPdfSearchStatus] = useState('')
  const noteRef = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLInputElement>(null)
  const ownedUrls = useRef<Record<string, string>>({})
  const documents = useRef(new Map<string, ReturnType<typeof getDocument>>())
  const pdfEntries = useMemo(() => data.pdfs.map((pdf) => ({ ...pdf, originalName: pdf.name })), [data.pdfs])
  const activePdf = activeHash ? resolveCitationPdfEntry(activeHash, data.pdfs) : data.pdfs[0]
  const expectedPages = useCallback(
    (pdf: OfflinePdf) => {
      const sources = data.pdfs.filter((item) => (pdf.file ? item.file === pdf.file : item.hash === pdf.hash))
      return sources.some((source) => source.pages <= 0)
        ? 0
        : Math.max(...sources.map((source) => (source.pageOffset ?? 0) + source.pages))
    },
    [data.pdfs],
  )

  const installUrls = useCallback((next: Record<string, string>) => {
    const retained = new Set(Object.values(next))
    Object.values(ownedUrls.current).forEach((url) => {
      if (!retained.has(url)) {
        URL.revokeObjectURL(url)
        void documents.current.get(url)?.destroy()
        documents.current.delete(url)
      }
    })
    ownedUrls.current = next
    setUrls(next)
  }, [])

  useEffect(() => {
    let disposed = false
    const created: string[] = []
    installUrls({})
    const files = new Map<string, Promise<string | undefined>>()
    const load = async (pdf: OfflinePdf): Promise<string | undefined> => {
      let blob: Blob | undefined
      if (pdf.data) blob = new Blob([decodeBase64(pdf.data)], { type: 'application/pdf' })
      else if (pdf.file) {
        if (data.bundleId) {
          try {
            blob = await readOfflinePdf(data.bundleId, pdf.file)
            if (blob && !disposed) {
              const mode = await getOfflinePdfSaveMode(data.bundleId, pdf.file)
              if (mode && !disposed)
                setPdfStatuses((current) => ({
                  ...current,
                  ...Object.fromEntries(
                    data.pdfs
                      .filter((source) => source.file === pdf.file)
                      .map((source) => [source.hash, current[source.hash] ?? mode]),
                  ),
                }))
            }
          } catch {
            /* The picker also works with temporary browser storage. */
          }
        }
        if (!blob && /^https?:$/.test(window.location.protocol)) {
          try {
            const response = await fetch(new URL(pdf.file, window.location.href))
            if (response.ok) {
              const candidate = await response.blob()
              await validateOfflinePdf(candidate, expectedPages(pdf))
              blob = candidate
            }
          } catch {
            /* Show the local PDF picker below. */
          }
        }
      }
      if (!blob || disposed) return
      const url = URL.createObjectURL(blob)
      created.push(url)
      return url
    }
    void Promise.all(
      data.pdfs.map(async (pdf) => {
        const key = pdf.data ? pdf.hash : (pdf.file ?? pdf.hash)
        if (!files.has(key)) files.set(key, load(pdf))
        return [pdf.hash, await files.get(key)] as const
      }),
    )
      .then((entries) => {
        if (disposed) return
        const next = {
          ...Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => !!entry[1])),
          ...ownedUrls.current,
        }
        const retained = new Set(Object.values(next))
        created.forEach((url) => {
          if (!retained.has(url)) URL.revokeObjectURL(url)
        })
        installUrls(next)
      })
      .catch(() => {
        if (!disposed) setPdfError({ message: '请选择对应 PDF / Please choose the matching PDF', scope: null })
      })
    return () => {
      disposed = true
      created.forEach((url) => URL.revokeObjectURL(url))
    }
  }, [data.pdfs, data.bundleId, installUrls, expectedPages])

  useEffect(
    () => () => {
      Object.values(ownedUrls.current).forEach((url) => URL.revokeObjectURL(url))
      documents.current.forEach((task) => {
        void task.destroy()
      })
    },
    [],
  )

  const acceptPdf = async (file?: File) => {
    if (!file || !activePdf || importingPdf.current) return
    const target = data.bundleId && activePdf.file ? beginOfflinePdfImport(data.bundleId) : undefined
    importingPdf.current = true
    // A citation or search jump made while the import runs must win over the post-import first-page jump.
    const jumpBeforeImport = requestId.current
    const importScope = pdfScope(activePdf)
    setPdfError(null)
    setIsLoadingPdf(true)
    try {
      await validateOfflinePdf(file, expectedPages(activePdf))
      let mode: 'disk' | 'session' | 'pending' = 'pending'
      if (data.bundleId && activePdf.file && target) {
        try {
          mode = await saveOfflinePdf(data.bundleId, activePdf.file, file, target)
        } catch {
          mode = 'pending'
        }
      }
      const url = URL.createObjectURL(file)
      const next = { ...ownedUrls.current }
      data.pdfs.forEach((pdf) => {
        if (activePdf.file ? pdf.file === activePdf.file : pdf.hash === activePdf.hash) next[pdf.hash] = url
      })
      installUrls(next)
      setPdfStatuses((current) => ({
        ...current,
        ...Object.fromEntries(
          data.pdfs
            .filter((pdf) => (activePdf.file ? pdf.file === activePdf.file : pdf.hash === activePdf.hash))
            .map((pdf) => [pdf.hash, mode]),
        ),
      }))
      if (requestId.current === jumpBeforeImport) {
        setActiveHash(activePdf.hash)
        setJumpRequest({ page: (activePdf.pageOffset ?? 0) + 1, requestId: ++requestId.current })
      }
      if (mode === 'pending')
        setPdfError({
          message: 'PDF 已加载；浏览器存储受限，下次打开时请重新选择。 / PDF loaded; choose it again next time.',
          scope: importScope,
        })
    } catch (error) {
      setPdfError({
        message: error instanceof Error ? error.message : 'PDF 加载失败，请重新选择 / Please choose the PDF again',
        scope: importScope,
      })
    } finally {
      importingPdf.current = false
      setIsLoadingPdf(false)
      if (pickerRef.current) pickerRef.current.value = ''
    }
  }

  useEffect(() => {
    const handleJump = (event: Event) => {
      const { hash, page } = (event as CustomEvent<{ hash: string; page: number }>).detail
      const pdf = (hash ? resolveCitationPdfEntry(hash, data.pdfs) : undefined) ?? (!hash ? data.pdfs[0] : undefined)
      if (!pdf || !Number.isFinite(page) || page < 1) return
      setActiveHash(pdf.hash)
      setJumpRequest({
        page: (pdf.pageOffset ?? 0) + Math.min(Math.floor(page), pdf.pages || page),
        requestId: ++requestId.current,
      })
    }
    window.addEventListener('citation-jump', handleJump)
    return () => window.removeEventListener('citation-jump', handleJump)
  }, [data.pdfs])

  const loadPdf = useCallback(
    (hash: string) => {
      const pdf = (hash ? resolveCitationPdfEntry(hash, data.pdfs) : undefined) ?? (!hash ? data.pdfs[0] : undefined)
      const url = pdf && ownedUrls.current[pdf.hash]
      if (!url) return
      if (!documents.current.has(url)) documents.current.set(url, getDocument({ url }))
      const task = documents.current.get(url)
      if (!task) return
      void task.promise.catch(() => {
        if (documents.current.get(url) === task) {
          documents.current.delete(url)
          void task.destroy()
        }
      })
      return task.promise
    },
    [data.pdfs],
  )
  const renderCitationPreview = useCallback(
    (hash: string, page: number) => {
      const pdf = (hash ? resolveCitationPdfEntry(hash, data.pdfs) : undefined) ?? (!hash ? data.pdfs[0] : undefined)
      return <PdfThumbnail hash={pdf?.hash ?? hash} page={(pdf?.pageOffset ?? 0) + page} loadPdf={loadPdf} />
    },
    [data.pdfs, loadPdf],
  )

  useEffect(() => {
    const root = noteRef.current
    if (!root) return
    root.querySelectorAll('mark.offline-search-hit').forEach((mark) => mark.replaceWith(...mark.childNodes))
    root.normalize()
    const term = searchScope === 'pdf' ? '' : query.trim().toLocaleLowerCase()
    let count = 0
    let first: HTMLElement | undefined
    if (term) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      const nodes: Text[] = []
      while (walker.nextNode()) {
        const node = walker.currentNode as Text
        if (!node.parentElement?.closest('script, style, button, .katex, .citation-preview')) nodes.push(node)
      }
      nodes.forEach((node) => {
        const text = node.textContent ?? ''
        const lower = text.toLocaleLowerCase()
        let offset = 0
        let found = lower.indexOf(term)
        if (found < 0) return
        const fragment = document.createDocumentFragment()
        while (found >= 0) {
          fragment.append(text.slice(offset, found))
          const mark = document.createElement('mark')
          mark.className = 'offline-search-hit'
          mark.textContent = text.slice(found, found + term.length)
          fragment.append(mark)
          first ??= mark
          count += 1
          offset = found + term.length
          found = lower.indexOf(term, offset)
        }
        fragment.append(text.slice(offset))
        node.replaceWith(fragment)
      })
    }
    setSearchCount(count)
    setCurrentMatch(0)
    first?.classList.add('offline-search-current')
    first?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [query, data.content, searchScope])

  useEffect(() => {
    let disposed = false
    setPdfSearchStatus('')
    setPdfMatches([])
    setCurrentMatch(0)
    const term = query.trim().toLocaleLowerCase()
    if (!term || searchScope !== 'pdf') return
    const timer = window.setTimeout(() => {
      void (async () => {
        const visited = new Set<string>()
        const matches: Array<{ hash: string; page: number }> = []
        for (const pdf of data.pdfs) {
          const url = urls[pdf.hash]
          if (!url || visited.has(url)) continue
          visited.add(url)
          const document = await loadPdf(pdf.hash)
          if (!document || disposed) return
          for (let page = 1; page <= document.numPages; page += 1) {
            const text = await (await document.getPage(page)).getTextContent()
            if (disposed) return
            if (
              text.items
                .map((item) => ('str' in item ? item.str : ''))
                .join(' ')
                .toLocaleLowerCase()
                .includes(term)
            ) {
              const source =
                data.pdfs.find(
                  (item) =>
                    urls[item.hash] === url &&
                    page > (item.pageOffset ?? 0) &&
                    page <= (item.pageOffset ?? 0) + item.pages,
                ) ?? pdf
              matches.push({ hash: source.hash, page })
            }
          }
        }
        if (disposed) return
        setPdfMatches(matches)
        if (matches.length) {
          const linked = linkedPdfSearch.current
          const linkedIndex = linked.query === term ? matches.findIndex((match) => match.page === linked.page) : -1
          const index = linkedIndex >= 0 ? linkedIndex : 0
          setCurrentMatch(index)
          setActiveHash(matches[index].hash)
          setJumpRequest({ page: matches[index].page, requestId: ++requestId.current })
          return
        }
        setPdfSearchStatus(
          visited.size ? '0 处匹配 / No matches' : '选择 PDF 后可搜索原文 / Choose a PDF to search its text',
        )
      })().catch(() => {
        if (!disposed) setPdfSearchStatus('选择 PDF 后可搜索原文 / Choose a PDF to search its text')
      })
    }, 180)
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [query, searchScope, data.pdfs, urls, loadPdf])
  useEffect(() => {
    const root = pdfBodyRef.current
    if (!root) return
    const term = searchScope === 'pdf' ? query.trim().toLocaleLowerCase() : ''
    const currentPage = pdfMatches[currentMatch]?.page
    const restore = () => {
      const parents = new Set<HTMLElement>()
      root.querySelectorAll('mark.offline-pdf-hit').forEach((mark) => {
        const parent = mark.parentElement
        if (parent) parents.add(parent)
        mark.replaceWith(...mark.childNodes)
      })
      parents.forEach((parent) => parent.normalize())
    }
    const highlight = () => {
      observer.disconnect()
      restore()
      if (term)
        root.querySelectorAll<HTMLElement>('.textLayer').forEach((layer) => {
          const spans = Array.from(layer.querySelectorAll<HTMLElement>('span[role="presentation"]'))
          const texts = spans.map((span) => normalizeUnicode(span.textContent ?? ''))
          const text = texts.join(' ').toLocaleLowerCase()
          const matches: number[] = []
          let found = text.indexOf(term)
          while (found >= 0) {
            matches.push(found)
            found = text.indexOf(term, found + term.length)
          }
          let start = 0
          spans.forEach((span, index) => {
            const original = texts[index]
            const fragment = document.createDocumentFragment()
            let offset = 0
            matches.forEach((position) => {
              const from = Math.max(0, position - start)
              const to = Math.min(original.length, position + term.length - start)
              if (to <= from) return
              fragment.append(original.slice(offset, from))
              const mark = document.createElement('mark')
              mark.className = 'offline-pdf-hit'
              if (layer.closest<HTMLElement>('.page')?.dataset.pageNumber === String(currentPage))
                mark.classList.add('offline-search-current')
              mark.textContent = original.slice(from, to)
              fragment.append(mark)
              offset = to
            })
            if (offset) {
              fragment.append(original.slice(offset))
              span.replaceChildren(fragment)
            }
            start += original.length + 1
          })
        })
      observer.observe(root, { childList: true, subtree: true })
    }
    const observer = new MutationObserver(highlight)
    highlight()
    return () => {
      observer.disconnect()
      restore()
    }
  }, [query, searchScope, pdfMatches, currentMatch, activeHash])

  const catalog = useMemo(
    () =>
      data.catalog ?? [
        {
          title: data.title,
          htmlFile: data.htmlFile ?? decodeURIComponent(window.location.pathname.split('/').pop() || 'notes.html'),
          pdfFile: data.pdfs[0]?.file ?? '',
          content: data.content,
        },
      ],
    [data.catalog, data.title, data.content, data.htmlFile, data.pdfs],
  )

  useEffect(() => {
    if (searchScope !== 'global') return
    let disposed = false
    setIsSearchingCatalog(true)
    void Promise.all(
      catalog.map(async (note) => {
        let cached: Blob | undefined
        if (data.bundleId && note.pdfFile) {
          try {
            cached = await readOfflinePdf(data.bundleId, note.pdfFile)
          } catch {
            /* Use the PDF already loaded in this page. */
          }
        }
        if (cached) {
          try {
            return { file: note.pdfFile, pages: await extractPdfPageTexts(cached), origins: undefined }
          } catch {
            /* Keep the embedded search catalog available. */
          }
        }
        const pages: string[] = []
        const origins: Array<{ hash: string; page: number }> = []
        const visited = new Set<string>()
        for (const source of data.pdfs) {
          if (data.catalog && source.file !== note.pdfFile) continue
          const url = urls[source.hash]
          if (!url || visited.has(url)) continue
          visited.add(url)
          try {
            const pdf = await loadPdf(source.hash)
            if (!pdf || disposed) return
            for (let page = 1; page <= pdf.numPages; page++) {
              if (disposed) return
              const content = await (await pdf.getPage(page)).getTextContent()
              pages.push(content.items.map((item) => ('str' in item ? item.str : '')).join(' '))
              origins.push({ hash: source.hash, page })
            }
          } catch {
            /* Other loaded PDFs remain searchable. */
          }
        }
        return pages.length ? { file: note.pdfFile, pages, origins: data.catalog ? undefined : origins } : undefined
      }),
    ).then((entries) => {
      if (disposed) return
      const loaded = entries.filter(
        (
          entry,
        ): entry is { file: string; pages: string[]; origins: Array<{ hash: string; page: number }> | undefined } =>
          !!entry,
      )
      setCatalogPageTexts(Object.fromEntries(loaded.map((entry) => [entry.file, entry.pages])))
      setCatalogPageOrigins(
        Object.fromEntries(loaded.flatMap((entry) => (entry.origins ? [[entry.file, entry.origins]] : []))),
      )
      setIsSearchingCatalog(false)
    })
    return () => {
      disposed = true
    }
  }, [searchScope, catalog, data.bundleId, data.catalog, data.pdfs, urls, loadPdf])

  const catalogText = useMemo(
    () => new Map(catalog.map((note) => [note.htmlFile, offlineSearchText(note.content)])),
    [catalog],
  )

  const globalResults = useMemo(() => {
    const term = query.trim().toLocaleLowerCase()
    if (!term || searchScope !== 'global') return []
    const results: Array<{ title: string; kind: string; href: string; snippet: string }> = []
    const add = (note: OfflineIndexData['notes'][number], kind: string, text: string, page?: number, hash?: string) => {
      const parameters = new URLSearchParams({ q: query.trim() })
      if (page) parameters.set('page', String(page))
      if (hash) parameters.set('hash', hash)
      if (!page && kind === '课件') parameters.set('scope', 'pdf')
      const position = Math.max(0, text.toLocaleLowerCase().indexOf(term) - 50)
      results.push({
        title: note.title,
        kind,
        href: `${encodeURIComponent(note.htmlFile)}?${parameters}`,
        snippet: text.slice(position, position + 160),
      })
    }
    catalog.forEach((note) => {
      const content = catalogText.get(note.htmlFile) ?? ''
      if (`${note.title}\n${content}`.toLocaleLowerCase().includes(term)) add(note, '笔记', content)
      const pages = catalogPageTexts[note.pdfFile] ?? note.pdfPageTexts
      if (pages)
        pages.forEach((text, index) => {
          if (text.toLocaleLowerCase().includes(term)) {
            const origin = catalogPageOrigins[note.pdfFile]?.[index]
            add(note, `课件 · 第 ${origin?.page ?? index + 1} 页`, text, origin?.page ?? index + 1, origin?.hash)
          }
        })
      else if (note.pdfText?.toLocaleLowerCase().includes(term)) add(note, '课件', note.pdfText)
    })
    return results
  }, [query, searchScope, catalog, catalogPageTexts, catalogPageOrigins, catalogText])

  useEffect(() => {
    if (searchScope === 'global') setCurrentMatch(0)
    setResultsCollapsed(false)
  }, [query, searchScope])

  const matchCount =
    searchScope === 'global' ? globalResults.length : searchScope === 'pdf' ? pdfMatches.length : searchCount
  const moveMatch = (direction: number) => {
    if (!matchCount) return
    const next = (currentMatch + direction + matchCount) % matchCount
    setCurrentMatch(next)
    if (searchScope === 'pdf') {
      setActiveHash(pdfMatches[next].hash)
      setJumpRequest({ page: pdfMatches[next].page, requestId: ++requestId.current })
    } else if (searchScope === 'global') {
      setResultsCollapsed(false)
    }
  }

  useEffect(() => {
    if (searchScope === 'notes') {
      const marks = noteRef.current?.querySelectorAll<HTMLElement>('mark.offline-search-hit')
      marks?.forEach((mark, index) => mark.classList.toggle('offline-search-current', index === currentMatch))
      marks?.[currentMatch]?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    } else if (searchScope === 'global' && !resultsCollapsed) {
      resultsRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
    }
  }, [currentMatch, searchScope, resultsCollapsed, globalResults])

  const resolveImageSource = useCallback(
    (source: string) => {
      if (/^data:image\/(?:png|jpe?g|gif|webp|svg\+xml);/i.test(source)) return source
      const key = source.replace(/^\.?\//, '')
      const embedded = data.images[source] ?? data.images[key]
      return embedded?.startsWith('data:image/') ? embedded : undefined
    },
    [data.images],
  )
  const resize = (clientX: number) => {
    const bounds = frameRef.current?.getBoundingClientRect()
    if (bounds) setSplit(Math.min(70, Math.max(25, ((clientX - bounds.left) / bounds.width) * 100)))
  }

  return (
    <main className="offline-reader">
      <header className="offline-header">
        <a className="offline-brand" href={PROJECT_URL} aria-label="Skiplec Notes">
          sl<span>Skiplec Notes</span>
        </a>
        <div className="offline-header-actions">
          {data.indexFile && (
            <a className="offline-index-link" href={data.indexFile}>
              返回索引 / Index
            </a>
          )}
        </div>
      </header>
      <div className="offline-title">
        <h1 {...contentLabel(data.title)}>{data.title}</h1>
        <span>HTML Notes</span>
      </div>
      <form
        className="offline-search-bar"
        role="search"
        onSubmit={(event) => {
          event.preventDefault()
          setResultsCollapsed(false)
          if (searchScope === 'notes')
            noteRef.current
              ?.querySelector<HTMLElement>('mark.offline-search-current')
              ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
        }}
      >
        <label htmlFor="offline-reader-search">关键词搜索</label>
        <input
          id="offline-reader-search"
          ref={searchRef}
          type="search"
          aria-label="搜索笔记和 PDF"
          placeholder={
            searchScope === 'global'
              ? '搜索全部笔记与课件 / Search library'
              : searchScope === 'pdf'
                ? '搜索当前课件 / Search PDF'
                : '搜索笔记 / Search notes'
          }
          value={query}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              moveMatch(event.key === 'ArrowDown' ? 1 : -1)
            }
          }}
          onChange={(event) => {
            linkedPdfSearch.current.page = 0
            setQuery(event.target.value)
          }}
        />
        <select
          aria-label="搜索范围 / Search scope"
          value={searchScope}
          onChange={(event) => setSearchScope(event.target.value as SearchScope)}
        >
          <option value="notes">笔记 / Notes</option>
          <option value="pdf">课件 / PDF</option>
          <option value="global">全局(课件+笔记)</option>
        </select>
        <button type="submit">搜索</button>
        {query.trim() && (
          <span role="status">
            {searchScope === 'global'
              ? `${globalResults.length} 条结果${isSearchingCatalog ? ' · 读取课件…' : ''}`
              : searchScope === 'pdf'
                ? pdfMatches.length
                  ? `${currentMatch + 1} / ${pdfMatches.length} 页匹配 · 第 ${pdfMatches[currentMatch]?.page} 页`
                  : pdfSearchStatus || '正在查找…'
                : `${searchCount ? currentMatch + 1 : 0} / ${searchCount} 处匹配`}
          </span>
        )}
        {query.trim() && (
          <>
            <button type="button" disabled={!matchCount} onClick={() => moveMatch(-1)}>
              上一条
            </button>
            <button type="button" disabled={!matchCount} onClick={() => moveMatch(1)}>
              下一条
            </button>
            <button
              type="button"
              onClick={() => {
                linkedPdfSearch.current.page = 0
                setQuery('')
                searchRef.current?.focus()
              }}
            >
              清除
            </button>
            {searchScope === 'global' && (
              <button
                type="button"
                aria-expanded={!resultsCollapsed}
                onClick={() => setResultsCollapsed((collapsed) => !collapsed)}
              >
                {resultsCollapsed ? '展开结果' : '收起结果'}
              </button>
            )}
          </>
        )}
      </form>
      {searchScope === 'global' && query.trim() && !resultsCollapsed && (
        <section ref={resultsRef} className="offline-global-results" aria-label="全局搜索结果 / Global search results">
          {globalResults.map((result, index) => (
            <a
              key={`${result.href}/${result.kind}`}
              href={result.href}
              aria-current={index === currentMatch ? 'true' : undefined}
              aria-label={`${result.title} · ${result.kind}`}
            >
              <strong {...contentLabel(result.title)}>{result.title}</strong>
              <span>{result.kind}</span>
              <p {...contentLabel(result.snippet)}>{result.snippet}</p>
            </a>
          ))}
          {!globalResults.length && (
            <p>{isSearchingCatalog ? '正在读取已放入的课件 / Reading PDFs…' : '0 条结果 / No matches'}</p>
          )}
        </section>
      )}
      <div ref={frameRef} className="offline-columns">
        {data.pdfs.length > 0 && (
          <>
            <aside className="offline-pdf" aria-label="PDF 原文" style={{ width: `${split}%` }}>
              <div className="offline-pane-heading">
                <FileText size={15} /> PDF 原文
              </div>
              <PdfSwitcher
                pdfs={pdfEntries}
                activeHash={activeHash}
                onSelect={(hash) => {
                  const pdf = resolveCitationPdfEntry(hash, data.pdfs)
                  setActiveHash(pdf?.hash ?? hash)
                  setJumpRequest({ page: (pdf?.pageOffset ?? 0) + 1, requestId: ++requestId.current })
                }}
              />
              <div
                className="offline-pdf-upload"
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault()
                  if (!isLoadingPdf) void acceptPdf(event.dataTransfer.files[0])
                }}
              >
                <span {...contentLabel(activePdf?.file ?? activePdf?.name)}>{activePdf?.file ?? activePdf?.name}</span>
                <button type="button" disabled={isLoadingPdf} onClick={() => pickerRef.current?.click()}>
                  {isLoadingPdf ? '正在加载…' : urls[activeHash] ? '替换 PDF / Replace' : '拖入或选择 PDF / Choose PDF'}
                </button>
                <input
                  ref={pickerRef}
                  type="file"
                  accept=".pdf,application/pdf"
                  aria-label="选择对应 PDF"
                  hidden
                  onChange={(event) => void acceptPdf(event.target.files?.[0])}
                />
                {pdfStatuses[activeHash] === 'disk' && (
                  <p className="offline-pdf-success" role="status">
                    ✓ PDF 已保存并替换 / PDF saved and replaced
                  </p>
                )}
                {pdfStatuses[activeHash] === 'session' && (
                  <p className="offline-pdf-pending" role="status">
                    ✓ 临时使用 · 本次会话有效 / This session only
                  </p>
                )}
                {pdfStatuses[activeHash] === 'pending' && (
                  <p className="offline-pdf-pending" role="status">
                    待保存 · 当前可阅读 / Temporary PDF ready
                  </p>
                )}
                {pdfError && (pdfError.scope === null || pdfError.scope === pdfScope(activePdf)) && (
                  <p role="alert">{pdfError.message}</p>
                )}
              </div>
              <div ref={pdfBodyRef} className="offline-pdf-body">
                {urls[activeHash] ? (
                  <SidebarPdfViewer pdfUrl={urls[activeHash]} jumpRequest={jumpRequest} />
                ) : (
                  <div className="offline-pdf-empty">
                    请在索引中放入对应 PDF，或在上方选择文件。
                    <br />
                    Add the matching PDF from the index, or choose it above.
                  </div>
                )}
              </div>
            </aside>
            <Tooltip>
              <div
                role="separator"
                tabIndex={0}
                aria-label="调整双栏宽度"
                aria-orientation="vertical"
                aria-valuemin={25}
                aria-valuemax={70}
                aria-valuenow={Math.round(split)}
                className="offline-divider"
                onPointerDown={(event) => {
                  event.currentTarget.setPointerCapture(event.pointerId)
                  resize(event.clientX)
                }}
                onPointerMove={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                    event.preventDefault()
                    setSplit((width) => Math.min(70, Math.max(25, width + (event.key === 'ArrowRight' ? 5 : -5))))
                  }
                }}
              />
            </Tooltip>
          </>
        )}
        <section className="offline-notes" aria-label="笔记">
          <div className="offline-pane-heading">
            <BookOpen size={15} /> 笔记
          </div>
          <div ref={noteRef} className="offline-note-scroll">
            <MarkdownRenderer
              content={data.content}
              baseImagePath=""
              pdfEntries={pdfEntries}
              resolveImageSource={resolveImageSource}
              renderCitationPreview={renderCitationPreview}
            />
          </div>
        </section>
      </div>
    </main>
  )
}

const dataElement = document.getElementById('offline-note-data')
const root = document.getElementById('root')
if (!dataElement?.textContent || !root) throw new Error('Offline note data is missing')
const data = JSON.parse(dataElement.textContent) as OfflineNoteData | OfflineIndexData
if (data.kind === 'index') {
  renderOfflineIndex(data)
} else {
  document.title = `${data.title} · Skiplec Notes`
  createRoot(root).render(<OfflineReader data={data} />)
}
