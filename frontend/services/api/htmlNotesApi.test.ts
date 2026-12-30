import { assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient, ApiError } from './client'
import { registerHtmlNotesApi } from './htmlNotesApi'

const mockUploadFilePresigned = vi.hoisted(() => vi.fn())

vi.mock('./presignedUpload', () => ({
  uploadFilePresigned: mockUploadFilePresigned,
}))

describe('htmlNotesApi shared PDF attachment', () => {
  it('encodes literal keyword and current-file search parameters', async () => {
    const api = { get: vi.fn().mockResolvedValue({ results: [], has_more: false }) }
    await registerHtmlNotesApi(api as never).searchNotes({
      q: '神经 %_&',
      scope: 'file',
      task_id: 'task',
      file_name: 'a & b.md',
    })
    const url = new URL(api.get.mock.calls[0][0], 'http://localhost')
    expect(url.pathname).toBe('/html_notes/search')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: '神经 %_&',
      scope: 'file',
      task_id: 'task',
      file_name: 'a & b.md',
      offset: '0',
    })
  })
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uploads directly to storage and confirms the exact object without invoking a parse API', async () => {
    const api = {
      post: vi.fn().mockResolvedValue({
        success: true,
        pdf_hash: 'pdf-hash-42',
        original_name: 'calculus.pdf',
        hash_name: 'pdf-hash-42.pdf',
        restored_citations: 2,
      }),
    }
    const htmlNotesApi = registerHtmlNotesApi(api as never)
    const progress = vi.fn()
    const pdf = new File(['%PDF-1.7'], 'calculus..pdf', { type: 'application/pdf' })
    mockUploadFilePresigned.mockImplementation(async (_file, _taskId, onProgress) => {
      onProgress({ percent: 50, phase: 'uploading' })
      return {
        s3Key: 'users/viewer/tasks/imported-task/calculus_.pdf',
        filename: 'calculus_.pdf',
      }
    })

    await expect(htmlNotesApi.attachSharedPdf('imported-task', pdf, progress)).resolves.toMatchObject({
      pdf_hash: 'pdf-hash-42',
    })

    expect(mockUploadFilePresigned).toHaveBeenCalledWith(pdf, 'imported-task', expect.any(Function))
    expect(api.post).toHaveBeenCalledWith('/html_notes/task/imported-task/shared-media/pdf', {
      s3_key: 'users/viewer/tasks/imported-task/calculus_.pdf',
      original_name: 'calculus_.pdf',
    })
    expect(progress).toHaveBeenCalledWith(48)
    expect(progress).toHaveBeenLastCalledWith(100)
  })
})

describe('htmlNotesApi manifests', () => {
  it('passes storage failures through to the note reader for all source metadata', async () => {
    const error = new ApiError('Document storage is temporarily unavailable', 503, 'Service Unavailable')
    const api = registerHtmlNotesApi({ get: vi.fn().mockRejectedValue(error) } as never)
    await expect(api.getAllPagesJson('task-1', 'slides_img')).rejects.toBe(error)
    await expect(api.getPdfManifest('task-1')).rejects.toBe(error)
    await expect(api.getMineruLayout('task-1')).rejects.toBe(error)
    await expect(api.getVideoManifest('task-1')).rejects.toBe(error)
  })

  it('rejects a failed video manifest request instead of reporting an empty list', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ detail: 'video manifest down' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      await expect(registerHtmlNotesApi(new ApiClient()).getVideoManifest('task-1')).rejects.toMatchObject({
        statusCode: 500,
        message: 'video manifest down',
      })
      expect(fetchMock).toHaveBeenCalled()
      expect(String(fetchMock.mock.calls[0][0])).toContain('/html_notes/task/task-1/video-manifest')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('htmlNotesApi note operations', () => {  it("pins and unpins through the note's pin endpoint", async () => {
    const api = { patch: vi.fn().mockResolvedValue({ success: true, pinned: true }) }

    await registerHtmlNotesApi(api as never).pinNote('task-1', true)

    expect(api.patch).toHaveBeenCalledWith('/html_notes/task/task-1/pin', { pinned: true })
  })

  it("duplicates through the note's duplicate endpoint and returns the new list entry", async () => {
    const copy = { task_id: 'copy-1', file_name: 'A (copy).md', mtime: 1, size: 1 }
    const api = { post: vi.fn().mockResolvedValue(copy) }

    await expect(registerHtmlNotesApi(api as never).duplicateNote('task-1')).resolves.toBe(copy)

    expect(api.post).toHaveBeenCalledWith('/html_notes/task/task-1/duplicate')
  })

  it('revokes a share through the DELETE body so its token stays out of the URL', async () => {
    const api = { deleteRequest: vi.fn().mockResolvedValue({ success: true }) }

    await registerHtmlNotesApi(api as never).disableShare('task 1', 'secret-share-token')

    expect(api.deleteRequest).toHaveBeenCalledWith('/html_notes/task/task%201/share', {
      share_id: 'secret-share-token',
    })
  })
})

describe('htmlNotesApi trash', () => {
  it('lists, restores, deletes and empties through the trash endpoints', async () => {
    const api = {
      get: vi.fn().mockResolvedValue([]),
      post: vi.fn().mockResolvedValue({ success: true }),
      deleteRequest: vi.fn().mockResolvedValue({ success: true }),
    }
    const notes = registerHtmlNotesApi(api as never)

    await notes.listTrash()
    await notes.restoreTrashItem('note', 'task 1')
    await notes.deleteTrashItem('folder', 'f1')
    await notes.emptyTrash()

    expect(api.get).toHaveBeenCalledWith('/html_notes/trash/')
    expect(api.post).toHaveBeenCalledWith('/html_notes/trash/note/task%201/restore', {})
    expect(api.deleteRequest).toHaveBeenNthCalledWith(1, '/html_notes/trash/folder/f1')
    expect(api.deleteRequest).toHaveBeenNthCalledWith(2, '/html_notes/trash/')
  })

  it('restores a material under a new name with the name in the request body', async () => {
    const post = vi.fn().mockResolvedValue({ success: true })
    const notes = registerHtmlNotesApi({ post } as never)

    await notes.restoreTrashItem('material', 'trash 1', 'slides (2).pdf')
    await notes.restoreTrashItem('material', 'trash 1')

    expect(post).toHaveBeenNthCalledWith(1, '/html_notes/trash/material/trash%201/restore', { name: 'slides (2).pdf' })
    expect(post).toHaveBeenNthCalledWith(2, '/html_notes/trash/material/trash%201/restore', {})
  })
})

describe('htmlNotesApi highlights', () => {
  it('deletes the selection in one request and undoes the returned group on the same note', async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ highlights: [], undo_group_id: 'change' })
      .mockResolvedValueOnce({ highlights: [{ id: 'a' }, { id: 'b' }], undone: true })
    const notes = registerHtmlNotesApi({ post } as never)
    const options = { signal: new AbortController().signal }
    const deleted = await notes.deleteNoteHighlights('a b', ['a', 'b'], options)
    expect(post).toHaveBeenCalledWith('/html_notes/task/a%20b/highlights/delete', { ids: ['a', 'b'] }, options)
    assert.isString(deleted.undo_group_id)
    await expect(notes.undoNoteHighlights('a b', deleted.undo_group_id, options)).resolves.toEqual({
      highlights: [{ id: 'a' }, { id: 'b' }],
      undone: true,
    })
    expect(post).toHaveBeenCalledWith('/html_notes/task/a%20b/highlights/undo', { group_id: 'change' }, options)
    expect(post).toHaveBeenCalledTimes(2)
  })
})
