import { describe, expect, it, vi } from 'vitest'
import type { MineruLayoutBlock } from '../services/api/types'
import type { PdfFigureCropper, PdfFigurePageSize } from './pdfFigureCropper'
import { collectPaperReaderExportFigures, resolveImageSrc } from './paperReaderExportFigures'

function block(id: string, overrides: Partial<MineruLayoutBlock> = {}): MineruLayoutBlock {
  return {
    id,
    pageIndex: 0,
    type: 'image',
    bbox: [0, 0, 100, 100],
    text: '',
    ...overrides,
  }
}

function cropperOf(
  cropFigure: (request: {
    pageIndex: number
    bbox: [number, number, number, number]
    pageSize?: PdfFigurePageSize
  }) => Promise<string>,
): PdfFigureCropper & { cropFigure: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> } {
  return { cropFigure: vi.fn(cropFigure), destroy: vi.fn() }
}

function blobOf(type: string, content = 'image-bytes'): Blob {
  return new Blob([content], { type })
}

describe('collectPaperReaderExportFigures', () => {
  it('crops a figure with its page size and reads the cropped address', async () => {
    const cropped = blobOf('image/jpeg')
    const cropper = cropperOf(async () => 'blob:cropped-1')
    const readImage = vi.fn(async () => cropped)

    const figures = await collectPaperReaderExportFigures({
      blocks: [block('p2-b1', { pageIndex: 1, type: 'figure', bbox: [10, 20, 110, 220] })],
      pageSizes: { 1: { width: 600, height: 800 } },
      cropper,
      baseImagePath: '/api/files/',
      readImage,
    })

    expect(cropper.cropFigure).toHaveBeenCalledWith({
      pageIndex: 1,
      bbox: [10, 20, 110, 220],
      pageSize: { width: 600, height: 800 },
    })
    expect(readImage).toHaveBeenCalledWith('blob:cropped-1')
    expect(cropper.destroy).not.toHaveBeenCalled()
    expect(figures).toEqual([{ blockId: 'p2-b1', path: 'images/figure-1.jpg', content: cropped }])
  })

  it('collects image, chart, figure and fig blocks in input order with sequential numbers', async () => {
    const readImage = vi.fn(async () => blobOf('image/png'))
    const blocks = [
      block('text-1', { type: 'text' }),
      block('img-1', { type: 'image', imagePath: 'a.png' }),
      block('chart-1', { type: 'chart', imagePath: 'b.png' }),
      block('table-1', { type: 'table' }),
      block('figure-1', { type: 'figure', imagePath: 'c.png' }),
      block('fig-1', { type: 'FIG', imagePath: 'd.png' }),
    ]

    const figures = await collectPaperReaderExportFigures({
      blocks,
      cropper: null,
      baseImagePath: '/api/files',
      readImage,
    })

    expect(figures.map(({ blockId }) => blockId)).toEqual(['img-1', 'chart-1', 'figure-1', 'fig-1'])
    expect(figures.map(({ path }) => path)).toEqual([
      'images/figure-1.png',
      'images/figure-2.png',
      'images/figure-3.png',
      'images/figure-4.png',
    ])
    expect(readImage.mock.calls.map(([src]) => src)).toEqual([
      '/api/files/a.png',
      '/api/files/b.png',
      '/api/files/c.png',
      '/api/files/d.png',
    ])
  })

  it('falls back to imagePath when cropping fails', async () => {
    const fallback = blobOf('image/jpeg')
    const cropper = cropperOf(async () => {
      throw new Error('render failed')
    })
    const readImage = vi.fn(async () => fallback)

    const figures = await collectPaperReaderExportFigures({
      blocks: [block('fig-1', { pageIndex: 0, imagePath: 'figures/a.png' })],
      cropper,
      baseImagePath: '/api/files/',
      readImage,
    })

    expect(cropper.cropFigure).toHaveBeenCalledTimes(1)
    expect(readImage).toHaveBeenCalledTimes(1)
    expect(readImage).toHaveBeenCalledWith('/api/files/figures/a.png')
    expect(figures).toEqual([{ blockId: 'fig-1', path: 'images/figure-1.jpg', content: fallback }])
  })

  it('skips cropping for an invalid bbox and reads imagePath instead', async () => {
    const image = blobOf('image/png')
    const cropper = cropperOf(async () => 'blob:never')
    const readImage = vi.fn(async () => image)

    const figures = await collectPaperReaderExportFigures({
      blocks: [block('fig-1', { bbox: [10, 10, 10, 50], imagePath: 'a.png' })],
      cropper,
      baseImagePath: '/api/files/',
      readImage,
    })

    expect(cropper.cropFigure).not.toHaveBeenCalled()
    expect(readImage).toHaveBeenCalledWith('/api/files/a.png')
    expect(figures).toEqual([{ blockId: 'fig-1', path: 'images/figure-1.png', content: image }])
  })

  it('keeps one failure local and still numbers the following figure', async () => {
    const ok = blobOf('image/png')
    const cropper = cropperOf(async () => {
      throw new Error('crop failed')
    })
    const readImage = vi.fn(async (src: string) => {
      if (src.endsWith('broken.png')) throw new Error('HTTP 404')
      return ok
    })

    const figures = await collectPaperReaderExportFigures({
      blocks: [
        block('broken', { imagePath: 'broken.png' }),
        block('ok', { imagePath: 'ok.png' }),
      ],
      cropper,
      baseImagePath: '/api/files/',
      readImage,
    })

    expect(figures).toEqual([
      { blockId: 'broken', path: null, content: null },
      { blockId: 'ok', path: 'images/figure-2.png', content: ok },
    ])
  })

  it('treats a non-image or empty response as a failed figure', async () => {
    const readImage = vi
      .fn()
      .mockResolvedValueOnce(blobOf('text/html', '<html>403</html>'))
      .mockResolvedValueOnce(blobOf('image/png', ''))

    const figures = await collectPaperReaderExportFigures({
      blocks: [
        block('html', { imagePath: 'a.png' }),
        block('empty', { imagePath: 'b.png' }),
      ],
      cropper: null,
      baseImagePath: '/api/files/',
      readImage,
    })

    expect(figures).toEqual([
      { blockId: 'html', path: null, content: null },
      { blockId: 'empty', path: null, content: null },
    ])
  })

  it('crops a figure that has a valid bbox and no imagePath', async () => {
    const cropped = blobOf('image/png')
    const cropper = cropperOf(async () => 'blob:cropped-only')
    const readImage = vi.fn(async () => cropped)

    const figures = await collectPaperReaderExportFigures({
      blocks: [block('fig-1', { type: 'chart', bbox: [0, 0, 50, 60] })],
      cropper,
      baseImagePath: '/api/files/',
      readImage,
    })

    expect(readImage).toHaveBeenCalledWith('blob:cropped-only')
    expect(figures).toEqual([{ blockId: 'fig-1', path: 'images/figure-1.png', content: cropped }])
  })

  it('names PNG and JPEG figures by the blob MIME type', async () => {
    const readImage = vi
      .fn()
      .mockResolvedValueOnce(blobOf('image/png'))
      .mockResolvedValueOnce(blobOf('image/jpeg'))

    const figures = await collectPaperReaderExportFigures({
      blocks: [block('png', { imagePath: 'a.png' }), block('jpeg', { imagePath: 'b.jpg' })],
      cropper: null,
      baseImagePath: '/api/files/',
      readImage,
    })

    expect(figures.map(({ path }) => path)).toEqual(['images/figure-1.png', 'images/figure-2.jpg'])
  })
})

describe('resolveImageSrc', () => {
  it('keeps absolute, inline and rooted addresses and joins relative paths to the base', () => {
    expect(resolveImageSrc('https://cdn.test/a.png', '/api/files')).toBe('https://cdn.test/a.png')
    expect(resolveImageSrc('//cdn.test/a.png', '/api/files')).toBe('//cdn.test/a.png')
    expect(resolveImageSrc('data:image/png;base64,AA', '/api/files')).toBe('data:image/png;base64,AA')
    expect(resolveImageSrc('blob:fig-1', '/api/files')).toBe('blob:fig-1')
    expect(resolveImageSrc('/root/a.png', '/api/files')).toBe('/root/a.png')
    expect(resolveImageSrc('images/a.png', '/api/files')).toBe('/api/files/images/a.png')
    expect(resolveImageSrc('./images/a.png', '/api/files/')).toBe('/api/files/images/a.png')
  })
})
