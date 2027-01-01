import type { AgentStep } from '../../agents/core/steps.ts'
import { accountSession } from '../lib/accountSession'
import { API_BASE_URL, ApiError, authFetch, isDatabaseResuming, parseJsonResponse, readSse } from './api/client'

export type TurnStatus = 'queued' | 'running' | 'completed' | 'stopped' | 'failed'

export interface AgentTurn {
  id: string
  conversationId: string
  status: TurnStatus
  parentId: string | null
  model?: string
  provider?: string
  rewriteOf?: string
}

export interface TurnItem {
  id: string
  conversation_id: string
  status: TurnStatus
  parent_id: string | null
  model: string
  provider: string | null
  rewrite_of: string | null
}

export function toAgentTurn(item: TurnItem): AgentTurn {
  return {
    id: item.id,
    conversationId: item.conversation_id,
    status: item.status,
    parentId: item.parent_id,
    model: item.model,
    provider: item.provider ?? undefined,
    rewriteOf: item.rewrite_of ?? undefined,
  }
}

export interface TurnSnapshot {
  status: TurnStatus
  content: string
  steps: ReadonlyArray<AgentStep>
  meta: Record<string, unknown>
}

export interface SettledTurn extends TurnSnapshot {
  lost: boolean
  error?: string
  errorKind?: string
  saveError?: string
  clientError: boolean
  outputTruncated: boolean
  usage?: { prompt_tokens: number; completion_tokens: number; cost: number }
}

type TurnEvent =
  | { type: 'status'; status: 'queued' | 'running' }
  | { type: 'text'; delta: string }
  | { type: 'reset' }
  | { type: 'step'; step: AgentStep }
  | ({ type: 'meta' } & Record<string, unknown>)

type TurnFrame =
  | { seq: number; event: TurnEvent }
  | Extract<TurnEvent, { type: 'status' }>
  | {
      type: 'settled'
      status: TurnStatus
      lost: boolean
      result: Pick<TurnSnapshot, 'content' | 'steps' | 'meta'> & {
        error?: string
        error_kind?: string
        save_error?: string | null
        client_error: boolean
        output_truncated: boolean
        usage?: SettledTurn['usage']
      }
    }

export function applyTurnEvent(snapshot: TurnSnapshot, event: TurnEvent): TurnSnapshot {
  switch (event.type) {
    case 'status':
      return { ...snapshot, status: event.status }
    case 'text':
      return { ...snapshot, content: snapshot.content + event.delta }
    case 'reset':
      return { ...snapshot, content: '' }
    case 'step': {
      const { step } = event
      const steps = [...snapshot.steps]
      const index = steps.findIndex((item) => item.id === step.id)
      steps[index < 0 ? steps.length : index] = step
      return { ...snapshot, steps, content: step.kind === 'note' ? '' : snapshot.content }
    }
    case 'meta': {
      const meta: Record<string, unknown> = { ...event }
      delete meta.type
      return { ...snapshot, meta: { ...snapshot.meta, ...meta } }
    }
  }
}

const TURNS = `${API_BASE_URL}/agent/turns`
const FIRST_DELAY = 500
const MAX_DELAY = 5_000
/** Gaps between stop attempts while the server still does not know the turn: about ten seconds in total. */
const MISSING_TURN_DELAYS = [1_000, 2_000, 3_000, 4_000]
/** Upper bound for a background stop check. */
const STOP_CHECK_TIMEOUT = 300_000

function checkActive(account: string | null, signal?: AbortSignal) {
  if (signal?.aborted || accountSession.getSnapshot() !== account) {
    throw new DOMException('The operation was aborted.', 'AbortError')
  }
}

function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    function resume() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', resume)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', onVisibility)
      resolve()
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') resume()
    }
    const timer = setTimeout(resume, delay)
    signal?.addEventListener('abort', resume)
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', onVisibility)
  })
}

function isNetworkError(error: unknown) {
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'NetworkError')
}

function submissionDelay(error: unknown, delay: number): number {
  if (isNetworkError(error)) return delay
  if (error instanceof ApiError && error.statusCode === 503) {
    const retryAfter = Number(error.headers?.get('Retry-After'))
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000
    if (error.detail === 'Server is shutting down' || isDatabaseResuming(error)) return delay
  }
  throw error
}

/** The deadline also bounds the database wake-up waits inside authFetch. */
export async function submitTurn<T>(send: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const account = accountSession.getSnapshot()
  const request = new AbortController()
  const cancel = () => request.abort()
  const timer = setTimeout(cancel, 60_000)
  signal?.addEventListener('abort', cancel)
  let delay = FIRST_DELAY
  try {
    for (;;) {
      checkActive(account, signal)
      try {
        return await send(request.signal)
      } catch (error) {
        checkActive(account, signal)
        if (request.signal.aborted) throw new DOMException('Turn submission timed out.', 'TimeoutError')
        await waitForRetry(submissionDelay(error, delay), request.signal)
        checkActive(account, signal)
        if (request.signal.aborted) throw error
        delay = Math.min(delay * 2, MAX_DELAY)
      }
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

export async function followTurn(
  turnId: string,
  { signal, onUpdate }: { signal: AbortSignal; onUpdate: (snapshot: TurnSnapshot) => void },
): Promise<SettledTurn | null> {
  const account = accountSession.getSnapshot()
  const url = `${TURNS}/${encodeURIComponent(turnId)}/events`
  let snapshot: TurnSnapshot = { status: 'queued', content: '', steps: [], meta: {} }
  let after = 0
  let delay = FIRST_DELAY
  let frame: number | undefined
  let settled: SettledTurn | undefined
  const stream = new AbortController()
  const close = () => stream.abort()

  function render() {
    frame = undefined
    if (stream.signal.aborted) return
    try {
      onUpdate(snapshot)
    } catch (error) {
      stream.abort(error)
    }
  }

  function receive(data: TurnFrame) {
    if (stream.signal.aborted) return
    if ('seq' in data) {
      if (data.seq <= after) return
      snapshot = applyTurnEvent(snapshot, data.event)
      after = data.seq
      delay = FIRST_DELAY
    } else if (data.type === 'status') {
      snapshot = applyTurnEvent(snapshot, data)
    } else {
      const { result } = data
      settled = {
        status: data.status,
        lost: data.lost,
        content: result.content,
        steps: result.steps,
        meta: result.meta,
        error: result.error,
        errorKind: result.error_kind,
        saveError: result.save_error ?? undefined,
        clientError: result.client_error,
        outputTruncated: result.output_truncated,
        usage: result.usage,
      }
      // A proxy may keep the connection open after the authoritative result arrives.
      close()
      return
    }

    if (typeof requestAnimationFrame !== 'function') render()
    else if (frame === undefined) frame = requestAnimationFrame(render)
  }

  signal.addEventListener('abort', close)
  try {
    while (!stream.signal.aborted) {
      checkActive(account, signal)
      try {
        const response = await authFetch(`${url}?after=${after}`, { signal: stream.signal })
        await readSse<TurnFrame>(response, receive, stream.signal)
      } catch (error) {
        if (stream.signal.aborted) break
        if (error instanceof ApiError) {
          if (error.statusCode === 404) return null
          if (error.statusCode < 500) throw error
        } else if (error instanceof Error && error.name === 'AbortError') {
          throw error
        }
      }
      if (stream.signal.aborted) break
      await waitForRetry(delay, stream.signal)
      delay = Math.min(delay * 2, MAX_DELAY)
    }
    checkActive(account, signal)
    if (settled) return settled
    throw stream.signal.reason
  } finally {
    signal.removeEventListener('abort', close)
    if (frame !== undefined) cancelAnimationFrame(frame)
  }
}

export async function stopTurn(turnId: string): Promise<TurnStatus> {
  const account = accountSession.getSnapshot()
  for (let attempt = 0; ; attempt++) {
    checkActive(account)
    try {
      const response = await authFetch(`${TURNS}/${encodeURIComponent(turnId)}/stop`, { method: 'POST' })
      return (await parseJsonResponse<{ status: TurnStatus }>(response)).status
    } catch (error) {
      if (!isNetworkError(error) || attempt >= 3) throw error
      await waitForRetry(FIRST_DELAY * 2 ** attempt)
    }
  }
}

/**
 * Stops a turn whose submission was cancelled before the response arrived. The turn may still be
 * on its way to the server, so a missing turn is retried for about ten seconds before giving up;
 * network failures wait for connectivity, and an abort or account change ends the check silently.
 */
export async function stopSubmitted(turnId: string, signal?: AbortSignal): Promise<void> {
  const account = accountSession.getSnapshot()
  const request = new AbortController()
  const cancel = () => request.abort()
  const deadline = setTimeout(cancel, STOP_CHECK_TIMEOUT)
  signal?.addEventListener('abort', cancel)
  let networkDelay = FIRST_DELAY
  let missing = 0
  const stopped = () => request.signal.aborted || accountSession.getSnapshot() !== account
  try {
    for (;;) {
      if (stopped()) return
      try {
        const response = await authFetch(`${TURNS}/${encodeURIComponent(turnId)}/stop`, {
          method: 'POST',
          signal: request.signal,
        })
        await parseJsonResponse<{ status: TurnStatus }>(response)
        return
      } catch (error) {
        if (stopped()) return
        if (isNetworkError(error) || (error instanceof ApiError && error.statusCode >= 500)) {
          await waitForRetry(networkDelay, request.signal)
          networkDelay = Math.min(networkDelay * 2, MAX_DELAY)
          continue
        }
        if (error instanceof ApiError && error.statusCode === 404) {
          if (missing >= MISSING_TURN_DELAYS.length) return
          await waitForRetry(MISSING_TURN_DELAYS[missing], request.signal)
          missing += 1
          continue
        }
        return
      }
    }
  } finally {
    clearTimeout(deadline)
    signal?.removeEventListener('abort', cancel)
  }
}


export function warmAgent(): void {
  void authFetch(`${TURNS}/warm`, { method: 'POST' }).catch(() => undefined)
}
