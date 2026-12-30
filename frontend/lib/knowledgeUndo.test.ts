import * as Sentry from '@sentry/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '../services/api/client'
import { UNDO_CONFLICT_MESSAGES, undoFailureMessage } from './knowledgeUndo'

vi.mock('@sentry/react', () => ({
  captureException: vi.fn(),
  withScope: vi.fn((callback: (scope: { setTag: ReturnType<typeof vi.fn> }) => void) => {
    callback({ setTag: vi.fn() })
  }),
}))

const t = (key: string) => key

describe('knowledge undo messages', () => {
  it('explains each undo conflict with its locale key', () => {
    expect(UNDO_CONFLICT_MESSAGES).toEqual({
      term_taken: 'Another knowledge point now uses the original term. Rename it first.',
      target_missing: 'The point it was merged into no longer exists.',
      merged_again: 'These points were merged again later. Undo the later merge first.',
      relation_cycle: 'Undoing this would create a cycle of relations. Remove the newer relation first.',
    })
  })

  it('explains a change that was already undone or expired', () => {
    const error = new ApiError('Not found', 404, 'Not Found')

    expect(undoFailureMessage(error, t)).toBe('This change was already undone or is older than 7 days.')
  })

  it.each(Object.entries(UNDO_CONFLICT_MESSAGES))('maps the %s refusal to its message', (reason, message) => {
    const error = new ApiError('Conflict', 409, 'Conflict', { message: 'Conflict', reason })

    expect(undoFailureMessage(error, t)).toBe(message)
  })

  it('shows the server message for another client refusal', () => {
    const error = new ApiError('Nothing was selected', 400, 'Bad Request')

    expect(undoFailureMessage(error, t)).toBe('Nothing was selected')
  })

  it('reports a server failure through the error capture and keeps its message', () => {
    const error = new ApiError('Database unavailable', 500, 'Internal Server Error')

    expect(undoFailureMessage(error, t)).toBe('Database unavailable')
    expect(Sentry.captureException).toHaveBeenCalledWith(error)
  })
})
