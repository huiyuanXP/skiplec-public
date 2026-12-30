import { createLocaleI18n, errorCases } from '@/test/localeI18n'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  copyImageSource,
  downloadImageSource,
  imageActionErrorMessage,
  imageBlobToPng,
  imageDownloadFileName,
  ImageActionError,
  readImageBlob,
  runImageSourceAction,
} from './imageActions'

const authFetchMock = vi.hoisted(() => vi.fn())

vi.mock('../services/api', () => ({
  API_BASE_URL: 'https://api.example.test/api',
  authFetch: authFetchMock,
}))

function imageResponse(blob: Blob): Response {
  return { ok: true, blob: vi.fn().mockResolvedValue(blob) } as unknown as Response
}

const errorI18n = createLocaleI18n('zh')

describe('imageActions', () => {
  const fetchMock = vi.fn()
  const nativeURL = URL
  const createObjectURL = vi.fn(() => 'blob:download-image')
  const revokeObjectURL = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal(
      'URL',
      class TestURL extends nativeURL {
        static createObjectURL = createObjectURL
        static revokeObjectURL = revokeObjectURL
      },
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('reads trusted same-origin and API images through authFetch', async () => {
    authFetchMock.mockResolvedValue(imageResponse(new Blob(['a'], { type: 'image/png' })))

    await readImageBlob('/api/paper_reader/task/t1/file/a.png')
    await readImageBlob('https://api.example.test/api/paper_reader/task/t1/file/b.png')

    expect(authFetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reads external images without credentials or referrer', async () => {
    fetchMock.mockResolvedValue(imageResponse(new Blob(['b'], { type: 'image/jpeg' })))

    await readImageBlob('https://cdn.example.com/figure.jpg')

    expect(authFetchMock).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.example.com/figure.jpg', {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
  })

  it.each(errorCases)('explains image action errors in Chinese for %s', (message, expected) => {
    expect(imageActionErrorMessage(new ImageActionError(message), errorI18n.t)).toBe(expected)
    expect(imageActionErrorMessage(new Error(message), errorI18n.t)).toBe(expected)
  })

  it.each(errorCases)('keeps the backend cause through loading and downloading for %s', async (message, expected) => {
    authFetchMock.mockRejectedValueOnce(new Error(message)).mockRejectedValueOnce(new Error(message))
    const describe = (error: unknown) => imageActionErrorMessage(error, errorI18n.t)
    await expect(readImageBlob('/api/figure.png').catch(describe)).resolves.toBe(`图片加载失败。${expected}`)
    await expect(downloadImageSource('/api/figure.png').catch(describe)).resolves.toBe(`下载失败。${expected}`)
  })

  it('maps image action errors to translated user-facing messages', () => {
    const t = errorI18n.t
    expect(imageActionErrorMessage(new ImageActionError('Clipboard permission denied'), t)).toBe(
      '浏览器拒绝访问剪贴板',
    )
    expect(imageActionErrorMessage(new DOMException('denied', 'NotAllowedError'), t)).toBe(
      '浏览器拒绝访问剪贴板',
    )
    expect(imageActionErrorMessage(new Error('network down'), t)).toBe('network down')
    expect(imageActionErrorMessage('missing', t)).toBe('missing')
    expect(imageActionErrorMessage(null, t)).toBe('图片操作失败')
  })

  it('retries a revoked blob source through the canonical URL', async () => {
    fetchMock.mockImplementation((source: string) =>
      source === 'blob:revoked'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve(imageResponse(new Blob(['png'], { type: 'image/png' }))),
    )
    class MockClipboardItem {
      constructor(item: Record<string, Blob | Promise<Blob>>) {
        Object.assign(this, item)
      }
    }
    vi.stubGlobal('ClipboardItem', MockClipboardItem)
    const write = vi.fn(async ([item]: [Record<string, Blob | Promise<Blob>>]) => {
      await item['image/png']
    })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })

    await runImageSourceAction('blob:revoked', 'https://cdn.example.com/figure.png', copyImageSource)

    expect(fetchMock.mock.calls.map(([source]) => source)).toEqual([
      'blob:revoked',
      'https://cdn.example.com/figure.png',
    ])
    expect(write).toHaveBeenCalledTimes(2)
  })

  it('does not retry a blob copy when the clipboard rejects permission', async () => {
    fetchMock.mockResolvedValue(imageResponse(new Blob(['png'], { type: 'image/png' })))
    class MockClipboardItem {
      constructor(item: Record<string, Blob | Promise<Blob>>) {
        Object.assign(this, item)
      }
    }
    vi.stubGlobal('ClipboardItem', MockClipboardItem)
    const write = vi.fn(async ([item]: [Record<string, Blob | Promise<Blob>>]) => {
      await item['image/png']
      throw new DOMException('denied', 'NotAllowedError')
    })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })

    await expect(
      runImageSourceAction('blob:revoked', 'https://cdn.example.com/figure.png', copyImageSource),
    ).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Clipboard permission denied',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('does not retry a non-blob source when its image request fails', async () => {
    authFetchMock.mockResolvedValue({ ok: false, blob: vi.fn() } as unknown as Response)
    fetchMock.mockResolvedValue(imageResponse(new Blob(['png'], { type: 'image/png' })))
    class MockClipboardItem {
      constructor(item: Record<string, Blob | Promise<Blob>>) {
        Object.assign(this, item)
      }
    }
    vi.stubGlobal('ClipboardItem', MockClipboardItem)
    const write = vi.fn(async ([item]: [Record<string, Blob | Promise<Blob>>]) => {
      await item['image/png']
    })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })

    await expect(
      runImageSourceAction('/api/figure.png', 'https://cdn.example.com/figure.png', copyImageSource),
    ).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Image could not be loaded',
    })
    expect(authFetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports a readable failure when reading an image fails', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 503 }))
    const read = readImageBlob('https://cdn.example.com/missing.png')
    await expect(read).rejects.toMatchObject({ name: 'ImageActionError', message: 'Image could not be loaded' })
    await expect(read.catch((error) => imageActionErrorMessage(error, errorI18n.t))).resolves.toBe(
      '图片加载失败。HTTP 503 错误。请稍后重试。',
    )
  })

  it('converts JPEG images to PNG for the clipboard', async () => {
    const drawImage = vi.fn()
    const close = vi.fn()
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 20, height: 10, close }))
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (callback, type) {
      callback(new Blob(['png'], { type: type ?? 'image/png' }))
    })

    const png = await imageBlobToPng(new Blob(['jpeg'], { type: 'image/jpeg' }))

    expect(png.type).toBe('image/png')
    expect(drawImage).toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  })

  it('writes a PNG clipboard item synchronously to keep the user gesture', async () => {
    const png = new Blob(['png'], { type: 'image/png' })
    fetchMock.mockResolvedValue(imageResponse(png))
    const write = vi.fn().mockResolvedValue(undefined)
    const items: Array<Record<string, Blob | Promise<Blob>>> = []
    class MockClipboardItem {
      constructor(public readonly item: Record<string, Blob | Promise<Blob>>) {
        items.push(item)
      }
    }
    vi.stubGlobal('ClipboardItem', MockClipboardItem)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })

    const pending = copyImageSource('https://cdn.example.com/figure.png')
    expect(write).toHaveBeenCalledTimes(1)
    expect(items).toHaveLength(1)
    expect(items[0]['image/png']).toBeInstanceOf(Promise)
    await pending
    expect(await items[0]['image/png']).toMatchObject({ type: 'image/png' })
  })

  it('maps a browser clipboard rejection to a permission message', async () => {
    fetchMock.mockResolvedValue(imageResponse(new Blob(['png'], { type: 'image/png' })))
    class MockClipboardItem {
      constructor(public readonly item: Record<string, Blob | Promise<Blob>>) {}
    }
    vi.stubGlobal('ClipboardItem', MockClipboardItem)
    const write = vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } })

    await expect(copyImageSource('https://cdn.example.com/figure.png')).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Clipboard permission denied',
    })
  })

  it('reports when the browser has no image clipboard support', async () => {
    vi.stubGlobal('ClipboardItem', undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })

    await expect(copyImageSource('/api/figure.png')).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Clipboard unavailable',
    })
  })

  it('builds a safe download name with an extension from the image MIME type', () => {
    expect(imageDownloadFileName('Figure 1', 'image/jpeg')).toBe('Figure 1.jpg')
    expect(imageDownloadFileName('diagram.png', 'image/png')).toBe('diagram.png')
    expect(imageDownloadFileName('a/b:c', 'image/webp')).toBe('a b c.webp')
    expect(imageDownloadFileName('???', 'image/png')).toBe('image.png')
  })

  it('downloads a named image through an object URL and reports download failures', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    fetchMock.mockResolvedValue(imageResponse(new Blob(['jpeg'], { type: 'image/jpeg' })))

    await downloadImageSource('https://cdn.example.com/figure.jpg', 'Figure 1')

    expect(createObjectURL).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:download-image')
    expect(click).toHaveBeenCalled()

    fetchMock.mockResolvedValue({ ok: false, blob: vi.fn() } as unknown as Response)
    await expect(downloadImageSource('https://cdn.example.com/missing.jpg', 'Figure 1')).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Download failed',
    })
    expect(ImageActionError).toBeDefined()
  })

  it('refuses to download a response that is not an image', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    fetchMock.mockResolvedValue(imageResponse(new Blob(['<html></html>'], { type: 'text/html' })))

    await expect(downloadImageSource('https://cdn.example.com/page.html', 'Figure 1')).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Download failed',
    })
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(click).not.toHaveBeenCalled()
  })

  it('retries a revoked blob download through the canonical source', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    fetchMock.mockImplementation((source: string) =>
      source === 'blob:revoked'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : Promise.resolve(imageResponse(new Blob(['jpeg'], { type: 'image/jpeg' }))),
    )

    await runImageSourceAction('blob:revoked', 'https://cdn.example.com/figure.jpg', (source) =>
      downloadImageSource(source, 'Figure 1'),
    )

    expect(fetchMock.mock.calls.map(([source]) => source)).toEqual([
      'blob:revoked',
      'https://cdn.example.com/figure.jpg',
    ])
    expect(click).toHaveBeenCalledTimes(1)
  })
})

describe('copyImageSource', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('writes a PNG clipboard item and surfaces a refused write', async () => {
    const png = new Blob(['png'], { type: 'image/png' })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => png })))
    class FakeClipboardItem {
      constructor(readonly items: Record<string, Promise<Blob>>) {}
    }
    vi.stubGlobal('ClipboardItem', FakeClipboardItem)
    const write = vi.fn(async (_items: FakeClipboardItem[]) => undefined)
    vi.stubGlobal('navigator', { clipboard: { write } })

    await copyImageSource('data:image/png;base64,cG5n')

    const [[items]] = write.mock.calls
    expect(await items[0].items['image/png']).toBe(png)

    write.mockRejectedValueOnce(new Error('denied'))
    await expect(copyImageSource('data:image/png;base64,cG5n')).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Copy image failed',
    })
  })

  it('fails when the browser has no image clipboard', async () => {
    vi.stubGlobal('navigator', { clipboard: {} })

    await expect(copyImageSource('data:image/png;base64,cG5n')).rejects.toMatchObject({
      name: 'ImageActionError',
      message: 'Clipboard unavailable',
    })
  })
})
