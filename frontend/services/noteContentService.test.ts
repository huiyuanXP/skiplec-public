import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from './api'
import { fetchNoteContent, fetchNoteHistory } from './noteContentService'

describe('fetchNoteContent', () => {
  afterEach(() => vi.restoreAllMocks())

  it('reads the original version after a short storage outage', async () => {
    const note = { task_id: 't', format: 'markdown', content: '# Hi', version: 3, updated_at: null }
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(note)))
    await expect(fetchNoteContent('t')).resolves.toEqual(note)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('returns null for a missing note', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 404 }))
    await expect(fetchNoteContent('gone')).resolves.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('surfaces the HTTP status so callers can tell an expired session from other failures', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Not authenticated' }), { status: 401 }),
    )
    const error = await fetchNoteContent('task-1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ statusCode: 401 })
  })

  it('returns the content payload', async () => {
    const note = { task_id: 't', format: 'markdown', content: '# Hi', version: 3, updated_at: null }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(note), { headers: { 'Content-Type': 'application/json' } }),
    )
    await expect(fetchNoteContent('t')).resolves.toEqual(note)
  })
})


describe('fetchNoteHistory', () => {
  afterEach(() => vi.restoreAllMocks())

  it('requests one page with limit and offset and returns pagination metadata', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          versions: [
            { id: 'v1', created_at: '2026-11-01T08:00:00Z', source: 'edit', size: 10, note_file: 'note.md' },
          ],
          has_more: true,
          next_offset: 50,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    )

    await expect(fetchNoteHistory('task/1', 50, 25)).resolves.toEqual({
      versions: [
        { id: 'v1', created_at: '2026-11-01T08:00:00Z', source: 'edit', size: 10, note_file: 'note.md' },
      ],
      has_more: true,
      next_offset: 50,
    })
    expect(String(fetchSpy.mock.calls[0][0])).toContain('/html_notes/task/task%2F1/history?limit=25&offset=50')
  })
})
