import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NOTE_BATCH_CHUNK_SIZE, NoteBatchError, sendNoteBatch } from './noteBatch'

const api = vi.hoisted(() => ({ batchNotes: vi.fn() }))
vi.mock('./api', () => ({ apiService: api }))

describe('sendNoteBatch', () => {
  beforeEach(() => vi.clearAllMocks())

  it('sends at most 100 unique notes per request in order and merges every result', async () => {
    const ids = Array.from({ length: 205 }, (_, index) => `t${index}`)
    api.batchNotes.mockImplementation(async (taskIds: string[]) => ({
      results: taskIds.map((task_id) => ({ task_id, ok: true, changed: true })),
    }))

    const response = await sendNoteBatch([...ids, ...ids.slice(0, 3)], 'delete')

    expect(NOTE_BATCH_CHUNK_SIZE).toBe(100)
    expect(api.batchNotes.mock.calls.map(([taskIds]) => taskIds.length)).toEqual([100, 100, 5])
    expect(api.batchNotes.mock.calls.every(([, action]) => action === 'delete')).toBe(true)
    expect(response.results.map((item) => item.task_id)).toEqual(ids)
    expect(api.batchNotes.mock.calls.flatMap(([taskIds]) => taskIds)).toEqual(ids)
  })

  it('keeps the results of earlier chunks when a later request fails', async () => {
    const ids = Array.from({ length: 205 }, (_, index) => `t${index}`)
    api.batchNotes
      .mockImplementationOnce(async (taskIds: string[]) => ({
        results: taskIds.map((task_id) => ({ task_id, ok: true })),
      }))
      .mockRejectedValueOnce(new Error('504'))

    const failure = await sendNoteBatch(ids, 'delete').catch((error) => error)

    expect(failure).toBeInstanceOf(NoteBatchError)
    expect((failure as NoteBatchError).cause).toEqual(new Error('504'))
    expect((failure as NoteBatchError).results.map((item) => item.task_id)).toEqual(ids.slice(0, 100))
    expect(api.batchNotes).toHaveBeenCalledTimes(2)
  })

  it('passes a move target to every chunk and makes no request for an empty list', async () => {
    api.batchNotes.mockResolvedValue({ results: [] })

    await expect(sendNoteBatch([], 'move_folder', 'f1')).resolves.toEqual({ results: [] })
    expect(api.batchNotes).not.toHaveBeenCalled()

    await sendNoteBatch(['a', 'b'], 'move_folder', 'f1')
    expect(api.batchNotes).toHaveBeenCalledWith(['a', 'b'], 'move_folder', 'f1')
  })
})
