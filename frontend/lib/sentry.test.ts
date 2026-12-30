import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initSentry } from './sentry'

const mocks = vi.hoisted(() => ({
  init: vi.fn(),
  addEventProcessor: vi.fn(),
  browserTracingIntegration: vi.fn(),
  replayIntegration: vi.fn(),
  consoleLoggingIntegration: vi.fn(),
}))

vi.mock('@sentry/react', () => mocks)

const TOKEN = 'AbC'.repeat(14) + 'd'
const SHARED_URL = `https://app.example.test/shared/${TOKEN}?import=1`

type Hook<T> = (value: T, hint?: unknown) => T | null

interface SentryOptions {
  beforeSend: Hook<Record<string, unknown>>
  beforeSendTransaction: Hook<Record<string, unknown>>
  beforeBreadcrumb: Hook<Record<string, unknown>>
}

function initOptions(): SentryOptions {
  initSentry()
  return mocks.init.mock.calls[0][0] as SentryOptions
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VITE_AUTH_MODE', 'clerk')
  vi.stubEnv('VITE_SENTRY_DSN', 'https://example.invalid/1')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('initSentry privacy', () => {
  it('skips initialization in local mode even with a configured DSN', () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    initSentry()
    expect(mocks.init).not.toHaveBeenCalled()
  })

  it('rewrites share tokens in errors, transactions and breadcrumbs', () => {
    const options = initOptions()

    const error = options.beforeSend({
      message: `GET ${SHARED_URL}`,
      request: { url: SHARED_URL, headers: { authorization: 'Bearer secret' } },
      breadcrumbs: [{ category: 'navigation', data: { url: SHARED_URL, from: `/shared/${TOKEN}` } }],
    })
    expect(error).not.toBeNull()
    expect(JSON.stringify(error)).not.toContain(TOKEN)
    expect(JSON.stringify(error)).not.toContain('Bearer secret')
    expect(JSON.stringify(error)).toContain('/shared/[token]')

    const transaction = options.beforeSendTransaction({
      transaction: `/shared/${TOKEN}`,
      request: { url: SHARED_URL },
      spans: [{
        description: `GET /api/html_notes/shared/${TOKEN}`,
        data: { 'http.url': SHARED_URL, 'http.target': `/shared/${TOKEN}` },
      }],
    })
    expect(transaction).not.toBeNull()
    expect(JSON.stringify(transaction)).not.toContain(TOKEN)
    expect(transaction?.transaction).toBe('/shared/[token]')
    expect(transaction?.request).toEqual({ url: 'https://app.example.test/shared/[token]?import=1' })

    const breadcrumb = options.beforeBreadcrumb({
      category: 'fetch',
      message: `fetch ${SHARED_URL}`,
      data: { from: `/shared/${TOKEN}`, to: SHARED_URL, url: SHARED_URL },
    })
    expect(breadcrumb).not.toBeNull()
    expect(JSON.stringify(breadcrumb)).not.toContain(TOKEN)
    expect(JSON.stringify(breadcrumb)).toContain('/shared/[token]')
  })

  it('keeps dropped errors filtered', () => {
    const options = initOptions()
    expect(options.beforeSend({ message: 'Failed to fetch' })).toBeNull()
  })

  it('sanitizes cyclic error, breadcrumb and processor payloads without throwing', () => {
    const options = initOptions()
    const cyclicError: Record<string, unknown> = { message: `GET ${SHARED_URL}` }
    cyclicError.self = cyclicError
    const cyclicBreadcrumb: Record<string, unknown> = { category: 'navigation', message: `GET ${SHARED_URL}` }
    cyclicBreadcrumb.self = cyclicBreadcrumb
    const cyclicProcessorEvent: Record<string, unknown> = {
      type: 'replay_event',
      urls: [`https://app.example.test/shared/${TOKEN}`],
    }
    cyclicProcessorEvent.self = cyclicProcessorEvent

    const error = options.beforeSend(cyclicError)
    const breadcrumb = options.beforeBreadcrumb(cyclicBreadcrumb)
    const processor = mocks.addEventProcessor.mock.calls[0][0] as Hook<Record<string, unknown>>
    const processed = processor(cyclicProcessorEvent)

    expect(error?.message).toBe('GET https://app.example.test/shared/[token]?import=1')
    expect(error?.self).toBe('[Circular]')
    expect(JSON.stringify(breadcrumb)).toContain('/shared/[token]')
    expect(breadcrumb?.self).toBe('[Circular]')
    expect(JSON.stringify(processed)).not.toContain(TOKEN)
    expect(processed?.self).toBe('[Circular]')
  })

  it('rewrites replay event URLs and custom recording events', () => {
    const options = initOptions()
    expect(mocks.addEventProcessor).toHaveBeenCalledOnce()

    const processor = mocks.addEventProcessor.mock.calls[0][0] as Hook<Record<string, unknown>>
    const replay = processor({
      type: 'replay_event',
      urls: [SHARED_URL, `https://app.example.test/api/html_notes/shared/${TOKEN}/import`],
      request: { url: SHARED_URL },
    })

    expect(JSON.stringify(replay)).not.toContain(TOKEN)
    expect(replay?.urls).toEqual([
      'https://app.example.test/shared/[token]?import=1',
      'https://app.example.test/api/html_notes/shared/[token]/import',
    ])

    const replayConfig = mocks.replayIntegration.mock.calls[0][0] as {
      beforeAddRecordingEvent?: (event: unknown) => unknown
    }
    expect(replayConfig.beforeAddRecordingEvent).toBeTypeOf('function')
    const recordingEvent = {
      type: 5,
      data: { tag: 'breadcrumb', payload: { data: { url: SHARED_URL } } },
    }
    expect(JSON.stringify(replayConfig.beforeAddRecordingEvent?.(recordingEvent))).not.toContain(TOKEN)
    expect(options.beforeSend).toBeTypeOf('function')
  })
})
