import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, waitFor } from '@testing-library/react'
import { renderOfflineIndex } from './index'
import type { OfflineIndexData } from './types'
import { readOfflinePdf, saveOfflinePdf, getOfflinePdfSaveMode, validateOfflinePdf } from './pdfStorage'

vi.mock('./pdfWorker', () => ({ PDF_WORKER_URL: 'blob:worker' }))
vi.mock('../lib/pdfjsCompat', () => ({ GlobalWorkerOptions: { workerSrc: '' } }))
vi.mock('./pdfjs', () => ({
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 2,
      getPage: async (page: number) => ({
        getViewport: () => ({ width: 200, height: 280 }),
        render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
        getTextContent: async () => ({ items: [{ str: page === 1 ? 'Alpha PDF' : 'Quantum lecture' }] }),
      }),
    }),
    destroy: vi.fn(),
  }),
}))
vi.mock('./pdfStorage', () => ({
  readOfflinePdf: vi.fn(),
  beginOfflinePdfImport: vi.fn(() => Promise.resolve('disk')),
  saveOfflinePdf: vi.fn(),
  getOfflinePdfSaveMode: vi.fn(),
  validateOfflinePdf: vi.fn(),
  offlinePdfBytes: async () => Uint8Array.from([37, 80, 68, 70, 45]),
}))
function fixture(): OfflineIndexData {
  return {
    kind: 'index',
    bundleId: 'library',
    copyright: true,
    notes: [
      { title: 'First', htmlFile: 'First.html', pdfFile: 'First.pdf', pdfPages: 2, content: 'Neural networks' },
      { title: 'Second', htmlFile: 'Second.html', pdfFile: 'Second.pdf', pdfPages: 2, content: 'Quantum notes' },
    ],
  }
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(readOfflinePdf).mockResolvedValue(undefined)
  vi.mocked(saveOfflinePdf).mockResolvedValue('disk')
  vi.mocked(getOfflinePdfSaveMode).mockResolvedValue('disk')
  vi.mocked(validateOfflinePdf).mockResolvedValue()
  document.body.innerHTML = '<div id="root"></div>'
  Object.assign(window, { showDirectoryPicker: undefined })
  URL.createObjectURL = vi.fn(() => 'blob:pdf')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
})

describe('offline library index', () => {
  it('places usage instructions above notes and provides keyboard search, clear and result collapsing', async () => {
    renderOfflineIndex(fixture())
    expect(document.querySelector('.offline-library header')).toBeNull()
    const help = document.querySelector('.library-instructions')!
    const grid = document.querySelector('.library-grid')!
    expect(help.textContent).toContain('policy iteration')
    expect(help.textContent).toContain('Ctrl+K')
    expect(help.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    const search = document.querySelector<HTMLInputElement>('input[type=search]')!
    expect(search).toHaveFocus()
    fireEvent.input(search, { target: { value: 'Neural' } })
    expect(document.querySelector('.library-snippet mark')?.textContent).toBe('Neural')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(document.querySelector('.library-card.search-active')).toBeTruthy()
    fireEvent.click(document.querySelector('#toggle-results')!)
    expect(grid).not.toBeVisible()
    fireEvent.click(document.querySelector('#clear-search')!)
    expect(search.value).toBe('')
    expect(document.querySelector('mark')).toBeNull()
    expect(grid).toBeVisible()
  })
  it('searches titles and note text and displays untrusted names as text', async () => {
    const data = fixture()
    data.notes[0].title = '<img src=x onerror=alert(1)>'
    renderOfflineIndex(data)
    expect(document.querySelector('h2')!.textContent).toBe(data.notes[0].title)
    expect(document.querySelector('h2 img')).toBeNull()
    expect(document.querySelector('.library-instructions a')!.getAttribute('href')).toBe('https://github.com/huiyuanXP/skiplec-public')
    fireEvent.input(document.querySelector('input[type=search]')!, { target: { value: 'Neural' } })
    expect([...document.querySelectorAll<HTMLElement>('.library-card')].map((card) => card.hidden)).toEqual([
      false,
      true,
    ])
    expect(document.querySelector<HTMLAnchorElement>('.library-note-link')!.getAttribute('href')).toContain('?q=Neural')
  })
  it('tags note titles and snippets with the language of their content', () => {
    const data = fixture()
    data.notes[0] = { ...data.notes[0], title: '通信图笔记', content: '这是一段中文笔记，直接骨关。' }
    data.notes[1] = { ...data.notes[1], title: 'かなの題名', content: 'これは日本語のノートです。' }
    data.notes[1].pdfText = 'Plain English lecture text'
    renderOfflineIndex(data)
    const languages = (selector: string) =>
      Array.from(document.querySelectorAll(selector), (element) => element.getAttribute('lang'))
    expect(languages('.library-card h2')).toEqual(['zh-CN', 'ja'])
    expect(languages('.library-snippet')).toEqual(['zh-CN', 'ja'])
    fireEvent.input(document.querySelector('input[type=search]')!, { target: { value: 'lecture' } })
    expect(languages('.library-snippet')[1]).toBe('en')
  })
  it('opens the matching note from the card body and keyboard while keeping PDF controls independent', () => {
    renderOfflineIndex(fixture())
    const card = document.querySelector<HTMLElement>('.library-card')!
    const link = card.querySelector<HTMLAnchorElement>('a.library-note-link')!
    const click = vi.spyOn(link, 'click')
    fireEvent.click(card.querySelector('h2')!)
    expect(click).toHaveBeenCalledOnce()
    expect(link.getAttribute('href')).toBe('First.html')
    fireEvent.keyDown(card, { key: 'Enter' })
    expect(click).toHaveBeenCalledTimes(2)
    fireEvent.click(card.querySelector('.library-drop')!)
    expect(click).toHaveBeenCalledTimes(2)
  })
  it('imports dropped PDFs, persists them for the reader, shows a green preview and searches PDF pages', async () => {
    renderOfflineIndex(fixture())
    const drop = document.querySelector('.library-drop')!
    const file = new File(['%PDF-test'], 'user-file.pdf', { type: 'application/pdf' })
    fireEvent.drop(drop, { dataTransfer: { files: [file] } })
    await waitFor(() => expect(saveOfflinePdf).toHaveBeenCalledWith('library', 'First.pdf', file, expect.any(Promise)))
    expect(validateOfflinePdf).toHaveBeenCalledWith(file, 2)
    await waitFor(() =>
      expect(document.querySelector('.library-pdf-status')!.textContent).toContain('✓ PDF 已保存并替换'),
    )
    expect(document.querySelector('.library-card')).toHaveClass('pdf-imported')
    expect(document.querySelector('canvas[aria-label="PDF 第 1 页预览"]')).toBeVisible()
    expect(document.querySelector('.library-pdf-status')!.textContent).toContain('2 页')
    expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled()
    expect(document.querySelector('[download]')).toBeNull()
    expect(document.querySelector('#choose-directory')).toBeNull()
    fireEvent.change(document.querySelector('select')!, { target: { value: 'pdf' } })
    fireEvent.input(document.querySelector('input[type=search]')!, { target: { value: 'Quantum' } })
    expect(document.querySelector<HTMLAnchorElement>('.library-note-link')!.getAttribute('href')).toBe(
      'First.html?q=Quantum&page=2',
    )
    expect(document.querySelector<HTMLElement>('.library-card')!.hidden).toBe(false)
  })
  it('restores a reader-provided PDF and its success preview on refresh', async () => {
    vi.mocked(readOfflinePdf).mockResolvedValueOnce(new File(['%PDF-cache'], 'First.pdf'))
    renderOfflineIndex(fixture())
    await waitFor(() =>
      expect(document.querySelector('.library-pdf-status')!.textContent).toContain('✓ PDF 已保存并替换'),
    )
    expect(document.querySelector('.library-card')).toHaveClass('pdf-imported')
    expect(document.querySelector('canvas')).toBeVisible()
    expect(saveOfflinePdf).not.toHaveBeenCalled()
  })
  it('preserves a ready PDF preview and search text after an invalid replacement', async () => {
    renderOfflineIndex(fixture())
    const drop = document.querySelector('.library-drop')!
    fireEvent.drop(drop, { dataTransfer: { files: [new File(['%PDF-valid'], 'valid.pdf')] } })
    await waitFor(() => expect(document.querySelector('.library-card')).toHaveClass('pdf-imported'))
    vi.mocked(validateOfflinePdf).mockRejectedValueOnce(new Error('Invalid PDF'))
    fireEvent.drop(drop, { dataTransfer: { files: [new File(['bad'], 'bad.pdf')] } })
    await waitFor(() => expect(document.querySelector('.library-pdf-status')!.textContent).toContain('Invalid PDF'))
    expect(document.querySelector('.library-card')).toHaveClass('pdf-imported')
    expect(document.querySelector('canvas')).toBeVisible()
    expect(saveOfflinePdf).toHaveBeenCalledTimes(1)
    fireEvent.change(document.querySelector('select')!, { target: { value: 'pdf' } })
    fireEvent.input(document.querySelector('input[type=search]')!, { target: { value: 'Quantum' } })
    expect(document.querySelector<HTMLAnchorElement>('.library-note-link')!.getAttribute('href')).toContain('page=2')
  })
  it('keeps PDF replacement available to keyboard users and reports invalid files', async () => {
    vi.mocked(validateOfflinePdf).mockRejectedValueOnce(new Error('Invalid PDF'))
    renderOfflineIndex(fixture())
    const drop = document.querySelector<HTMLElement>('.library-drop')!
    const input = drop.querySelector('input')!
    const click = vi.spyOn(input, 'click')
    expect(drop.tabIndex).toBe(0)
    fireEvent.keyDown(drop, { key: 'Enter' })
    expect(click).toHaveBeenCalledOnce()
    fireEvent.drop(drop, { dataTransfer: { files: [new File(['bad'], 'bad.pdf')] } })
    await waitFor(() => expect(document.querySelector('.library-pdf-status')!.textContent).toBe('Invalid PDF'))
    expect(saveOfflinePdf).not.toHaveBeenCalled()
  })
})

it('shows a pending-save preview when browser storage is restricted', async () => {
  vi.mocked(saveOfflinePdf).mockRejectedValueOnce(new Error('Storage restricted'))
  renderOfflineIndex(fixture())
  const file = new File(['%PDF-test'], 'upload.pdf', { type: 'application/pdf' })
  fireEvent.drop(document.querySelector('.library-drop')!, { dataTransfer: { files: [file] } })
  await waitFor(() => expect(document.querySelector('.library-pdf-status')!.textContent).toContain('待保存'))
  expect(document.querySelector('.library-pdf-status')!.textContent).toContain('浏览器存储受限')
  expect(document.querySelector('.library-card')).not.toHaveClass('pdf-imported')
  expect(document.querySelector('canvas')).toBeVisible()
  expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled()
})

it('marks a denied directory authorization as temporary session use', async () => {
  vi.mocked(saveOfflinePdf).mockResolvedValueOnce('session')
  renderOfflineIndex(fixture())
  fireEvent.drop(document.querySelector('.library-drop')!, {
    dataTransfer: { files: [new File(['%PDF'], 'lecture.pdf')] },
  })
  await waitFor(() => expect(document.querySelector('.library-pdf-status')!.textContent).toContain('本次会话有效'))
  expect(document.querySelector('.library-card')).toHaveClass('pdf-session')
  expect(document.querySelector('.library-card')).not.toHaveClass('pdf-imported')
  expect(document.querySelector('canvas')).toBeVisible()
})
