import posthog from 'posthog-js'

/**
 * Check whether PostHog has been initialised in the current session.
 * All public helpers short-circuit when this returns false so callers
 * never need to guard against a missing PostHog instance.
 */
function isReady(): boolean {
  try {
    // posthog-js sets __loaded after a successful init()
    return (posthog as any).__loaded === true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

interface UserProperties {
  role?: string
  is_guest?: boolean
  [key: string]: unknown
}

/** Identify the current user so all subsequent events are attributed. */
export function identifyUser(username: string, properties?: UserProperties): void {
  if (!isReady()) return
  posthog.identify(username, properties)
}

/** Reset identity on logout so the next session starts anonymous. */
export function resetUser(): void {
  if (!isReady()) return
  posthog.reset()
}

// ---------------------------------------------------------------------------
// Generic event capture
// ---------------------------------------------------------------------------

/** Fire a custom event with optional typed properties. */
export function trackEvent(name: string, properties?: Record<string, unknown>): void {
  if (!isReady()) return
  posthog.capture(name, properties)
}

// ---------------------------------------------------------------------------
// Named business events
// ---------------------------------------------------------------------------

export function trackUserRegistered(): void {
  trackEvent('user_registered')
}

export function trackNoteCreationStarted(properties: {
  has_slides: boolean
  has_recording: boolean
  model: string
}): void {
  trackEvent('note_creation_started', properties)
}

export function trackNoteGenerationCompleted(properties: { model: string }): void {
  trackEvent('note_generation_completed', properties)
}

export function trackNoteGenerationFailed(properties?: { model?: string }): void {
  trackEvent('note_generation_failed', properties)
}

export function trackNoteDeleted(): void {
  trackEvent('note_deleted')
}

export function trackChatMessageSent(properties: { model: string; has_quoted_context: boolean }): void {
  trackEvent('chat_message_sent', properties)
}

export function trackTokenPurchaseInitiated(properties: { package_id: string }): void {
  trackEvent('token_purchase_initiated', properties)
}

export function trackTokenDeducted(properties: {
  model: string
  prompt_tokens: number
  completion_tokens: number
  cost: number
  action_type: string
}): void {
  trackEvent('token_deducted', properties)
}
