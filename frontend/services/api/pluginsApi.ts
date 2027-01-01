import type {
  OperationInput,
  PluginDocumentContent,
  PluginDocumentExport,
  PluginDocumentList,
  PluginList,
  PluginView,
} from '@skiplec/client'
import type { ApiClient } from './client'

export type {
  PluginDocumentContent,
  PluginDocumentExport,
  PluginDocumentList,
  PluginDocumentSummary,
  PluginList,
  PluginView,
} from '@skiplec/client'
export type UninstalledPlugin = PluginList['uninstalled'][number]

export function registerPluginsApi(api: ApiClient) {
  return {
    /** Installed plugins with this account's settings, and uninstalled ones whose documents remain. */
    listPlugins(): Promise<PluginList> {
      return api.post('/operations/plugin.list', {})
    },

    setPluginEnabled(pluginId: string, enabled: boolean): Promise<PluginView> {
      return api.post('/operations/plugin.set_enabled', { plugin_id: pluginId, enabled })
    },

    retryPluginEvents(pluginId: string): Promise<{ retried: number }> {
      return api.post('/operations/plugin.retry_events', { plugin_id: pluginId })
    },

    listPluginDocuments(
      input: OperationInput<'plugin_document.list'>,
      options: RequestInit = {},
    ): Promise<PluginDocumentList> {
      return api.post('/operations/plugin_document.list', input, options)
    },

    getPluginDocument(documentId: string, options: RequestInit = {}): Promise<PluginDocumentContent> {
      return api.post('/operations/plugin_document.get', { document_id: documentId }, options)
    },

    exportPluginDocument(documentId: string, format: 'markdown' | 'json'): Promise<PluginDocumentExport> {
      return api.post('/operations/plugin_document.export', { document_id: documentId, format })
    },

    /** Moves the document to Trash. */
    deletePluginDocument(documentId: string): Promise<{ success: boolean }> {
      return api.post('/operations/plugin_document.delete', { document_id: documentId })
    },
  }
}
