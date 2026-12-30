import * as Sentry from '@sentry/react'

/**
 * Extract a human-readable message from an unknown thrown value.
 */
export function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'An unexpected error occurred'
}

/**
 * Capture an error in Sentry and return a display-safe message string.
 *
 * Usage — every catch block should look like:
 *   } catch (err: unknown) {
 *     const message = captureError(err, 'context-label')
 *     setError(message)
 *   }
 *
 * The "context" tag is set so you can filter in Sentry by feature (e.g. context:auth-login).
 * The coupling of capture + message extraction is intentional:
 * you cannot call toMessage() without also calling captureError(),
 * making silent swallowing of errors structurally harder.
 */
export function captureError(err: unknown, context?: string): string {
  if (context) {
    Sentry.withScope((scope) => {
      scope.setTag('context', context)
      Sentry.captureException(err)
    })
  } else {
    Sentry.captureException(err)
  }
  return toMessage(err)
}
