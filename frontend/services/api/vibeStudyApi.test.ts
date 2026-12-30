import { describe, expect, it, vi } from 'vitest'
import { ApiError } from './client'
import { registerVibeStudyApi } from './vibeStudyApi'

function fakeClient() {
  return {
    deleteRequest: vi.fn().mockResolvedValue({ success: true }),
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
    put: vi.fn().mockResolvedValue({}),
  }
}

describe('Vibe Study API', () => {
  it('reads a note explanation by encoded task id', async () => {
    const client = fakeClient()

    await registerVibeStudyApi(client as never).getVibeExplanation('a/b')

    expect(client.get).toHaveBeenCalledWith('/vibe-study/notes/a%2Fb/explanation')
  })

  it('treats a missing explanation as none, and surfaces every other failure', async () => {
    const client = fakeClient()
    const api = registerVibeStudyApi(client as never)

    const missing = 'No explanation stored for this note'
    client.get.mockRejectedValueOnce(new ApiError(missing, 404, 'Not Found', missing))
    await expect(api.getVibeExplanation('t')).resolves.toBeNull()

    const noteNotFound = new ApiError('Note not found', 404, 'Not Found', 'Note not found')
    client.get.mockRejectedValueOnce(noteNotFound)
    await expect(api.getVibeExplanation('t')).rejects.toBe(noteNotFound)

    const withoutDetail = new ApiError(missing, 404, 'Not Found')
    client.get.mockRejectedValueOnce(withoutDetail)
    await expect(api.getVibeExplanation('t')).rejects.toBe(withoutDetail)

    client.get.mockRejectedValueOnce(new ApiError('Unavailable', 503, 'Service Unavailable'))
    await expect(api.getVibeExplanation('t')).rejects.toMatchObject({ statusCode: 503 })
  })

  it('deletes a branch only in the requested tree version and encodes both ids', async () => {
    const client = fakeClient()
    const api = registerVibeStudyApi(client as never)
    await api.deleteStudyBranch('note', 'a/b', 'x?y', 2)
    expect(client.deleteRequest).toHaveBeenCalledWith('/vibe-study/notes/a%2Fb/tree/x%3Fy?base_version=2')
    await api.deleteStudyBranch('point', 'p1', 'b2', 10)
    expect(client.deleteRequest).toHaveBeenCalledWith('/vibe-study/points/p1/tree/b2?base_version=10')
  })
  it('stores an explanation and a tree with the version it was loaded at', async () => {
    const client = fakeClient()
    const api = registerVibeStudyApi(client as never)

    await api.putVibeExplanation('t1', { mode: 'draw', summary: 's', diagram: null, steps: [], model: 'm' })
    await api.putVibeTree('p1', 3, [])

    expect(client.put).toHaveBeenNthCalledWith(1, '/vibe-study/notes/t1/explanation', {
      mode: 'draw',
      summary: 's',
      diagram: null,
      steps: [],
      model: 'm',
    })
    expect(client.put).toHaveBeenNthCalledWith(2, '/vibe-study/points/p1/tree', { base_version: 3, nodes: [] })
  })

  it('deletes an explanation through the note route and returns its Trash id', async () => {
    const client = fakeClient()
    client.deleteRequest.mockResolvedValueOnce({ success: true, delete_id: 'a/b.0123456789ab' })

    await expect(registerVibeStudyApi(client as never).deleteVibeExplanation('a/b')).resolves.toEqual({
      success: true,
      delete_id: 'a/b.0123456789ab',
    })

    expect(client.deleteRequest).toHaveBeenCalledWith('/vibe-study/notes/a%2Fb/explanation')
  })

  it('lists retellings, narrowed by mode and by the content retold', async () => {
    const client = fakeClient()
    const api = registerVibeStudyApi(client as never)

    await api.listVibeRetells('t/1')
    await api.listVibeRetells('t/1', 'self-test', { kind: 'point_branch', point_id: 'p1', reply_id: 'r1' })
    await api.listVibeRetells('t/1', 'retell', { kind: 'explanation', created_at: '2026-12-01T00:00:00+00:00' })

    expect(client.get.mock.calls.map(([path]) => path)).toEqual([
      '/vibe-study/notes/t%2F1/retell',
      '/vibe-study/notes/t%2F1/retell?mode=self-test&kind=point_branch&point_id=p1&reply_id=r1',
      '/vibe-study/notes/t%2F1/retell?mode=retell&kind=explanation&created_at=2026-12-01T00%3A00%3A00%2B00%3A00',
    ])
  })

  it('asks the server to judge a retelling and can abandon the wait', async () => {
    const client = fakeClient()
    const signal = new AbortController().signal
    const body = {
      mode: 'retell' as const,
      target: { kind: 'note_branch' as const, reply_id: 'r1' },
      retelling: 'My words',
      language: 'en' as const,
      provider: null,
      model: 'm',
    }

    await registerVibeStudyApi(client as never).judgeVibeRetell('t/1', body, { signal })

    expect(client.post).toHaveBeenCalledWith('/vibe-study/notes/t%2F1/retell', body, { signal })
  })
})
