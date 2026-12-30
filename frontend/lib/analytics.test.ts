import { vi, describe, it, expect, beforeEach } from 'vitest'
import posthog from 'posthog-js'
import {
  identifyUser,
  resetUser,
  trackEvent,
  trackUserRegistered,
  trackNoteCreationStarted,
  trackNoteGenerationCompleted,
  trackNoteGenerationFailed,
  trackNoteDeleted,
  trackChatMessageSent,
  trackTokenPurchaseInitiated,
} from './analytics'

vi.mock('posthog-js', () => ({
  default: {
    __loaded: false,
    identify: vi.fn(),
    reset: vi.fn(),
    capture: vi.fn(),
  },
}))

function setPostHogLoaded(loaded: boolean): void {
  ;(posthog as any).__loaded = loaded
}

beforeEach(() => {
  vi.clearAllMocks()
  setPostHogLoaded(false)
})

describe('analytics - when PostHog is NOT loaded', () => {
  it('identifyUser is a no-op', () => {
    identifyUser('alice', { role: 'user' })
    expect(posthog.identify).not.toHaveBeenCalled()
  })

  it('resetUser is a no-op', () => {
    resetUser()
    expect(posthog.reset).not.toHaveBeenCalled()
  })

  it('trackEvent is a no-op', () => {
    trackEvent('some_event', { key: 'value' })
    expect(posthog.capture).not.toHaveBeenCalled()
  })
})

describe('analytics - when PostHog IS loaded', () => {
  beforeEach(() => {
    setPostHogLoaded(true)
  })

  it('identifyUser calls posthog.identify with username and properties', () => {
    identifyUser('alice', { role: 'admin' })
    expect(posthog.identify).toHaveBeenCalledWith('alice', { role: 'admin' })
  })

  it('identifyUser works without properties', () => {
    identifyUser('bob')
    expect(posthog.identify).toHaveBeenCalledWith('bob', undefined)
  })

  it('resetUser calls posthog.reset', () => {
    resetUser()
    expect(posthog.reset).toHaveBeenCalledOnce()
  })

  it('trackEvent calls posthog.capture with name and properties', () => {
    trackEvent('test_event', { foo: 'bar' })
    expect(posthog.capture).toHaveBeenCalledWith('test_event', { foo: 'bar' })
  })

  it('trackEvent works without properties', () => {
    trackEvent('bare_event')
    expect(posthog.capture).toHaveBeenCalledWith('bare_event', undefined)
  })
})

describe('named event helpers', () => {
  beforeEach(() => {
    setPostHogLoaded(true)
  })

  it('trackUserRegistered fires user_registered', () => {
    trackUserRegistered()
    expect(posthog.capture).toHaveBeenCalledWith('user_registered', undefined)
  })

  it('trackNoteCreationStarted fires with correct properties', () => {
    trackNoteCreationStarted({ has_slides: true, has_recording: false, model: 'gpt-4o' })
    expect(posthog.capture).toHaveBeenCalledWith('note_creation_started', {
      has_slides: true,
      has_recording: false,
      model: 'gpt-4o',
    })
  })

  it('trackNoteGenerationCompleted fires with model', () => {
    trackNoteGenerationCompleted({ model: 'gpt-4o-mini' })
    expect(posthog.capture).toHaveBeenCalledWith('note_generation_completed', {
      model: 'gpt-4o-mini',
    })
  })

  it('trackNoteGenerationFailed fires with model', () => {
    trackNoteGenerationFailed({ model: 'gpt-4o' })
    expect(posthog.capture).toHaveBeenCalledWith('note_generation_failed', {
      model: 'gpt-4o',
    })
  })

  it('trackNoteGenerationFailed fires without properties', () => {
    trackNoteGenerationFailed()
    expect(posthog.capture).toHaveBeenCalledWith('note_generation_failed', undefined)
  })

  it('trackNoteDeleted fires note_deleted', () => {
    trackNoteDeleted()
    expect(posthog.capture).toHaveBeenCalledWith('note_deleted', undefined)
  })

  it('trackChatMessageSent fires with model and context flag', () => {
    trackChatMessageSent({ model: 'claude-3', has_quoted_context: true })
    expect(posthog.capture).toHaveBeenCalledWith('chat_message_sent', {
      model: 'claude-3',
      has_quoted_context: true,
    })
  })

  it('trackTokenPurchaseInitiated fires with package_id', () => {
    trackTokenPurchaseInitiated({ package_id: 'standard' })
    expect(posthog.capture).toHaveBeenCalledWith('token_purchase_initiated', {
      package_id: 'standard',
    })
  })
})
