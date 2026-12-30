// @vitest-environment node
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDocument } from './pdfjsCompat'

const url = 'https://example.org/paper.pdf'
const pdf = new Uint8Array(
  readFileSync(new URL('../../backend/tests/fixtures/sample-slides.pdf', import.meta.url)),
)
const chunk = 65536

function request(signal: AbortSignal) {
  const response = Promise.withResolvers<Response>()
  let body!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      body = controller
    },
    // Aborting the transport can interrupt asynchronous cleanup by the stream source.
    cancel() {
      return new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  })
  signal.addEventListener('abort', () => {
    response.reject(signal.reason)
    body.error(signal.reason)
  })
  return {
    signal,
    body,
    response: response.promise,
    send(status = 200, ranges = false) {
      const headers = new Headers({ 'Content-Length': String(status === 206 ? chunk : pdf.length) })
      if (status === 206) headers.set('Content-Range', `bytes ${chunk}-${2 * chunk - 1}/${pdf.length}`)
      if (ranges) headers.set('Accept-Ranges', 'bytes')
      response.resolve(new Response(stream, { status, headers }))
    },
  }
}

function start(disableStream = false) {
  const full = Promise.withResolvers<ReturnType<typeof request>>()
  const range = Promise.withResolvers<ReturnType<typeof request>>()
  let serveRanges = false
  vi.stubGlobal('fetch', (_: string, { signal, headers }: { signal: AbortSignal; headers: Headers }) => {
    const bytes = headers.get('Range')
    if (bytes && serveRanges) {
      const [begin, end] = bytes.slice(6).split('-').map(Number)
      return Promise.resolve(new Response(pdf.slice(begin, end + 1), { status: 206 }))
    }
    const pending = request(signal)
    if (bytes) range.resolve(pending)
    else full.resolve(pending)
    return pending.response
  })
  const task = getDocument({ url, disableStream })
  return {
    task,
    full: full.promise,
    range: range.promise,
    async load() {
      serveRanges = true
      const first = await full.promise
      first.send(200, true)
      first.body.enqueue(pdf.slice(0, chunk))
      await task.promise
      serveRanges = false
    },
  }
}

// Opening a range directly lets the test stop before the worker sends its first pull.
function openRange(task: ReturnType<typeof getDocument>) {
  type Network = { getRangeReader(begin: number, end: number): { read(): Promise<{ done: boolean }> } }
  const { _transport } = task as unknown as { _transport: { _networkStream: Network } }
  return _transport._networkStream.getRangeReader(chunk, 2 * chunk)
}

const unhandled = vi.fn()
beforeEach(() => {
  unhandled.mockClear()
  process.on('unhandledRejection', unhandled)
})
afterEach(async () => {
  await new Promise((resolve) => setImmediate(resolve))
  process.off('unhandledRejection', unhandled)
  vi.unstubAllGlobals()
  expect(unhandled.mock.calls.map(([reason]) => String(reason))).toEqual([])
})

describe.each(['full', 'range'])('%s PDF request', (kind) => {
  it.each(['pending', 'streaming', 'finished', 'twice', 'loaded'])('destroy while %s', async (phase) => {
    const doc = start()
    const { task } = doc
    const full = await doc.full
    if (phase === 'loaded') await doc.load()
    const reader = kind === 'range' ? openRange(task) : null
    const target = reader ? await doc.range : full
    if (reader && phase !== 'pending') {
      target.send(206)
      const length = phase === 'finished' ? chunk : 4096
      target.body.enqueue(pdf.slice(chunk, chunk + length))
      expect((await reader.read()).done).toBe(false)
      if (phase === 'finished') {
        target.body.close()
        expect((await reader.read()).done).toBe(true)
      }
    } else if (phase !== 'pending' && phase !== 'loaded') {
      full.send()
      if (phase === 'finished') {
        full.body.enqueue(pdf.slice())
        full.body.close()
        await task.promise
      } else {
        full.body.enqueue(pdf.slice(0, chunk))
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    expect(target.signal.aborted).toBe(false)
    const destroy = task.destroy()
    if (phase === 'twice') await task.destroy()
    await destroy
    expect(target.signal.aborted).toBe(true)
  })
})

// Node delivers worker messages before it reports rejections, so this reader stands in for
// one whose ReaderHeadersReady message is still on its way.
it('cancels a full request before the worker awaits its headers', async () => {
  const { full, task } = start()
  await full
  type Reader = { _abortController: AbortController }
  type Network = { _fullRequestReader: Reader | null; getFullReader(): Reader }
  const network = (task as unknown as { _transport: { _networkStream: Network } })._transport._networkStream
  network._fullRequestReader = null
  const { signal } = network.getFullReader()._abortController
  await task.destroy()
  expect(signal.aborted).toBe(true)
})

it('handles a queued response that cancels streaming again when ranges are available', async () => {
  const { full, task } = start(true)
  const first = await full
  first.send(200, true)
  await task.destroy()
  expect(first.signal.aborted).toBe(true)
})

it('cancels a range the worker requests while a loaded document closes', async () => {
  const doc = start()
  await doc.load()
  const destroy = doc.task.destroy()
  openRange(doc.task)
  const { signal } = await doc.range
  await destroy
  expect(signal.aborted).toBe(true)
})

it('reports a range that fails before the worker reads it', async () => {
  const doc = start()
  await doc.load()
  const reader = openRange(doc.task)
  ;(await doc.range).send(404)
  await new Promise((resolve) => setImmediate(resolve))
  await expect(reader.read()).rejects.toMatchObject({ name: 'MissingPDFException' })
  await doc.task.destroy()
})

it('reports HTTP 500', async () => {
  const { full, task } = start()
  const first = await full
  first.send(500)
  await expect(task.promise).rejects.toMatchObject({ name: 'UnexpectedResponseException', status: 500 })
  await task.destroy()
})

it('reports a broken body', async () => {
  const { full, task } = start()
  const first = await full
  first.send()
  first.body.enqueue(pdf.slice(0, chunk))
  await new Promise((resolve) => setImmediate(resolve))
  first.body.error(new Error('connection lost'))
  await expect(task.promise).rejects.toThrow('connection lost')
  await task.destroy()
})

it('reports corrupt PDF data', async () => {
  const { full, task } = start()
  const first = await full
  first.send()
  first.body.enqueue(new TextEncoder().encode('corrupt'))
  first.body.close()
  await expect(task.promise).rejects.toMatchObject({ name: 'InvalidPDFException' })
  await task.destroy()
})
