import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_BASE_URL, ApiError, setAuthToken } from './client'
import { registerVibeStudyApi, type StudyInput } from './vibeStudyApi'

const fetchMock = vi.fn()

function fakeClient() {
  return {
    deleteRequest: vi.fn().mockResolvedValue({ success: true }),
    get: vi.fn().mockResolvedValue({}),
    post: vi.fn().mockResolvedValue({}),
  }
}

const noContent = () => new Response(null, { status: 204 })

const explainInput: StudyInput = { kind: 'explain' }

describe('Vibe Study API', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    setAuthToken(null)
    vi.unstubAllGlobals()
  })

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

  it('lists open turns', async () => {
    const client = fakeClient()
    client.get.mockResolvedValueOnce({ turns: [] })

    await expect(registerVibeStudyApi(client as never).listVibeTurns()).resolves.toEqual({ turns: [] })
    expect(client.get).toHaveBeenCalledWith('/vibe-study/turns')
  })

  it('starts a turn with the encoded note id, nullable choices and the abort signal', async () => {
    const client = fakeClient()
    const signal = new AbortController().signal
    const body = {
      turn_id: 'turn-1',
      scope: { kind: 'html_note' as const, task_id: 'a/b', file_name: 'note.md' },
      provider: null,
      model: 'model-a',
      thinking: null,
      input: explainInput,
    }

    await registerVibeStudyApi(client as never).startVibeTurn('a/b', body, { signal })

    expect(client.post).toHaveBeenCalledWith('/vibe-study/notes/a%2Fb/turns', body, { signal })
  })

  it('saves a completed answer again with an encoded turn id', async () => {
    const client = fakeClient()

    await registerVibeStudyApi(client as never).saveVibeTurn('a/b')

    expect(client.post).toHaveBeenCalledWith('/vibe-study/turns/a%2Fb/save')
  })

  it('deletes one turn and stops every turn, both outliving the page', async () => {
    fetchMock.mockResolvedValueOnce(noContent()).mockResolvedValueOnce(noContent())
    setAuthToken('token-1')
    const api = registerVibeStudyApi(fakeClient() as never)

    await api.dropVibeTurn('a/b')
    await api.stopVibeTurns()

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method, init.keepalive])).toEqual([
      [`${API_BASE_URL}/vibe-study/turns/a%2Fb`, 'DELETE', true],
      [`${API_BASE_URL}/vibe-study/turns`, 'DELETE', true],
    ])
    expect(fetchMock.mock.calls[0][1].headers.get('Authorization')).toBe('Bearer token-1')
  })

  it('deletes a branch only in the requested tree version and encodes both ids', async () => {
    const client = fakeClient()
    const api = registerVibeStudyApi(client as never)
    await api.deleteStudyBranch('note', 'a/b', 'x?y', 2)
    expect(client.deleteRequest).toHaveBeenCalledWith('/vibe-study/notes/a%2Fb/tree/x%3Fy?base_version=2')
    await api.deleteStudyBranch('point', 'p1', 'b2', 10)
    expect(client.deleteRequest).toHaveBeenCalledWith('/vibe-study/points/p1/tree/b2?base_version=10')
  })

  it('reads both kinds of study tree by encoded owner id', async () => {
    const client = fakeClient()
    const api = registerVibeStudyApi(client as never)

    await api.getVibeNoteTree('a/b')
    await api.getVibeTree('p/1')

    expect(client.get.mock.calls.map(([path]) => path)).toEqual([
      '/vibe-study/notes/a%2Fb/tree',
      '/vibe-study/points/p%2F1/tree',
    ])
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
})
