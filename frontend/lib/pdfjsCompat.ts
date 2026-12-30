import {
  AbortException,
  PDFWorker,
  getDocument as loadPdfDocument,
} from 'pdfjs-dist/build/pdf.mjs'

export * from 'pdfjs-dist/build/pdf.mjs'

interface WorkerInternals {
  _webWorker?: unknown
  _port?: unknown
  destroy(): void
}

interface FetchReader {
  _abortController?: AbortController
  _headersCapability?: { promise: Promise<void> }
  _readCapability?: { promise: Promise<void> }
  _reader?: ReadableStreamDefaultReader<Uint8Array> | null
  cancel(reason: unknown): void
}

interface TransportInternals {
  _networkStream?: {
    _fullRequestReader?: FetchReader | null
    _rangeRequestReaders?: FetchReader[]
    getRangeReader?(begin: number, end: number): FetchReader | null
    cancelAllRequests(reason: unknown): void
  } | null
}

interface LoadingTaskInternals {
  destroyed: boolean
  _transport?: TransportInternals | null
  _worker?: WorkerInternals | null
  destroy(): Promise<void>
}

const LOADING_ABORT_MESSAGE = 'Loading aborted'

function handleReaderCancellation(reader?: FetchReader | null) {
  const controller = reader?._abortController
  const ready = reader?._headersCapability ?? reader?._readCapability
  if (!reader || !controller || !ready || !('_reader' in reader)) return

  // PDF.js 4 can abort before the worker awaits readiness or while body cancellation
  // is pending. Observe both promises at cancellation, leaving read() errors intact.
  reader.cancel = (reason) => {
    void ready.promise.catch(() => undefined)
    void reader._reader?.cancel(reason).catch(() => undefined)
    controller.abort()
  }
}

function prepareFetchCancellation(stream: TransportInternals['_networkStream']) {
  if (!stream) return
  handleReaderCancellation(stream._fullRequestReader)
  stream._rangeRequestReaders?.forEach(handleReaderCancellation)

  // The worker can still request ranges until it confirms termination.
  const openRange = stream.getRangeReader?.bind(stream)
  if (!openRange) return
  stream.getRangeReader = (begin, end) => {
    const reader = openRange(begin, end)
    handleReaderCancellation(reader)
    // A range can fail before the worker asks to read it; read() still reports the same failure.
    void (reader?._headersCapability ?? reader?._readCapability)?.promise.catch(() => undefined)
    return reader
  }
}

function isPortBackedWorker(worker: WorkerInternals): boolean {
  // Workers made from a port (PDFWorker.fromPort or GlobalWorkerOptions.workerPort)
  // keep no own web worker and can be shared with other documents, so destroying
  // the worker would terminate them too.
  return worker._webWorker == null && worker._port != null
}

export function getDocument(...args: Parameters<typeof loadPdfDocument>) {
  const task = loadPdfDocument(...args)
  const internals = task as unknown as LoadingTaskInternals
  const params = args[0]
  const suppliedWorker =
    params && typeof params === 'object' && 'worker' in params && params.worker instanceof PDFWorker
      ? (params.worker as unknown as WorkerInternals)
      : null

  let settled = false
  let loadingDestroy: Promise<void> | null = null
  // Also handles task.promise rejections caused by aborting below, so a caller
  // that has not attached its rejection handler yet sees no unhandled rejection.
  void task.promise.then(
    () => {
      settled = true
      prepareFetchCancellation(internals._transport?._networkStream)
    },
    () => {
      settled = true
    },
  )

  const originalDestroy = internals.destroy.bind(internals)
  internals.destroy = () => {
    if (loadingDestroy) return loadingDestroy
    prepareFetchCancellation(internals._transport?._networkStream)
    if (settled) return originalDestroy()

    internals.destroyed = true
    const taskWorker = internals._worker ?? null
    const worker = taskWorker ?? suppliedWorker
    const transport = internals._transport
    internals._worker = null
    internals._transport = null

    try {
      transport?._networkStream?.cancelAllRequests(new AbortException(LOADING_ABORT_MESSAGE))
    } catch {
      // The stream can already be closing; the worker still has to stop below.
    }
    if (worker && (taskWorker || !isPortBackedWorker(worker))) {
      // Original destroy sends Terminate to the worker, whose setup failure
      // throws in the worker thread; stopping this worker directly avoids that
      // while the network cancellation above has already aborted the download.
      worker.destroy()
    }

    loadingDestroy = Promise.resolve()
    return loadingDestroy
  }

  return task
}
