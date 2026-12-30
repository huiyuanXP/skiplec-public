import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ApiClient,
  ApiError,
  DATABASE_RESUMING_DETAIL,
  authFetch,
  isDatabaseResuming,
  parseJsonResponse,
  readSse,
  resolveApiUrl,
  retryWhileDatabaseResumes,
  toApiError,
} from './client'
import { setAccountSession } from '../../lib/accountSession'

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function databaseResumingResponse(retryAfter?: string): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (retryAfter !== undefined) headers['Retry-After'] = retryAfter
  return new Response(JSON.stringify({ detail: DATABASE_RESUMING_DETAIL }), {
    status: 503,
    headers,
  })
}

function databaseResumingError(retryAfter?: string): ApiError {
  const headers = new Headers()
  if (retryAfter !== undefined) headers.set('Retry-After', retryAfter)
  return new ApiError(DATABASE_RESUMING_DETAIL, 503, 'Service Unavailable', DATABASE_RESUMING_DETAIL, headers)
}

describe('toApiError validation details', () => {
  it.each([
    [
      [{ msg: 'Field required' }, { type: 'string_too_long', ctx: { max_length: 20000 }, input: 'private' }],
      'Text is longer than 20000 characters',
    ],
    [
      [null, { msg: 'Value error, Invalid task ID', input: 'private' }, { msg: 'Field required' }],
      'Invalid task ID; Field required',
    ],
    [[{ input: 'private' }, { msg: ' ' }, { msg: 123 }], 'The request has invalid content'],
    [[], 'The request has invalid content'],
  ])('keeps the structured detail but only shows the validation message for %j', async (detail, message) => {
    const error = await toApiError(jsonResponse({ detail }, 422))
    expect(error).toMatchObject({ message, detail, statusCode: 422 })
    expect(error.code).toBeUndefined()
    expect(error.message).not.toContain('private')
  })

  it.each([
    [
      [{ msg: 'Value error, Invalid page', input: 'private' }, { msg: 'Field required' }],
      'Invalid page; Field required',
    ],
    [
      [{ type: 'string_too_long', ctx: { max_length: 19500 }, input: 'private' }, { msg: 'Field required' }],
      'Text is longer than 19500 characters',
    ],
    [[], 'The request has invalid content'],
  ])('derives the Operation invalid_input message from details %j', async (details, message) => {
    const detail = 'Invalid input for source.document_context'
    const error = await toApiError(
      jsonResponse({ status: 422, code: 'invalid_input', detail, details }, 422),
    )
    expect(error).toMatchObject({ message, detail, code: 'invalid_input', statusCode: 422 })
    expect(error.message).not.toContain('private')
  })

  it('keeps the Operation error code and string detail', async () => {
    const error = await toApiError(
      jsonResponse({ status: 404, code: 'not_found', detail: 'Current document not found' }, 404),
    )
    expect(error).toMatchObject({
      code: 'not_found',
      message: 'Current document not found',
      detail: 'Current document not found',
      statusCode: 404,
    })
  })

  it('keeps the nested gateway error code and the detail message', async () => {
    const detail = "The Skiplec daemon is not running at http://host.docker.internal:8788. Start it on the host with 'npm run -s skiplec -- daemon start'."
    const error = await toApiError(
      jsonResponse(
        { error: { code: 'provider_unavailable', message: detail }, detail },
        503,
      ),
    )
    expect(error).toMatchObject({
      code: 'provider_unavailable',
      message: detail,
      detail,
      statusCode: 503,
    })
  })

  it('prefers the top-level code when the body carries both forms', async () => {
    const error = await toApiError(
      jsonResponse({ code: 'invalid_input', error: { code: 'provider_error' }, detail: 'Invalid input' }, 422),
    )
    expect(error).toMatchObject({ code: 'invalid_input', message: 'Invalid input', statusCode: 422 })
  })
})

describe('ApiClient transient retry', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it('shares a single transient retry between ApiClient and authFetch', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({}, 503))
    await expect(new ApiClient().get('/probe')).rejects.toMatchObject({ statusCode: 503 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])('sends a factory %s only once on 503', async (method) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({}, 503))
    await expect(authFetch('/probe', async () => ({ method }))).rejects.toMatchObject({ statusCode: 503 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('retries one transient GET failure', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ message: 'Internal server error' }, 500))
      .mockResolvedValueOnce(jsonResponse({ value: 'recovered' }, 200))

    await expect(new ApiClient().get<{ value: string }>('/probe')).resolves.toEqual({ value: 'recovered' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('does not retry a transient write failure', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ message: 'Internal server error' }, 500))

    await expect(new ApiClient().post('/probe', { value: 'write' })).rejects.toEqual(
      expect.objectContaining<ApiError>({ statusCode: 500 }),
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('sends a DELETE body when given one', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ success: true }, 200))

    await expect(new ApiClient().deleteRequest('/probe', { share_id: 'secret' })).resolves.toEqual({ success: true })

    const [, init] = fetchMock.mock.calls[0]
    expect(init).toMatchObject({ method: 'DELETE', body: JSON.stringify({ share_id: 'secret' }) })
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json')
  })
})

describe('authFetch', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  it.each([
    ['endpoint_missing', 'note-model', 'Endpoint notes:v1.$& was deleted. Please choose another model.'],
    ['endpoint_missing', null, 'Endpoint notes:v1.$& was deleted. Please choose another model.'],
    ['endpoint_disabled', 'note-model', 'Endpoint notes:v1.$& is disabled. Please choose another model.'],
    ['endpoint_disabled', null, 'Endpoint notes:v1.$& is disabled. Please choose another model.'],
    [
      'model_unavailable',
      'note:v2.$&',
      'note:v2.$& was removed from the selected models of Endpoint notes:v1.$&. Please choose another model.',
    ],
  ])('explains the dispatch refusal %s for model %s', async (code, model, message) => {
    const detail = { code, message: 'Server refusal', endpoint_id: 'notes:v1.$&', model }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ detail }, 422))
    await expect(authFetch('/api/probe')).rejects.toMatchObject({
      message,
      detail,
      providerUnavailable: true,
      modelRejection: { code, endpointId: detail.endpoint_id, model },
    })
  })

  it('requires a model for a model_unavailable refusal', async () => {
    const detail = { code: 'model_unavailable', message: 'Server refusal', endpoint_id: 'notes', model: null }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ detail }, 422))
    await expect(authFetch('/api/probe')).rejects.toMatchObject({
      providerUnavailable: false,
      modelRejection: undefined,
    })
  })

  it('keeps unknown endpoint recovery separate from model dispatch rejections', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ detail: 'Unknown endpoint: old' }, 404))
    await expect(authFetch('/api/probe')).rejects.toMatchObject({
      providerUnavailable: true,
      message: 'This model endpoint is unavailable. Refresh the page and select another endpoint.',
      modelRejection: undefined,
    })
  })

  it('sends the bearer token and cookies and forwards init options', async () => {
    window.localStorage.setItem('auth_token', 'secret')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'))

    await authFetch('/api/probe', { method: 'PUT', keepalive: true })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/probe')
    expect(init).toMatchObject({ method: 'PUT', keepalive: true, credentials: 'include' })
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer secret')
  })

  it('rejects with an ApiError that carries the status, detail and headers', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ detail: 'Not authenticated' }, 401))
    await expect(authFetch('/api/probe')).rejects.toMatchObject({
      name: 'ApiError',
      statusCode: 401,
      message: 'Not authenticated',
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('stale', { status: 409, headers: { 'X-Server-Version': '7' } }),
    )
    const conflict = await authFetch('/api/probe').catch((error: ApiError) => error)
    expect(conflict).toMatchObject({ statusCode: 409, message: 'stale' })
    expect((conflict as ApiError).headers?.get('X-Server-Version')).toBe('7')
  })

  it('maps proxy HTML errors to readable messages', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>bad</html>', { status: 503 }))
    await expect(authFetch('/api/probe')).rejects.toMatchObject({
      statusCode: 503,
      message: 'Server temporarily unavailable. Please try again.',
    })
  })
})

describe('database resuming retries', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.useFakeTimers()
    window.localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    setAccountSession(null)
  })

  it('resends the same POST until the database resumes', async () => {
    window.localStorage.setItem('auth_token', 'session-1')
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(databaseResumingResponse())
      .mockResolvedValueOnce(databaseResumingResponse())
      .mockResolvedValueOnce(jsonResponse({ saved: true }, 200))

    const pending = authFetch('/api/notes/1', { method: 'POST', body: '{"title":"x"}' })
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.advanceTimersByTimeAsync(2_000)

    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe('/api/notes/1')
      expect(init).toMatchObject({ method: 'POST', body: '{"title":"x"}' })
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer session-1')
    }
  })

  it('rebuilds a GET factory once after 250 ms on a transient response', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 429))
      .mockResolvedValueOnce(jsonResponse({}, 200))
    const init = vi.fn(async () => ({ method: 'get' }))
    const result = authFetch('/probe', init).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(249)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ status: 200 })
    expect(init).toHaveBeenCalledTimes(2)
  })

  it('ends the transient wait immediately on abort, including the signal from a factory', async () => {
    const controller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({}, 503))
    const result = authFetch('/probe', async () => ({ signal: controller.signal })).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(50)
    controller.abort()
    expect(await result).toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(300)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops a transient GET retry when the current account changes', async () => {
    setAccountSession('alice')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({}, 503))
    const result = authFetch('/probe').catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(100)
    setAccountSession('bob')
    await vi.advanceTimersByTimeAsync(150)
    expect(await result).toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops after about 45 seconds and keeps the last error metadata', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => databaseResumingResponse())
    const settled = authFetch('/api/probe', { method: 'POST', body: 'x' }).catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(45_000)

    const error = await settled
    expect(error).toMatchObject({
      name: 'ApiError',
      statusCode: 503,
      statusText: '',
      detail: DATABASE_RESUMING_DETAIL,
      message: 'The server is still starting up. Please try again in a moment.',
    })
    expect(fetchMock).toHaveBeenCalledTimes(23)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(23)
  })

  it('does not run the GET transient retry again after the database wait ends', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => databaseResumingResponse())
    const settled = new ApiClient().get('/probe').catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(45_000)
    await vi.advanceTimersByTimeAsync(60_000)

    expect(await settled).toMatchObject({
      statusCode: 503,
      detail: DATABASE_RESUMING_DETAIL,
      message: 'The server is still starting up. Please try again in a moment.',
    })
    expect(fetchMock).toHaveBeenCalledTimes(23)
  })

  it('waits Retry-After seconds and falls back to two seconds when it is missing or not positive', async () => {
    const attempt = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(databaseResumingError('3'))
      .mockRejectedValueOnce(databaseResumingError('0'))
      .mockRejectedValueOnce(databaseResumingError())
      .mockResolvedValueOnce('recovered')

    const pending = retryWhileDatabaseResumes(attempt)
    await vi.advanceTimersByTimeAsync(2_999)
    expect(attempt).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempt).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(attempt).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempt).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(2_000)

    await expect(pending).resolves.toBe('recovered')
    expect(attempt).toHaveBeenCalledTimes(4)
  })

  it('aborts a pending wait with AbortError and sends nothing more', async () => {
    const controller = new AbortController()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => databaseResumingResponse())
    const settled = authFetch('/api/probe', { method: 'POST', body: 'x' }, { signal: controller.signal }).catch(
      (error: unknown) => error,
    )

    await vi.advanceTimersByTimeAsync(1_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal)
    controller.abort()

    expect(await settled).toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ends the wait but not a sent request when waitSignal aborts', async () => {
    const controller = new AbortController()
    const waits: boolean[] = []
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => databaseResumingResponse())
    const wait = { waitSignal: controller.signal, onWaiting: (waiting: boolean) => waits.push(waiting) }
    const settled = authFetch('/api/probe', { method: 'POST', body: 'x' }, wait).catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(500)
    expect(waits).toEqual([true])
    expect(fetchMock.mock.calls[0][1]?.signal).toBeUndefined()
    controller.abort()

    expect(await settled).toMatchObject({ name: 'AbortError' })
    expect(waits).toEqual([true, false])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects before attempting when init.signal is already aborted', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse({ ok: true }, 200))

    await expect(authFetch('/api/probe', { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('stops waiting when this tab signs out or switches accounts', async () => {
    setAccountSession('alice')
    window.localStorage.setItem('auth_token', 'alice-token')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => databaseResumingResponse())
    const settled = authFetch('/api/probe', { method: 'POST', body: 'x' }).catch((error: unknown) => error)

    await vi.advanceTimersByTimeAsync(1_000)
    setAccountSession('bob')
    window.localStorage.setItem('auth_token', 'bob-token')
    await vi.advanceTimersByTimeAsync(2_000)

    expect(await settled).toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps retrying with its own token when another tab replaces the stored one', async () => {
    setAccountSession('alice')
    window.localStorage.setItem('auth_token', 'alice-token')
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(databaseResumingResponse())
      .mockResolvedValueOnce(jsonResponse({ saved: true }, 200))
    const pending = authFetch('/api/probe', { method: 'POST', body: 'x' })

    await vi.advanceTimersByTimeAsync(1_000)
    window.localStorage.setItem('auth_token', 'other-tab-token')
    await vi.advanceTimersByTimeAsync(1_000)

    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('Authorization')).toBe('Bearer alice-token')
  })

  it('sends an upload with progress again until the database resumes', async () => {
    window.localStorage.setItem('auth_token', 'upload-token')
    const sent: Array<{ body: unknown; authorization: string }> = []
    class FakeXhr {
      upload = {}
      status = 0
      statusText = ''
      responseText = ''
      authorization = ''
      onload: () => void = () => undefined
      open() {}
      setRequestHeader(name: string, value: string) {
        if (name === 'Authorization') this.authorization = value
      }
      getResponseHeader(name: string) {
        return name === 'Retry-After' && this.status === 503 ? '2' : null
      }
      send(body: unknown) {
        sent.push({ body, authorization: this.authorization })
        this.status = sent.length < 3 ? 503 : 200
        this.responseText = JSON.stringify(sent.length < 3 ? { detail: DATABASE_RESUMING_DETAIL } : { task_id: 't1' })
        this.onload()
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    const form = new FormData()
    const pending = new ApiClient().postFormWithProgress('/file_parser/recording', form)
    await vi.advanceTimersByTimeAsync(4_000)

    await expect(pending).resolves.toEqual({ task_id: 't1' })
    expect(sent).toHaveLength(3)
    for (const attempt of sent) expect(attempt).toEqual({ body: form, authorization: 'Bearer upload-token' })
    vi.unstubAllGlobals()
  })

  it('fails an ordinary 503 without retrying', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementationOnce(async () => jsonResponse({ detail: 'Account database temporarily unavailable' }, 503))
      .mockImplementationOnce(
        async () =>
          new Response(JSON.stringify({ detail: 'Another write is in progress' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
          }),
      )

    await expect(authFetch('/api/a', { method: 'POST', body: '1' })).rejects.toMatchObject({
      statusCode: 503,
      detail: 'Account database temporarily unavailable',
    })
    await expect(authFetch('/api/b', { method: 'POST', body: '2' })).rejects.toMatchObject({
      statusCode: 503,
      detail: 'Another write is in progress',
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rebuilds init from a factory on every attempt', async () => {
    window.localStorage.setItem('auth_token', 'factory-session')
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(databaseResumingResponse())
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 200))
    let calls = 0

    const pending = authFetch('/api/probe', async () => {
      calls += 1
      return { method: 'POST', body: `payload-${calls}` }
    })
    await vi.advanceTimersByTimeAsync(2_000)

    await expect(pending).resolves.toMatchObject({ status: 200 })
    expect(calls).toBe(2)
    expect(fetchMock.mock.calls.map(([, init]) => [init?.method, init?.body])).toEqual([
      ['POST', 'payload-1'],
      ['POST', 'payload-2'],
    ])
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer factory-session')
    }
  })

  it('recognises only the database-resuming 503', () => {
    expect(isDatabaseResuming(databaseResumingError('2'))).toBe(true)
    expect(isDatabaseResuming(new ApiError('busy', 503, '', 'Another write is in progress'))).toBe(false)
    expect(isDatabaseResuming(new ApiError(DATABASE_RESUMING_DETAIL, 500, '', DATABASE_RESUMING_DETAIL))).toBe(false)
    expect(isDatabaseResuming(new Error(DATABASE_RESUMING_DETAIL))).toBe(false)
  })

  it('parses JSON success responses and rejects non-JSON bodies', async () => {
    await expect(parseJsonResponse<{ value: string }>(jsonResponse({ value: 'ok' }, 200))).resolves.toEqual({
      value: 'ok',
    })
    await expect(parseJsonResponse(new Response('plain text', { status: 200 }))).rejects.toMatchObject({
      name: 'ApiError',
      message: 'Server returned an unexpected response. Please try again.',
    })
  })
})

describe('readSse', () => {
  function streamOf(chunks: string[], keepOpen = false) {
    const encoder = new TextEncoder()
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        if (!keepOpen) controller.close()
      },
      cancel() {
        cancelled = true
      },
    })
    return { response: new Response(body), wasCancelled: () => cancelled }
  }

  it('parses data events split across chunks and ignores comments', async () => {
    const { response } = streamOf(['data: {"n":1}\n\ndata: {"n"', ':2}\n\n: ping\n\n', 'data: {"n":3}'])
    const seen: number[] = []
    await readSse<{ n: number }>(response, (event) => seen.push(event.n))
    expect(seen).toEqual([1, 2, 3])
  })

  it('rejects on a malformed payload and stops reading', async () => {
    const { response, wasCancelled } = streamOf(['data: {oops}\n\n'], true)
    await expect(readSse(response, () => undefined)).rejects.toThrow('Failed to parse streaming data')
    expect(wasCancelled()).toBe(true)
  })

  it('aborts mid-stream: rejects with AbortError and cancels the body', async () => {
    const { response, wasCancelled } = streamOf(['data: {"n":1}\n\n'], true)
    const controller = new AbortController()
    const seen: number[] = []
    const reading = readSse<{ n: number }>(
      response,
      (event) => {
        seen.push(event.n)
        controller.abort()
      },
      controller.signal,
    )
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toEqual([1])
    expect(wasCancelled()).toBe(true)
  })

  it('rejects immediately for an already aborted signal', async () => {
    const { response } = streamOf(['data: {"n":1}\n\n'], true)
    const seen: number[] = []
    await expect(
      readSse<{ n: number }>(response, (event) => seen.push(event.n), AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(seen).toEqual([])
  })
})

it('explains how to recover from a stale provider without changing unrelated 404s', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(jsonResponse({ detail: 'Unknown endpoint: mine' }, 404))
    .mockResolvedValueOnce(jsonResponse({ detail: 'Note not found' }, 404))
  try {
    await expect(authFetch('/api/probe')).rejects.toMatchObject({
      statusCode: 404,
      detail: 'Unknown endpoint: mine',
      message: 'This model endpoint is unavailable. Refresh the page and select another endpoint.',
    })
    await expect(authFetch('/api/probe')).rejects.toMatchObject({ message: 'Note not found' })
  } finally {
    fetchMock.mockRestore()
  }
})


describe('resolveApiUrl', () => {
  it('resolves server links against the configured API base URL', () => {
    expect(resolveApiUrl('/api/account/exports/1/download?token=t', '/api')).toBe(
      '/api/account/exports/1/download?token=t',
    )
    expect(resolveApiUrl('/api/account/exports/1/download?token=t', 'https://api.example.test/api')).toBe(
      'https://api.example.test/api/account/exports/1/download?token=t',
    )
    expect(resolveApiUrl('/api/account/exports/1/download?token=t', 'https://edge.example.test')).toBe(
      'https://edge.example.test/api/account/exports/1/download?token=t',
    )
    expect(resolveApiUrl('https://cdn.example.test/archive.zip', '/api')).toBe(
      'https://cdn.example.test/archive.zip',
    )
    expect(resolveApiUrl('account/export', '/api/')).toBe('/api/account/export')
  })
})
