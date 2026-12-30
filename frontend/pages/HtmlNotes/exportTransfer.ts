// The API client can spend 45 seconds waiting for the database to resume.
const STALL_MS = 60_000

export class ExportStalledError extends Error {
  constructor() {
    super('The server stopped responding. Check your connection, then try again.')
  }
}

export async function untilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([cancelled, run()])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function transfer<T>(
  signal: AbortSignal | undefined,
  run: (requestSignal: AbortSignal, progress: () => void) => Promise<T>,
): Promise<T> {
  const request = new AbortController()
  const abort = () => request.abort()
  if (signal?.aborted) abort()
  signal?.addEventListener('abort', abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  function progress() {
    clearTimeout(timer)
    if (!request.signal.aborted) timer = setTimeout(() => request.abort(new ExportStalledError()), STALL_MS)
  }
  progress()
  try {
    return await untilAborted(request.signal, () => run(request.signal, progress))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export async function readBlob(response: Response, progress: () => void): Promise<Blob> {
  if (!response.body) return response.blob()
  const reader = response.body.getReader()
  const parts: BlobPart[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
      progress()
    }
    return new Blob(parts, { type: response.headers.get('content-type') || '' })
  } finally {
    reader.releaseLock()
  }
}
