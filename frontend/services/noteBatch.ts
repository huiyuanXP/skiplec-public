/**
 * Sends note batch actions in requests the API finishes inside its time budget and merges
 * the per-note results. A failed later chunk leaves the earlier results available to the
 * caller so the notes that already changed stay visible and undoable.
 */
import { apiService, type NoteBatchAction, type NoteBatchResult } from './api'

export const NOTE_BATCH_CHUNK_SIZE = 100

/** An error whose message explains the rejected action to the user. */
export class BatchUserMessageError extends Error {
  readonly remainingIds?: string[]
  readonly cause?: unknown

  constructor(message: string, options: { remainingIds?: string[]; cause?: unknown } = {}) {
    super(message)
    this.name = 'BatchUserMessageError'
    this.remainingIds = options.remainingIds
    this.cause = options.cause
  }
}

export type MissingTargetDetail = 'Folder not found' | 'Course not found'

export interface BatchErrorFields {
  status: number | null
  missingTarget: MissingTargetDetail | null
}

/** Read the API status and missing-target detail from an error and its wrapped causes once. */
export function readBatchError(error: unknown): BatchErrorFields {
  const seen = new Set<unknown>()
  let current = error
  let status: number | null = null
  let missingTarget: MissingTargetDetail | null = null
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const candidate = current as { statusCode?: unknown; detail?: unknown; cause?: unknown }
    if (typeof candidate.statusCode === 'number') {
      if (status === null) status = candidate.statusCode
      if (
        missingTarget === null &&
        candidate.statusCode === 404 &&
        (candidate.detail === 'Folder not found' || candidate.detail === 'Course not found')
      ) {
        missingTarget = candidate.detail
      }
    }
    current = candidate.cause
  }
  return { status, missingTarget }
}

export class NoteBatchError extends Error {
  readonly results: NoteBatchResult[]
  readonly remainingIds: string[]
  cause: unknown

  constructor(message: string, results: NoteBatchResult[], cause: unknown, remainingIds: string[] = []) {
    super(message)
    this.name = 'NoteBatchError'
    this.results = results
    this.cause = cause
    this.remainingIds = remainingIds
  }
}

export async function sendNoteBatch(
  taskIds: string[],
  action: NoteBatchAction | 'restore',
  targetId?: string | null,
): Promise<{ results: NoteBatchResult[] }> {
  const unique = [...new Set(taskIds)]
  const results: NoteBatchResult[] = []
  for (let start = 0; start < unique.length; start += NOTE_BATCH_CHUNK_SIZE) {
    const chunk = unique.slice(start, start + NOTE_BATCH_CHUNK_SIZE)
    try {
      const response =
        targetId === undefined
          ? await apiService.batchNotes(chunk, action)
          : await apiService.batchNotes(chunk, action, targetId)
      results.push(...response.results)
    } catch (error) {
      throw new NoteBatchError(error instanceof Error ? error.message : 'Note batch request failed', results, error)
    }
  }
  return { results }
}
