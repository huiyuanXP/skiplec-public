import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import {
  beginOfflinePdfImport,
  saveOfflinePdf,
  readOfflinePdf,
  getOfflinePdfSaveMode,
  validateOfflinePdf,
} from './pdfStorage'

vi.mock('./pdfjs', () => ({ getDocument: () => ({ promise: Promise.resolve({ numPages: 1 }), destroy: vi.fn() }) }))

function directory(bundleId: string) {
  const index = new File(
    [`<script id="offline-note-data">${JSON.stringify({ kind: 'index', bundleId })}</script>`],
    'index.html',
  )
  const write = vi.fn().mockResolvedValue(undefined)
  const close = vi.fn().mockResolvedValue(undefined)
  const getFileHandle = vi.fn(async (name: string) => ({
    getFile: async () => (name === 'index.html' ? index : new File(['placeholder'], name)),
    createWritable: async () => ({ write, close }),
  }))
  return { getFileHandle, write, close, queryPermission: async () => 'granted' }
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  sessionStorage.clear()
  vi.restoreAllMocks()
})

describe('offline PDF save destination', () => {
  it.each([0, 1])(
    'requires the real PDF when the imported file is a placeholder with expected pages %i',
    async (pages) => {
      const placeholder = new File(['%PDF-1.7\n<< /SkiplecPlaceholder true >>'], 'Lesson.pdf')
      await expect(validateOfflinePdf(placeholder, pages)).rejects.toThrow('原始 PDF')
    },
  )
  it('requests the export directory on first import and overwrites the matching PDF directly', async () => {
    const handle = directory('disk-bundle')
    const picker = vi.fn().mockResolvedValue(handle)
    Object.assign(window, { showDirectoryPicker: picker })
    const blob = new File(['%PDF-real'], 'source.pdf')
    const target = beginOfflinePdfImport('disk-bundle')
    expect(await saveOfflinePdf('disk-bundle', 'Lesson.pdf', blob, target)).toBe('disk')
    expect(picker).toHaveBeenCalledOnce()
    expect(handle.getFileHandle).toHaveBeenCalledWith('Lesson.pdf', { create: true })
    expect(handle.write).toHaveBeenCalledWith(blob)
    expect(handle.close).toHaveBeenCalledOnce()
    expect(await getOfflinePdfSaveMode('disk-bundle', 'Lesson.pdf')).toBe('disk')
    await beginOfflinePdfImport('disk-bundle')
    expect(picker).toHaveBeenCalledOnce()
  })
  it('uses a tab session after permission refusal and asks only once during that session', async () => {
    const picker = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'))
    Object.assign(window, { showDirectoryPicker: picker })
    const blob = new File(['%PDF-real'], 'source.pdf')
    const target = beginOfflinePdfImport('temporary-bundle')
    expect(await saveOfflinePdf('temporary-bundle', 'Lesson.pdf', blob, target)).toBe('session')
    expect(await readOfflinePdf('temporary-bundle', 'Lesson.pdf')).toBeDefined()
    expect(await getOfflinePdfSaveMode('temporary-bundle', 'Lesson.pdf')).toBe('session')
    await beginOfflinePdfImport('temporary-bundle')
    expect(picker).toHaveBeenCalledOnce()
    sessionStorage.clear()
    expect(await readOfflinePdf('temporary-bundle', 'Lesson.pdf')).toBeUndefined()
  })
  it('validates the selected folder belongs to this export before writing a PDF', async () => {
    const handle = directory('different-export')
    Object.assign(window, { showDirectoryPicker: vi.fn().mockResolvedValue(handle) })
    await expect(beginOfflinePdfImport('expected-export')).rejects.toThrow('本次导出')
    expect(handle.write).not.toHaveBeenCalled()
  })
})
