import { createHash } from 'node:crypto'
import { act, renderHook } from '@testing-library/react'
import type { Editor } from '@tiptap/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAutoSave } from './useAutoSave'
vi.mock('../../../utils/noteSource', async () => {
  const { htmlToMarkdown } = await vi.importActual<typeof import('../../../utils/markdownConverter')>(
    '../../../utils/markdownConverter',
  )
  return {
    createNoteWriter: (options: { imageBaseUrl?: string }) => ({
      prepare: vi.fn(),
      markdown: (html: string) => htmlToMarkdown(html, { imageBaseUrl: options.imageBaseUrl }),
    }),
  }
})
vi.mock('../../../services/api', async () => {
  const client = await vi.importActual<typeof import('../../../services/api/client')>('../../../services/api/client')
  return {
    API_BASE_URL: '/api',
    ApiError: client.ApiError,
    authFetch: client.authFetch,
    getAuthHeaders: client.getAuthHeaders,
  }
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('editor save before navigation', () => {
  it('waits for in-flight saves and flushes edits made during the request with the next version', async () => {
    let html = '<p>First edit</p>'
    let completeFirst!: (response: unknown) => void
    const fetcher = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            completeFirst = resolve
          }),
      )
      .mockResolvedValue({ ok: true, json: async () => ({ version: 3, saved_at: '2026-10-06T00:00:00Z' }) })
    vi.stubGlobal('fetch', fetcher)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() => useAutoSave({ taskId: 'task-1', editor, initialVersion: 1 }))
    let saving!: Promise<boolean>
    let leaving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    html = '<p>Latest edit</p>'
    act(() => {
      result.current.triggerSave()
      leaving = result.current.save()
    })
    let finished = false
    void leaving.then(() => {
      finished = true
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(finished).toBe(false)
    await act(async () => {
      completeFirst({ ok: true, json: async () => ({ version: 2, saved_at: '2026-10-06T00:00:00Z' }) })
      expect(await saving).toBe(true)
      expect(await leaving).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ content: 'Latest edit', version: 2 })
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('queues an edit made during an in-flight save and writes it after unmount with the next version', async () => {
    let html = '<p>First edit</p>'
    let completeFirst!: (response: unknown) => void
    const fetcher = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            completeFirst = resolve
          }),
      )
      .mockResolvedValue({ ok: true, json: async () => ({ version: 3, saved_at: '2026-10-06T00:00:00Z' }) })
    vi.stubGlobal('fetch', fetcher)
    const editor = { getHTML: () => html } as Editor
    const { result, unmount } = renderHook(() => useAutoSave({ taskId: 'task-1', editor, initialVersion: 1 }))
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    html = '<p>Edit during save</p>'
    act(() => {
      result.current.triggerSave()
      unmount()
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    await act(async () => {
      completeFirst({ ok: true, json: async () => ({ version: 2, saved_at: '2026-10-06T00:00:00Z' }) })
      expect(await saving).toBe(true)
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ content: 'Edit during save', version: 2 })
  })

  it.each([409, 500])('returns false for HTTP %s so the note stays open', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue({ ok: false, status, json: async () => ({ detail: 'Save failed', server_version: 2 }) }),
    )
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor: { getHTML: () => '<p>Draft</p>' } as Editor }),
    )
    await act(async () => {
      expect(await result.current.save()).toBe(false)
    })
  })

  it('allows leaving a loaded clean note without a write', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor: { getHTML: () => '<p>Loaded</p>' } as Editor, initiallyClean: true }),
    )
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('page hide while the database resumes', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : status === 409 ? 'Conflict' : 'Service Unavailable',
      headers: new Headers(headers),
      text: async () => JSON.stringify(body),
      json: async () => body,
    } as unknown as Response
  }

  function versionedServer(initialVersion: number, resumeResponses: number) {
    let serverVersion = initialVersion
    let serverContent = ''
    let resumes = resumeResponses
    const requests: { body: Record<string, unknown>; keepalive: boolean }[] = []
    const fetch = vi.fn(async (_input: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      requests.push({ body, keepalive: init.keepalive === true })
      if (resumes > 0) {
        resumes -= 1
        return jsonResponse(503, { detail: 'Database is resuming' }, { 'Retry-After': '2' })
      }
      const matchesVersion = body.version === serverVersion
      const matchesInFlight =
        body.version === serverVersion - 1 &&
        typeof body.in_flight_sha256 === 'string' &&
        createHash('sha256').update(serverContent, 'utf8').digest('hex') === body.in_flight_sha256
      if (!matchesVersion && !matchesInFlight) {
        return jsonResponse(409, { detail: 'Version conflict' }, { 'X-Server-Version': String(serverVersion) })
      }
      serverVersion += 1
      serverContent = String(body.content)
      return jsonResponse(200, { success: true, version: serverVersion, saved_at: '2026-10-06T00:00:00Z' })
    })
    return { fetch, requests }
  }

  function textDigest(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
  }

  function controlledServer(initialVersion: number, initialContent: string) {
    let version = initialVersion
    let content = initialContent
    let resumeResponses = 0
    const requests: { body: Record<string, any>; keepalive: boolean; arrive: () => void; fail: () => void }[] =
      []
    const apply = (body: Record<string, any>): Response => {
      const matchesVersion = body.version === version
      const matchesInFlight =
        body.version === version - 1 &&
        typeof body.in_flight_sha256 === 'string' &&
        createHash('sha256').update(content, 'utf8').digest('hex') === body.in_flight_sha256
      if (!matchesVersion && !matchesInFlight) {
        return jsonResponse(
          409,
          { detail: 'Version conflict: your version ' + body.version + ' does not match server version ' + version },
          { 'X-Server-Version': String(version) },
        )
      }
      version += 1
      content = String(body.content)
      return jsonResponse(200, { success: true, version, saved_at: '2026-10-06T00:00:00Z' })
    }
    const fetch = vi.fn((_input: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, any>
      const record = { body, keepalive: init.keepalive === true, arrive: () => {}, fail: () => {} }
      requests.push(record)
      if (resumeResponses > 0) {
        resumeResponses -= 1
        return Promise.resolve(jsonResponse(503, { detail: 'Database is resuming' }, { 'Retry-After': '2' }))
      }
      return new Promise<Response>((resolve, reject) => {
        record.arrive = () => resolve(apply(body))
        record.fail = () => reject(new Error('Network error'))
      })
    })
    return {
      fetch,
      requests,
      get version() {
        return version
      },
      get content() {
        return content
      },
      setResumeResponses(count: number) {
        resumeResponses = count
      },
      externalWrite(next: string) {
        version += 1
        content = next
      },
    }
  }

  async function drain() {
    await act(async () => {
      for (let index = 0; index < 12; index += 1) await Promise.resolve()
    })
  }

  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
  }

  it('resends the latest edit at the same version when the page hides during a wait', async () => {
    let html = '<p>First edit</p>'
    const server = versionedServer(1, 1)
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() => useAutoSave({ taskId: 'task-1', editor, initialVersion: 1 }))
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    await settle()
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0].body).toEqual({ content: 'First edit', version: 1 })

    html = '<p>Latest edit</p>'
    act(() => {
      result.current.triggerSave()
      window.dispatchEvent(new Event('pagehide'))
    })
    await settle()
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1]).toEqual({ body: { content: 'Latest edit', version: 1 }, keepalive: true })

    await act(async () => {
      expect(await saving).toBe(true)
    })
    expect(result.current.version).toBe(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(server.requests).toHaveLength(2)
  })

  it('resends the original content at the same version when the page hides during a wait without new edits', async () => {
    const server = versionedServer(1, 1)
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => '<p>First edit</p>' } as Editor
    const { result } = renderHook(() => useAutoSave({ taskId: 'task-1', editor, initialVersion: 1 }))
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    await settle()
    expect(server.requests).toHaveLength(1)

    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    await settle()
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1]).toEqual({ body: { content: 'First edit', version: 1 }, keepalive: true })

    await act(async () => {
      expect(await saving).toBe(true)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(server.requests).toHaveLength(2)
  })

  it('keeps the replace source and pre-replacement content when a waiting replace is resent on pagehide', async () => {
    let html = '<p>Saved</p>'
    const server = versionedServer(1, 1)
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initialVersion: 1, initiallyClean: true }),
    )
    html = '<p>Replaced</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save('replace', '<p>Typed</p>')
    })
    await settle()
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0].body).toEqual({
      content: 'Replaced',
      version: 1,
      source: 'replace',
      before_replace_content: 'Typed',
    })

    html = '<p>Replaced again</p>'
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    await settle()
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1]).toEqual({
      body: {
        content: 'Replaced again',
        version: 1,
        source: 'replace',
        before_replace_content: 'Typed',
      },
      keepalive: true,
    })

    await act(async () => {
      expect(await saving).toBe(true)
    })
  })

  it.each(['in-flight first', 'close first'])(
    'writes the latest edit when the in-flight save and close request arrive with %s',
    async (order) => {
      let html = '<p>Saved</p>'
      const server = controlledServer(1, 'Saved')
      vi.stubGlobal('fetch', server.fetch)
      const editor = { getHTML: () => html } as Editor
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
      )
      html = '<p>First edit</p>'
      let saving!: Promise<boolean>
      act(() => {
        saving = result.current.save()
      })
      expect(server.requests).toHaveLength(1)
      expect(server.requests[0].body).toEqual({ content: 'First edit', version: 1 })

      html = '<p>Latest edit</p>'
      act(() => {
        result.current.triggerSave()
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(server.requests).toHaveLength(2)
      expect(server.requests[1].body).toEqual({
        content: 'Latest edit',
        version: 1,
        in_flight_sha256: textDigest('First edit'),
      })
      expect(server.requests[1].keepalive).toBe(true)

      if (order === 'in-flight first') {
        act(() => server.requests[0].arrive())
        await drain()
        act(() => server.requests[1].arrive())
      } else {
        act(() => server.requests[1].arrive())
        await drain()
        act(() => server.requests[0].arrive())
      }
      await drain()
      await act(async () => {
        expect(await saving).toBe(true)
      })
      expect(server.content).toBe('Latest edit')
      expect(server.version).toBe(order === 'in-flight first' ? 3 : 2)
      expect(result.current.version).toBe(server.version)
    },
  )

  it.each(['retry first', 'close first'])(
    'writes the latest edit when a retry after a 503 and the close request arrive with %s',
    async (order) => {
      let html = '<p>Saved</p>'
      const server = controlledServer(1, 'Saved')
      server.setResumeResponses(1)
      vi.stubGlobal('fetch', server.fetch)
      const editor = { getHTML: () => html } as Editor
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
      )
      html = '<p>First edit</p>'
      let saving!: Promise<boolean>
      act(() => {
        saving = result.current.save()
      })
      await settle()
      expect(server.requests).toHaveLength(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000)
      })
      await drain()
      expect(server.requests).toHaveLength(2)
      expect(server.requests[1].body).toEqual({ content: 'First edit', version: 1 })

      html = '<p>Latest edit</p>'
      act(() => {
        result.current.triggerSave()
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(server.requests).toHaveLength(3)
      const retry = server.requests[1]
      const close = server.requests[2]
      expect(close.body).toEqual({
        content: 'Latest edit',
        version: 1,
        in_flight_sha256: textDigest('First edit'),
      })
      expect(close.keepalive).toBe(true)

      if (order === 'retry first') {
        act(() => retry.arrive())
        await drain()
        act(() => close.arrive())
      } else {
        act(() => close.arrive())
        await drain()
        act(() => retry.arrive())
      }
      await drain()
      await act(async () => {
        expect(await saving).toBe(true)
      })
      expect(server.content).toBe('Latest edit')
      expect(server.version).toBe(order === 'retry first' ? 3 : 2)
    },
  )

  it('keeps saving at the new version when a live page loses the race to its close request', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>First edit</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    html = '<p>Latest edit</p>'
    act(() => {
      result.current.triggerSave()
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(2)

    act(() => server.requests[1].arrive())
    await drain()
    act(() => server.requests[0].arrive())
    await drain()
    await act(async () => {
      expect(await saving).toBe(true)
    })
    expect(result.current.saveStatus).toBe('saved')
    expect(result.current.conflictInfo).toBeNull()
    expect(result.current.version).toBe(2)
    expect(server.content).toBe('Latest edit')

    html = '<p>After resuming</p>'
    let nextSaving!: Promise<boolean>
    act(() => {
      nextSaving = result.current.save()
    })
    expect(server.requests).toHaveLength(3)
    expect(server.requests[2].body).toEqual({ content: 'After resuming', version: 2 })
    act(() => server.requests[2].arrive())
    await drain()
    await act(async () => {
      expect(await nextSaving).toBe(true)
    })
    expect(server.content).toBe('After resuming')
    expect(server.version).toBe(3)
  })

  it.each(['in-flight first', 'close first'])(
    'writes the latest queued replacement with its pre-replacement snapshot when it arrives %s',
    async (order) => {
      let html = '<p>Saved</p>'
      const server = controlledServer(1, 'Saved')
      vi.stubGlobal('fetch', server.fetch)
      const editor = { getHTML: () => html } as Editor
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
      )
      html = '<p>First replace</p>'
      let firstSaving!: Promise<boolean>
      act(() => {
        firstSaving = result.current.save('replace', '<p>Typed</p>')
      })
      expect(server.requests).toHaveLength(1)
      expect(server.requests[0].body).toEqual({
        content: 'First replace',
        version: 1,
        source: 'replace',
        before_replace_content: 'Typed',
      })
      html = '<p>Second replace</p>'
      act(() => {
        void result.current.save('replace', '<p>First replace</p>')
      })
      html = '<p>Third replace</p>'
      act(() => {
        void result.current.save('replace', '<p>Second replace</p>')
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(server.requests).toHaveLength(2)
      expect(server.requests[1].body).toEqual({
        content: 'Third replace',
        version: 1,
        in_flight_sha256: textDigest('First replace'),
        source: 'replace',
        before_replace_content: 'Typed',
      })
      expect(server.requests[1].keepalive).toBe(true)

      if (order === 'in-flight first') {
        act(() => server.requests[0].arrive())
        await drain()
        act(() => server.requests[1].arrive())
      } else {
        act(() => server.requests[1].arrive())
        await drain()
        act(() => server.requests[0].arrive())
      }
      await drain()
      await act(async () => {
        expect(await firstSaving).toBe(true)
      })
      expect(server.content).toBe('Third replace')
      expect(server.version).toBe(order === 'in-flight first' ? 3 : 2)
    },
  )

  it('sends an edit whose debounce already fired into the in-flight save, and only when it differs', async () => {
    let html = '<p>First edit</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() => useAutoSave({ taskId: 'task-1', editor, initialVersion: 1 }))
    act(() => {
      void result.current.save()
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(1)

    html = '<p>Latest edit</p>'
    act(() => result.current.triggerSave())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(server.requests).toHaveLength(1)
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(2)
    act(() => server.requests[0].arrive())
    act(() => server.requests[1].arrive())
    await drain()
    expect(server.content).toBe('Latest edit')
  })

  it('reports an error and resolves false when the response body is not JSON', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token')
        },
      }),
    )
    const onError = vi.fn()
    const { result } = renderHook(() =>
      useAutoSave({
        taskId: 'task-1',
        editor: { getHTML: () => '<p>Draft</p>' } as Editor,
        initialVersion: 1,
        onError,
      }),
    )
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    await drain()
    await act(async () => {
      expect(await saving).toBe(false)
    })
    expect(result.current.saveStatus).toBe('error')
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('resends the latest edit when the old save succeeds and the close request fails', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>First edit</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    html = '<p>Latest edit</p>'
    act(() => {
      result.current.triggerSave()
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1].body.in_flight_sha256).toBe(textDigest('First edit'))

    act(() => server.requests[0].arrive())
    await drain()
    act(() => server.requests[1].fail())
    await drain()
    expect(server.requests).toHaveLength(3)
    expect(server.requests[2].body).toEqual({ content: 'Latest edit', version: 2 })
    act(() => server.requests[2].arrive())
    await drain()
    await act(async () => {
      expect(await saving).toBe(true)
    })
    expect(server.content).toBe('Latest edit')
    expect(server.version).toBe(3)
    expect(result.current.saveStatus).toBe('saved')
  })

  it('accepts a second close request after the first writes with no save in flight', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>First edit</p>'
    act(() => {
      result.current.triggerSave()
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0].body).toEqual({ content: 'First edit', version: 1 })

    html = '<p>Latest edit</p>'
    act(() => {
      result.current.triggerSave()
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1].body).toEqual({
      content: 'Latest edit',
      version: 1,
      in_flight_sha256: textDigest('First edit'),
    })

    act(() => server.requests[0].arrive())
    await drain()
    act(() => server.requests[1].arrive())
    await drain()
    expect(server.content).toBe('Latest edit')
    expect(server.version).toBe(3)
    expect(result.current.version).toBe(3)
  })

  it('reports a conflict when a third party wrote before the close request', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>First edit</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    html = '<p>Latest edit</p>'
    act(() => {
      result.current.triggerSave()
      window.dispatchEvent(new Event('pagehide'))
    })
    server.externalWrite('Other writer')

    act(() => server.requests[1].arrive())
    await drain()
    act(() => server.requests[0].arrive())
    await drain()
    await act(async () => {
      expect(await saving).toBe(false)
    })
    expect(result.current.saveStatus).toBe('conflict')
    expect(result.current.conflictInfo?.serverVersion).toBe(2)
    expect(server.content).toBe('Other writer')
  })

  it.each(['in-flight first', 'close first'])(
    'sends the typed content when a replacement in flight is followed by typing on pagehide (%s)',
    async (order) => {
      let html = '<p>Saved</p>'
      const server = controlledServer(1, 'Saved')
      vi.stubGlobal('fetch', server.fetch)
      const editor = { getHTML: () => html } as Editor
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
      )
      html = '<p>Replaced</p>'
      let saving!: Promise<boolean>
      act(() => {
        saving = result.current.save('replace', '<p>Before</p>')
      })
      expect(server.requests).toHaveLength(1)
      expect(server.requests[0].body).toEqual({
        content: 'Replaced',
        version: 1,
        source: 'replace',
        before_replace_content: 'Before',
      })

      html = '<p>Typed after replace</p>'
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(server.requests).toHaveLength(2)
      expect(server.requests[1].body).toEqual({
        content: 'Typed after replace',
        version: 1,
        in_flight_sha256: textDigest('Replaced'),
        source: 'replace',
        before_replace_content: 'Before',
      })
      expect(server.requests[1].keepalive).toBe(true)

      if (order === 'in-flight first') {
        act(() => server.requests[0].arrive())
        await drain()
        act(() => server.requests[1].arrive())
      } else {
        act(() => server.requests[1].arrive())
        await drain()
        act(() => server.requests[0].arrive())
      }
      await drain()
      await act(async () => {
        expect(await saving).toBe(true)
      })
      expect(server.content).toBe('Typed after replace')
    },
  )

  it('queues typed content behind a replacement in flight on unmount and sends it at the returned version', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result, unmount } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>Replaced</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save('replace', '<p>Before</p>')
    })
    html = '<p>Typed after replace</p>'
    act(() => {
      unmount()
    })
    expect(server.requests).toHaveLength(1)

    act(() => server.requests[0].arrive())
    await drain()
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1].body).toEqual({ content: 'Typed after replace', version: 2 })
    act(() => server.requests[1].arrive())
    await drain()
    await act(async () => {
      expect(await saving).toBe(true)
    })
    expect(server.content).toBe('Typed after replace')
  })

  it.each(['pagehide', 'unmount'])(
    'sends the saved content again when an edit in flight is undone and the editor leaves (%s)',
    async (mode) => {
      let html = '<p>Saved</p>'
      const server = controlledServer(1, 'Saved')
      vi.stubGlobal('fetch', server.fetch)
      const editor = { getHTML: () => html } as Editor
      const { result, unmount } = renderHook(() =>
        useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
      )
      html = '<p>Edited</p>'
      let saving!: Promise<boolean>
      act(() => {
        saving = result.current.save()
      })
      expect(server.requests).toHaveLength(1)
      expect(server.requests[0].body).toEqual({ content: 'Edited', version: 1 })

      html = '<p>Saved</p>'
      if (mode === 'pagehide') {
        act(() => {
          window.dispatchEvent(new Event('pagehide'))
        })
        expect(server.requests).toHaveLength(2)
        expect(server.requests[1].body).toEqual({
          content: 'Saved',
          version: 1,
          in_flight_sha256: textDigest('Edited'),
        })
        expect(server.requests[1].keepalive).toBe(true)
        act(() => server.requests[0].arrive())
        await drain()
        act(() => server.requests[1].arrive())
      } else {
        act(() => {
          unmount()
        })
        expect(server.requests).toHaveLength(1)
        act(() => server.requests[0].arrive())
        await drain()
        expect(server.requests).toHaveLength(2)
        expect(server.requests[1].body).toEqual({ content: 'Saved', version: 2 })
        act(() => server.requests[1].arrive())
      }
      await drain()
      await act(async () => {
        expect(await saving).toBe(true)
      })
      expect(server.content).toBe('Saved')
    },
  )

  it('sends the saved content on pagehide when undoing a replacement in flight', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>Replaced</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save('replace', '<p>Saved</p>')
    })
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0].body).toEqual({ content: 'Replaced', version: 1, source: 'replace' })

    html = '<p>Saved</p>'
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1].body).toEqual({
      content: 'Saved',
      version: 1,
      in_flight_sha256: textDigest('Replaced'),
    })
    expect(server.requests[1].keepalive).toBe(true)

    act(() => server.requests[0].arrive())
    await drain()
    act(() => server.requests[1].arrive())
    await drain()
    await act(async () => {
      expect(await saving).toBe(true)
    })
    expect(server.content).toBe('Saved')
  })

  it.each(['pagehide', 'unmount'])('sends the failed edit again when leaving after a 500 (%s)', async (mode) => {
    let html = '<p>Saved</p>'
    let failNext = true
    const requests: { body: Record<string, unknown>; keepalive: boolean }[] = []
    const fetcher = vi.fn(async (_input: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      requests.push({ body, keepalive: init.keepalive === true })
      if (failNext) {
        failNext = false
        return jsonResponse(500, { detail: 'Internal server error' })
      }
      return jsonResponse(200, { success: true, version: 2, saved_at: '2026-10-06T00:00:00Z' })
    })
    vi.stubGlobal('fetch', fetcher)
    const editor = { getHTML: () => html } as Editor
    const { result, unmount } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>Unsaved</p>'
    await act(async () => {
      expect(await result.current.save()).toBe(false)
    })
    expect(requests).toHaveLength(1)

    if (mode === 'pagehide') {
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
    } else {
      act(() => {
        unmount()
      })
    }
    await drain()
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual({ body: { content: 'Unsaved', version: 1 }, keepalive: true })
  })

  it('sends nothing on pagehide or unmount when the loaded note is unchanged', () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    const editor = { getHTML: () => '<p>Loaded</p>' } as Editor
    const { unmount } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    unmount()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('sends nothing on pagehide or unmount while the editor matches the save in flight', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result, unmount } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>Same edit</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(1)
    act(() => server.requests[0].arrive())
    await drain()
    await act(async () => {
      expect(await saving).toBe(true)
    })
    act(() => {
      unmount()
    })
    expect(server.requests).toHaveLength(1)
  })

  it.each(['pagehide', 'unmount'])('sends nothing after a conflict when the editor leaves (%s)', async (mode) => {
    const fetcher = vi.fn(async () => jsonResponse(409, { detail: 'Version conflict' }, { 'X-Server-Version': '2' }))
    vi.stubGlobal('fetch', fetcher)
    let html = '<p>Saved</p>'
    const editor = { getHTML: () => html } as Editor
    const { result, unmount } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>Conflicted</p>'
    await act(async () => {
      expect(await result.current.save()).toBe(false)
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    if (mode === 'pagehide') {
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
    } else {
      act(() => {
        unmount()
      })
    }
    await drain()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('sends the latest typed content with the earliest pre-replacement snapshot when a replacement waits behind a save in flight', async () => {
    let html = '<p>Saved</p>'
    const server = controlledServer(1, 'Saved')
    vi.stubGlobal('fetch', server.fetch)
    const editor = { getHTML: () => html } as Editor
    const { result } = renderHook(() =>
      useAutoSave({ taskId: 'task-1', editor, initiallyClean: true, initialVersion: 1 }),
    )
    html = '<p>First edit</p>'
    let saving!: Promise<boolean>
    act(() => {
      saving = result.current.save()
    })
    expect(server.requests).toHaveLength(1)
    expect(server.requests[0].body).toEqual({ content: 'First edit', version: 1 })

    html = '<p>Replaced</p>'
    act(() => {
      void result.current.save('replace', '<p>Before</p>')
    })
    html = '<p>Typed after replace</p>'
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(server.requests).toHaveLength(2)
    expect(server.requests[1].body).toEqual({
      content: 'Typed after replace',
      version: 1,
      in_flight_sha256: textDigest('First edit'),
      source: 'replace',
      before_replace_content: 'Before',
    })
    expect(server.requests[1].keepalive).toBe(true)

    act(() => server.requests[0].arrive())
    await drain()
    act(() => server.requests[1].arrive())
    await drain()
    await act(async () => {
      expect(await saving).toBe(true)
    })
    expect(server.content).toBe('Typed after replace')
  })
})

describe('clean baseline after editor creation', () => {
  it('treats create-time normalization such as heading anchors as the loaded note', async () => {
    const fetcher = vi.fn()
    vi.stubGlobal('fetch', fetcher)
    let html = '<h1>Lecture</h1>'
    const listeners: Record<string, () => void> = {}
    const editor = {
      getHTML: () => html,
      isInitialized: false,
      on: (event: string, listener: () => void) => {
        listeners[event] = listener
      },
      off: vi.fn(),
    } as unknown as Editor
    const { result } = renderHook(() => useAutoSave({ taskId: 'task-1', editor, initiallyClean: true }))
    html = '<h1 id="a" data-toc-id="a">Lecture</h1>'
    act(() => listeners.create())
    await act(async () => {
      expect(await result.current.save()).toBe(true)
    })
    expect(fetcher).not.toHaveBeenCalled()
  })
})
