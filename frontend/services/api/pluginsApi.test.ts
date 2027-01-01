import { describe, expect, it, vi } from 'vitest'
import { registerPluginsApi } from './pluginsApi'

describe('plugins API', () => {
  it('sends every plugin operation to its path with its request body and options', async () => {
    const client = { post: vi.fn().mockResolvedValue({}) }
    const api = registerPluginsApi(client as never)
    const signal = new AbortController().signal

    await api.listPlugins()
    await api.setPluginEnabled('alpha', false)
    await api.retryPluginEvents('alpha')
    await api.listPluginDocuments({ plugin_id: 'alpha', limit: 50, offset: 0 }, { signal })
    await api.getPluginDocument('doc-1', { signal })
    await api.exportPluginDocument('doc-1', 'json')
    await api.deletePluginDocument('doc-1')

    expect(client.post.mock.calls).toEqual([
      ['/operations/plugin.list', {}],
      ['/operations/plugin.set_enabled', { plugin_id: 'alpha', enabled: false }],
      ['/operations/plugin.retry_events', { plugin_id: 'alpha' }],
      ['/operations/plugin_document.list', { plugin_id: 'alpha', limit: 50, offset: 0 }, { signal }],
      ['/operations/plugin_document.get', { document_id: 'doc-1' }, { signal }],
      ['/operations/plugin_document.export', { document_id: 'doc-1', format: 'json' }],
      ['/operations/plugin_document.delete', { document_id: 'doc-1' }],
    ])
  })
})
