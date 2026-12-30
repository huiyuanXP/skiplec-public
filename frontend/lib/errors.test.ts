import { describe, it, expect, vi, beforeEach } from 'vitest'
import * as Sentry from '@sentry/react'
import { toMessage, captureError } from './errors'

vi.mock('@sentry/react', () => ({
  captureException: vi.fn(),
  withScope: vi.fn((callback: (scope: { setTag: ReturnType<typeof vi.fn> }) => void) => {
    callback({ setTag: vi.fn() })
  }),
}))

describe('toMessage', () => {
  it('returns error message for Error instances', () => {
    expect(toMessage(new Error('boom'))).toBe('boom')
  })

  it('returns fallback for non-Error values', () => {
    expect(toMessage('string error')).toBe('An unexpected error occurred')
    expect(toMessage(null)).toBe('An unexpected error occurred')
    expect(toMessage(undefined)).toBe('An unexpected error occurred')
    expect(toMessage(42)).toBe('An unexpected error occurred')
  })
})

describe('captureError', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('calls Sentry.captureException with the error', () => {
    const err = new Error('test error')
    captureError(err)
    expect(Sentry.captureException).toHaveBeenCalledWith(err)
  })

  it('includes context tag when provided via withScope', () => {
    const err = new Error('ctx error')
    captureError(err, 'auth-login')
    expect(Sentry.withScope).toHaveBeenCalled()
    expect(Sentry.captureException).toHaveBeenCalledWith(err)
  })

  it('captures non-Error thrown values', () => {
    captureError('plain string')
    expect(Sentry.captureException).toHaveBeenCalledWith('plain string')
  })

  it('returns a display-safe message', () => {
    expect(captureError(new Error('display me'), 'ctx')).toBe('display me')
    expect(captureError(null, 'ctx')).toBe('An unexpected error occurred')
  })

  it('always calls captureException even for null/undefined', () => {
    captureError(null)
    captureError(undefined)
    expect(Sentry.captureException).toHaveBeenCalledTimes(2)
  })
})
