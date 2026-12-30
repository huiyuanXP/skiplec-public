import type { CaptureResult } from 'posthog-js'
import posthog from 'posthog-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initPostHog } from './posthog'

vi.mock('posthog-js', () => ({
  default: {
    __loaded: true,
    init: vi.fn(),
    register: vi.fn(),
    sentryIntegration: vi.fn(),
  },
}))

const TOKEN = 'AbC'.repeat(14) + 'd'
const SHARED_URL = `https://app.example.test/shared/${TOKEN}?import=1`

type BeforeSend = (event: CaptureResult | null) => CaptureResult | null

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VITE_AUTH_MODE', 'clerk')
  vi.stubEnv('VITE_POSTHOG_KEY', 'phc_test')
  window.history.replaceState({}, '', '/')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('initPostHog privacy', () => {
  it('skips initialization in local mode even with a configured key', () => {
    vi.stubEnv('VITE_AUTH_MODE', 'local')
    expect(initPostHog()).toBeNull()
    expect(posthog.init).not.toHaveBeenCalled()
  })

  it('rewrites share tokens in pageview and pageleave payloads', () => {
    expect(initPostHog()).toBe(posthog)

    const config = vi.mocked(posthog.init).mock.calls[0][1] as { before_send?: BeforeSend }
    expect(config.before_send).toBeTypeOf('function')

    for (const eventName of ['$pageview', '$pageleave']) {
      const clean = config.before_send?.({
        uuid: 'event-1',
        event: eventName,
        properties: {
          $current_url: SHARED_URL,
          $pathname: `/shared/${TOKEN}`,
          $referrer: `https://app.example.test/notes?next=/shared/${TOKEN}`,
          action: `GET /api/html_notes/shared/${TOKEN}`,
        },
        $set: { last_share_url: SHARED_URL },
      })

      expect(clean).not.toBeNull()
      expect(JSON.stringify(clean)).not.toContain(TOKEN)
      expect(clean?.properties.$current_url).toBe('https://app.example.test/shared/[token]?import=1')
      expect(clean?.properties.$pathname).toBe('/shared/[token]')
      expect(clean?.properties.$referrer).toBe('https://app.example.test/notes?next=/shared/[token]')
      expect(clean?.$set?.last_share_url).toBe('https://app.example.test/shared/[token]?import=1')
    }
  })

  it('keeps the null result from before_send', () => {
    initPostHog()
    const config = vi.mocked(posthog.init).mock.calls[0][1] as { before_send?: BeforeSend }
    expect(config.before_send?.(null)).toBeNull()
  })

  it('does not initialize PostHog on a shared note route or its login redirect', () => {
    window.history.replaceState({}, '', '/shared/x')
    expect(initPostHog()).toBeNull()
    expect(posthog.init).not.toHaveBeenCalled()

    window.history.replaceState({}, '', '/login?redirect=%2Fshared%2Fimport')
    expect(initPostHog()).toBeNull()
    expect(posthog.init).not.toHaveBeenCalled()

    window.history.replaceState({}, '', '/html-notes')
    expect(initPostHog()).toBe(posthog)
    expect(posthog.init).toHaveBeenCalledTimes(1)
  })
})
