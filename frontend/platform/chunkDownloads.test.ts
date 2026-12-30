import { afterEach, describe, expect, it, vi } from 'vitest'
import { downloadChunks } from './chunkDownloads'

describe('downloadChunks', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('retries only the failed dependency after the network recovers', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('panel'))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(new Response('shared'))
    vi.stubGlobal('fetch', fetch)
    const urls = ['/panel.js', '/shared.js']

    await expect(downloadChunks(urls)).rejects.toThrow('/shared.js')
    await downloadChunks(urls)
    await downloadChunks(urls)

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([...urls, '/shared.js'])
    expect(fetch).toHaveBeenCalledWith('/panel.js', { credentials: 'same-origin' })
  })

  it('starts requests in parallel and shares an in-flight body across callers', async () => {
    let finish!: () => void
    const body = new Promise<void>((resolve) => {
      finish = resolve
    })
    const fetch = vi.fn(async () => ({ ok: true, arrayBuffer: () => body }))
    vi.stubGlobal('fetch', fetch)
    const done = vi.fn()
    const first = downloadChunks(['/a.js', '/b.js']).then(done)
    const second = downloadChunks(['/b.js', '/a.js']).then(done)
    expect(fetch).toHaveBeenCalledTimes(2)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(done).not.toHaveBeenCalled()
    finish()
    await Promise.all([first, second])
    expect(done).toHaveBeenCalledTimes(2)
  })

  it('allows a fresh download when the body is interrupted', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => {
          throw new Error('disconnected')
        },
      })
      .mockResolvedValueOnce(new Response('complete'))
    vi.stubGlobal('fetch', fetch)
    await expect(downloadChunks(['/stream.js'])).rejects.toThrow('/stream.js')
    await downloadChunks(['/stream.js'])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it.each([404, 503])('rejects HTTP %i and retries the same URL', async (status) => {
    const url = `/missing-${status}.js`
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(new Response('recovered'))
    vi.stubGlobal('fetch', fetch)
    await expect(downloadChunks([url])).rejects.toThrow(url)
    await downloadChunks([url])
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('recognizes page scripts, module preloads and stylesheets by absolute URL', async () => {
    const fetch = vi.fn(async () => new Response('other'))
    vi.stubGlobal('fetch', fetch)
    const container = document.createElement('div')
    container.innerHTML = `
      <script src="/entry.js"></script>
      <link rel="modulepreload" href="./base.js">
      <link rel="stylesheet" href="/base.css">
      <link rel="prefetch" href="/other.js">
    `
    document.body.append(container)
    try {
      await downloadChunks([new URL('/entry.js', document.baseURI).href, '/base.js', '/base.css', '/other.js'])
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch).toHaveBeenCalledWith('/other.js', { credentials: 'same-origin' })
    } finally {
      container.remove()
    }
  })
})
