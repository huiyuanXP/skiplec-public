import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadNoteFilePreview } from './noteFilePreview'
import { PDF_WORKER_URL } from './pdfWorker'
import type { NoteFile } from '../types'

const mockRender = vi.fn()
const mockGetPage = vi.fn()
const mockGetDocument = vi.fn()

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mockGetDocument,
}))

describe('loadNoteFilePreview PDF handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => ({})),
    })
    Object.defineProperty(HTMLCanvasElement.prototype, 'toDataURL', {
      configurable: true,
      value: vi.fn(() => 'data:image/jpeg;base64,preview'),
    })

    mockRender.mockReturnValue({ promise: Promise.resolve() })
    mockGetPage.mockResolvedValue({
      getViewport: () => ({ width: 320, height: 180 }),
      render: mockRender,
    })
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve({ getPage: mockGetPage }),
    })
  })

  it('renders the first page with the shared bundled worker', async () => {
    const pdfjs = await import('pdfjs-dist')
    const file = new File(['pdf'], 'slides.pdf', { type: 'application/pdf' })
    Object.defineProperty(file, 'arrayBuffer', {
      configurable: true,
      value: vi.fn().mockResolvedValue(new ArrayBuffer(3)),
    })
    const noteFile = { type: 'slides', name: file.name, file } as NoteFile

    await expect(loadNoteFilePreview(noteFile)).resolves.toBe('data:image/jpeg;base64,preview')

    expect(pdfjs.GlobalWorkerOptions.workerSrc).toBe(PDF_WORKER_URL)
    expect(PDF_WORKER_URL).toMatch(/pdf\.worker\.min\.mjs/)
    expect(PDF_WORKER_URL).not.toMatch(/^https?:\/\//)
    expect(mockGetDocument).toHaveBeenCalledWith({ data: expect.any(ArrayBuffer) })
    expect(mockGetPage).toHaveBeenCalledWith(1)
    expect(mockRender).toHaveBeenCalledOnce()
  })

  it('returns null when PDF parsing fails', async () => {
    mockGetDocument.mockImplementation(() => {
      throw new Error('invalid PDF')
    })
    const file = new File(['broken'], 'broken.pdf', { type: 'application/pdf' })
    Object.defineProperty(file, 'arrayBuffer', {
      configurable: true,
      value: vi.fn().mockResolvedValue(new ArrayBuffer(6)),
    })

    await expect(loadNoteFilePreview({ type: 'slides', name: file.name, file } as NoteFile)).resolves.toBeNull()
  })
})
