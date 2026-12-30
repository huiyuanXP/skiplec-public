import { beforeEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'
import { PDFDocument, PDFName } from 'pdf-lib'
import { createBatchBundle, createPlaceholderPdf } from './batchExport'

const drawText = vi.fn()
const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGQAAAABJRU5ErkJggg=='
beforeEach(() => {
  drawText.mockClear()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    fillRect: vi.fn(),
    fillText: drawText,
  } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(png)
})

const template =
  '<!doctype html><script id="offline-note-data" type="application/json">__SKIPLEC_OFFLINE_DATA__</script>'
async function sourcePdf(pages: number) {
  const pdf = await PDFDocument.create()
  for (let i = 0; i < pages; i++) pdf.addPage([200 + i, 300])
  return pdf.save()
}
function dataFrom(html: string) {
  return JSON.parse(new DOMParser().parseFromString(html, 'text/html').querySelector('script')!.textContent!)
}
describe('batch note export', () => {
  it('writes two files per note plus shared index and readme, merging actual PDF pages and preserving offsets', async () => {
    const first = await sourcePdf(2)
    const second = await sourcePdf(3)
    const zip = await createBatchBundle({
      template,
      bundleId: 'bundle',
      copyright: false,
      notes: [
        {
          title: 'Lesson',
          baseName: 'lesson',
          content: '# Quantum',
          images: {},
          pdfs: [
            { hash: 'ab12cd34', name: 'A.pdf', pages: 0, aliases: ['oldA'], bytes: first },
            { hash: 'ef56ab78', name: 'B.pdf', pages: 1, bytes: second, pageTexts: ['third', 'fourth', 'fifth'] },
          ],
        },
        { title: 'Lesson 2', baseName: 'lesson', content: 'Other', images: {}, pdfs: [] },
      ],
    })
    const files = Object.keys(zip.files)
    expect(files).toHaveLength(6)
    expect(files).toEqual(['lesson.html', 'lesson.pdf', 'lesson_2.html', 'lesson_2.pdf', 'readme.md', 'index.html'])
    const readme = await zip.file('readme.md')!.async('string')
    expect(readme).toContain('完整解压')
    expect(readme).toContain('[Skiplec](https://github.com/huiyuanXP/skiplec-public)')
    const pdf = await PDFDocument.load(await zip.file('lesson.pdf')!.async('uint8array'))
    expect(pdf.getPageCount()).toBe(5)
    expect(pdf.getPages().map((page) => page.getWidth())).toEqual([200, 201, 200, 201, 202])
    const note = dataFrom(await zip.file('lesson.html')!.async('string'))
    expect(note).toMatchObject({
      bundleId: 'bundle',
      indexFile: 'index.html',
      pdfs: [
        { hash: 'ab12cd34', file: 'lesson.pdf', pages: 2, pageOffset: 0, aliases: ['oldA'] },
        { hash: 'ef56ab78', file: 'lesson.pdf', pages: 3, pageOffset: 2 },
      ],
    })
    expect(note.pdfs.every((pdf: { data?: string }) => pdf.data === undefined)).toBe(true)
    const index = dataFrom(await zip.file('index.html')!.async('string'))
    expect(index.notes[0].pdfPageTexts).toEqual(['', '', 'third', 'fourth', 'fifth'])
    expect(index).toMatchObject({
      kind: 'index',
      notes: [{ htmlFile: 'lesson.html', pdfFile: 'lesson.pdf', content: '# Quantum' }, { htmlFile: 'lesson_2.html' }],
    })
  })
  it('creates a single-page bilingual placeholder and retains citation PDF metadata in copyright mode', async () => {
    const placeholder = await createPlaceholderPdf('Lecture.pdf')
    const pdf = await PDFDocument.load(placeholder)
    expect(pdf.getPageCount()).toBe(1)
    const raw = new TextDecoder().decode(placeholder)
    expect(raw).toContain('/SkiplecPlaceholder true')
    expect(raw).toContain('/Subtype /Image')
    expect(drawText).toHaveBeenCalledWith(
      '请将对应的pdf放入文件夹，并重命名为本名称。',
      expect.any(Number),
      expect.any(Number),
    )
    expect(drawText).toHaveBeenCalledWith('Lecture.pdf', expect.any(Number), expect.any(Number))
    const zip = await createBatchBundle({
      template,
      bundleId: 'copy',
      copyright: true,
      notes: [
        {
          title: 'Lecture',
          baseName: 'Lecture',
          content: 'Copyright notes',
          images: {},
          pdfs: [{ hash: 'ab12cd34', name: 'Slides.pdf', pages: 4, aliases: ['oldSlides'] }],
        },
      ],
    })
    expect(Object.keys(zip.files)).toHaveLength(4)
    expect((await PDFDocument.load(await zip.file('Lecture.pdf')!.async('uint8array'))).getPageCount()).toBe(1)
    expect(dataFrom(await zip.file('Lecture.html')!.async('string')).pdfs[0]).toMatchObject({
      pages: 4,
      file: 'Lecture.pdf',
      aliases: ['oldSlides'],
    })
  })
  it('draws the placeholder in the shared font list once the slices for its text are loaded', async () => {
    const load = vi.fn().mockResolvedValue([])
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } })
    document.documentElement.style.setProperty('--font-sans', "'Noto Sans SC Variable', sans-serif")
    try {
      await createPlaceholderPdf('講義.pdf')
      expect(load.mock.calls).toEqual([
        ["32px 'Noto Sans SC Variable', sans-serif", '请将对应的pdf放入文件夹，并重命名为本名称。'],
        ["24px 'Noto Sans SC Variable', sans-serif", '講義.pdf'],
      ])
      expect(load.mock.invocationCallOrder[1]).toBeLessThan(drawText.mock.invocationCallOrder[0])
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      load.mockRejectedValue(new Error('NetworkError'))
      expect((await PDFDocument.load(await createPlaceholderPdf('Lecture.pdf'))).getPageCount()).toBe(1)
      expect(warn).toHaveBeenCalledOnce()
      warn.mockRestore()
    } finally {
      Reflect.deleteProperty(document, 'fonts')
      document.documentElement.style.removeProperty('--font-sans')
    }
  })
  it('keeps archive paths and JSON script boundaries safe for untrusted titles/content', async () => {
    const unsafe = '</script><script>alert(1)</script>'
    const zip = await createBatchBundle({
      template,
      bundleId: 'safe',
      copyright: true,
      notes: [{ title: unsafe, baseName: '../../index', content: unsafe, images: {}, pdfs: [] }],
    })
    expect(Object.keys(zip.files).every((file) => !file.includes('/') && !file.includes('..'))).toBe(true)
    const indexHtml = await zip.file('index.html')!.async('string')
    expect(indexHtml).not.toContain(unsafe)
    expect(dataFrom(indexHtml).notes[0].title).toBe(unsafe)
    const roundtrip = await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }))
    expect(Object.keys(roundtrip.files)).toHaveLength(4)
  })
})

it('requires precise preceding PDF lengths in copyright mode and allows an unknown last length', async () => {
  const pdfs = [
    { hash: 'ab12cd34', name: 'A.pdf', pages: 0 },
    { hash: 'ef56ab78', name: 'B.pdf', pages: 0 },
  ]
  const options = {
    template,
    bundleId: 'metadata',
    copyright: true,
    notes: [{ title: 'Multiple', baseName: 'Multiple', content: 'Notes', images: {}, pdfs }],
  }
  await expect(createBatchBundle(options)).rejects.toThrow('Missing PDF page metadata')
  pdfs[0].pages = 3
  const zip = await createBatchBundle(options)
  const data = dataFrom(await zip.file('Multiple.html')!.async('string'))
  expect(data.pdfs[1]).toMatchObject({ pageOffset: 3, pages: 0 })
  expect(dataFrom(await zip.file('index.html')!.async('string')).notes[0].pdfPages).toBe(0)
})

it('embeds the complete bundle search catalog in each note and keeps copyright catalogs free of source PDF text and bytes', async () => {
  const sourceText = 'Secret source PDF text'
  const zip = await createBatchBundle({
    template,
    bundleId: 'global',
    copyright: true,
    notes: [
      {
        title: 'Alpha',
        baseName: 'Alpha',
        content: 'Alpha notes',
        images: {},
        pdfText: sourceText,
        pdfPageTexts: [sourceText],
        pdfs: [{ hash: 'ab12cd34', name: 'Source.pdf', pages: 3, bytes: Uint8Array.from([83, 69, 67, 82, 69, 84]) }],
      },
      { title: 'Beta', baseName: 'Beta', content: 'Beta notes', images: {}, pdfs: [] },
    ],
  })
  expect(Object.keys(zip.files)).toHaveLength(6)
  for (const file of ['Alpha.html', 'Beta.html']) {
    const html = await zip.file(file)!.async('string')
    const data = dataFrom(html)
    expect(data.htmlFile).toBe(file)
    expect(data.catalog).toMatchObject([
      { title: 'Alpha', htmlFile: 'Alpha.html', content: 'Alpha notes' },
      { title: 'Beta', htmlFile: 'Beta.html', content: 'Beta notes' },
    ])
    expect(html).not.toContain(sourceText)
    expect(JSON.stringify(data.catalog)).not.toContain('"data"')
    expect(JSON.stringify(data.catalog)).not.toContain('"pdfText"')
    expect(JSON.stringify(data.catalog)).not.toContain('"pdfPageTexts"')
  }
})

describe('source PDF failures', () => {
  it.each(['bad compression header', 'array entry', 'Form XObject'])('rejects an undecodable %s', async (kind) => {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage()
    const { context } = pdf
    const form = kind === 'Form XObject'
    const broken = context.flateStream('q Q', form ? { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1] } : {})
    broken.contents[kind === 'bad compression header' ? 0 : 2] ^= 4
    const ref = context.register(broken)
    const contents = PDFName.of('Contents')
    if (form) {
      page.node.set(PDFName.of('Resources'), context.obj({ XObject: { Fm: ref } }))
      page.node.set(contents, context.register(context.flateStream('/Fm Do')))
    } else if (kind === 'array entry') {
      page.node.set(contents, context.obj([context.register(context.flateStream('q Q')), ref]))
    } else page.node.set(contents, ref)
    const pdfs = [{ hash: 'abc', name: 'Slides.pdf', pages: 1, bytes: await pdf.save() }]
    await expect(
      createBatchBundle({
        template,
        bundleId: 'test',
        copyright: false,
        notes: [{ title: 'Lesson', baseName: 'Lesson', content: '', images: {}, pdfs }],
      }),
    ).rejects.toMatchObject({ name: 'DamagedPdfError', fileName: 'Slides.pdf' })
  })

  it.each([
    ['truncated', 'DamagedPdfError'],
    ['empty', 'DamagedPdfError'],
    ['missing pages', 'DamagedPdfError'],
    ['encrypted', 'EncryptedPdfError'],
  ])('identifies the PDF failure during merge (%s)', async (kind, error) => {
    const pdf = await PDFDocument.create()
    if (kind !== 'empty') pdf.addPage()
    if (kind === 'encrypted') pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({}))
    const data = await pdf.save({ addDefaultPage: false })
    const bytes = kind === 'truncated' ? data.slice(0, 18) : data
    const pdfs = [{ hash: 'abc', name: 'Slides.pdf', pages: kind === 'missing pages' ? 2 : 0, bytes }]
    const onNote = vi.fn()
    await expect(
      createBatchBundle({
        template,
        bundleId: 'test',
        copyright: false,
        onNote,
        notes: [{ title: 'Lesson', baseName: 'Lesson', content: '', images: {}, pdfs }],
      }),
    ).rejects.toMatchObject({ name: error, fileName: 'Slides.pdf' })
    expect(onNote).toHaveBeenLastCalledWith(0)
  })

  it('stops between notes when cancelled', async () => {
    const controller = new AbortController()
    const onNote = vi.fn(() => controller.abort())
    const entry = { title: 'One', baseName: 'One', content: '', images: {}, pdfs: [] }
    await expect(
      createBatchBundle({
        template,
        bundleId: 'test',
        copyright: true,
        onNote,
        signal: controller.signal,
        notes: [entry, entry],
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(onNote).toHaveBeenCalledOnce()
  })
})
