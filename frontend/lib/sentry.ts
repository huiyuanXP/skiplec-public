import * as Sentry from '@sentry/react'
import { sanitizeTelemetryValue } from './telemetryPrivacy'

/**
 * Set the current Sentry user so all subsequent events are attributed.
 * `username` is the S3 user key; `email` is optional (null for old-cookie users).
 * Both are also set as tags for easy filtering in the Sentry dashboard.
 */
export function setSentryUser(username: string, email: string | null): void {
  Sentry.setUser({ username })
  Sentry.setTag('username', username)
  Sentry.setTag('email', email ?? 'unknown')
}

/** Clear Sentry user identity on logout. */
export function clearSentryUser(): void {
  Sentry.setUser(null)
}

const SENSITIVE_KEYS = ['authorization', 'cookie', 'x-api-key', 'token']

const IGNORED_ERROR_KEYWORDS = [
  'LaTeX-incompatible',
  'Clerk has been loaded with development keys',
  // Browser network errors — transient connectivity issues, not actionable
  'Failed to fetch',
  'Load failed',
  'NetworkError',
  // Gateway errors — transient infra/deployment issues (Railway restarts, etc.)
  'API request failed: 502',
  'API request failed: 503',
  'API request failed: 504',
]

/** Errors demoted to "info" level — still uploaded to Sentry but will NOT trigger email alerts. */
const DEMOTED_ERROR_KEYWORDS = [
  // User selected an unsupported model — expected user error, not a bug
  'model is not available',
]

function getEventText(event: Sentry.ErrorEvent): string[] {
  const texts = [event.message ?? '']
  const exceptions = event.exception?.values ?? []
  for (const ex of exceptions) {
    texts.push(ex.value ?? '', ex.type ?? '')
  }
  return texts
}

function shouldDropEvent(event: Sentry.ErrorEvent): boolean {
  return getEventText(event).some((text) => IGNORED_ERROR_KEYWORDS.some((kw) => text.includes(kw)))
}

function shouldDemoteEvent(event: Sentry.ErrorEvent): boolean {
  return getEventText(event).some((text) => DEMOTED_ERROR_KEYWORDS.some((kw) => text.includes(kw)))
}

function scrubHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) =>
      SENSITIVE_KEYS.some((s) => key.toLowerCase().includes(s)) ? [key, '[Filtered]'] : [key, value],
    ),
  )
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyIntegration = any

export function initSentry(posthogSentryIntegration?: AnyIntegration | null) {
  if (import.meta.env.VITE_AUTH_MODE === 'local') return

  const dsn = import.meta.env.VITE_SENTRY_DSN

  if (!dsn) return

  try {
    const integrations = [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration({
        beforeAddRecordingEvent: (event) => sanitizeTelemetryValue(event),
      }),
      Sentry.consoleLoggingIntegration({ levels: ['error', 'warn'] }),
      ...(posthogSentryIntegration ? [posthogSentryIntegration] : []),
    ]

    const env = import.meta.env.VITE_ENV ?? import.meta.env.MODE
    const release = import.meta.env.VITE_SENTRY_RELEASE as string | undefined

    Sentry.init({
      dsn,
      environment: env,
      release: release || undefined,
      integrations,
      enableLogs: true,
      tracesSampleRate: env === 'production' ? 0.2 : 1.0,
      replaysSessionSampleRate: 0.1,
      replaysOnErrorSampleRate: 1.0,
      beforeSend(event) {
        if (shouldDropEvent(event)) return null

        // Demote expected user errors — still logged in Sentry, no email alert
        if (shouldDemoteEvent(event)) {
          event.level = 'info'
          event.fingerprint = [...(event.fingerprint ?? []), 'demoted-user-error']
        }

        const request = event.request
        if (request?.headers) {
          request.headers = scrubHeaders(request.headers as Record<string, string>)
        }
        return sanitizeTelemetryValue(event)
      },
      beforeSendTransaction(event) {
        return sanitizeTelemetryValue(event)
      },
      beforeBreadcrumb(breadcrumb) {
        return sanitizeTelemetryValue(breadcrumb)
      },
    })
    Sentry.addEventProcessor((event) => sanitizeTelemetryValue(event))
  } catch {
    // Sentry init failed — app continues without error tracking
  }
}
