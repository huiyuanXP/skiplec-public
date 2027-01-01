import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginDocumentSummary } from '@/services/api/pluginsApi'

const { api, downloadTextFile } = vi.hoisted(() => ({
  api: {
    listPluginDocuments: vi.fn(),
    exportPluginDocument: vi.fn(),
    deletePluginDocument: vi.fn(),
  },
  downloadTextFile: vi.fn(),
}))

vi.mock('@/services/api', () => ({ apiService: api }))
vi.mock('@/lib/imageActions', () => ({ downloadTextFile }))

import { deletePluginDocuments, exportPluginDocuments, loadAllPluginDocuments } from './pluginDocuments'

function summary(id: string, title = id): PluginDocumentSummary {
  return {
    id,
    plugin_id: 'cheatsheet',
    collection: 'cards',
    key: id,
    title,
    links: [],
    version: 1,
    size: 10,
    created_at: '2026-12-20T10:00:00Z',
    updated_at: '2026-12-20T10:00:00Z',
  }
}

function notFound(): Error & { statusCode: number } {
  return Object.assign(new Error('Plugin document not found'), { statusCode: 404 })
}

describe('loadAllPluginDocuments', () => {
  beforeEach(() => vi.clearAllMocks())

  it('walks every page by limit and offset and keeps one copy of each id', async () => {
    const first = Array.from({ length: 200 }, (_, index) => summary(`d${index}`))
    api.listPluginDocuments
      .mockResolvedValueOnce({ documents: first, total: 201 })
      .mockResolvedValueOnce({ documents: [summary('d199'), summary('d200')], total: 201 })

    const documents = await loadAllPluginDocuments('cheatsheet')

    expect(api.listPluginDocuments.mock.calls).toEqual([
      [{ plugin_id: 'cheatsheet', limit: 200, offset: 0 }],
      [{ plugin_id: 'cheatsheet', limit: 200, offset: 200 }],
    ])
    expect(documents).toHaveLength(201)
    expect(documents.at(-1)?.id).toBe('d200')
  })

  it('stops when a short page still reports a larger total', async () => {
    api.listPluginDocuments.mockResolvedValueOnce({ documents: [summary('only')], total: 5 }).mockResolvedValueOnce({
      documents: [],
      total: 5,
    })

    const documents = await loadAllPluginDocuments('cheatsheet')

    expect(documents.map((document) => document.id)).toEqual(['only'])
    expect(api.listPluginDocuments).toHaveBeenCalledTimes(2)
  })
})

describe('exportPluginDocuments', () => {
  beforeEach(() => vi.clearAllMocks())

  it('downloads a single document with the server file name and media type', async () => {
    api.exportPluginDocument.mockResolvedValueOnce({
      file_name: 'Alpha.md',
      media_type: 'text/markdown',
      content: '# Alpha\n\nbody',
    })

    await exportPluginDocuments([summary('a', 'Alpha')], 'Plugin title')

    expect(api.exportPluginDocument).toHaveBeenCalledWith('a', 'markdown')
    expect(downloadTextFile).toHaveBeenCalledWith('# Alpha\n\nbody', 'Alpha.md', 'text/markdown')
  })

  it('merges several documents into one Markdown file headed by each title', async () => {
    api.exportPluginDocument
      .mockResolvedValueOnce({ file_name: 'a.md', media_type: 'text/markdown', content: 'body a\n' })
      .mockResolvedValueOnce({ file_name: 'b.md', media_type: 'text/markdown', content: 'body b' })

    await exportPluginDocuments([summary('a', 'Alpha'), summary('b', 'Beta')], 'Plugin title')

    expect(downloadTextFile).toHaveBeenCalledWith(
      '# Alpha\n\nbody a\n\n# Beta\n\nbody b\n',
      'Plugin title.md',
      'text/markdown',
    )
  })

  it('downloads nothing when any document in a merged export fails', async () => {
    api.exportPluginDocument
      .mockResolvedValueOnce({ file_name: 'a.md', media_type: 'text/markdown', content: 'body a' })
      .mockRejectedValueOnce(new Error('document vanished'))

    await expect(exportPluginDocuments([summary('a'), summary('b')], 'Plugin title')).rejects.toThrow(
      'document vanished',
    )
    expect(downloadTextFile).not.toHaveBeenCalled()
  })
})

describe('deletePluginDocuments', () => {
  beforeEach(() => vi.clearAllMocks())

  it('deletes one by one and counts a 404 as deleted', async () => {
    api.deletePluginDocument.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(notFound())

    const result = await deletePluginDocuments(['a', 'b'])

    expect(api.deletePluginDocument.mock.calls).toEqual([['a'], ['b']])
    expect(result).toEqual({ deleted: ['a', 'b'], failed: [], firstFailure: null })
  })

  it('keeps trying after a failure and reports the ids that remain', async () => {
    const failure = new Error('permission denied')
    api.deletePluginDocument
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ success: true })
      .mockRejectedValueOnce(new Error('second failure'))

    const result = await deletePluginDocuments(['a', 'b', 'c'])

    expect(api.deletePluginDocument).toHaveBeenCalledTimes(3)
    expect(result.deleted).toEqual(['b'])
    expect(result.failed).toEqual(['a', 'c'])
    expect(result.firstFailure).toBe(failure)
  })
})
