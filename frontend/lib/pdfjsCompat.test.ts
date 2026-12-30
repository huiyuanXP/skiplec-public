import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  class AbortException extends Error {
    constructor(message?: string) {
      super(message)
      this.name = 'AbortException'
    }
  }

  class PDFWorker {
    destroyed = false
    _webWorker: unknown = {}
    _port: unknown = null
    destroy = vi.fn(() => {
      this.destroyed = true
    })
  }

  return {
    getDocument: vi.fn(),
    AbortException,
    PDFWorker,
  }
})

vi.mock('pdfjs-dist/build/pdf.mjs', () => ({
  AbortException: mocks.AbortException,
  PDFWorker: mocks.PDFWorker,
  getDocument: mocks.getDocument,
}))

import { AbortException, PDFWorker, getDocument } from './pdfjsCompat'

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createLoadingTask(options: { promise?: Promise<unknown>; withTransport?: boolean } = {}) {
  const task = {
    destroyed: false,
    promise: options.promise ?? new Promise<unknown>(() => undefined),
    _transport:
      options.withTransport === false
        ? null
        : { _networkStream: { cancelAllRequests: vi.fn() } },
    _worker: new PDFWorker(),
    destroy: vi.fn(),
  }
  task.destroy.mockImplementation(async () => {
    task.destroyed = true
  })
  return task
}

describe('PDF.js 4 compatibility adapter', () => {
  beforeEach(() => {
    mocks.getDocument.mockReset()
  })

  it('cancels network requests and destroys the task worker when destroyed while loading', async () => {
    const task = createLoadingTask()
    const worker = task._worker
    const cancelAllRequests = task._transport?._networkStream.cancelAllRequests
    const originalDestroy = task.destroy
    mocks.getDocument.mockReturnValueOnce(task)

    const wrapped = getDocument({ url: '/paper.pdf' })
    expect(wrapped).toBe(task)

    const result = wrapped.destroy()
    expect(result).toBeInstanceOf(Promise)
    await result

    expect(task.destroyed).toBe(true)
    expect(cancelAllRequests).toHaveBeenCalledOnce()
    expect(cancelAllRequests?.mock.calls[0][0]).toBeInstanceOf(AbortException)
    expect(worker.destroy).toHaveBeenCalledOnce()
    expect(worker.destroyed).toBe(true)
    expect(originalDestroy).not.toHaveBeenCalled()

    await wrapped.destroy()
    await wrapped.destroy()
    expect(task._transport).toBeNull()
    expect(cancelAllRequests).toHaveBeenCalledOnce()
    expect(worker.destroy).toHaveBeenCalledOnce()
    expect(originalDestroy).not.toHaveBeenCalled()
  })

  it('destroys a caller worker without a transport and leaves no unhandled rejection', async () => {
    const worker = new PDFWorker()
    const deferred = createDeferred<unknown>()
    const task = {
      destroyed: false,
      promise: deferred.promise,
      _transport: null,
      _worker: null,
      destroy: vi.fn(async () => {
        task.destroyed = true
      }),
    }
    const originalDestroy = task.destroy
    mocks.getDocument.mockReturnValueOnce(task)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const wrapped = getDocument({ url: '/paper.pdf', worker })

      await expect(wrapped.destroy()).resolves.toBeUndefined()
      expect(wrapped.destroyed).toBe(true)
      expect(worker.destroy).toHaveBeenCalledOnce()
      expect(originalDestroy).not.toHaveBeenCalled()

      deferred.reject(new Error('Loading aborted'))
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('uses the original destroy after the document has loaded', async () => {
    const task = createLoadingTask({ promise: Promise.resolve({ numPages: 1 }) })
    const worker = task._worker
    const cancelAllRequests = task._transport?._networkStream.cancelAllRequests
    const originalDestroy = task.destroy
    mocks.getDocument.mockReturnValueOnce(task)

    const wrapped = getDocument({ url: '/paper.pdf' })
    await wrapped.promise
    await wrapped.destroy()

    expect(originalDestroy).toHaveBeenCalledOnce()
    expect(task.destroyed).toBe(true)
    expect(worker.destroy).not.toHaveBeenCalled()
    expect(cancelAllRequests).not.toHaveBeenCalled()
  })

  it('uses the original destroy after loading has failed', async () => {
    const task = createLoadingTask({ promise: Promise.reject(new Error('Invalid PDF')) })
    const worker = task._worker
    const cancelAllRequests = task._transport?._networkStream.cancelAllRequests
    const originalDestroy = task.destroy
    mocks.getDocument.mockReturnValueOnce(task)

    const wrapped = getDocument({ url: '/paper.pdf' })
    await expect(wrapped.promise).rejects.toThrow('Invalid PDF')
    await wrapped.destroy()

    expect(originalDestroy).toHaveBeenCalledOnce()
    expect(task.destroyed).toBe(true)
    expect(worker.destroy).not.toHaveBeenCalled()
    expect(cancelAllRequests).not.toHaveBeenCalled()
  })

  it('keeps a caller worker created from a shared port alive', async () => {
    const worker = new PDFWorker()
    worker._webWorker = null
    worker._port = { postMessage: vi.fn(), addEventListener: vi.fn() }
    const task = createLoadingTask({ withTransport: true })
    task._worker = null as never
    const cancelAllRequests = task._transport?._networkStream.cancelAllRequests
    mocks.getDocument.mockReturnValueOnce(task)

    const wrapped = getDocument({ url: '/paper.pdf', worker })
    await wrapped.destroy()

    expect(cancelAllRequests).toHaveBeenCalledOnce()
    expect(worker.destroy).not.toHaveBeenCalled()
  })
})
