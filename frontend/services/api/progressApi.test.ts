import { describe, expect, it, vi } from 'vitest'
import { registerProgressApi } from './progressApi'

function fakeClient() {
  return { get: vi.fn().mockResolvedValue({}), request: vi.fn().mockResolvedValue({ success: true }) }
}

describe('progress API', () => {
  it('puts a reading report to the note with keepalive options passed through', async () => {
    const client = fakeClient()
    const report = {
      furthest_fraction: 0.5,
      chapters: [{ index: 0, read_fraction: 1 }],
      note_digest: 'abc123',
      chapter_count: 3,
      relink: true,
    }

    await registerProgressApi(client as never).reportReading('a/b', report, { keepalive: true })

    expect(client.request).toHaveBeenCalledWith('/progress/notes/a%2Fb/reading', {
      keepalive: true,
      method: 'PUT',
      body: JSON.stringify(report),
    })
  })

  it('reads progress per note, per course and for every course', async () => {
    const client = fakeClient()
    const api = registerProgressApi(client as never)

    await api.getNoteProgress('a/b')
    await api.getCourseProgress('c 1')
    await api.listCourseProgress()

    expect(client.get).toHaveBeenNthCalledWith(1, '/progress/notes/a%2Fb')
    expect(client.get).toHaveBeenNthCalledWith(2, '/progress/courses/c%201')
    expect(client.get).toHaveBeenNthCalledWith(3, '/progress/courses')
  })
})

describe('progress reset and chapter completion API', () => {
  it('resets one note and sets a chapter completion with PUT', async () => {
    const client = {
      get: vi.fn().mockResolvedValue({}),
      request: vi.fn().mockResolvedValue({}),
      post: vi.fn().mockResolvedValue({}),
      put: vi.fn().mockResolvedValue({}),
    }
    const api = registerProgressApi(client as never)

    await api.resetReading('a/b')
    await api.setChapterCompletion('a/b', 2, true, 'abc123', 3)

    expect(client.post).toHaveBeenCalledWith('/progress/notes/a%2Fb/reading/reset')
    expect(client.put).toHaveBeenCalledWith('/progress/notes/a%2Fb/chapters/2/completion', {
      complete: true,
      note_digest: 'abc123',
      chapter_count: 3,
    })
  })
})

describe('paper progress API', () => {
  it('reads and reports paper reading progress by paper id', async () => {
    const client = {
      get: vi.fn().mockResolvedValue({ paper_id: 'p 1', read_fraction: 0, opened: false }),
      request: vi.fn().mockResolvedValue({ paper_id: 'p 1', read_fraction: 0.5, opened: true }),
    }
    const api = registerProgressApi(client as never)

    await api.getPaperProgress('p 1')
    await api.reportPaperReading('p 1', 0.5, { keepalive: true })

    expect(client.get).toHaveBeenCalledWith('/progress/papers/p%201')
    expect(client.request).toHaveBeenCalledWith('/progress/papers/p%201/reading', {
      method: 'PUT',
      body: JSON.stringify({ furthest_fraction: 0.5 }),
      keepalive: true,
    })
  })
})
