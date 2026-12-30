import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '../../test/localeI18n'
import { explainFailure } from '../../lib/providerErrors'
import en from '../../public/locales/en/translation.json'
import zh from '../../public/locales/zh/translation.json'
import { ExportStalledError, readBlob, transfer } from './exportTransfer'

afterEach(() => {
  vi.useRealTimers()
})

describe('export transfer', () => {
  it.each(['before', 'during'])('aborts %s a request even if the operation ignores cancellation', async (when) => {
    const controller = new AbortController()
    const run = vi.fn<[AbortSignal], Promise<never>>(() => new Promise<never>(() => {}))
    if (when === 'before') controller.abort('cancel')
    const result = transfer(controller.signal, run)
    if (when === 'during') controller.abort('cancel')
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    if (when === 'before') expect(run).not.toHaveBeenCalled()
    else expect(run.mock.calls[0][0].aborted).toBe(true)
  })

  it.each([50_000, 60_000])('reads a PDF with a %i ms gap between chunks', async (gap) => {
    vi.useFakeTimers()
    let stream!: ReadableStreamDefaultController<Uint8Array>
    const response = new Response(
      new ReadableStream({
        start(controller) {
          stream = controller
        },
      }),
      {
        headers: { 'Content-Type': 'application/pdf' },
      },
    )
    const progress = vi.fn()
    let request!: AbortSignal
    const result = transfer(undefined, (signal, reset) => {
      request = signal
      return readBlob(response, () => {
        progress()
        reset()
      })
    })
    await vi.advanceTimersByTimeAsync(50_000)
    stream.enqueue(Uint8Array.of(37))
    await vi.advanceTimersByTimeAsync(0)
    if (gap === 60_000) {
      const failure = expect(result).rejects.toBeInstanceOf(ExportStalledError)
      await vi.advanceTimersByTimeAsync(59_999)
      expect(request.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await failure
      expect(request.aborted).toBe(true)
      stream.close()
    } else {
      for (const byte of [80, 68, 70]) {
        await vi.advanceTimersByTimeAsync(gap)
        stream.enqueue(Uint8Array.of(byte))
      }
      stream.close()
      await expect(result).resolves.toMatchObject({ size: 4, type: 'application/pdf' })
      expect(progress).toHaveBeenCalledTimes(4)
      expect(request.aborted).toBe(false)
    }
    expect(vi.getTimerCount()).toBe(0)
  })
})

it.each(['en', 'zh'] as const)('explains export failures once in %s', (lng) => {
  const { t } = createLocaleI18n(lng)
  const stalled = new ExportStalledError()
  const damaged = 'The PDF list of this note is damaged. Regenerate its slides to rebuild it.'
  const read = 'Could not read pdf_manifest.json; try again later'
  const list = 'Could not load the PDF list.'
  const pdf = 'Could not load the PDF file.'
  const body = 'Could not load the note body.'
  const pdfErrors = Object.keys(en).filter((key) => key.startsWith('The PDF file "{{name}}" is '))
  expect(pdfErrors).toHaveLength(2)
  for (const key of [list, pdf, body, stalled.message, damaged, ...pdfErrors]) {
    expect(en).toHaveProperty([key])
    expect(zh).toHaveProperty([key])
  }
  expect(explainFailure(list, new Error(damaged), t)).toBe(
    lng === 'en' ? list + ' ' + damaged : 'PDF 清单加载失败。这篇笔记的 PDF 清单已损坏，请重新生成幻灯片来重建它。',
  )
  expect(explainFailure(list, new Error(read), t)).toBe(
    lng === 'en' ? list + ' ' + read : 'PDF 清单加载失败。无法读取 pdf_manifest.json，请稍后重试',
  )
  for (const action of [pdf, body, list]) {
    expect(explainFailure(action, stalled, t)).toBe(
      lng === 'en'
        ? action + ' The server stopped responding. Check your connection, then try again.'
        : t(action) + '服务器没有响应，请检查网络后重试。',
    )
  }
})
