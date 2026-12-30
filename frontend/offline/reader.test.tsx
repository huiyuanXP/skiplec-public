import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OfflineNoteData } from './types'
import { IDBFactory } from 'fake-indexeddb'
import { Blob as NativeBlob } from 'node:buffer'
import { readOfflinePdf, storeOfflinePdf, saveOfflinePdf } from './pdfStorage'

vi.mock('./pdfStorage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pdfStorage')>()
  return {
    ...actual,
    beginOfflinePdfImport: vi.fn(() => Promise.resolve('disk')),
    saveOfflinePdf: vi.fn(async (bundle: string, file: string, blob: Blob) => {
      await actual.storeOfflinePdf(bundle, file, blob)
      return 'disk'
    }),
    getOfflinePdfSaveMode: vi.fn(async () => 'disk'),
  }
})

const { viewer, documentLoader, scroll, extractTexts } = vi.hoisted(() => ({
  viewer: vi.fn(),
  documentLoader: vi.fn(),
  scroll: vi.fn(),
  extractTexts: vi.fn(),
}))
vi.mock('./pdfjs', () => ({
  decodeBase64: (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)),
  getDocument: documentLoader,
  normalizeUnicode: (text: string) => text.normalize('NFKC'),
}))
vi.mock('./pdfWorker', () => ({ PDF_WORKER_URL: 'blob:worker' }))
vi.mock('./index', () => ({ renderOfflineIndex: vi.fn(), extractPdfPageTexts: extractTexts }))
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: vi.fn() }) }))
vi.mock('../components/SidebarPdfViewer/SidebarPdfViewer', () => ({
  SidebarPdfViewer: (props: { jumpRequest: { page: number } | null }) => {
    viewer(props)
    return (
      <div>
        PDF loaded
        <span data-testid="pdf-page-counter">
          {props.jumpRequest?.page ?? 1} / {8}
        </span>
        <div className="page" data-page-number="2">
          <div className="textLayer" data-testid="pdf-text-layer-2">
            <span role="presentation">neural first page</span>
          </div>
        </div>
        <div className="page" data-page-number="7">
          <div className="textLayer" data-testid="pdf-text-layer-7">
            <span role="presentation">neural later page</span>
          </div>
        </div>
        <div className="page" data-page-number="3">
          <div className="textLayer" data-testid="pdf-text-layer-3">
            <span role="presentation">a ﬁltered result</span>
          </div>
        </div>
        <div className="page" data-page-number="4">
          <div className="textLayer" data-testid="pdf-text-layer-4">
            <span className="markedContent">
              <span role="presentation">split</span>
            </span>
            <span className="markedContent">
              <span role="presentation">term</span>
            </span>
          </div>
        </div>
      </div>
    )
  },
}))

// The production entry consumes its embedded payload when the HTML opens.
document.body.innerHTML =
  '<div id="root"></div><script id="offline-note-data">{"title":"","content":"","pdfs":[],"images":{}}</script>'
const { OfflineReader } = await import('./entry')

const note = {
  title: 'Lecture',
  content: 'A neural network trains a neural model.',
  images: {},
  pdfs: [
    { hash: 'first', name: 'First.pdf', data: 'JVBERi0=', pages: 5, file: 'Lecture.pdf', pageOffset: 0 },
    { hash: 'second', name: 'Second.pdf', data: 'JVBERi0=', pages: 3, file: 'Lecture.pdf', pageOffset: 5 },
  ],
  indexFile: 'index.html',
  bundleId: 'bundle',
} as OfflineNoteData

beforeEach(() => {
  window.history.replaceState({}, '', '/')
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false })),
  )
  viewer.mockClear()
  extractTexts.mockReset().mockResolvedValue([])
  documentLoader.mockClear()
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:pdf') })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() })
  HTMLElement.prototype.scrollIntoView = scroll
  documentLoader.mockReturnValue({ promise: Promise.resolve({ numPages: 8 }), destroy: vi.fn() })
})

describe('offline separated PDF reader', () => {
  it('focuses search with Ctrl+K, cycles note matches, and clears highlights', async () => {
    render(<OfflineReader data={note} />)
    const search = screen.getByRole('searchbox', { name: /搜索笔记/ })
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    expect(search).toHaveFocus()
    fireEvent.change(search, { target: { value: 'neural' } })
    const matches = document.querySelectorAll('mark.offline-search-hit')
    expect(matches[0]).toHaveClass('offline-search-current')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(matches[1]).toHaveClass('offline-search-current')
    fireEvent.click(screen.getByRole('button', { name: '上一条' }))
    expect(matches[0]).toHaveClass('offline-search-current')
    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    expect(search).toHaveValue('')
    expect(document.querySelectorAll('mark.offline-search-hit')).toHaveLength(0)
  })

  it('cycles global results and collapses them while retaining the search', async () => {
    render(
      <OfflineReader
        data={{
          ...note,
          catalog: [
            { title: 'One', htmlFile: 'One.html', pdfFile: 'One.pdf', content: 'neural' },
            { title: 'Two', htmlFile: 'Two.html', pdfFile: 'Two.pdf', content: 'neural' },
          ],
        }}
      />,
    )
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'global' } })
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'neural' } })
    const first = await screen.findByRole('link', { name: 'One · 笔记' })
    expect(first).toHaveAttribute('aria-current', 'true')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(screen.getByRole('link', { name: 'Two · 笔记' })).toHaveAttribute('aria-current', 'true')
    fireEvent.click(screen.getByRole('button', { name: '收起结果' }))
    expect(screen.queryByRole('region', { name: '全局搜索结果 / Global search results' })).not.toBeInTheDocument()
    expect(search).toHaveValue('neural')
    fireEvent.click(screen.getByRole('button', { name: '展开结果' }))
    expect(screen.getByRole('link', { name: 'Two · 笔记' })).toHaveAttribute('href', 'Two.html?q=neural')
  })

  it('cycles matching PDF pages from the linked page and selects the correct source', async () => {
    window.history.replaceState({}, '', '?q=neural&page=7')
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async (page: number) => ({
          getTextContent: async () => ({ items: [{ str: [2, 7].includes(page) ? 'neural' : 'other' }] }),
        }),
      }),
      destroy: vi.fn(),
    })
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    await screen.findByText('2 / 2 页匹配 · 第 7 页')
    fireEvent.click(screen.getByRole('button', { name: '下一条' }))
    expect(viewer).toHaveBeenLastCalledWith(
      expect.objectContaining({ jumpRequest: expect.objectContaining({ page: 2 }) }),
    )
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'ArrowUp' })
    expect(viewer).toHaveBeenLastCalledWith(
      expect.objectContaining({ jumpRequest: expect.objectContaining({ page: 7 }) }),
    )
    expect(screen.getByRole('button', { name: 'Second.pdf' })).toHaveClass('bg-foreground')
  })

  it('highlights rendered PDF text and clears it when clearing the query', async () => {
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async (page: number) => ({
          getTextContent: async () => ({ items: [{ str: [2, 7].includes(page) ? 'neural' : 'other' }] }),
        }),
      }),
      destroy: vi.fn(),
    })
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'pdf' } })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'neural' } })
    await screen.findByText('1 / 2 页匹配 · 第 2 页')
    const first = screen.getByTestId('pdf-text-layer-2').querySelector('mark')
    const second = screen.getByTestId('pdf-text-layer-7').querySelector('mark')
    expect(first).toHaveClass('offline-search-current')
    expect(second).not.toHaveClass('offline-search-current')
    fireEvent.click(screen.getByRole('button', { name: '下一条' }))
    expect(screen.getByTestId('pdf-text-layer-7').querySelector('mark')).toHaveClass('offline-search-current')
    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    expect(document.querySelectorAll('mark.offline-pdf-hit')).toHaveLength(0)
  })

  it('highlights ligature text using the normalized text layer content', async () => {
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async (page: number) => ({
          getTextContent: async () => ({ items: [{ str: page === 3 ? 'filtered' : 'other' }] }),
        }),
      }),
      destroy: vi.fn(),
    })
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'pdf' } })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'filtered' } })
    await screen.findByText('1 / 1 页匹配 · 第 3 页')
    const layer = screen.getByTestId('pdf-text-layer-3')
    const mark = layer.querySelector('mark.offline-pdf-hit')
    expect(mark).toHaveTextContent('filtered')
    expect(mark).toHaveClass('offline-search-current')
    expect(layer.textContent).toBe('a filtered result')
    expect(document.querySelectorAll('mark.offline-pdf-hit')).toHaveLength(1)
  })

  it('highlights terms across markedContent wrappers without stacking marks', async () => {
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async (page: number) => ({
          getTextContent: async () => ({ items: [{ str: page === 4 ? 'split term' : 'other' }] }),
        }),
      }),
      destroy: vi.fn(),
    })
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'pdf' } })
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'split term' } })
    await screen.findByText('1 / 1 页匹配 · 第 4 页')
    const layer = screen.getByTestId('pdf-text-layer-4')
    const marks = () => Array.from(layer.querySelectorAll('mark.offline-pdf-hit'))
    expect(marks().map((mark) => mark.textContent)).toEqual(['split', 'term'])
    expect(marks().every((mark) => mark.classList.contains('offline-search-current'))).toBe(true)
    fireEvent.change(search, { target: { value: 'split' } })
    await waitFor(() => expect(marks().map((mark) => mark.textContent)).toEqual(['split']))
    fireEvent.change(search, { target: { value: 'split term' } })
    await waitFor(() => expect(marks().map((mark) => mark.textContent)).toEqual(['split', 'term']))
    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    expect(layer.textContent).toBe('splitterm')
    expect(marks()).toHaveLength(0)
  })

  it('keeps the PDF page counter updating after highlighting and clearing search', async () => {
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    expect(screen.getByTestId('pdf-page-counter')).toHaveTextContent('1 / 8')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'pdf' } })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'neural' } })
    fireEvent.click(screen.getByRole('button', { name: '清除' }))
    act(() => window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'second', page: 2 } })))
    expect(screen.getByTestId('pdf-page-counter')).toHaveTextContent('7 / 8')
  })

  it('accepts a merged PDF with an unknown source page count and preserves citation offsets', async () => {
    render(
      <OfflineReader
        data={{
          ...note,
          pdfs: [
            { hash: 'first', name: 'First.pdf', pages: 3, file: 'Lecture.pdf', pageOffset: 0 },
            { hash: 'second', name: 'Second.pdf', pages: 0, file: 'Lecture.pdf', pageOffset: 3 },
          ],
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Second.pdf' }))
    const dropZone = screen.getByRole('button', { name: '拖入或选择 PDF / Choose PDF' }).closest('.offline-pdf-upload')
    if (!dropZone) throw new Error('PDF drop zone is missing')
    fireEvent.drop(dropZone, {
      dataTransfer: { files: [new NativeBlob(['%PDF-1.7 eight pages'], { type: 'application/pdf' })] },
    })
    await screen.findByText('PDF loaded')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    act(() => window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'second', page: 5 } })))
    expect(viewer).toHaveBeenLastCalledWith(
      expect.objectContaining({ jumpRequest: expect.objectContaining({ page: 8 }), pdfUrl: 'blob:pdf' }),
    )
  })

  it('marks a persisted replacement visibly as imported', async () => {
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByLabelText('选择对应 PDF'), {
      target: { files: [new NativeBlob(['%PDF-1.7 replacement'], { type: 'application/pdf' })] },
    })
    const status = await screen.findByText(/✓ PDF 已保存并替换/)
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveClass('offline-pdf-success')
    expect(await readOfflinePdf('bundle', 'Lecture.pdf')).toBeDefined()
  })

  it('keeps a citation jump requested while a replacement PDF is still importing', async () => {
    let finishSave: (mode: 'disk') => void = () => {}
    vi.mocked(saveOfflinePdf).mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)))
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByLabelText('选择对应 PDF'), {
      target: { files: [new NativeBlob(['%PDF-1.7 replacement'], { type: 'application/pdf' })] },
    })
    await waitFor(() => expect(saveOfflinePdf).toHaveBeenCalled())
    act(() => window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'second', page: 2 } })))
    await act(async () => finishSave('disk'))
    await screen.findByText(/✓ PDF 已保存并替换/)
    expect(viewer).toHaveBeenLastCalledWith(
      expect.objectContaining({ jumpRequest: expect.objectContaining({ page: 7 }) }),
    )
  })

  it('shows an import notice only under the imported PDF after jumping to another file', async () => {
    let failSave: (error: Error) => void = () => {}
    vi.mocked(saveOfflinePdf).mockImplementationOnce(() => new Promise((_, reject) => (failSave = reject)))
    const withOtherFile = {
      ...note,
      pdfs: [...note.pdfs, { hash: 'third', name: 'Other.pdf', pages: 2, file: 'Other.pdf', pageOffset: 0 }],
    } as OfflineNoteData
    render(<OfflineReader data={withOtherFile} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByLabelText('选择对应 PDF'), {
      target: { files: [new NativeBlob(['%PDF-1.7 replacement'], { type: 'application/pdf' })] },
    })
    await waitFor(() => expect(saveOfflinePdf).toHaveBeenCalled())
    act(() => window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'third', page: 1 } })))
    await act(async () => failSave(new Error('storage blocked')))
    await waitFor(() => expect(screen.getByRole('button', { name: /选择 PDF|Replace/ })).not.toBeDisabled())
    expect(screen.queryByText(/浏览器存储受限/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'First.pdf' }))
    expect(await screen.findByText(/浏览器存储受限/)).toBeInTheDocument()
  })

  it('marks a session replacement as temporary use', async () => {
    vi.mocked(saveOfflinePdf).mockResolvedValueOnce('session')
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByLabelText('选择对应 PDF'), {
      target: { files: [new NativeBlob(['%PDF-1.7 temporary'], { type: 'application/pdf' })] },
    })
    const status = await screen.findByText(/本次会话有效/)
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveClass('offline-pdf-pending')
    expect(screen.queryByText(/✓ PDF 已保存并替换/)).not.toBeInTheDocument()
  })

  it('searches visible note text and shows readable snippets without matching HTML attributes or scripts', async () => {
    render(
      <OfflineReader
        data={{
          ...note,
          catalog: [
            {
              title: 'Visible',
              htmlFile: 'Visible.html',
              pdfFile: 'Other.pdf',
              content:
                '# **Neural** concepts <span data-citation data-hash="private-hash">p2</span><script>private-script-search</script>',
            },
          ],
        }}
      />,
    )
    fireEvent.change(screen.getByRole('combobox', { name: '搜索范围 / Search scope' }), { target: { value: 'global' } })
    const search = screen.getByRole('searchbox', { name: /搜索笔记/ })
    fireEvent.change(search, { target: { value: 'NEURAL' } })
    const result = await screen.findByRole('link', { name: 'Visible · 笔记' })
    expect(result).toHaveTextContent('Neural concepts p2')
    expect(result).not.toHaveTextContent('data-citation')
    fireEvent.change(search, { target: { value: 'private-hash' } })
    expect(screen.queryByRole('link', { name: 'Visible · 笔记' })).not.toBeInTheDocument()
    fireEvent.change(search, { target: { value: 'private-script-search' } })
    expect(screen.queryByRole('link', { name: 'Visible · 笔记' })).not.toBeInTheDocument()
  })

  it('globally searches a currently loaded PDF when browser PDF storage is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined)
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async (page: number) => ({
          getTextContent: async () => ({ items: [{ str: page === 3 ? '临时课件缓存' : 'other text' }] }),
        }),
      }),
      destroy: vi.fn(),
    })
    render(
      <OfflineReader
        data={{
          ...note,
          htmlFile: 'Lecture.html',
          catalog: [{ title: 'Lecture', htmlFile: 'Lecture.html', pdfFile: 'Lecture.pdf', content: note.content }],
        }}
      />,
    )
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByRole('combobox', { name: '搜索范围 / Search scope' }), { target: { value: 'global' } })
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索笔记/ }), { target: { value: '临时课件' } })
    expect(await screen.findByRole('link', { name: 'Lecture · 课件 · 第 3 页' })).toHaveAttribute(
      'href',
      'Lecture.html?q=%E4%B8%B4%E6%97%B6%E8%AF%BE%E4%BB%B6&page=3',
    )
  })

  it('keeps the requested PDF result page when the same term appears on an earlier page', async () => {
    window.history.replaceState({}, '', '?q=neural&page=7')
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async () => ({ getTextContent: async () => ({ items: [{ str: 'neural on every page' }] }) }),
      }),
      destroy: vi.fn(),
    })
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220))
    })
    expect(viewer).toHaveBeenLastCalledWith(
      expect.objectContaining({ jumpRequest: expect.objectContaining({ page: 7 }) }),
    )
    window.history.replaceState({}, '', '/')
  })

  it('searches the current PDF and clears note highlights in PDF scope', async () => {
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async (page: number) => ({
          getTextContent: async () => ({ items: [{ str: page === 7 ? 'neural original text' : 'other words' }] }),
        }),
      }),
      destroy: vi.fn(),
    })
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索笔记/ }), { target: { value: 'neural' } })
    fireEvent.change(screen.getByRole('combobox', { name: '搜索范围 / Search scope' }), { target: { value: 'pdf' } })
    await waitFor(() =>
      expect(viewer).toHaveBeenLastCalledWith(
        expect.objectContaining({ jumpRequest: expect.objectContaining({ page: 7 }) }),
      ),
    )
    expect(document.querySelectorAll('mark.offline-search-hit')).toHaveLength(0)
    expect(screen.queryByRole('region', { name: '全局搜索结果 / Global search results' })).not.toBeInTheDocument()
  })

  it('defaults to notes search and preserves its query and highlights while changing search scope', async () => {
    render(
      <OfflineReader
        data={{
          ...note,
          catalog: [
            {
              title: 'Lecture',
              htmlFile: 'Lecture.html',
              pdfFile: 'Lecture.pdf',
              content: note.content,
              pdfPageTexts: ['neural PDF original'],
            },
          ],
        }}
      />,
    )
    const scope = screen.getByRole('combobox', { name: '搜索范围 / Search scope' })
    expect(scope).toHaveValue('notes')
    const search = screen.getByRole('searchbox', { name: /搜索笔记/ })
    fireEvent.change(search, { target: { value: 'neural' } })
    expect(document.querySelectorAll('mark.offline-search-hit')).toHaveLength(2)
    fireEvent.change(scope, { target: { value: 'global' } })
    expect(search).toHaveValue('neural')
    expect(await screen.findByRole('link', { name: 'Lecture · 课件 · 第 1 页' })).toHaveAttribute(
      'href',
      'Lecture.html?q=neural&page=1',
    )
    expect(document.querySelectorAll('mark.offline-search-hit')).toHaveLength(2)
    fireEvent.change(scope, { target: { value: 'notes' } })
    expect(search).toHaveValue('neural')
    expect(screen.queryByRole('region', { name: '全局搜索结果 / Global search results' })).not.toBeInTheDocument()
  })

  it('finds case-insensitive cross-note matches in notes and every matching PDF page', async () => {
    const catalog = [
      {
        title: 'Lecture II',
        htmlFile: 'Lecture II.html',
        pdfFile: 'Lecture II.pdf',
        content: 'A Neural concept.',
        pdfPageTexts: ['neural first page', 'Advanced NEURAL second page'],
      },
    ]
    render(<OfflineReader data={{ ...note, catalog }} />)
    fireEvent.change(screen.getByRole('combobox', { name: '搜索范围 / Search scope' }), { target: { value: 'global' } })
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索笔记/ }), { target: { value: 'NEURAL' } })
    expect(await screen.findByRole('link', { name: 'Lecture II · 笔记' })).toHaveAttribute(
      'href',
      'Lecture%20II.html?q=NEURAL',
    )
    expect(screen.getByRole('link', { name: 'Lecture II · 课件 · 第 2 页' })).toHaveAttribute(
      'href',
      'Lecture%20II.html?q=NEURAL&page=2',
    )
  })

  it('searches PDF text added through the index cache in another note', async () => {
    await storeOfflinePdf(
      'bundle',
      'Other.pdf',
      new NativeBlob(['%PDF-1.7 other'], { type: 'application/pdf' }) as unknown as Blob,
    )
    const extracted = new Promise<void>((resolve) => {
      extractTexts.mockImplementation(async () => {
        resolve()
        return ['课件第一页', '神经网络的新材料']
      })
    })
    render(
      <OfflineReader
        data={{
          ...note,
          catalog: [{ title: 'Other', htmlFile: 'Other.html', pdfFile: 'Other.pdf', content: '另一份笔记' }],
        }}
      />,
    )
    // Installing this note's own PDF restarts the catalog read, so let it finish first.
    await screen.findByText('PDF loaded')
    fireEvent.change(screen.getByRole('combobox', { name: '搜索范围 / Search scope' }), { target: { value: 'global' } })
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索笔记/ }), { target: { value: '神经网络' } })
    // Reading IndexedDB can outlast the 1 s window of findBy*.
    await act(async () => extracted)
    expect(await screen.findByRole('link', { name: 'Other · 课件 · 第 2 页' })).toHaveAttribute(
      'href',
      'Other.html?q=%E7%A5%9E%E7%BB%8F%E7%BD%91%E7%BB%9C&page=2',
    )
    expect(extractTexts).toHaveBeenCalled()
  })

  it('preserves note highlights after its PDF finishes loading', async () => {
    let finishFetch!: (response: unknown) => void
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishFetch = resolve as typeof finishFetch
        }) as Promise<Response>,
    )
    render(<OfflineReader data={{ ...note, pdfs: note.pdfs.map((pdf) => ({ ...pdf, data: undefined })) }} />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索笔记/ }), { target: { value: 'neural' } })
    expect(document.querySelectorAll('mark.offline-search-hit')).toHaveLength(2)
    await act(async () =>
      finishFetch({ ok: true, blob: async () => new NativeBlob(['%PDF-1.7 folder'], { type: 'application/pdf' }) }),
    )
    await screen.findByText('PDF loaded')
    expect(document.querySelectorAll('mark.offline-search-hit')).toHaveLength(2)
  })

  it('keeps a user-selected PDF when an earlier folder fetch finishes later', async () => {
    let finishFetch!: (response: unknown) => void
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishFetch = resolve as typeof finishFetch
        }) as Promise<Response>,
    )
    vi.mocked(URL.createObjectURL).mockReturnValueOnce('blob:selected').mockReturnValueOnce('blob:folder')
    render(<OfflineReader data={{ ...note, pdfs: note.pdfs.map((pdf) => ({ ...pdf, data: undefined })) }} />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByLabelText('选择对应 PDF'), {
      target: { files: [new NativeBlob(['%PDF-1.7 selected'], { type: 'application/pdf' })] },
    })
    await screen.findByText('PDF loaded')
    await act(async () =>
      finishFetch({ ok: true, blob: async () => new NativeBlob(['%PDF-1.7 folder'], { type: 'application/pdf' }) }),
    )
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(2))
    expect(viewer).toHaveBeenLastCalledWith(expect.objectContaining({ pdfUrl: 'blob:selected' }))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:folder')
  })

  it('restores an index-provided PDF for all sources while keeping bundles isolated', async () => {
    const blob = new NativeBlob(['%PDF-1.7 original'], { type: 'application/pdf' }) as unknown as Blob
    await storeOfflinePdf('bundle', 'Lecture.pdf', blob)
    expect(await readOfflinePdf('another-bundle', 'Lecture.pdf')).toBeUndefined()
    render(<OfflineReader data={{ ...note, pdfs: note.pdfs.map((pdf) => ({ ...pdf, data: undefined })) }} />)
    await screen.findByText('PDF loaded')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    expect(await (await readOfflinePdf('bundle', 'Lecture.pdf'))?.text()).toBe('%PDF-1.7 original')
  })

  it('keeps the current PDF available when a replacement contains invalid PDF data', async () => {
    render(<OfflineReader data={note} />)
    await screen.findByText('PDF loaded')
    const urlsBefore = vi.mocked(URL.createObjectURL).mock.calls.length
    fireEvent.change(screen.getByLabelText('选择对应 PDF'), {
      target: { files: [new File(['not a pdf'], 'invalid.pdf', { type: 'application/pdf' })] },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('请选择有效的 PDF')
    expect(screen.getByText('PDF loaded')).toBeInTheDocument()
    expect(URL.createObjectURL).toHaveBeenCalledTimes(urlsBefore)
  })

  it('maps citations in later PDF sources to their page in the merged PDF', async () => {
    render(<OfflineReader data={note} />)
    act(() => window.dispatchEvent(new CustomEvent('citation-jump', { detail: { hash: 'second', page: 2 } })))
    await waitFor(() =>
      expect(viewer).toHaveBeenLastCalledWith(
        expect.objectContaining({
          jumpRequest: expect.objectContaining({ page: 7 }),
        }),
      ),
    )
  })
  it('jumps and previews citations that still use a replaced PDF hash alias', async () => {
    documentLoader.mockReturnValue({
      promise: Promise.resolve({
        numPages: 8,
        getPage: async () => ({
          getViewport: () => ({ width: 400, height: 300 }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        }),
      }),
      destroy: vi.fn(),
    })
    render(
      <OfflineReader
        data={{
          ...note,
          content: '<span data-citation="" data-hash="oldSecond" data-page="2">p.2</span>',
          pdfs: [
            { hash: 'first', name: 'First.pdf', aliases: ['oldFirst'], data: 'JVBERi0=', pages: 5, file: 'Lecture.pdf', pageOffset: 0 },
            { hash: 'second', name: 'Second.pdf', aliases: ['oldSecond'], data: 'JVBERi0=', pages: 3, file: 'Lecture.pdf', pageOffset: 5 },
          ],
        }}
      />,
    )
    await screen.findByText('PDF loaded')
    const citation = screen.getByRole('button', { name: 'p.2' })
    fireEvent.mouseEnter(citation)
    expect(await screen.findByLabelText('PDF page 7 preview')).toBeInTheDocument()
    fireEvent.click(citation)
    await waitFor(() =>
      expect(viewer).toHaveBeenLastCalledWith(
        expect.objectContaining({ jumpRequest: expect.objectContaining({ page: 7 }) }),
      ),
    )
  })
  it('opens the index and highlights a literal search term in rendered notes', async () => {
    render(<OfflineReader data={note} />)
    expect(screen.getByRole('link', { name: /Skiplec Notes/ })).toHaveAttribute('href', 'https://github.com/huiyuanXP/skiplec-public')
    expect(screen.getByRole('link', { name: /返回索引/ })).toHaveAttribute('href', 'index.html')
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索笔记/ }), { target: { value: 'neural' } })
    await waitFor(() => expect(document.querySelectorAll('mark.offline-search-hit')).toHaveLength(2))
    expect(scroll).toHaveBeenCalled()
  })
})
