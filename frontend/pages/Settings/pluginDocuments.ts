import { downloadTextFile } from '@/lib/imageActions'
import { apiService } from '@/services/api'
import type { PluginDocumentSummary } from '@/services/api/pluginsApi'
import { readBatchError } from '@/services/noteBatch'

const PAGE_SIZE = 200

export interface PluginDocumentDeleteResult {
  deleted: string[]
  failed: string[]
  firstFailure: unknown
}

/** Load every document of one plugin, 200 per page, deduplicated by id. */
export async function loadAllPluginDocuments(pluginId: string): Promise<PluginDocumentSummary[]> {
  const byId = new Map<string, PluginDocumentSummary>()
  let offset = 0
  for (;;) {
    const page = await apiService.listPluginDocuments({ plugin_id: pluginId, limit: PAGE_SIZE, offset })
    for (const document of page.documents) {
      if (!byId.has(document.id)) byId.set(document.id, document)
    }
    offset += page.documents.length
    if (page.documents.length === 0 || offset >= page.total) return [...byId.values()]
  }
}

/** Download one document under the server's file name, or all of them as one Markdown file. */
export async function exportPluginDocuments(
  documents: readonly PluginDocumentSummary[],
  fileTitle: string,
): Promise<void> {
  if (documents.length === 0) return
  if (documents.length === 1) {
    const exported = await apiService.exportPluginDocument(documents[0].id, 'markdown')
    downloadTextFile(exported.content, exported.file_name, exported.media_type)
    return
  }
  // Every export resolves before the download starts, so a failure leaves no partial file.
  const sections = await Promise.all(
    documents.map(async (document) => {
      const exported = await apiService.exportPluginDocument(document.id, 'markdown')
      const body = exported.content.trim()
      return body ? `# ${document.title}\n\n${body}` : `# ${document.title}`
    }),
  )
  downloadTextFile(`${sections.join('\n\n')}\n`, `${fileTitle}.md`, 'text/markdown')
}

/** Delete documents one by one; a 404 means the document is already gone. */
export async function deletePluginDocuments(ids: readonly string[]): Promise<PluginDocumentDeleteResult> {
  const deleted: string[] = []
  const failed: string[] = []
  let firstFailure: unknown = null
  for (const id of ids) {
    try {
      await apiService.deletePluginDocument(id)
      deleted.push(id)
    } catch (error) {
      if (readBatchError(error).status === 404) {
        deleted.push(id)
        continue
      }
      failed.push(id)
      firstFailure ??= error
    }
  }
  return { deleted, failed, firstFailure }
}
