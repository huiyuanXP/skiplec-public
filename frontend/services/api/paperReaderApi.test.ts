import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiClient } from './client'
import { hasPaperReaderDocumentListCache, registerPaperReaderApi } from './paperReaderApi'
import type { PaperMove, PaperMoveResult } from './types'

describe('paperReaderApi', () => {
  beforeEach(() => {
    window.sessionStorage.clear()
    vi.clearAllMocks()
  })

  it('keeps a missing paper as a single 404 and leaves the Markdown cache empty', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 404 }))
    try {
      const reader = registerPaperReaderApi(new ApiClient())
      await expect(reader.getPaperReaderMarkdownContent('missing', 'paper.md')).rejects.toMatchObject({ statusCode: 404 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(window.sessionStorage.length).toBe(0)
    } finally {
      fetchMock.mockRestore()
    }
  })

  it.each(['getPaperReaderMineruLayout', 'getPaperReaderPdfManifest'] as const)(
    'propagates a failed %s read and caches only the recovery',
    async (name) => {
      const recovered = name === 'getPaperReaderMineruLayout' ? { pages: [], source_file: null } : {}
      const get = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(recovered)
      const reader = registerPaperReaderApi({ get } as never)
      await expect(reader[name]('doc')).rejects.toThrow('offline')
      expect(window.sessionStorage.length).toBe(0)
      await expect(reader[name]('doc')).resolves.toEqual(recovered)
      await expect(reader[name]('doc')).resolves.toEqual(recovered)
      expect(get).toHaveBeenCalledTimes(2)
    },
  )

  it('returns cached document list immediately and refreshes it in the background', async () => {
    const api = {
      get: vi.fn(),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const firstList = [
      {
        task_id: 'paper-a',
        file_name: 'note.md',
        display_name: 'Paper A',
        mtime: 1,
        created_at: '2026-01-01T00:00:00Z',
      },
    ]
    const secondList = [
      { task_id: 'paper-b', file_name: 'note.md', display_name: 'Paper B', mtime: 2, created_at: '' },
    ]
    const onBackgroundRefresh = vi.fn()

    api.get.mockResolvedValueOnce(firstList)
    await expect(paperReaderApi.listPaperReaderDocuments()).resolves.toEqual(firstList)

    api.get.mockResolvedValueOnce(secondList)
    await expect(paperReaderApi.listPaperReaderDocuments({ onBackgroundRefresh })).resolves.toEqual(firstList)

    expect(api.get).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => {
      expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toContain('paper-b')
      expect(onBackgroundRefresh).toHaveBeenCalledWith(secondList)
    })
  })

  it('bypasses cached document list when force refreshing', async () => {
    const api = {
      get: vi.fn(),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const firstList = [
      {
        task_id: 'paper-a',
        file_name: 'note.md',
        display_name: 'Paper A',
        mtime: 1,
        created_at: '2026-01-01T00:00:00Z',
      },
    ]
    const secondList = [
      {
        task_id: 'paper-b',
        file_name: 'note.md',
        display_name: 'Paper B',
        mtime: 2,
        created_at: '',
      },
    ]

    api.get.mockResolvedValueOnce(firstList)
    await expect(paperReaderApi.listPaperReaderDocuments()).resolves.toEqual(firstList)

    api.get.mockResolvedValueOnce(secondList)
    await expect(paperReaderApi.listPaperReaderDocuments({ force: true })).resolves.toEqual(secondList)

    expect(api.get).toHaveBeenCalledTimes(2)
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toContain('paper-b')
  })

  it('treats a cached document list without upload times as no cache and refetches it', async () => {
    const api = {
      get: vi.fn(),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const freshList = [
      {
        task_id: 'paper-a',
        file_name: 'note.md',
        display_name: 'Paper A',
        mtime: 1,
        created_at: '2026-01-01T00:00:00Z',
      },
    ]
    window.sessionStorage.setItem(
      'paper-reader-api-cache:v4:documents:list',
      JSON.stringify([{ task_id: 'paper-a', file_name: 'note.md', display_name: 'Paper A', mtime: 1 }]),
    )

    expect(hasPaperReaderDocumentListCache()).toBe(false)
    api.get.mockResolvedValueOnce(freshList)
    await expect(paperReaderApi.listPaperReaderDocuments()).resolves.toEqual(freshList)
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith('/paper_reader/list')
  })

  it('deletes a paper and clears only its document caches', async () => {
    const api = {
      get: vi.fn(),
      deleteRequest: vi.fn().mockResolvedValue({
        success: true,
        message: 'Paper paper-a deleted',
        task_id: 'paper-a',
      }),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    window.sessionStorage.setItem('paper-reader-api-cache:v4:documents:list', '[]')
    window.sessionStorage.setItem('paper-reader-api-cache:v4:markdown:paper-a:note.md', 'cached')
    window.sessionStorage.setItem('paper-reader-api-cache:v4:pdf-manifest:paper-a', '{}')
    window.sessionStorage.setItem('paper-reader-api-cache:v4:markdown:paper-b:note.md', 'keep')

    await expect(paperReaderApi.deletePaperReaderDocument('paper-a')).resolves.toMatchObject({ success: true })

    expect(api.deleteRequest).toHaveBeenCalledWith('/paper_reader/task/paper-a')
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toBeNull()
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:markdown:paper-a:note.md')).toBeNull()
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:pdf-manifest:paper-a')).toBeNull()
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:markdown:paper-b:note.md')).toBe('keep')
  })

  it('always fetches translations from the API instead of reusing a partial session cache', async () => {
    const api = {
      get: vi.fn(),
      post: vi.fn(),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)

    window.sessionStorage.setItem(
      'paper-reader-api-cache:v4:translations:paper-a:note.md',
      JSON.stringify({ translations: { 'p1-b1': 'stale partial translation' } }),
    )
    api.get.mockResolvedValueOnce({ translations: { 'p1-b1': 'fresh translation', 'p1-b2': 'second block' } })

    await expect(paperReaderApi.getPaperReaderTranslations('paper-a', 'note.md')).resolves.toEqual({
      translations: { 'p1-b1': 'fresh translation', 'p1-b2': 'second block' },
    })

    expect(api.get).toHaveBeenCalledWith('/paper_reader/task/paper-a/translations?file_name=note.md')
  })

  it('does not write partial generated translation responses into the session cache', async () => {
    const api = {
      get: vi.fn(),
      post: vi.fn(),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)

    api.post.mockResolvedValueOnce({ translations: { 'p1-b1': 'one generated block' } })

    await expect(
      paperReaderApi.generatePaperReaderTranslations('paper-a', {
        file_name: 'note.md',
        blocks: [{ id: 'p1-b1', text: 'First block' }],
        model: 'test-model',
        provider: 'test-provider',
      }),
    ).resolves.toEqual({ translations: { 'p1-b1': 'one generated block' } })

    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:translations:paper-a:note.md')).toBeNull()
  })

  it('renames a paper and drops only the cached document list', async () => {
    const api = {
      get: vi.fn(),
      patch: vi.fn().mockResolvedValue({ success: true, new_title: 'Renamed', new_file_name: 'note.md' }),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    window.sessionStorage.setItem('paper-reader-api-cache:v4:documents:list', '[]')
    window.sessionStorage.setItem('paper-reader-api-cache:v4:markdown:paper-a:note.md', 'keep')

    await paperReaderApi.renamePaperReaderDocument('paper a', 'Renamed')

    expect(api.patch).toHaveBeenCalledWith('/paper_reader/task/paper%20a/title', { new_title: 'Renamed' })
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toBeNull()
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:markdown:paper-a:note.md')).toBe('keep')
  })

  it('requests a self-contained HTML export blob', async () => {
    const api = { get: vi.fn(), deleteRequest: vi.fn() }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('<html>embedded</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html;charset=utf-8' },
      }),
    )

    const blob = await paperReaderApi.exportPaperReaderHtml({
      title: 'Paper',
      task_id: 'paper-a',
      html: '<html>source</html>',
    })

    expect(blob.size).toBe(new TextEncoder().encode('<html>embedded</html>').byteLength)
    expect(blob.type).toContain('text/html')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/paper_reader/export/html',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
  })

  it('deletes the translations of one paper and retranslates a single block', async () => {
    const api = {
      get: vi.fn(),
      post: vi.fn().mockResolvedValue({ translations: { 'p1-b1': 'updated' } }),
      deleteRequest: vi.fn().mockResolvedValue({ success: true, trash_id: 'paper a:1' }),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)

    await expect(paperReaderApi.deletePaperReaderTranslations('paper a', 'note.md')).resolves.toEqual({
      success: true,
      trash_id: 'paper a:1',
    })
    expect(api.deleteRequest).toHaveBeenCalledWith('/paper_reader/task/paper%20a/translations?file_name=note.md')

    await expect(
      paperReaderApi.retranslatePaperReaderBlock('paper a', {
        file_name: 'note.md',
        model: 'test-model',
        provider: 'test-provider',
        target_language: 'zh-CN',
        block: { id: 'p1-b1', text: 'First block' },
      }),
    ).resolves.toEqual({ translations: { 'p1-b1': 'updated' } })
    expect(api.post).toHaveBeenCalledWith('/paper_reader/task/paper%20a/translations/retranslate', {
      file_name: 'note.md',
      model: 'test-model',
      provider: 'test-provider',
      target_language: 'zh-CN',
      block: { id: 'p1-b1', text: 'First block' },
    })
  })

  it('uploads a PDF without appending an optional MinerU JSON', async () => {
    const api = { get: vi.fn(), deleteRequest: vi.fn() }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          task_id: 'parse-task',
          document_id: 'doc',
          parse_status: 'parsing',
          status: 'pending',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )
    const pdfFile = new File(['%PDF-1.4'], 'paper.pdf', { type: 'application/pdf' })

    await expect(
      paperReaderApi.uploadPaperReaderDocument({ pdfFile, displayName: 'Paper' }),
    ).resolves.toMatchObject({ document_id: 'doc', status: 'pending' })

    const form = (fetchMock.mock.calls[0][1] as RequestInit).body as FormData
    expect(form.get('pdf_file')).toBe(pdfFile)
    expect(form.has('json_file')).toBe(false)
    expect(form.get('display_name')).toBe('Paper')
    fetchMock.mockRestore()
  })

  it('sends the non-null upload target fields for a new paper', async () => {
    const api = { get: vi.fn(), deleteRequest: vi.fn() }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ task_id: 't', document_id: 'doc', markdown_file_name: 'note.md', status: 'pending' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    )
    try {
      const pdfFile = new File(['%PDF-1.4'], 'paper.pdf', { type: 'application/pdf' })
      await paperReaderApi.uploadPaperReaderDocument({
        pdfFile,
        target: { folderId: 'folder-a', courseId: null },
      })
      const folderForm = (fetchMock.mock.calls[0][1] as RequestInit).body as FormData
      expect(folderForm.get('folder_id')).toBe('folder-a')
      expect(folderForm.has('course_id')).toBe(false)

      await paperReaderApi.uploadPaperReaderDocument({
        pdfFile,
        target: { folderId: null, courseId: 'course-1' },
      })
      const courseForm = (fetchMock.mock.calls[1][1] as RequestInit).body as FormData
      expect(courseForm.has('folder_id')).toBe(false)
      expect(courseForm.get('course_id')).toBe('course-1')

      await paperReaderApi.uploadPaperReaderDocument({
        pdfFile,
        target: { folderId: null, courseId: null },
      })
      const topLevelForm = (fetchMock.mock.calls[2][1] as RequestInit).body as FormData
      expect(topLevelForm.has('folder_id')).toBe(false)
      expect(topLevelForm.has('course_id')).toBe(false)
    } finally {
      fetchMock.mockRestore()
    }
  })

  it.each([
    [504, 'Gateway Time-out', '<html>timeout</html>', 'Backend unreachable (504 Gateway Time-out)'],
    [503, 'Service Unavailable', '<html>busy</html>', 'Server temporarily unavailable. Please try again.'],
    [400, 'Bad Request', 'unknown: detail: response.', 'unknown: detail: response.'],
  ] as const)('keeps the API message for a %i upload failure', async (status, statusText, body, message) => {
    const api = registerPaperReaderApi({} as never)
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status, statusText }))
    try {
      const pdfFile = new File(['%PDF'], 'paper.pdf')
      await expect(api.uploadPaperReaderDocument({ pdfFile })).rejects.toMatchObject({
        name: 'PaperReaderUploadError', statusCode: status, message,
      })
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('keeps file name mismatch suggestions on upload errors', async () => {
    const api = registerPaperReaderApi({} as never)
    const detail = { reason: 'file_name_mismatch', pdf_base_name: 'a', json_base_name: 'b', suggestions: ['a'] }
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ detail }), { status: 400 }),
    )
    try {
      const pdfFile = new File(['%PDF'], 'a.pdf')
      const jsonFile = new File(['{}'], 'b.json')
      await expect(api.uploadPaperReaderDocument({ pdfFile, jsonFile })).rejects.toMatchObject({
        message: 'PDF and JSON file names do not match.', detail,
      })
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('reads MinerU token status and saves the self-hosted token', async () => {
    const api = {
      get: vi.fn().mockResolvedValue({ api_token_configured: false, editable: true }),
      put: vi.fn().mockResolvedValue({ api_token_configured: true, editable: true }),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)

    await expect(paperReaderApi.getMinerUSettings()).resolves.toEqual({
      api_token_configured: false,
      editable: true,
    })
    await expect(paperReaderApi.saveMinerUSettings('secret-token')).resolves.toEqual({
      api_token_configured: true,
      editable: true,
    })

    expect(api.get).toHaveBeenCalledWith('/paper_reader/settings/mineru')
    expect(api.put).toHaveBeenCalledWith('/paper_reader/settings/mineru', { api_token: 'secret-token' })
  })

  it('retries a failed parse and clears the cached document list', async () => {
    const api = {
      get: vi.fn(),
      post: vi.fn().mockResolvedValue({ task_id: 'parse-task-2', status: 'pending' }),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    window.sessionStorage.setItem('paper-reader-api-cache:v4:documents:list', '[]')

    await expect(paperReaderApi.retryPaperReaderParse('doc/one')).resolves.toEqual({
      task_id: 'parse-task-2',
      status: 'pending',
    })

    expect(api.post).toHaveBeenCalledWith('/paper_reader/task/doc%2Fone/parse/retry')
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toBeNull()
  })

  it('locates legacy anchors without writing the workspace', async () => {
    const api = {
      get: vi.fn(),
      post: vi.fn().mockResolvedValue({ annotations: [{ id: 'a1', anchor: null }] }),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const annotations = [
      {
        id: 'a1',
        anchor: { start: { path: [0, 0], offset: 1 }, end: { path: [0, 0], offset: 4 } },
        blockIds: ['p1-b1'],
        selectedText: 'text',
        selectedHtml: '<p>text</p>',
        noteText: '',
        color: 'yellow' as const,
        createdAt: 1,
      },
    ]

    await expect(paperReaderApi.locatePaperReaderLensAnnotations('paper a', annotations)).resolves.toEqual({
      annotations: [{ id: 'a1', anchor: null }],
    })

    expect(api.post).toHaveBeenCalledWith('/paper_reader/task/paper%20a/lens-workspace/locate-annotations', {
      annotations,
    })
  })

  it('saves and undoes a highlight with the same group and paper upload time', async () => {
    const workspace = { notes: {}, annotations: [], board: [], handoff: { tags: [], remarks: '' } }
    const createdAt = '2026-01-01T00:00:00Z'
    const response = { version: 4, paper_created_at: createdAt, workspace, undone: false }
    const api = { put: vi.fn(), post: vi.fn().mockResolvedValue(response) }
    const reader = registerPaperReaderApi(api as never)

    await reader.savePaperReaderLensWorkspace('paper/a', 2, createdAt, workspace, 'group-1')
    expect(api.put).toHaveBeenCalledWith('/paper_reader/task/paper%2Fa/lens-workspace', {
      base_version: 2,
      paper_created_at: createdAt,
      workspace,
      undo_group_id: 'group-1',
    })
    await expect(reader.undoPaperReaderLensHighlights('paper/a', 'group-1', createdAt)).resolves.toEqual(response)
    expect(api.post).toHaveBeenCalledWith('/paper_reader/task/paper%2Fa/lens-workspace/undo', {
      undo_group_id: 'group-1',
      paper_created_at: createdAt,
    })
  })

  it('reads and saves the lens workspace with the paper upload time', async () => {
    const workspace = { notes: { 'p1-b1': 'note' }, annotations: [], board: [], handoff: { tags: [], remarks: '' } }
    const api = {
      get: vi.fn().mockResolvedValue({
        task_id: 'paper a',
        version: 2,
        workspace,
        paper_created_at: '2026-01-01T00:00:00Z',
      }),
      put: vi.fn().mockResolvedValue({
        task_id: 'paper a',
        version: 3,
        workspace,
        paper_created_at: '2026-01-01T00:00:00Z',
      }),
      deleteRequest: vi.fn(),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)

    await expect(paperReaderApi.getPaperReaderLensWorkspace('paper a')).resolves.toMatchObject({
      paper_created_at: '2026-01-01T00:00:00Z',
    })
    await expect(
      paperReaderApi.savePaperReaderLensWorkspace('paper a', 2, '2026-01-01T00:00:00Z', workspace),
    ).resolves.toMatchObject({ version: 3, paper_created_at: '2026-01-01T00:00:00Z' })

    expect(api.get).toHaveBeenCalledWith('/paper_reader/task/paper%20a/lens-workspace')
    expect(api.put).toHaveBeenCalledWith('/paper_reader/task/paper%20a/lens-workspace', {
      base_version: 2,
      paper_created_at: '2026-01-01T00:00:00Z',
      workspace,
    })
  })
})

describe('reorderPapers', () => {
  it('patches the task order and clears the cached paper list', async () => {
    window.sessionStorage.setItem(
      'paper-reader-api-cache:v4:documents:list',
      JSON.stringify([{ task_id: 'paper-a', created_at: '2026-01-01T00:00:00Z' }]),
    )
    const api = { patch: vi.fn().mockResolvedValue({ success: true }) }
    const paperReaderApi = registerPaperReaderApi(api as never)

    await expect(paperReaderApi.reorderPapers(['paper-b', 'paper-a'])).resolves.toEqual({ success: true })

    expect(api.patch).toHaveBeenCalledWith('/paper_reader/task/reorder', { task_ids: ['paper-b', 'paper-a'] })
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toBeNull()
  })
})

describe('paper folders', () => {
  it('lists, creates, updates, reorders and deletes paper folders', async () => {
    const folder = {
      id: 'folder-a',
      name: 'ML',
      sort_order: 0,
      is_collapsed: false,
      course_id: null,
      version: 1,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    }
    const renamed = { ...folder, name: 'ML 2', version: 2 }
    const reordered = [{ ...folder, sort_order: 1, version: 2 }]
    const api = {
      get: vi.fn().mockResolvedValue([folder]),
      post: vi.fn().mockResolvedValue(folder),
      patch: vi.fn().mockResolvedValue(renamed),
      put: vi.fn().mockResolvedValue(reordered),
      deleteRequest: vi.fn().mockResolvedValue({ success: true }),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)

    await expect(paperReaderApi.listPaperFolders()).resolves.toEqual([folder])
    expect(api.get).toHaveBeenCalledWith('/paper_reader/folders')

    await expect(
      paperReaderApi.createPaperFolder({ id: 'folder-b', name: 'NLP', courseId: 'course-1' }),
    ).resolves.toEqual(folder)
    expect(api.post).toHaveBeenCalledWith('/paper_reader/folders', {
      folder_id: 'folder-b',
      name: 'NLP',
      course_id: 'course-1',
    })

    await expect(
      paperReaderApi.updatePaperFolder('folder a', { base_version: 2, is_collapsed: true }),
    ).resolves.toEqual(renamed)
    expect(api.patch).toHaveBeenCalledWith('/paper_reader/folders/folder%20a', {
      base_version: 2,
      is_collapsed: true,
    })

    await expect(
      paperReaderApi.reorderPaperFolders([{ folder_id: 'folder-a', base_version: 2 }]),
    ).resolves.toEqual(reordered)
    expect(api.put).toHaveBeenCalledWith('/paper_reader/folders/order', {
      folders: [{ folder_id: 'folder-a', base_version: 2 }],
    })

    window.sessionStorage.setItem('paper-reader-api-cache:v4:documents:list', '[]')
    await expect(paperReaderApi.deletePaperFolder('folder a', 3)).resolves.toEqual({ success: true })
    expect(api.deleteRequest).toHaveBeenCalledWith('/paper_reader/folders/folder%20a?base_version=3')
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toBeNull()
  })
})

describe('movePapers', () => {
  const move = (index: number): PaperMove => ({
    task_id: `paper-${index}`,
    base_version: 1,
    folder_id: 'folder-a',
  })
  const placed = (task_id: string): PaperMoveResult => ({
    task_id,
    ok: true,
    folder_id: 'folder-a',
    course_id: null,
    placement_version: 2,
  })

  it('sends batches of 20 and clears the cached paper list when papers moved', async () => {
    window.sessionStorage.setItem(
      'paper-reader-api-cache:v4:documents:list',
      JSON.stringify([{ task_id: 'paper-0', created_at: '2026-01-01T00:00:00Z' }]),
    )
    const api = {
      post: vi.fn(async (_endpoint: string, body: { moves: PaperMove[] }) => ({
        results: body.moves.map((item) => placed(item.task_id)),
      })),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const moves = Array.from({ length: 45 }, (_, index) => move(index))

    const results = await paperReaderApi.movePapers(moves)

    expect(api.post).toHaveBeenCalledTimes(3)
    expect(api.post.mock.calls.map(([, body]) => body.moves.length)).toEqual([20, 20, 5])
    expect(api.post.mock.calls.every(([endpoint]) => endpoint === '/paper_reader/papers/move')).toBe(true)
    expect(results).toEqual(moves.map((item) => placed(item.task_id)))
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).toBeNull()
  })

  it('marks the remaining papers failed when a later batch fails', async () => {
    const api = {
      post: vi
        .fn()
        .mockImplementationOnce(async (_endpoint: string, body: { moves: PaperMove[] }) => ({
          results: body.moves.map((item) => placed(item.task_id)),
        }))
        .mockRejectedValueOnce(new Error('offline')),
    }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const moves = Array.from({ length: 25 }, (_, index) => move(index))

    const results = await paperReaderApi.movePapers(moves)

    expect(api.post).toHaveBeenCalledTimes(2)
    expect(results).toHaveLength(25)
    expect(results.slice(0, 20)).toEqual(moves.slice(0, 20).map((item) => placed(item.task_id)))
    expect(results.slice(20)).toEqual(
      moves.slice(20).map((item) => ({
        task_id: item.task_id,
        ok: false,
        error: 'failed',
        folder_id: null,
        course_id: null,
        placement_version: 0,
      })),
    )
  })

  it('throws the original error when no paper moved', async () => {
    window.sessionStorage.setItem(
      'paper-reader-api-cache:v4:documents:list',
      JSON.stringify([{ task_id: 'paper-0', created_at: '2026-01-01T00:00:00Z' }]),
    )
    const api = { post: vi.fn().mockRejectedValueOnce(new Error('offline')) }
    const paperReaderApi = registerPaperReaderApi(api as never)
    const moves = Array.from({ length: 25 }, (_, index) => move(index))

    await expect(paperReaderApi.movePapers(moves)).rejects.toThrow('offline')
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post.mock.calls[0][1]).toEqual({ moves: moves.slice(0, 20) })
    expect(window.sessionStorage.getItem('paper-reader-api-cache:v4:documents:list')).not.toBeNull()
  })
})
