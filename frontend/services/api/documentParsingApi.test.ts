import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerDocumentParsingApi } from './documentParsingApi'

// Keep the real request layer; the token comes from localStorage.
vi.mock('./client', async () => {
  const client = await vi.importActual<typeof import('./client')>('./client')
  return { API_BASE_URL: '/api', ApiError: client.ApiError, authFetch: client.authFetch }
})

describe('documentParsingApi', () => {
  beforeEach(() => {
    window.localStorage.setItem('auth_token', 'mock-token')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('deletes a presigned upload key with a JSON body', async () => {
    const api = { post: vi.fn().mockResolvedValue({ s3_key: 'users/u/tasks/t/a.pdf', status: 'deleted' }) }

    await registerDocumentParsingApi(api as never).deletePresignedKey('users/u/tasks/t/a.pdf')

    expect(api.post).toHaveBeenCalledWith('/file_parser/upload/delete-key', {
      s3_key: 'users/u/tasks/t/a.pdf',
    })
  })

  it('stages a 10-byte recording through material-addition before posting the returned key to /recording', async () => {
    const stagedKey = `users/test/tasks/folder/.staging/additions/${'b'.repeat(32)}/lecture.m4a`
    const fetchMock = vi.fn()
    global.fetch = fetchMock
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          presigned_url: 'https://s3.amazonaws.com/bucket/key?signature=abc',
          s3_key: stagedKey,
          task_folder: 'folder',
          filename: 'lecture.m4a',
          content_type: 'audio/mp4',
          expires_in: 3600,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ s3_key: stagedKey, verified: true, actual_size: 10, message: 'ok' }),
      })
    const mockXHR = {
      open: vi.fn(),
      send: vi.fn().mockImplementation(function (this: typeof mockXHR) {
        setTimeout(() => this.onload?.(), 0)
      }),
      setRequestHeader: vi.fn(),
      abort: vi.fn(),
      upload: { onprogress: null },
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      status: 200,
      statusText: 'OK',
    }
    vi.stubGlobal('XMLHttpRequest', vi.fn(() => mockXHR))

    const api = {
      postForm: vi.fn().mockResolvedValue({ task_id: 'recording-1', status: 'pending', message: '' }),
    }
    const progress: number[] = []
    const signal = new AbortController().signal
    const file = new File([new Uint8Array(10)], 'lecture.m4a', { type: 'audio/mp4' })

    const result = await registerDocumentParsingApi(api as never).addRecording(
      file,
      { model: 'gpt-5', selected_sources: 'transcript' },
      'folder',
      (percent) => progress.push(percent),
      signal,
    )

    expect(result.task_id).toBe('recording-1')
    expect(fetchMock.mock.calls[0][0]).toBe('/api/file_parser/upload/presign/material-addition')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      filename: 'lecture.m4a',
      task_folder: 'folder',
      file_size: 10,
      content_type: 'audio/mp4',
    })
    expect(fetchMock.mock.calls[1][0]).toBe('/api/file_parser/upload/confirm')
    const [path, body, options] = api.postForm.mock.calls[0] as [string, FormData, { waitSignal?: AbortSignal }]
    expect(path).toBe('/file_parser/recording')
    expect(body.get('uploaded_s3_key')).toBe(stagedKey)
    expect(body.get('uploaded_filename')).toBe('lecture.m4a')
    expect(body.get('model')).toBe('gpt-5')
    expect(body.get('selected_sources')).toBe('transcript')
    expect(options.waitSignal).toBe(signal)
    expect(progress.at(-1)).toBe(100)
  })
})
