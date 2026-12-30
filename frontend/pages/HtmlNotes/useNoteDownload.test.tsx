import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { PDFDocument, PDFName } from 'pdf-lib'
import type { TiptapEditorRef } from '../../components/TiptapEditor'
import { ChapterEnds } from '../../components/TiptapEditor/extensions/ChapterEnds'
import { useNoteDownload } from './useNoteDownload'
import { captureError } from '../../lib/errors'
import { htmlToMarkdown } from '../../utils/markdownConverter'
import type { HtmlNoteView } from './types'
import { ApiError, apiService } from '../../services/api'
import { fetchNoteContent, type NoteContent } from '../../services/noteContentService'

vi.mock('../../services/noteContentService', () => ({ fetchNoteContent: vi.fn() }))

const zipFileMock = vi.fn()
const zipGenerateAsyncMock = vi.fn()
const notifyErrorMock = vi.fn()
const pdfLoadMock = vi.fn()
const pdfWorkerMock = vi.fn()
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string> | string) =>
      typeof options === 'string' ? options : key.replace(/{{(\w+)}}/g, (token, name) => options?.[name] ?? token),
  }),
}))
vi.mock('../../components/NotificationSystem', () => ({
  useTaskNotifications: () => ({ notifyError: notifyErrorMock }),
}))
vi.mock('../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../services/api/client')>('../../services/api/client')
  return {
    API_BASE_URL: 'https://api.example.com/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
    apiService: { get: vi.fn(), getPdfManifest: vi.fn() },
  }
})
vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))
vi.mock('../../lib/pdfjsCompat', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  PDFWorker: function () {
    return pdfWorkerMock()
  },
  getDocument: (o: unknown) => pdfLoadMock(o),
}))
vi.mock('jszip', () => ({ default: vi.fn(() => ({ file: zipFileMock, generateAsync: zipGenerateAsyncMock })) }))

const note: HtmlNoteView = {
  id: 'reader',
  title: 'Reader note',
  htmlContent: '',
  createdAt: new Date(),
  noteType: 'markdown',
  taskId: 'reader-task',
  fileName: 'note.md',
}
const secondNote = { ...note, title: 'Second note', id: 'second', taskId: 'second-task', fileName: 'second.md' }
const template =
  '<!doctype html><script type="application/json" id="offline-note-data">__SKIPLEC_OFFLINE_DATA__</script><div id="root"></div>'
function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.readAsText(blob)
  })
}
// jsdom provides Blob data through FileReader.
Blob.prototype.text = function () {
  return readBlob(this)
}
Blob.prototype.arrayBuffer = function () {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error)
    reader.readAsArrayBuffer(this)
  })
}

function expectPdfBytes(path: string) {
  const requests = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('.pdf'))
  expect(requests).toHaveLength(1)
  expect(requests[0][0]).toBe(`https://api.example.com/api/html_notes/task/reader-task/file/${path}`)
  expect(new Headers(requests[0][1]?.headers).get('Authorization')).toBe('Bearer token')
  expect(pdfLoadMock).toHaveBeenCalledWith({
    data: new Uint8Array([37, 80, 68, 70]),
    isEvalSupported: false,
    worker: pdfWorkerMock.mock.results[0].value,
  })
}

function readablePdf(numPages: number, destroy = vi.fn()) {
  return {
    promise: Promise.resolve({ numPages, getPage: async () => ({ getTextContent: async () => ({ items: [] }) }) }),
    destroy,
  }
}

function hook(content: string | null = '# Notes') {
  return renderHook(() => useNoteDownload(note, { current: null }, content === null ? null : body(content)))
}
function editorRef(html: string) {
  return {
    current: {
      getEditor: () => ({}),
      getHTML: () => html,
      markdown: () => htmlToMarkdown(html, { imageBaseUrl: 'https://api.example.com/api/html_notes/task/reader-task/file/' }),
    } as TiptapEditorRef,
  }
}
function embeddedJson(html: string) {
  const json = new DOMParser().parseFromString(html, 'text/html').querySelector('#offline-note-data')?.textContent
  if (!json) throw new Error('Missing offline note data')
  return json
}
function zipText(name: string) {
  const text = zipFileMock.mock.calls.find(([file]) => file === name)?.[1]
  if (typeof text !== 'string') throw new Error('Missing ZIP entry: ' + name)
  return text
}
async function downloadedData() {
  const blob = vi.mocked(URL.createObjectURL).mock.calls[0][0] as Blob
  const html = await readBlob(blob)
  return { html, data: JSON.parse(embeddedJson(html)), blob }
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: vi.fn(),
    fillText: vi.fn(),
  } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGQAAAABJRU5ErkJggg==',
  )
  pdfLoadMock.mockReset().mockImplementation(() => readablePdf(3))
  pdfWorkerMock.mockReset().mockImplementation(() => ({ promise: Promise.resolve(), destroy: vi.fn() }))
  window.localStorage.setItem('auth_token', 'token')
  vi.mocked(apiService.get).mockResolvedValue({})
  vi.mocked(apiService.getPdfManifest).mockResolvedValue({})
  vi.mocked(fetchNoteContent).mockReset()
  zipGenerateAsyncMock.mockResolvedValue(new Blob(['zip']))
  global.fetch = vi.fn(async (url: RequestInfo | URL) => {
    if (String(url).endsWith('.pdf')) return new Response('%PDF', { headers: { 'Content-Type': 'application/pdf' } })
    if (/\.(png|svg)$/.test(String(url))) return new Response('image', { headers: { 'Content-Type': 'image/png' } })
    return new Response(template)
  })
  URL.createObjectURL = vi.fn(() => 'blob:download')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
})

function body(content: string, taskId = note.taskId): NoteContent {
  return { task_id: taskId, content, format: 'markdown', version: 1, updated_at: null }
}

function pendingBody() {
  let resolve!: (value: NoteContent) => void
  vi.mocked(fetchNoteContent).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done
    }),
  )
  return resolve
}

describe('note body readiness', () => {
  it.each(['html', 'markdown'] as const)('waits for the note body before downloading %s', async (format) => {
    const resolve = pendingBody()
    const { result } = hook(null)
    let download!: Promise<boolean>
    await act(async () => {
      download = result.current.handleDownloadNote(format)
    })
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(result.current.isDownloading).toBe(true)
    expect(fetchNoteContent).toHaveBeenCalledWith(note.taskId, { signal: expect.any(AbortSignal) })
    await act(async () => {
      resolve(body('# Loaded'))
      expect(await download).toBe(true)
    })
    expect(result.current.isDownloading).toBe(false)
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
    if (format === 'html') expect((await downloadedData()).data.content).toBe('# Loaded')
    else expect(zipFileMock).toHaveBeenCalledWith('note.md', '# Loaded')
  })
  it('shows the network failure and retries the body request', async () => {
    vi.mocked(fetchNoteContent)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(body('# Retried'))
    const { result } = hook(null)
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(false)
    })
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      expect.stringMatching(/Could not load the note body.*Failed to fetch/),
    )
    expect(result.current.isDownloading).toBe(false)
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(true)
    })
    expect((await downloadedData()).data.content).toBe('# Retried')
  })

  it('explains a missing note', async () => {
    vi.mocked(fetchNoteContent).mockResolvedValueOnce(null)
    const { result } = hook(null)
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledWith('Download failed', expect.stringContaining('Note not found. It may be in Trash.'))
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it.each([
    ['uses edits made while the request was in flight', note, '# Edited'],
    ['keeps the original note after switching notes', secondNote, '# Original'],
  ] as const)('%s', async (_, opened, expected) => {
    const resolve = pendingBody()
    const editor: React.MutableRefObject<TiptapEditorRef | null> = { current: null }
    const initialProps: { selected: HtmlNoteView; content: NoteContent | null } = { selected: note, content: null }
    const { result, rerender } = renderHook(({ selected, content }) => useNoteDownload(selected, editor, content), {
      initialProps,
    })
    let download!: Promise<boolean>
    act(() => {
      download = result.current.handleDownloadNote()
    })
    editor.current = editorRef('<h1>Edited</h1>').current
    rerender({ selected: opened, content: body('# Saved', opened.taskId) })
    await act(async () => {
      resolve(body('# Original'))
      expect(await download).toBe(true)
    })
    expect((await downloadedData()).data.content).toBe(expected)
    expect(fetchNoteContent).toHaveBeenCalledWith(note.taskId, { signal: expect.any(AbortSignal) })
  })

  it('exports an empty loaded body without a request', async () => {
    const { result } = hook('')
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(true)
    })
    expect(fetchNoteContent).not.toHaveBeenCalled()
    expect((await downloadedData()).data.content).toBe('')
  })

  it('uses the loaded body while the editor initializes', async () => {
    const editor = { current: { getEditor: () => null, getHTML: () => '', markdown: () => '' } as TiptapEditorRef }
    const { result } = renderHook(() => useNoteDownload(note, editor, body('# Saved')))
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(true)
    })
    expect((await downloadedData()).data.content).toBe('# Saved')
    expect(fetchNoteContent).not.toHaveBeenCalled()
  })
})

describe('HTML note body', () => {
  const htmlNote = { ...note, noteType: 'html' as const, fileName: 'note #1.html' }
  it.each(['html', 'markdown', 'batch'] as const)(
    'uses the rendered formula and original image for %s',
    async (format) => {
      const raw = '<h1>HTML note</h1><p>$a_1$</p>'
      const rendered = new DOMParser().parseFromString(
        '<h1>HTML note</h1><p><span class="katex"><math><semantics><annotation encoding="application/x-tex">a_1</annotation></semantics></math></span></p>' +
          '<img src="images/chart.png" alt="chart"><span role="alert" data-image-load-failure="">Failed to load image</span>',
        'text/html',
      )
      Object.defineProperty(rendered, 'URL', { value: 'about:srcdoc' })
      // jsdom creates the frame but leaves srcdoc parsing to the test.
      const srcdoc = vi.spyOn(HTMLIFrameElement.prototype, 'srcdoc', 'set').mockImplementationOnce(function (
        this: HTMLIFrameElement,
      ) {
        Object.defineProperty(this, 'contentDocument', { value: rendered })
        queueMicrotask(() => this.dispatchEvent(new Event('load')))
      })
      if (format === 'batch') vi.mocked(fetch).mockResolvedValueOnce(new Response(template))
      vi.mocked(fetch).mockResolvedValueOnce(new Response(raw))
      const { result } = renderHook(() => useNoteDownload(htmlNote, { current: null }, null))
      await act(async () => {
        expect(
          await (format === 'batch'
            ? result.current.handleDownloadBatch([htmlNote], true)
            : result.current.handleDownloadNote(format)),
        ).toBe(true)
      })
      expect(fetch).toHaveBeenCalledWith(
        'https://api.example.com/api/html_notes/task/reader-task/html/note%20%231.html',
        expect.objectContaining({ credentials: 'include' }),
      )
      expect(srcdoc).toHaveBeenCalledWith(raw)
      srcdoc.mockRestore()
      expect(document.querySelector('iframe')).toBeNull()
      let content: string
      if (format === 'markdown') {
        content = zipText('note #1.md')
        expect(zipFileMock).toHaveBeenCalledWith('images/chart.png', expect.any(Blob))
      } else {
        const data =
          format === 'html' ? (await downloadedData()).data : JSON.parse(embeddedJson(zipText('Reader note.html')))
        content = data.content
        expect(data.images['images/chart.png']).toBe('data:image/png;base64,aW1hZ2U=')
      }
      expect(content).toContain('# HTML note')
      expect(content).toContain('$a_1$')
      expect(content).toContain('![chart](images/chart.png)')
      expect(content).not.toContain('Failed to load image')
    },
  )

  it.each([
    ['interactive', '# Rendered'],
    ['loading', '# Original'],
    [null, '# Original'],
  ])('bounds the wait for scripts while the frame is %s', async (readyState, expected) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('<h1>Original</h1>'))
    const { result } = renderHook(() => useNoteDownload(htmlNote, { current: null }, null))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let download!: Promise<boolean>
      await act(async () => {
        const mounted = new Promise<void>((resolve) => {
          const observer = new MutationObserver(() => {
            if (document.querySelector('iframe')) {
              observer.disconnect()
              resolve()
            }
          })
          observer.observe(document.body, { childList: true })
        })
        download = result.current.handleDownloadNote('markdown')
        await mounted
      })
      const frame = document.querySelector('iframe')
      if (!frame) throw new Error('Missing note frame')
      expect(frame.hidden).toBe(true)
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin')
      if (readyState) {
        const doc = new DOMParser().parseFromString('<h1>Rendered</h1>', 'text/html')
        Object.defineProperties(doc, { URL: { value: 'about:srcdoc' }, readyState: { value: readyState } })
        Object.defineProperty(frame, 'contentDocument', { value: doc })
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(14_999)
        expect(URL.createObjectURL).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(await download).toBe(true)
      })
      expect(zipFileMock).toHaveBeenCalledWith('note #1.md', expected)
      expect(frame.isConnected).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops on an HTML read failure', async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const { result } = renderHook(() => useNoteDownload(htmlNote, { current: null }, null))
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(false)
    })
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      expect.stringContaining('Could not load the note body.'),
    )
  })
})

describe('HTML download', () => {
  it('downloads one HTML containing source PDFs and reader Markdown, preserving math and capsules', async () => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { original_name: 'Slides.pdf', hash_name: 'source.pdf', pages: 3, aliases: ['oldHash'] },
    })
    const markdown = '# Notes\n\n$E=mc^2$\n\n<span data-citation="" data-hash="ab12cd34" data-page="2"></span>'
    const { result } = hook(markdown)
    await act(async () => {
      expect(await result.current.handleDownloadNote('html')).toBe(true)
    })
    const { data, blob } = await downloadedData()
    expect(data).toMatchObject({
      title: note.title,
      content: markdown,
      pdfs: [{ hash: 'ab12cd34', name: 'Slides.pdf', pages: 3, aliases: ['oldHash'], data: btoa('%PDF') }],
      images: {},
    })
    expect(blob.type).toBe('text/html;charset=utf-8')
    expect(apiService.getPdfManifest).toHaveBeenCalledWith(note.taskId, { signal: expect.any(AbortSignal) })
    expect(apiService.get).not.toHaveBeenCalledWith(expect.stringContaining('all_pages'))
    expect(fetch).toHaveBeenCalledWith(
      'https://api.example.com/api/html_notes/task/reader-task/file/source.pdf',
      expect.objectContaining({ credentials: 'include' }),
    )
    const pdfInit = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('source.pdf'))?.[1]
    expect(new Headers(pdfInit?.headers).get('Authorization')).toBe('Bearer token')
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('slides_img'))).toBe(false)
    expect(zipGenerateAsyncMock).not.toHaveBeenCalled()
  })
  it('embeds referenced task images and safely encodes title/content inside the JSON script', async () => {
    const dangerous = '</script><script>alert(1)</script>'
    const { result } = renderHook(() =>
      useNoteDownload(
        { ...note, title: dangerous },
        { current: null },
        body(`${dangerous}\n\n![diagram](images/diagram.png)`),
      ),
    )
    await act(async () => {
      await result.current.handleDownloadNote('html')
    })
    const { data, html } = await downloadedData()
    expect(data.title).toBe(dangerous)
    expect(data.content).toContain(dangerous)
    expect(data.images['images/diagram.png']).toBe('data:image/png;base64,aW1hZ2U=')
    expect(html).not.toContain(dangerous)
    expect(html).toContain('\\u003c/script\\u003e')
  })
  it('embeds external images with an anonymous request', async () => {
    const { result } = hook('![External](https://example.test/external.png)')
    await act(async () => {
      expect(await result.current.handleDownloadNote('html')).toBe(true)
    })
    expect(fetch).toHaveBeenCalledWith('https://example.test/external.png', {
      signal: expect.any(AbortSignal),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    expect((await downloadedData()).data.images['https://example.test/external.png']).toBe(
      'data:image/png;base64,aW1hZ2U=',
    )
  })
  it('reports an external image failure before creating the HTML', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403 } as Response)
    const { result } = hook('![External](https://example.test/external.png)')
    await act(async () => {
      expect(await result.current.handleDownloadNote('html')).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledOnce()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it('leaves the cards drawn at the chapter ends out of the file', async () => {
    const element = document.body.appendChild(document.createElement('div'))
    const editor = new Editor({
      element,
      extensions: [StarterKit, ChapterEnds],
      content: '<h2>One</h2><p>First chapter.</p><h2>Two</h2><p>Second chapter.</p>',
    })
    const containers = element.querySelectorAll('note-chapter-end')
    expect(containers).toHaveLength(2)
    containers.forEach((container) => (container.innerHTML = '<div>Quick Check: the hidden quiz text</div>'))
    const { result } = renderHook(() =>
      useNoteDownload(
        note,
        {
          current: {
            getEditor: () => editor,
            getHTML: () => editor.getHTML(),
            markdown: () =>
              htmlToMarkdown(editor.getHTML(), {
                imageBaseUrl: 'https://api.example.com/api/html_notes/task/reader-task/file/',
              }),
          } as TiptapEditorRef,
        },
        body(''),
      ),
    )

    await act(async () => {
      expect(await result.current.handleDownloadNote('html')).toBe(true)
    })

    const { data, html } = await downloadedData()
    expect(data.content).toContain('First chapter.')
    expect(data.content).toContain('Second chapter.')
    expect(html).not.toMatch(/Quick Check|hidden quiz text|note-chapter-end/)
    editor.destroy()
    element.remove()
  })
  it('exports unsaved editor content', async () => {
    const editor = editorRef('<h1>Unsaved</h1><span data-type="inlineMath" data-latex="x^2"></span>')
    const { result } = renderHook(() => useNoteDownload(note, editor, body('Saved')))
    await act(async () => {
      await result.current.handleDownloadNote('html')
    })
    expect((await downloadedData()).data.content).toContain('# Unsaved')
    expect((await downloadedData()).data.content).toContain('x^2')
  })
  it('reports PDF failure and supports retry', async () => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: 'source.pdf', original_name: 'source.pdf', pages: 2 },
    })
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403 } as Response)
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadNote('html')).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledOnce()
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      expect.stringContaining('Export stopped at "Reader note". Could not load the PDF file.'),
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(result.current.isDownloading).toBe(false)
    await act(async () => {
      expect(await result.current.handleDownloadNote('html')).toBe(true)
    })
  })
})

describe('Markdown download', () => {
  it('uses the manifest offset for the second PDF even with no slide inventory', async () => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: 'first.pdf', original_name: 'first.pdf', pages: 4 },
      ef56ab78: { hash_name: 'second.pdf', original_name: 'second.pdf', pages: 3 },
    })
    const { result } = hook('<span data-citation="" data-hash="ef56ab78" data-page="2"></span>')
    await act(async () => {
      expect(await result.current.handleDownloadNote('markdown')).toBe(true)
    })
    expect(apiService.getPdfManifest).toHaveBeenCalledWith(note.taskId, { signal: expect.any(AbortSignal) })
    expect(zipFileMock).toHaveBeenCalledWith('note.md', '![Page 2](slides_img/page_006.png)')
  })
  it('stops when a slide hash is absent from the manifest', async () => {
    vi.mocked(apiService.get).mockResolvedValue({ ab12cd34_001: {} })
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadNote('markdown')).toBe(false)
    })
    expect(apiService.getPdfManifest).toHaveBeenCalledOnce()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it('packages Markdown and every manifest/citation/body image with cumulative PDF page mapping', async () => {
    vi.mocked(apiService.get).mockResolvedValue({ ab12cd34_001: {}, ef56ab78_001: {}, ef56ab78_003: {} })
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: 'first.pdf', original_name: 'first.pdf', pages: 4 },
      ef56ab78: { hash_name: 'second.pdf', original_name: 'second.pdf', pages: 3 },
    })
    const { result } = hook(
      '# Notes\n\n<span data-citation="" data-hash="ef56ab78" data-page="2"></span>\n\n![figure](images/figure.png)\n\n$$x^2$$',
    )
    await act(async () => {
      expect(await result.current.handleDownloadNote('markdown')).toBe(true)
    })
    for (const path of [
      'slides_img/page_001.png',
      'slides_img/page_005.png',
      'slides_img/page_006.png',
      'slides_img/page_007.png',
      'images/figure.png',
    ])
      expect(zipFileMock).toHaveBeenCalledWith(path, expect.any(Blob))
    expect(zipFileMock).toHaveBeenCalledWith('note.md', expect.stringContaining('![Page 2](slides_img/page_006.png)'))
    expect(zipFileMock).toHaveBeenCalledWith('note.md', expect.stringContaining('$$x^2$$'))
    expect(zipFileMock.mock.calls.every(([path]) => /\.(md|png)$/.test(path))).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(5)
  })
  it('localizes authenticated API image URLs and deduplicates images', async () => {
    const { result } = hook(
      '![one](https://api.example.com/api/html_notes/task/reader-task/file/images/a.png)\n\n<img src="/api/html_notes/task/reader-task/file/images/a.png">\n\n![external](https://example.org/a.png)',
    )
    await act(async () => {
      await result.current.handleDownloadNote('markdown')
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(zipFileMock).toHaveBeenCalledWith('note.md', expect.stringContaining('![one](images/a.png)'))
    expect(zipFileMock).toHaveBeenCalledWith('images/a.png', expect.any(Blob))
  })
  it('maps a kept citation old hash alias to the replaced PDF page', async () => {
    vi.mocked(apiService.get).mockResolvedValue({ newHash_001: {}, other_001: {} })
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      other: { hash_name: 'first.pdf', original_name: 'first.pdf', pages: 2 },
      newHash: { hash_name: 'second.pdf', original_name: 'second.pdf', pages: 3, aliases: ['oldHash'] },
    })
    const { result } = hook('<span data-citation="" data-hash="oldHash" data-page="2"></span>')
    await act(async () => {
      await result.current.handleDownloadNote('markdown')
    })
    expect(zipFileMock).toHaveBeenCalledWith('note.md', expect.stringContaining('![Page 2](slides_img/page_004.png)'))
  })
  it('uses actual earlier PDF length for sparse analyses', async () => {
    vi.mocked(apiService.get).mockResolvedValue({ ab12cd34_001: {}, ef56ab78_001: {}, ef56ab78_003: {} })
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: 'first.pdf', original_name: 'first.pdf', pages: 0 },
      ef56ab78: { hash_name: 'second.pdf', original_name: 'second.pdf', pages: 0 },
    })
    const destroy = vi.fn()
    pdfLoadMock.mockReturnValue(readablePdf(4, destroy))
    const { result } = hook('<span data-citation="" data-hash="ef56ab78" data-page="1"></span>')
    await act(async () => {
      await result.current.handleDownloadNote('markdown')
    })
    for (const page of ['001', '005', '007'])
      expect(zipFileMock).toHaveBeenCalledWith(`slides_img/page_${page}.png`, expect.any(Blob))
    expectPdfBytes('first.pdf')
    expect(destroy).toHaveBeenCalled()
  })
  it('stops when an earlier PDF page count is unavailable', async () => {
    vi.mocked(apiService.get).mockResolvedValue({ ab12cd34_001: {}, ef56ab78_001: {} })
    const destroy = vi.fn()
    pdfLoadMock.mockImplementation(() => ({ promise: Promise.reject(new Error('PDF unavailable')), destroy }))
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: 'first.pdf', original_name: 'first.pdf', pages: 0 },
      ef56ab78: { hash_name: 'second.pdf', original_name: 'second.pdf', pages: 0 },
    })
    const { result } = hook('# Notes')
    await act(async () => {
      expect(await result.current.handleDownloadNote('markdown')).toBe(false)
    })
    expect(zipGenerateAsyncMock).not.toHaveBeenCalled()
    expect(destroy).toHaveBeenCalled()
  })
  it.each([403, 404])('reports image HTTP %s before creating a partial download', async (status) => {
    vi.mocked(fetch).mockResolvedValue({ ok: false, status } as Response)
    const { result } = hook('![image](images/a.png)')
    await act(async () => {
      expect(await result.current.handleDownloadNote('markdown')).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledOnce()
    expect(zipGenerateAsyncMock).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it('downloads text-only Markdown', async () => {
    const { result } = hook('# Text')
    await act(async () => {
      await result.current.handleDownloadNote('markdown')
    })
    expect(zipFileMock).toHaveBeenCalledWith('note.md', '# Text')
    expect(fetch).not.toHaveBeenCalled()
    expect(zipGenerateAsyncMock).toHaveBeenCalledOnce()
  })
  it('keeps a Chat source-marker block in the Markdown export, its citation mapped like any other', async () => {
    const markdown =
      '# Text\n\n<details data-chat-insert open>\n<summary>From Chat</summary>\n\nInserted.\n\n<span data-citation="" data-hash="ab12cd34" data-page="2" data-label="p.2"></span>\n\n</details>'
    vi.mocked(apiService.get).mockResolvedValue({})
    const { result } = hook(markdown)
    await act(async () => {
      await result.current.handleDownloadNote('markdown')
    })
    const exported = String(zipFileMock.mock.calls.find(([name]) => name === 'note.md')?.[1])
    expect(exported).toContain('<details data-chat-insert open>\n<summary>From Chat</summary>')
    expect(exported).toContain('Inserted.')
    expect(exported).toContain('</details>')
    expect(exported).toMatch(/slides_img\/page_002\.png|data-citation/)
  })
  it('reports an unavailable image inventory', async () => {
    vi.mocked(apiService.get).mockRejectedValue(new Error('Unavailable'))
    const { result } = hook()
    await act(async () => {
      await result.current.handleDownloadNote('markdown')
    })
    expect(notifyErrorMock).toHaveBeenCalledOnce()
    expect(zipGenerateAsyncMock).not.toHaveBeenCalled()
  })
})

describe('resource path boundary', () => {
  it.each([
    '../private.png',
    'images/%2e%2e/private.png',
    'images/%252e%252e/private.png',
    '/other-task/file.png',
    'images/..%2fprivate.png',
  ])('rejects unsafe task image path %s', async (path) => {
    const { result } = hook(`![image](${path})`)
    await act(async () => {
      await result.current.handleDownloadNote('markdown')
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(zipGenerateAsyncMock).not.toHaveBeenCalled()
    expect(notifyErrorMock).toHaveBeenCalledOnce()
  })
  it('rejects traversal in PDF manifest filenames', async () => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: '../secret.pdf', original_name: '../secret.pdf', pages: 1 },
    })
    const { result } = hook()
    await act(async () => {
      await result.current.handleDownloadNote('html')
    })
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('/file/'))).toBe(false)
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
})

describe('batch HTML download', () => {
  it('exports the server version when requested for the open note', async () => {
    vi.mocked(fetchNoteContent).mockResolvedValueOnce(body('# Saved'))
    const { result } = hook('# Open')
    await act(async () => {
      expect(await result.current.handleDownloadBatch([note], true, undefined, true)).toBe(true)
    })
    expect(zipFileMock).toHaveBeenCalledWith('Reader note.html', expect.stringContaining('# Saved'))
  })
  it.each(['body', 'manifest'])('names the second note on %s failure and skips the ZIP', async (failure) => {
    const error = new TypeError('Failed to fetch')
    if (failure === 'body') vi.mocked(fetchNoteContent).mockRejectedValueOnce(error)
    else {
      vi.mocked(fetchNoteContent).mockResolvedValueOnce(body('# Other', secondNote.taskId))
      vi.mocked(apiService.getPdfManifest).mockResolvedValueOnce({}).mockRejectedValueOnce(error)
    }
    const { result } = hook()
    // A default-named note is reported by the heading the list shows.
    const failing = { ...secondNote, title: 'note', heading: 'Second note' }
    await act(async () => {
      expect(await result.current.handleDownloadBatch([note, failing], true)).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      expect.stringContaining('Export stopped at "Second note".'),
    )
    expect(notifyErrorMock.mock.calls[0][1]).toContain(
      failure === 'body' ? 'Failed to fetch' : 'Could not load the PDF list. Failed to fetch',
    )
    expect(zipGenerateAsyncMock).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it.each(['template', 'compression'])('reports a general error on batch %s failure', async (failure) => {
    vi.mocked(fetchNoteContent).mockResolvedValueOnce(body('# Other', secondNote.taskId))
    if (failure === 'template') vi.mocked(fetch).mockResolvedValueOnce(new Response('Invalid template'))
    else zipGenerateAsyncMock.mockRejectedValueOnce(new Error('Compression failed'))
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadBatch([note, secondNote], true)).toBe(false)
    })
    expect(zipGenerateAsyncMock).toHaveBeenCalledTimes(failure === 'compression' ? 1 : 0)
    expect(notifyErrorMock).toHaveBeenCalledWith('Download failed', 'Failed to download note. Please try again.')
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it('names the note whose downloaded PDF has no readable pages', async () => {
    const source = await PDFDocument.create()
    source.addPage()
    const whole = await source.save()
    let secondPdf = whole.slice(0, 17)
    vi.mocked(fetchNoteContent).mockImplementation(async (taskId) => body('# Sibling', taskId))
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: 'source.pdf', original_name: 'source.pdf', pages: 0 },
    })
    pdfLoadMock.mockImplementation(() => readablePdf(1))
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).endsWith('.pdf')
        ? new Response(String(url).includes('second-task') ? secondPdf : whole)
        : new Response(template),
    )
    const notes = [note, secondNote, { ...note, title: 'Third note', id: 'third', taskId: 'third-task' }]
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadBatch(notes, false)).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      expect.stringMatching(/"Second note".*"source.pdf" is damaged/),
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    secondPdf = whole
    await act(async () => {
      expect(await result.current.handleDownloadBatch(notes, false)).toBe(true)
    })
  })
  it('exports current unsaved notes and fetched sibling notes while copyright requests contain no source PDFs or slides', async () => {
    vi.mocked(fetchNoteContent).mockResolvedValueOnce(body('# Sibling', 'second-task'))
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: { hash_name: 'source.pdf', original_name: 'Source.pdf', pages: 2 },
    })
    const { result } = hook('# Unsaved\n\n![slide](slides_img/page_001.png)\n\n![diagram](images/diagram.png)')
    await act(async () => {
      expect(
        await result.current.handleDownloadBatch(
          [note, { ...note, id: 'second', taskId: 'second-task', fileName: 'second.md' }],
          true,
        ),
      ).toBe(true)
    })
    expect(fetchNoteContent).toHaveBeenCalledWith('second-task', { signal: expect.any(AbortSignal) })
    expect(vi.mocked(fetch).mock.calls.some(([url]) => /\.pdf|slides_img/.test(String(url)))).toBe(false)
    const data = JSON.parse(embeddedJson(zipText('Reader note.html')))
    expect(data.content).toContain('# Unsaved')
    expect(data.content).not.toContain('slides_img')
    expect(data.images['images/diagram.png']).toBe('data:image/png;base64,aW1hZ2U=')
    expect(zipFileMock.mock.calls.map(([file]) => file)).toEqual([
      'Reader note.html',
      'Reader note.pdf',
      'Reader note_2.html',
      'Reader note_2.pdf',
      'readme.md',
      'index.html',
    ])
  })
  it('warns before exporting more than 100 notes and starts no work', async () => {
    const notes = Array.from({ length: 101 }, (_, index) => ({
      ...note,
      id: `reader-${index}`,
      taskId: `task-${index}`,
      fileName: `note-${index}.md`,
    }))
    const { result } = hook()

    expect(await result.current.handleDownloadBatch(notes, true)).toBe(false)

    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Export too large',
      'Export at most 100 notes at a time. Export folder by folder instead.',
    )
    expect(global.fetch).not.toHaveBeenCalled()
    expect(zipGenerateAsyncMock).not.toHaveBeenCalled()
    expect(result.current.isDownloading).toBe(false)
  })
  it('returns false for an empty selection and preserves a retry after a failed batch', async () => {
    const { result } = hook()
    expect(await result.current.handleDownloadBatch([], true)).toBe(false)
    vi.mocked(apiService.getPdfManifest).mockRejectedValueOnce(new Error('Denied'))
    await act(async () => {
      expect(await result.current.handleDownloadBatch([note], true)).toBe(false)
    })
    expect(result.current.isDownloading).toBe(false)
    expect(notifyErrorMock).toHaveBeenCalledOnce()
    await act(async () => {
      expect(await result.current.handleDownloadBatch([note], true)).toBe(true)
    })
  })
})

it('recomputes export offsets when a replaced non-last PDF has a different page count', async () => {
  vi.mocked(apiService.getPdfManifest).mockResolvedValue({
    replacedHash: {
      original_name: 'replacement.pdf',
      hash_name: 'replacement.pdf',
      pages: 0,
      aliases: ['oldHash'],
    },
    finalHash: { original_name: 'final.pdf', hash_name: 'final.pdf', pages: 3 },
  })
  const destroy = vi.fn()
  pdfLoadMock.mockReturnValue(readablePdf(5, destroy))
  const { result } = hook('Copyright body')
  await act(async () => {
    expect(await result.current.handleDownloadBatch([note], true)).toBe(true)
  })
  expectPdfBytes('replacement.pdf')
  expect(destroy).toHaveBeenCalled()
  const data = JSON.parse(embeddedJson(zipText('Reader note.html')))
  expect(data.pdfs[0]).toMatchObject({ hash: 'replacedHash', pages: 5, pageOffset: 0, aliases: ['oldHash'] })
  expect(data.pdfs[1]).toMatchObject({ hash: 'finalHash', pages: 3, pageOffset: 5 })
})

it('resolves missing preceding source page counts for copyright exports while packaging only placeholders and note content', async () => {
  vi.mocked(apiService.getPdfManifest).mockResolvedValue({
    ab12cd34: { hash_name: 'first.pdf', original_name: 'first.pdf', pages: 0 },
    ef56ab78: { hash_name: 'last.pdf', original_name: 'last.pdf', pages: 0 },
  })
  const destroy = vi.fn()
  pdfLoadMock.mockReturnValue(readablePdf(4, destroy))
  const { result } = hook('Copyright body')
  await act(async () => {
    expect(await result.current.handleDownloadBatch([note], true)).toBe(true)
  })
  expectPdfBytes('first.pdf')
  expect(destroy).toHaveBeenCalled()
  for (const [filename, content] of zipFileMock.mock.calls) {
    if (String(filename).endsWith('.html')) {
      const json = embeddedJson(content)
      expect(json).not.toContain('"data"')
      expect(json).not.toContain('%PDF')
      expect(json).not.toContain('"pdfText"')
    }
  }
  const data = JSON.parse(embeddedJson(zipText('Reader note.html')))
  expect(data.pdfs[1]).toMatchObject({ pageOffset: 4, file: 'Reader note.pdf' })
})

const slides = { hash_name: 'source.pdf', original_name: 'Slides.pdf', pages: 0 }
const damagedList = 'The PDF list of this note is damaged. Regenerate its slides to rebuild it.'
const stalled = 'The server stopped responding. Check your connection, then try again.'

describe.each(['single', 'batch'] as const)('%s export recovery', (mode) => {
  function start(current: ReturnType<typeof useNoteDownload>, signal?: AbortSignal, zip = false) {
    return mode === 'single'
      ? current.handleDownloadNote(zip ? 'markdown' : 'html', signal)
      : current.handleDownloadBatch([note], zip, signal)
  }

  it.each(['body', 'manifest', 'PDF headers', 'PDF stream', 'ZIP'])('cancels during %s and retries', async (step) => {
    const controller = new AbortController()
    vi.mocked(fetchNoteContent).mockResolvedValue(body('# Notes'))
    const hanging = new Promise<never>(() => {})
    if (step === 'body') vi.mocked(fetchNoteContent).mockReturnValueOnce(hanging)
    if (step === 'manifest') vi.mocked(apiService.getPdfManifest).mockReturnValueOnce(hanging)
    if (step === 'ZIP') zipGenerateAsyncMock.mockReturnValueOnce(hanging)
    let partial: Response | undefined
    if (step.startsWith('PDF')) {
      vi.mocked(apiService.getPdfManifest).mockResolvedValueOnce({ ab12cd34: slides })
      if (mode === 'batch') vi.mocked(fetch).mockResolvedValueOnce(new Response(template))
      if (step === 'PDF headers') vi.mocked(fetch).mockReturnValueOnce(hanging)
      else {
        partial = new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(new Uint8Array([37, 80]))
            },
          }),
        )
        vi.mocked(fetch).mockResolvedValueOnce(partial)
      }
    }
    const { result } = hook(null)
    let download!: Promise<boolean>
    await act(async () => {
      download = start(result.current, controller.signal, step === 'ZIP')
    })
    const request = () => {
      if (step === 'body') return vi.mocked(fetchNoteContent).mock.calls[0]?.[1]?.signal
      if (step === 'manifest') return vi.mocked(apiService.getPdfManifest).mock.calls[0]?.[1]?.signal
      if (step === 'ZIP') return zipGenerateAsyncMock.mock.calls.length > 0
      return vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('.pdf'))?.[1]?.signal
    }
    await vi.waitFor(() => {
      expect(request()).toBeTruthy()
      if (partial) expect(partial.bodyUsed).toBe(true)
    })
    expect(result.current.isDownloading).toBe(true)
    await act(async () => {
      controller.abort()
      expect(await download).toBe(false)
    })
    if (step !== 'ZIP') expect(request()).toHaveProperty('aborted', true)
    expect(result.current.isDownloading).toBe(false)
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(notifyErrorMock).not.toHaveBeenCalled()
    expect(captureError).not.toHaveBeenCalled()
    await act(async () => {
      expect(await start(result.current, undefined, step === 'ZIP')).toBe(true)
    })
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
  })

  it('releases the PDF worker when cancelling a pending page read', async () => {
    const controller = new AbortController()
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: slides })
    const reading = Promise.withResolvers<void>()
    const pending = () => {
      reading.resolve()
      return new Promise<never>(() => {})
    }
    const destroy = vi.fn()
    pdfLoadMock.mockReturnValueOnce({
      promise: Promise.resolve({
        numPages: 1,
        getPage: mode === 'single' ? pending : async () => ({ getTextContent: pending }),
      }),
      destroy,
    })
    const { result } = hook()
    await act(async () => {
      const download = start(result.current, controller.signal)
      await reading.promise
      controller.abort()
      expect(await download).toBe(false)
    })
    expect(destroy).toHaveBeenCalledOnce()
    expect(pdfWorkerMock.mock.results[0].value.destroy).toHaveBeenCalledOnce()
    expect(result.current.isDownloading).toBe(false)
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(notifyErrorMock).not.toHaveBeenCalled()
  })

  it.each(['Could not read pdf_manifest.json; try again later', damagedList])(
    'reports manifest 503 and retries: %s',
    async (detail) => {
      vi.mocked(apiService.getPdfManifest).mockRejectedValueOnce(new ApiError(detail, 503, 'Unavailable', detail))
      const { result } = hook()
      await act(async () => {
        expect(await start(result.current)).toBe(false)
      })
      expect(URL.createObjectURL).not.toHaveBeenCalled()
      expect(notifyErrorMock).toHaveBeenCalledWith(
        'Download failed',
        expect.stringContaining('Export stopped at "Reader note". Could not load the PDF list. ' + detail),
      )
      await act(async () => {
        expect(await start(result.current)).toBe(true)
      })
      expect(URL.createObjectURL).toHaveBeenCalledOnce()
    },
  )
})

it('keeps the new export active when the cancelled ZIP resolves', async () => {
  let finish!: (value: Blob) => void
  zipGenerateAsyncMock.mockReturnValueOnce(
    new Promise<Blob>((resolve) => {
      finish = resolve
    }),
  )
  const controller = new AbortController()
  const { result } = hook(null)
  vi.mocked(fetchNoteContent).mockResolvedValueOnce(body('# Old'))
  const resolve = pendingBody()
  let first!: Promise<boolean>
  let next!: Promise<boolean>
  await act(async () => {
    first = result.current.handleDownloadNote('markdown', controller.signal)
  })
  expect(zipGenerateAsyncMock).toHaveBeenCalledOnce()
  await act(async () => {
    controller.abort()
    next = result.current.handleDownloadNote()
    expect(await first).toBe(false)
    finish(new Blob(['old']))
  })
  expect(result.current.isDownloading).toBe(true)
  expect(URL.createObjectURL).not.toHaveBeenCalled()
  await act(async () => {
    resolve(body('# New'))
    expect(await next).toBe(true)
  })
  expect(result.current.isDownloading).toBe(false)
  expect(URL.createObjectURL).toHaveBeenCalledOnce()
  expect((await downloadedData()).data.content).toBe('# New')
})

it('stops a stalled body at 60 seconds and retries', async () => {
  vi.useFakeTimers()
  try {
    pendingBody()
    vi.mocked(fetchNoteContent).mockResolvedValueOnce(body('# Retry'))
    const { result } = hook(null)
    let download!: Promise<boolean>
    await act(async () => {
      download = result.current.handleDownloadNote('markdown')
      await vi.advanceTimersByTimeAsync(59_999)
    })
    expect(result.current.isDownloading).toBe(true)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(result.current.isDownloading).toBe(false)
    expect(await download).toBe(false)
    expect(vi.mocked(fetchNoteContent).mock.calls[0][1]?.signal?.aborted).toBe(true)
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      'Export stopped at "Reader note". Could not load the note body. ' + stalled,
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    await act(async () => {
      expect(await result.current.handleDownloadNote('markdown')).toBe(true)
    })
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

function servePdf(bytes: Uint8Array) {
  vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: slides })
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).endsWith('.pdf') ? new Response(bytes) : new Response(template),
  )
}

describe('PDF content streams', () => {
  beforeEach(async () => {
    const pdfjs = await vi.importActual<typeof import('../../lib/pdfjsCompat')>('../../lib/pdfjsCompat')
    pdfWorkerMock.mockImplementation(() => new pdfjs.PDFWorker())
    pdfLoadMock.mockImplementation(pdfjs.getDocument)
  })

  it.each(['html', 'batch'])('stops %s when the third page cannot be decoded', async (format) => {
    const pdf = await PDFDocument.create()
    for (let i = 1; i <= 3; i++) pdf.addPage().drawText('Content of slide ' + i)
    const bytes = await pdf.save({ useObjectStreams: false })
    const offset = Buffer.from(bytes).lastIndexOf('\nstream\n') + 10
    bytes[offset] ^= 4
    servePdf(bytes)
    const { result } = hook()
    await act(async () => {
      expect(
        await (format === 'html'
          ? result.current.handleDownloadNote()
          : result.current.handleDownloadBatch([note], false)),
      ).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      expect.stringContaining('Export stopped at "Reader note". The PDF file "Slides.pdf" is damaged.'),
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it.each([
    'blank',
    'empty stream',
    'scan',
    'missing font',
    'unknown operator',
    'unsupported filter',
    'unreadable header',
    'untyped page tree',
  ])('exports a readable PDF with %s', async (kind) => {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage()
    const { context } = pdf
    if (kind === 'scan') page.drawImage(await pdf.embedPng(document.createElement('canvas').toDataURL()))
    if (kind === 'empty stream' || kind === 'unsupported filter') {
      const stream =
        kind === 'empty stream'
          ? context.stream('', { Filter: 'FlateDecode' })
          : context.stream('q Q', { Filter: 'CustomDecode' })
      page.node.set(PDFName.of('Contents'), context.register(stream))
    }
    if (kind === 'missing font' || kind === 'unknown operator') {
      const operators = kind === 'missing font' ? 'BT /Missing 12 Tf (Text) Tj ET' : 'q XYZ Q'
      page.node.set(PDFName.of('Contents'), context.register(context.flateStream(operators)))
    }
    const htmlOnly = kind === 'unreadable header' || kind === 'untyped page tree'
    if (kind === 'untyped page tree') pdf.catalog.Pages().delete(PDFName.of('Type'))
    const bytes = await pdf.save()
    if (kind === 'unreadable header') {
      bytes.set(new TextEncoder().encode('%PDF-x.y'))
      await expect(PDFDocument.load(bytes)).rejects.toThrow()
    }
    servePdf(bytes)
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(true)
      if (!htmlOnly) expect(await result.current.handleDownloadBatch([note], false)).toBe(true)
    })
    expect(URL.createObjectURL).toHaveBeenCalledTimes(htmlOnly ? 1 : 2)
    expect(notifyErrorMock).not.toHaveBeenCalled()
  })
})

describe('PDF inspection', () => {
  it.each(['timeout', 'cancel'])(
    'cleans up a stalled PDF worker on %s and starts a new worker on retry',
    async (stop) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: slides })
        const destroy = vi.fn()
        const started = Promise.withResolvers<void>()
        const pending = { promise: new Promise<never>(() => {}), destroy }
        pdfWorkerMock.mockImplementationOnce(() => {
          started.resolve()
          return pending
        })
        const controller = new AbortController()
        const { result } = hook()
        let download!: Promise<boolean>
        await act(async () => {
          download = result.current.handleDownloadNote('html', controller.signal)
          await started.promise
          await vi.advanceTimersByTimeAsync(59_999)
        })
        expect(result.current.isDownloading).toBe(true)
        await act(async () => {
          if (stop === 'cancel') controller.abort()
          else await vi.advanceTimersByTimeAsync(1)
        })
        expect(result.current.isDownloading).toBe(false)
        expect(await download).toBe(false)
        expect(destroy).toHaveBeenCalledOnce()
        expect(pdfLoadMock).not.toHaveBeenCalled()
        expect(URL.createObjectURL).not.toHaveBeenCalled()
        if (stop === 'cancel') expect(notifyErrorMock).not.toHaveBeenCalled()
        else
          expect(notifyErrorMock).toHaveBeenCalledWith('Download failed', 'Export stopped at "Reader note". ' + stalled)
        await act(async () => {
          expect(await result.current.handleDownloadNote()).toBe(true)
        })
        expect(pdfWorkerMock).toHaveBeenCalledTimes(2)
        expect(URL.createObjectURL).toHaveBeenCalledOnce()
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('waits for local PDF parsing beyond the worker startup timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: slides })
      const started = Promise.withResolvers<void>()
      const parsing = Promise.withResolvers<Awaited<ReturnType<typeof readablePdf>['promise']>>()
      pdfLoadMock.mockImplementationOnce(() => {
        started.resolve()
        return { promise: parsing.promise, destroy: vi.fn() }
      })
      const { result } = hook()
      let download!: Promise<boolean>
      await act(async () => {
        download = result.current.handleDownloadNote()
        await started.promise
        await vi.advanceTimersByTimeAsync(90_000)
      })
      expect(result.current.isDownloading).toBe(true)
      await act(async () => {
        parsing.resolve(readablePdf(1).promise)
        expect(await download).toBe(true)
      })
      expect(notifyErrorMock).not.toHaveBeenCalled()
      expect(URL.createObjectURL).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['html', 'markdown', 'batch', 'copyright'] as const)('names a damaged PDF in %s', async (format) => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({
      ab12cd34: slides,
      ef56ab78: { ...slides, hash_name: 'last.pdf' },
    })
    pdfLoadMock.mockImplementation(() => ({
      promise: Promise.reject(new DOMException('broken', 'InvalidPDFException')),
      destroy: vi.fn(),
    }))
    const { result } = hook()
    await act(async () => {
      expect(
        await (format === 'batch' || format === 'copyright'
          ? result.current.handleDownloadBatch([note], format === 'copyright')
          : result.current.handleDownloadNote(format)),
      ).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      expect.stringContaining('Export stopped at "Reader note". The PDF file "Slides.pdf" is damaged.'),
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it.each(['zero pages', 'unreadable page', 'FormatError', 'UnknownErrorException'])('detects %s', async (kind) => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: { ...slides, pages: 2 } })
    pdfLoadMock.mockImplementation(() => ({
      promise:
        kind.endsWith('Error') || kind.endsWith('Exception')
          ? Promise.reject(new DOMException('broken', kind))
          : Promise.resolve({
              numPages: kind === 'zero pages' ? 0 : 2,
              getPage: async (page: number) => {
                if (kind === 'unreadable page' && page === 2) throw new Error('page')
                return {}
              },
            }),
      destroy: vi.fn(),
    }))
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledWith('Download failed', expect.stringContaining('"Slides.pdf" is damaged'))
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('exports a replacement PDF that is shorter than the manifest says', async () => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: { ...slides, pages: 2 } })
    pdfLoadMock.mockImplementation(() => readablePdf(1))
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(true)
    })
    expect((await downloadedData()).data.pdfs).toMatchObject([{ hash: 'ab12cd34', pages: 1 }])
  })

  it('keeps a worker failure distinct from damaged input', async () => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: slides })
    pdfLoadMock.mockImplementation(() => ({ promise: Promise.reject(new Error('Worker failed')), destroy: vi.fn() }))
    const { result } = hook()
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(false)
    })
    expect(notifyErrorMock).toHaveBeenCalledWith(
      'Download failed',
      'Export stopped at "Reader note". Failed to download note. Please try again.',
    )
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('downloads and parses a shared PDF once and preserves the text after an unsearchable page', async () => {
    vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: slides, ef56ab78: slides })
    const pdf = await PDFDocument.create()
    pdf.addPage()
    pdf.addPage()
    const bytes = await pdf.save()
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).endsWith('.pdf') ? new Response(bytes) : new Response(template),
    )
    pdfLoadMock.mockImplementation(() => ({
      promise: Promise.resolve({
        numPages: 2,
        getPage: async (page: number) => ({
          async getTextContent() {
            if (page === 1) throw new Error('Unreadable text')
            return { items: [{ str: 'Second page' }] }
          },
        }),
      }),
      destroy: vi.fn(),
    }))
    const { result } = hook()
    const sibling = { ...note, id: 'other', fileName: 'other.md', title: 'Other note' }
    const load = vi.spyOn(PDFDocument, 'load')
    try {
      await act(async () => {
        expect(await result.current.handleDownloadBatch([note, sibling], false)).toBe(true)
      })
      expect(load).toHaveBeenCalledOnce()
      expect(pdfLoadMock).toHaveBeenCalledOnce()
    } finally {
      load.mockRestore()
    }
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith('.pdf'))).toHaveLength(1)
    expect(JSON.parse(embeddedJson(zipText('index.html'))).notes[0].pdfPageTexts).toEqual([
      '',
      'Second page',
      '',
      'Second page',
    ])
  })

  it.each(['password required', 'readable'])(
    'keeps encrypted files in HTML and explains batch failure (%s)',
    async (kind) => {
      vi.mocked(apiService.getPdfManifest).mockResolvedValue({ ab12cd34: slides })
      if (kind === 'password required')
        pdfLoadMock.mockImplementation(() => ({
          promise: Promise.reject(new DOMException('locked', 'PasswordException')),
          destroy: vi.fn(),
        }))
      const pdf = await PDFDocument.create()
      pdf.addPage()
      pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({}))
      const bytes = await pdf.save()
      vi.mocked(fetch).mockImplementation(async (url) =>
        String(url).endsWith('.pdf') ? new Response(bytes) : new Response(template),
      )
      const { result } = hook()
      await act(async () => {
        expect(await result.current.handleDownloadNote()).toBe(true)
        expect(await result.current.handleDownloadBatch([note], false)).toBe(false)
      })
      expect((await downloadedData()).data.pdfs[0].data).toBe(btoa(String.fromCharCode(...bytes)))
      expect(URL.createObjectURL).toHaveBeenCalledOnce()
      expect(notifyErrorMock).toHaveBeenCalledWith(
        'Download failed',
        expect.stringContaining('"Slides.pdf" is encrypted'),
      )
    },
  )
})

it.each(['PDF', 'template'])('identifies an idle %s transfer and lets the user retry', async (step) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    if (step === 'PDF') vi.mocked(apiService.getPdfManifest).mockResolvedValueOnce({ ab12cd34: slides })
    vi.mocked(fetch).mockReturnValueOnce(new Promise<never>(() => {}))
    const { result } = hook()
    let download!: Promise<boolean>
    await act(async () => {
      download = result.current.handleDownloadNote()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await download).toBe(false)
    })
    expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true)
    const reason = step === 'PDF' ? 'Could not load the PDF file. ' + stalled : stalled
    expect(notifyErrorMock).toHaveBeenCalledWith('Download failed', 'Export stopped at "Reader note". ' + reason)
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(result.current.isDownloading).toBe(false)
    await act(async () => {
      expect(await result.current.handleDownloadNote()).toBe(true)
    })
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})
