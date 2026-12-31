import { describe, it, expect, vi, beforeEach } from 'vitest'

// Keep the real request layer; the token comes from localStorage.
vi.mock('./client', async () => {
  const client = await vi.importActual<typeof import('./client')>('./client')
  return { API_BASE_URL: '/api', ApiError: client.ApiError, authFetch: client.authFetch }
})

describe('uploadFilePresigned', () => {
  let mockFetch: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mockFetch = vi.fn()
    global.fetch = mockFetch
    vi.restoreAllMocks()
    window.localStorage.setItem('auth_token', 'mock-token')
  })

  it('completes full happy path with correct call sequence and progress phases', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    // Mock presign response
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key?signature=abc',
        s3_key: 'users/test/tasks/folder/files/video.mp4',
        task_folder: 'folder',
        filename: 'video.mp4',
        content_type: 'video/mp4',
        expires_in: 3600,
      }),
    })

    // Mock XMLHttpRequest for S3 PUT
    const mockXHR = {
      open: vi.fn(),
      send: vi.fn(),
      setRequestHeader: vi.fn(),
      abort: vi.fn(),
      upload: { onprogress: null as ((event: Partial<ProgressEvent>) => void) | null },
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      status: 200,
      statusText: 'OK',
    }

    vi.stubGlobal('XMLHttpRequest', vi.fn(() => mockXHR))

    // Trigger onload after send and simulate progress
    mockXHR.send.mockImplementation(() => {
      // Simulate a progress event
      if (mockXHR.upload.onprogress) {
        mockXHR.upload.onprogress({ lengthComputable: true, loaded: 50, total: 100 })
        mockXHR.upload.onprogress({ lengthComputable: true, loaded: 100, total: 100 })
      }
      setTimeout(() => mockXHR.onload?.(), 0)
    })

    // Mock confirm response
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        s3_key: 'users/test/tasks/folder/files/video.mp4',
        verified: true,
        actual_size: 100,
        message: 'Upload verified',
      }),
    })

    const content = new Uint8Array(100)
    const file = new File([content], 'video.mp4', { type: 'video/mp4' })

    const progressCalls: Array<{ percent: number; phase: string }> = []
    const onProgress = (p: { percent: number; phase: string }) =>
      progressCalls.push({ ...p })

    const result = await uploadFilePresigned(file, 'folder', onProgress)

    // Verify result
    expect(result.s3Key).toBe('users/test/tasks/folder/files/video.mp4')
    expect(result.filename).toBe('video.mp4')

    // Verify fetch called twice: presign + confirm
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // Verify presign request
    const presignCall = mockFetch.mock.calls[0]
    expect(presignCall[0]).toBe('/api/file_parser/upload/presign')
    const presignBody = JSON.parse(presignCall[1].body)
    expect(presignBody.filename).toBe('video.mp4')
    expect(presignBody.task_folder).toBe('folder')
    expect(presignBody.file_size).toBe(100)

    // Verify confirm request
    const confirmCall = mockFetch.mock.calls[1]
    expect(confirmCall[0]).toBe('/api/file_parser/upload/confirm')
    const confirmBody = JSON.parse(confirmCall[1].body)
    expect(confirmBody.s3_key).toBe('users/test/tasks/folder/files/video.mp4')

    // Verify XHR was called with presigned URL
    expect(mockXHR.open).toHaveBeenCalledWith(
      'PUT',
      'https://s3.amazonaws.com/bucket/key?signature=abc',
    )
    expect(mockXHR.setRequestHeader).toHaveBeenCalledWith('Content-Type', 'video/mp4')

    // Verify progress phases
    const phases = progressCalls.map((p) => p.phase)
    expect(phases).toContain('presigning')
    expect(phases).toContain('uploading')
    expect(phases).toContain('confirming')

    // Verify progress starts at 0 and ends at 100
    expect(progressCalls[0]).toEqual({ percent: 0, phase: 'presigning' })
    expect(progressCalls[progressCalls.length - 1]).toEqual({ percent: 100, phase: 'confirming' })
  })

  it('throws on presign API error', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Unsupported file type' }), { status: 400, statusText: 'Bad Request' }),
    )

    const file = new File([new Uint8Array(100)], 'bad.xyz', { type: 'application/octet-stream' })

    await expect(uploadFilePresigned(file, 'folder')).rejects.toThrow('Unsupported file type')
  })

  it('throws on S3 upload network error (XHR onerror)', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    // Mock successful presign
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key',
        s3_key: 'users/test/tasks/folder/files/video.mp4',
        task_folder: 'folder',
        filename: 'video.mp4',
        content_type: 'video/mp4',
        expires_in: 3600,
      }),
    })

    // Mock XHR that triggers onerror
    const mockXHR = {
      open: vi.fn(),
      send: vi.fn().mockImplementation(function (this: typeof mockXHR) {
        setTimeout(() => this.onerror?.(), 0)
      }),
      setRequestHeader: vi.fn(),
      abort: vi.fn(),
      upload: { onprogress: null },
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      status: 0,
      statusText: '',
    }
    vi.stubGlobal('XMLHttpRequest', vi.fn(() => mockXHR))

    const file = new File([new Uint8Array(100)], 'video.mp4', { type: 'video/mp4' })

    await expect(uploadFilePresigned(file, 'folder')).rejects.toThrow(
      'Network error during S3 upload',
    )
  })

  it('throws on S3 upload HTTP error status', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    // Mock successful presign
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key',
        s3_key: 'users/test/tasks/folder/files/video.mp4',
        task_folder: 'folder',
        filename: 'video.mp4',
        content_type: 'video/mp4',
        expires_in: 3600,
      }),
    })

    // Mock XHR that returns 403
    const mockXHR = {
      open: vi.fn(),
      send: vi.fn().mockImplementation(function (this: typeof mockXHR) {
        this.status = 403
        this.statusText = 'Forbidden'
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

    const file = new File([new Uint8Array(100)], 'video.mp4', { type: 'video/mp4' })

    await expect(uploadFilePresigned(file, 'folder')).rejects.toThrow('S3 upload failed: 403')
  })

  it('throws on confirm API error', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    // Mock successful presign
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key',
        s3_key: 'users/test/tasks/folder/files/video.mp4',
        task_folder: 'folder',
        filename: 'video.mp4',
        content_type: 'video/mp4',
        expires_in: 3600,
      }),
    })

    // Mock XHR success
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

    // Mock confirm failure (size mismatch)
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'Size mismatch: expected 100 but found 0' }), { status: 400, statusText: 'Bad Request' }),
    )

    const file = new File([new Uint8Array(100)], 'video.mp4', { type: 'video/mp4' })
    const onUploaded = vi.fn()

    await expect(uploadFilePresigned(file, 'folder', undefined, undefined, onUploaded)).rejects.toThrow(
      'Size mismatch',
    )
    expect(onUploaded).toHaveBeenCalledWith('users/test/tasks/folder/files/video.mp4')
  })

  it('aborts upload when AbortSignal is triggered', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    // Mock successful presign
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key',
        s3_key: 'users/test/tasks/folder/files/video.mp4',
        task_folder: 'folder',
        filename: 'video.mp4',
        content_type: 'video/mp4',
        expires_in: 3600,
      }),
    })

    const abortController = new AbortController()

    // Mock XHR that waits for abort
    const mockXHR = {
      open: vi.fn(),
      send: vi.fn().mockImplementation(() => {
        // Abort after send is called (simulates user cancelling mid-upload)
        setTimeout(() => abortController.abort(), 0)
      }),
      setRequestHeader: vi.fn(),
      abort: vi.fn(),
      upload: { onprogress: null },
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
      status: 0,
      statusText: '',
    }
    vi.stubGlobal('XMLHttpRequest', vi.fn(() => mockXHR))

    const file = new File([new Uint8Array(100)], 'video.mp4', { type: 'video/mp4' })

    await expect(
      uploadFilePresigned(file, 'folder', undefined, abortController.signal),
    ).rejects.toThrow('Upload cancelled')

    // Verify XHR.abort() was called
    expect(mockXHR.abort).toHaveBeenCalled()
  })

  it('sends Authorization header when auth token is available', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    // Mock presign response
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key',
        s3_key: 'users/test/tasks/folder/files/doc.pdf',
        task_folder: 'folder',
        filename: 'doc.pdf',
        content_type: 'application/pdf',
        expires_in: 3600,
      }),
    })

    // Mock XHR success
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

    // Mock confirm
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        s3_key: 'users/test/tasks/folder/files/doc.pdf',
        verified: true,
        actual_size: 100,
        message: 'ok',
      }),
    })

    const file = new File([new Uint8Array(100)], 'doc.pdf', { type: 'application/pdf' })
    await uploadFilePresigned(file, 'folder')

    // Verify both fetch calls include Authorization header
    for (const call of mockFetch.mock.calls) {
      const headers = new Headers(call[1].headers)
      expect(headers.get('Authorization')).toBe('Bearer mock-token')
      expect(headers.get('Content-Type')).toBe('application/json')
    }
  })

  it('works without onProgress callback', async () => {
    const { uploadFilePresigned } = await import('./presignedUpload')

    // Mock presign
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key',
        s3_key: 'users/test/tasks/folder/files/file.mp4',
        task_folder: 'folder',
        filename: 'file.mp4',
        content_type: 'video/mp4',
        expires_in: 3600,
      }),
    })

    // Mock XHR success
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

    // Mock confirm
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        s3_key: 'users/test/tasks/folder/files/file.mp4',
        verified: true,
        actual_size: 100,
        message: 'ok',
      }),
    })

    const file = new File([new Uint8Array(100)], 'file.mp4', { type: 'video/mp4' })

    // Should not throw when no onProgress is provided
    const result = await uploadFilePresigned(file, 'folder')
    expect(result.s3Key).toBe('users/test/tasks/folder/files/file.mp4')
    expect(result.filename).toBe('file.mp4')
  })
})

describe('uploadMaterialAdditionPresigned', () => {
  let mockFetch: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mockFetch = vi.fn()
    global.fetch = mockFetch
    vi.restoreAllMocks()
    window.localStorage.setItem('auth_token', 'mock-token')
  })

  it('requests the material-addition staging endpoint and confirms the returned key', async () => {
    const { uploadMaterialAdditionPresigned } = await import('./presignedUpload')
    const s3Key = `users/test/tasks/folder/.staging/additions/${'b'.repeat(32)}/lecture.m4a`
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key?signature=abc',
        s3_key: s3Key,
        task_folder: 'folder',
        filename: 'lecture.m4a',
        content_type: 'audio/mp4',
        expires_in: 3600,
      }),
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
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        s3_key: s3Key,
        verified: true,
        actual_size: 10,
        message: 'ok',
      }),
    })

    const file = new File([new Uint8Array(10)], 'lecture.m4a', { type: 'audio/mp4' })
    const result = await uploadMaterialAdditionPresigned(file, 'folder')

    expect(result).toEqual({ s3Key, filename: 'lecture.m4a' })
    const presignCall = mockFetch.mock.calls[0]
    expect(presignCall[0]).toBe('/api/file_parser/upload/presign/material-addition')
    expect(JSON.parse(presignCall[1].body)).toEqual({
      filename: 'lecture.m4a',
      task_folder: 'folder',
      file_size: 10,
      content_type: 'audio/mp4',
    })
    const confirmCall = mockFetch.mock.calls[1]
    expect(confirmCall[0]).toBe('/api/file_parser/upload/confirm')
    expect(JSON.parse(confirmCall[1].body)).toEqual({ s3_key: s3Key })
  })
})

describe('uploadMaterialReplacementPresigned', () => {
  let mockFetch: ReturnType<typeof vi.fn>

  beforeEach(() => {
    mockFetch = vi.fn()
    global.fetch = mockFetch
    vi.restoreAllMocks()
    window.localStorage.setItem('auth_token', 'mock-token')
  })

  it('requests the server-owned replacement staging prefix and confirms the returned key', async () => {
    const { uploadMaterialReplacementPresigned } = await import('./presignedUpload')
    const materialId = 'a'.repeat(24)
    const s3Key = `users/test/tasks/folder/.staging/materials/${materialId}/${'b'.repeat(32)}/new.pdf`
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        presigned_url: 'https://s3.amazonaws.com/bucket/key?signature=abc',
        s3_key: s3Key,
        task_folder: 'folder',
        filename: 'new.pdf',
        content_type: 'application/pdf',
        expires_in: 3600,
      }),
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
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        s3_key: s3Key,
        verified: true,
        actual_size: 100,
        message: 'ok',
      }),
    })

    const file = new File([new Uint8Array(100)], 'new.pdf', { type: 'application/pdf' })
    const result = await uploadMaterialReplacementPresigned(file, 'folder', materialId)

    expect(result).toEqual({ s3Key, filename: 'new.pdf' })
    const presignCall = mockFetch.mock.calls[0]
    expect(presignCall[0]).toBe('/api/file_parser/upload/presign/material-replacement')
    expect(JSON.parse(presignCall[1].body)).toEqual({
      filename: 'new.pdf',
      task_folder: 'folder',
      material_id: materialId,
      file_size: 100,
      content_type: 'application/pdf',
    })
    const confirmCall = mockFetch.mock.calls[1]
    expect(confirmCall[0]).toBe('/api/file_parser/upload/confirm')
    expect(JSON.parse(confirmCall[1].body)).toEqual({ s3_key: s3Key })
  })
})
