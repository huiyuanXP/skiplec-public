import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyTurnEvent, followTurn, stopSubmitted, stopTurn, submitTurn, warmAgent } from './agentTurns'
import { authFetch, setAuthToken } from './api/client'
import { setAccountSession } from '../lib/accountSession'

const fetchMock = vi.fn()
const onUpdate = vi.fn()
let controller: AbortController

const text = (seq: number, delta: string) => ({ seq, event: { type: 'text', delta } })
const tool = { kind: 'tool', id: 'search', tool: 'find', status: 'running' }
const note = { kind: 'note', id: 'intro', text: 'Checking' }
const settled = {
  type: 'settled',
  status: 'completed',
  turn_id: 't',
  lost: false,
  result: {
    content: 'Final [1]',
    steps: [],
    meta: { title: 'New title' },
    client_error: false,
    output_truncated: true,
    usage: { prompt_tokens: 9, completion_tokens: 4, cost: 0.1 },
  },
}

function stream(...frames: unknown[]) {
  return new Response(': ping\n\n' + frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''))
}

function follow() {
  return followTurn('t', { signal: controller.signal, onUpdate })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock.mockReset())
  vi.stubGlobal('requestAnimationFrame', undefined)
  onUpdate.mockReset()
  controller = new AbortController()
})

afterEach(() => {
  controller.abort()
  setAuthToken(null)
  setAccountSession(null)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('following a server turn', () => {
  it('replays drafts, note steps, tool replacements and metadata, then uses the complete stored result', async () => {
    fetchMock.mockResolvedValueOnce(
      stream(
        { type: 'status', status: 'running' },
        text(1, 'Checking'),
        { seq: 2, event: { type: 'step', step: note } },
        { seq: 3, event: { type: 'step', step: tool } },
        { seq: 4, event: { type: 'step', step: { ...tool, status: 'done' } } },
        { seq: 5, event: { type: 'meta', sources: ['one'], truncated: true } },
        { seq: 6, event: { type: 'meta', truncated: false } },
        text(7, 'Draft'),
        settled,
      ),
    )

    const result = await follow()

    expect(onUpdate.mock.calls[2][0]).toMatchObject({ content: '', steps: [note] })
    expect(onUpdate.mock.calls[3][0].steps).toEqual([note, tool])
    expect(onUpdate).toHaveBeenLastCalledWith({
      status: 'running',
      content: 'Draft',
      steps: [note, { ...tool, status: 'done' }],
      meta: { sources: ['one'], truncated: false },
    })
    expect(result).toEqual({
      status: 'completed',
      lost: false,
      content: 'Final [1]',
      steps: [],
      meta: { title: 'New title' },
      outputTruncated: true,
      clientError: false,
      usage: settled.result.usage,
    })
  })

  it('resumes after the last sequence with fresh credentials and skips duplicate events', async () => {
    setAuthToken('first')
    fetchMock
      .mockResolvedValueOnce(stream(text(1, 'a'), text(2, 'b')))
      .mockResolvedValueOnce(stream(text(2, 'b'), text(3, 'c'), settled))
    const result = follow()
    await vi.advanceTimersByTimeAsync(499)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    setAuthToken('second')
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.headers.get('Authorization')])).toEqual([
      ['/api/agent/turns/t/events?after=0', 'Bearer first'],
      ['/api/agent/turns/t/events?after=2', 'Bearer second'],
    ])
    expect(onUpdate.mock.calls.map(([snapshot]) => snapshot.content)).toEqual(['a', 'ab', 'abc'])
  })

  it('wakes backoff on online and visibility and continues through a server outage', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(stream())
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(stream(settled))
    const result = follow()
    await vi.advanceTimersByTimeAsync(0)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    await vi.runAllTimersAsync()
    expect(await result).toMatchObject({ status: 'completed' })
  })

  it('batches updates by frame and drops a pending draft after settlement', async () => {
    let render: FrameRequestCallback | undefined
    const schedule = vi.fn((callback) => {
      render = callback
      return 1
    })
    const cancel = vi.fn()
    vi.stubGlobal('requestAnimationFrame', schedule)
    vi.stubGlobal('cancelAnimationFrame', cancel)
    fetchMock
      .mockResolvedValueOnce(stream(text(1, 'a'), text(2, 'b')))
      .mockResolvedValueOnce(stream(text(3, 'c'), settled))
    const result = follow()
    await vi.advanceTimersByTimeAsync(0)
    expect(schedule).toHaveBeenCalledTimes(1)
    render?.(0)
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ content: 'ab' }))
    await vi.advanceTimersByTimeAsync(500)
    await result
    expect(cancel).toHaveBeenCalledWith(1)
    expect(onUpdate).toHaveBeenCalledTimes(1)
  })

  it('maps the failure recorded by the server', async () => {
    fetchMock.mockResolvedValueOnce(
      stream({
        ...settled,
        status: 'failed',
        lost: true,
        result: { ...settled.result, error: 'failure', error_kind: 'insufficient_tokens', client_error: true },
      }),
    )
    expect(await follow()).toMatchObject({
      status: 'failed',
      error: 'failure',
      errorKind: 'insufficient_tokens',
      clientError: true,
      lost: true,
    })
  })

  it('clears the draft on reset while keeping the steps and metadata', () => {
    const before = { status: 'running' as const, content: 'Replaced', steps: [note], meta: { sources: ['one'] } }
    expect(applyTurnEvent(before, { type: 'reset' })).toEqual({ ...before, content: '' })
  })

  it('carries the save error of a completed answer', async () => {
    fetchMock.mockResolvedValueOnce(
      stream({ ...settled, result: { ...settled.result, save_error: 'disk full' } }),
    )
    expect(await follow()).toMatchObject({ status: 'completed', saveError: 'disk full' })
  })

  it('finishes as soon as the settlement arrives on a connection still open', async () => {
    const cancel = vi.fn()
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(reader) {
            reader.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(settled)}\n\n`))
          },
          cancel,
        }),
      ),
    )
    expect(await follow()).toMatchObject({ content: 'Final [1]' })
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('propagates a consumer failure and ends the subscription', async () => {
    fetchMock.mockResolvedValueOnce(stream(text(1, 'a'), settled))
    onUpdate.mockImplementationOnce(() => {
      throw new Error('render failed')
    })
    await expect(follow()).rejects.toThrow('render failed')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('returns null for a removed turn', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    expect(await follow()).toBeNull()
  })

  it.each([401, 403])('rejects HTTP %s immediately', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status }))
    await expect(follow()).rejects.toMatchObject({ statusCode: status })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each(['stream', 'backoff'])('detaches during %s and leaves generation running', async (stage) => {
    const cancel = vi.fn()
    fetchMock.mockResolvedValueOnce(stage === 'stream' ? new Response(new ReadableStream({ cancel })) : stream())
    const result = follow()
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    if (stage === 'stream') expect(cancel).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('turn controls', () => {
  it('retries a dropped stop response and returns the actual final status', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ status: 'completed' }))
    const result = stopTurn('t')
    await vi.runAllTimersAsync()
    expect(await result).toBe('completed')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/turns/t/stop', expect.objectContaining({ method: 'POST' }))
  })

  it('surfaces persistent stop failures', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    const result = expect(stopTurn('t')).rejects.toThrow('offline')
    await vi.runAllTimersAsync()
    await result
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('warms the runtime in the background', () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    expect(warmAgent()).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/turns/warm', expect.objectContaining({ method: 'POST' }))
  })
})

describe('stopping a submitted turn', () => {
  const notFound = () => new Response(null, { status: 404 })

  it('retries a missing turn for about ten seconds and stops once it appears', async () => {
    fetchMock
      .mockResolvedValueOnce(notFound())
      .mockResolvedValueOnce(notFound())
      .mockResolvedValueOnce(Response.json({ status: 'stopped' }))
    const result = stopSubmitted('t')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(999)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(2000)
    await result
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/turns/t/stop', expect.objectContaining({ method: 'POST' }))
  })

  it('gives up after about ten seconds of missing turns', async () => {
    fetchMock.mockResolvedValue(notFound())
    const result = stopSubmitted('t')
    await vi.runAllTimersAsync()
    await expect(result).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(5)
  })

  it('waits through network failures and wakes when online again', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ status: 'stopped' }))
    const result = stopSubmitted('t')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    await result
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('ends silently when the caller aborts', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    const abort = new AbortController()
    const result = stopSubmitted('t', abort.signal)
    await vi.advanceTimersByTimeAsync(0)
    abort.abort()
    await expect(result).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ends silently when the account changes', async () => {
    setAccountSession('first')
    fetchMock.mockRejectedValue(new TypeError('offline'))
    const result = stopSubmitted('t')
    await vi.advanceTimersByTimeAsync(0)
    setAccountSession('second')
    await vi.advanceTimersByTimeAsync(5_000)
    await expect(result).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('stops checking after about five minutes', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    const result = stopSubmitted('t')
    await vi.advanceTimersByTimeAsync(300_000)
    await expect(result).resolves.toBeUndefined()
    expect(fetchMock.mock.calls.length).toBeLessThan(80)
  })
})

describe('submitting a turn', () => {
  it('stops retrying after the caller aborts and sends only once', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'))
    const abort = new AbortController()
    const result = submitTurn((signal) => authFetch('/api/agent/turns/x', { method: 'POST', signal }), abort.signal)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    abort.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})