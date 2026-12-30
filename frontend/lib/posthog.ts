import type { CaptureResult } from 'posthog-js'
import posthog from 'posthog-js'
import { sanitizeTelemetryValue } from './telemetryPrivacy'

function sanitizeCapture(capture: CaptureResult): CaptureResult {
  return {
    ...capture,
    properties: sanitizeTelemetryValue(capture.properties),
    ...(capture.$set ? { $set: sanitizeTelemetryValue(capture.$set) } : {}),
    ...(capture.$set_once ? { $set_once: sanitizeTelemetryValue(capture.$set_once) } : {}),
  }
}

const SHARE_TELEMETRY_ROUTE = /^\/(?:shared)(?:\/|$)/i

function decodePath(pathname: string): string {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return pathname
  }
}

export function isShareTelemetryRoute(pathname: string, search = ''): boolean {
  if (SHARE_TELEMETRY_ROUTE.test(pathname) || SHARE_TELEMETRY_ROUTE.test(decodePath(pathname))) return true
  if (!search) return false
  const redirect = new URLSearchParams(search).get('redirect')
  if (!redirect) return false
  try {
    const target = new URL(redirect, 'https://skiplec.invalid')
    return SHARE_TELEMETRY_ROUTE.test(target.pathname) || SHARE_TELEMETRY_ROUTE.test(decodePath(target.pathname))
  } catch {
    return false
  }
}

export function initPostHog() {
  if (import.meta.env.VITE_AUTH_MODE === 'local') return null

  const key = import.meta.env.VITE_POSTHOG_KEY

  if (!key) return null
  if (typeof window !== 'undefined' && isShareTelemetryRoute(window.location.pathname, window.location.search)) {
    return null
  }

  try {
    posthog.init(key, {
      api_host: 'https://us.i.posthog.com',
      autocapture: true,
      capture_pageview: false, // we handle SPA pageviews via history events
      capture_pageleave: true,
      persistence: 'localStorage+cookie',
      before_send: (capture) => (capture ? sanitizeCapture(capture) : null),
    })
    posthog.register({ environment: import.meta.env.VITE_ENV ?? import.meta.env.MODE })
    return posthog
  } catch {
    return null
  }
}

/**
 * Creates a PostHog-Sentry integration to link errors between both platforms.
 * Must be called AFTER initPostHog() succeeds.
 */
export function createPostHogSentryIntegration() {
  if (!(posthog as { __loaded?: boolean }).__loaded) return null

  try {
    return posthog.sentryIntegration({
      organization: 'oniji',
      projectId: undefined, // auto-detected from Sentry DSN
      severityAllowList: '*',
    })
  } catch {
    return null
  }
}
