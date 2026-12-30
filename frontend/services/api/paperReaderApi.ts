import type { ApiClient } from './client'
import { API_BASE_URL, ApiError, authFetch } from './client'
import type {
  DeleteNoteResponse,
  MinerUSettingsResponse,
  MineruLayoutResponse,
  PaperFolder,
  PaperMove,
  PaperMoveResult,
  PaperReaderDocumentItem,
  PaperReaderPdfExportRequest,
  PaperReaderParseRetryResponse,
  PaperReaderTranslationDeleted,
  PaperReaderTranslationRequest,
  PaperReaderTranslationResponse,
  PaperReaderTranslationOptionsResponse,
  PaperReaderTranslationRetranslateRequest,
  PaperReaderUploadNameMismatchDetail,
  PaperReaderUploadResponse,
  PaperUploadTarget,
  RenameNoteResponse,
} from './types'
import { PaperReaderUploadError } from './types'
import type {
  PaperReaderLegacySelectionAnnotation,
  PaperReaderLensWorkspace,
  PaperReaderSelectionAnnotation,
} from '../../lib/paperReaderLensWorkspace'

export interface PaperReaderLensWorkspaceResponse {
  task_id: string
  version: number
  workspace: PaperReaderLensWorkspace
  /** Upload time of the paper the workspace belongs to; `""` when its metadata has none. */
  paper_created_at: string
}

export interface PaperReaderLensUndoResponse extends PaperReaderLensWorkspaceResponse {
  undone: boolean
}

export interface PaperReaderLensLocatedAnnotationsResponse {
  annotations: PaperReaderSelectionAnnotation[]
}

export interface PaperReaderAnnotationsOverview {
  papers: Array<{
    task_id: string
    file_name: string
    title: string
    annotations: PaperReaderSelectionAnnotation[]
    notes: Record<string, string>
  }>
}

const PAPER_READER_API_CACHE_PREFIX = 'paper-reader-api-cache:v4:'
const PAPER_READER_DOCUMENT_LIST_CACHE_KEY = 'documents:list'
const PAPER_MOVE_CHUNK_SIZE = 20

function readSessionCache<T>(key: string): T | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.sessionStorage.getItem(`${PAPER_READER_API_CACHE_PREFIX}${key}`)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

function writeSessionCache<T>(key: string, value: T): T {
  if (typeof window === 'undefined') return value
  try {
    window.sessionStorage.setItem(`${PAPER_READER_API_CACHE_PREFIX}${key}`, JSON.stringify(value))
  } catch {
    // Cache quota should not block Paper Reader loading.
  }
  return value
}

function clearPaperReaderDocumentListCache(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(`${PAPER_READER_API_CACHE_PREFIX}${PAPER_READER_DOCUMENT_LIST_CACHE_KEY}`)
  } catch {
    // Cache cleanup should not block mutations.
  }
}

function clearPaperReaderDocumentCache(taskId: string): void {
  if (typeof window === 'undefined') return
  const taskMarker = `:${taskId}`
  try {
    clearPaperReaderDocumentListCache()
    for (let index = window.sessionStorage.length - 1; index >= 0; index -= 1) {
      const key = window.sessionStorage.key(index)
      if (
        key?.startsWith(PAPER_READER_API_CACHE_PREFIX) &&
        (key.endsWith(taskMarker) || key.includes(`${taskMarker}:`))
      ) {
        window.sessionStorage.removeItem(key)
      }
    }
  } catch {
    // Cache cleanup should not block deletion.
  }
}

async function exportPaperReaderBlob(endpoint: 'html' | 'pdf', request: PaperReaderPdfExportRequest): Promise<Blob> {
  const response = await authFetch(`${API_BASE_URL}/paper_reader/export/${endpoint}`, {
    method: 'POST',
    body: JSON.stringify(request),
    headers: { 'Content-Type': 'application/json' },
  })
  return response.blob()
}

function readCachedPaperReaderDocumentList(): PaperReaderDocumentItem[] | null {
  const cached = readSessionCache<unknown>(PAPER_READER_DOCUMENT_LIST_CACHE_KEY)
  if (
    !Array.isArray(cached) ||
    !cached.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { created_at?: unknown }).created_at === 'string',
    )
  ) {
    return null
  }
  return cached as PaperReaderDocumentItem[]
}

/** True when a session-cached paper list has upload times, so the next list read answers from it. */
export function hasPaperReaderDocumentListCache(): boolean {
  return readCachedPaperReaderDocumentList() !== null
}

export function registerPaperReaderApi(api: ApiClient) {
  return {
    listPaperReaderDocuments(
      options: {
        force?: boolean
        onBackgroundRefresh?: (items: PaperReaderDocumentItem[]) => void
      } = {},
    ): Promise<PaperReaderDocumentItem[]> {
      const cached = readCachedPaperReaderDocumentList()
      if (cached && !options.force) {
        void api
          .get<PaperReaderDocumentItem[]>('/paper_reader/list')
          .then((items) => {
            writeSessionCache(PAPER_READER_DOCUMENT_LIST_CACHE_KEY, items)
            options.onBackgroundRefresh?.(items)
          })
          .catch(() => undefined)
        return Promise.resolve(cached)
      }
      return api
        .get<PaperReaderDocumentItem[]>('/paper_reader/list')
        .then((items) => writeSessionCache(PAPER_READER_DOCUMENT_LIST_CACHE_KEY, items))
    },

    async uploadPaperReaderDocument({
      pdfFile,
      jsonFile,
      displayName,
      target,
    }: {
      pdfFile: File
      jsonFile?: File | null
      displayName?: string
      target?: PaperUploadTarget
    }): Promise<PaperReaderUploadResponse> {
      const formData = new FormData()
      formData.append('pdf_file', pdfFile)
      if (jsonFile) {
        formData.append('json_file', jsonFile)
      }
      if (displayName?.trim()) {
        formData.append('display_name', displayName.trim())
      }
      if (target?.folderId != null) {
        formData.append('folder_id', target.folderId)
      }
      if (target?.courseId != null) {
        formData.append('course_id', target.courseId)
      }

      let payload: PaperReaderUploadResponse
      try {
        const response = await authFetch(`${API_BASE_URL}/paper_reader/upload`, { method: 'POST', body: formData })
        payload = (await response.json()) as PaperReaderUploadResponse
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        const detail = error.detail as PaperReaderUploadNameMismatchDetail | undefined
        const mismatch = detail?.reason === 'file_name_mismatch' ? detail : undefined
        const message = mismatch ? 'PDF and JSON file names do not match.' : error.message
        throw new PaperReaderUploadError(message, error.statusCode, mismatch)
      }

      clearPaperReaderDocumentListCache()
      return payload
    },

    async retryPaperReaderParse(taskId: string): Promise<PaperReaderParseRetryResponse> {
      const response = await api.post<PaperReaderParseRetryResponse>(
        `/paper_reader/task/${encodeURIComponent(taskId)}/parse/retry`,
      )
      clearPaperReaderDocumentListCache()
      return response
    },

    async renamePaperReaderDocument(taskId: string, newTitle: string): Promise<RenameNoteResponse> {
      const response = await api.patch<RenameNoteResponse>(`/paper_reader/task/${encodeURIComponent(taskId)}/title`, {
        new_title: newTitle,
      })
      clearPaperReaderDocumentListCache()
      return response
    },

    listPaperFolders(): Promise<PaperFolder[]> {
      return api.get<PaperFolder[]>('/paper_reader/folders')
    },

    createPaperFolder(folder: { id: string; name: string; courseId: string | null }): Promise<PaperFolder> {
      return api.post<PaperFolder>('/paper_reader/folders', {
        folder_id: folder.id,
        name: folder.name,
        course_id: folder.courseId,
      })
    },

    updatePaperFolder(
      folderId: string,
      update: { base_version: number; name?: string; is_collapsed?: boolean },
    ): Promise<PaperFolder> {
      return api.patch<PaperFolder>(`/paper_reader/folders/${encodeURIComponent(folderId)}`, update)
    },

    reorderPaperFolders(folders: { folder_id: string; base_version: number }[]): Promise<PaperFolder[]> {
      return api.put<PaperFolder[]>('/paper_reader/folders/order', { folders })
    },

    async deletePaperFolder(folderId: string, baseVersion: number): Promise<{ success: boolean }> {
      const response = await api.deleteRequest<{ success: boolean }>(
        `/paper_reader/folders/${encodeURIComponent(folderId)}?base_version=${baseVersion}`,
      )
      clearPaperReaderDocumentListCache()
      return response
    },

    /**
     * Sends moves in batches of 20. When a later batch fails, the remaining papers are
     * reported as `failed`; when no paper has moved at all, the request error is thrown.
     */
    async movePapers(moves: PaperMove[]): Promise<PaperMoveResult[]> {
      const results: PaperMoveResult[] = []
      for (let start = 0; start < moves.length; start += PAPER_MOVE_CHUNK_SIZE) {
        try {
          const response = await api.post<{ results: PaperMoveResult[] }>('/paper_reader/papers/move', {
            moves: moves.slice(start, start + PAPER_MOVE_CHUNK_SIZE),
          })
          results.push(...response.results)
        } catch (error) {
          if (!results.some((result) => result.ok)) throw error
          for (const move of moves.slice(start)) {
            results.push({
              task_id: move.task_id,
              ok: false,
              error: 'failed',
              folder_id: null,
              course_id: null,
              placement_version: 0,
            })
          }
          break
        }
      }
      if (results.some((result) => result.ok)) clearPaperReaderDocumentListCache()
      return results
    },

    getPaperReaderLensWorkspace(taskId: string): Promise<PaperReaderLensWorkspaceResponse> {
      return api.get<PaperReaderLensWorkspaceResponse>(
        `/paper_reader/task/${encodeURIComponent(taskId)}/lens-workspace`,
      )
    },

    /**
     * Saves the whole workspace; a 409 `ApiError` means `paperCreatedAt` no longer matches the paper
     * or `baseVersion` is no longer the stored version.
     */
    savePaperReaderLensWorkspace(
      taskId: string,
      baseVersion: number,
      paperCreatedAt: string,
      workspace: PaperReaderLensWorkspace,
      undoGroupId?: string,
    ): Promise<PaperReaderLensWorkspaceResponse> {
      return api.put<PaperReaderLensWorkspaceResponse>(
        `/paper_reader/task/${encodeURIComponent(taskId)}/lens-workspace`,
        { base_version: baseVersion, paper_created_at: paperCreatedAt, workspace, undo_group_id: undoGroupId },
      )
    },

    undoPaperReaderLensHighlights(
      taskId: string,
      undoGroupId: string,
      paperCreatedAt: string,
    ): Promise<PaperReaderLensUndoResponse> {
      return api.post<PaperReaderLensUndoResponse>(
        `/paper_reader/task/${encodeURIComponent(taskId)}/lens-workspace/undo`,
        { undo_group_id: undoGroupId, paper_created_at: paperCreatedAt },
      )
    },

    /** Locates old-format anchors of browser-kept annotations without writing the workspace. */
    locatePaperReaderLensAnnotations(
      taskId: string,
      annotations: PaperReaderLegacySelectionAnnotation[],
    ): Promise<PaperReaderLensLocatedAnnotationsResponse> {
      return api.post<PaperReaderLensLocatedAnnotationsResponse>(
        `/paper_reader/task/${encodeURIComponent(taskId)}/lens-workspace/locate-annotations`,
        { annotations },
      )
    },

    listPaperReaderAnnotations(): Promise<PaperReaderAnnotationsOverview> {
      return api.get<PaperReaderAnnotationsOverview>('/paper_reader/lens-annotations')
    },

    async reorderPapers(taskIds: string[]): Promise<{ success: boolean }> {
      const response = await api.patch<{ success: boolean }>('/paper_reader/task/reorder', { task_ids: taskIds })
      clearPaperReaderDocumentListCache()
      return response
    },

    async deletePaperReaderDocument(taskId: string): Promise<DeleteNoteResponse> {
      const response = await api.deleteRequest<DeleteNoteResponse>(`/paper_reader/task/${encodeURIComponent(taskId)}`)
      clearPaperReaderDocumentCache(taskId)
      return response
    },

    async getPaperReaderPdfManifest(
      taskId: string,
    ): Promise<Record<string, { original_name: string; hash_name: string; pages: number }>> {
      const cacheKey = `pdf-manifest:${taskId}`
      const cached =
        readSessionCache<Record<string, { original_name: string; hash_name: string; pages: number }>>(cacheKey)
      if (cached) return cached
      return writeSessionCache(cacheKey, await api.get(`/paper_reader/task/${taskId}/pdf-manifest`))
    },

    async getPaperReaderMineruLayout(taskId: string): Promise<MineruLayoutResponse> {
      const cacheKey = `mineru-layout:${taskId}`
      const cached = readSessionCache<MineruLayoutResponse>(cacheKey)
      if (cached) return cached
      return writeSessionCache(cacheKey, await api.get(`/paper_reader/task/${taskId}/mineru-layout`))
    },

    async getPaperReaderMarkdownContent(taskId: string, fileName: string): Promise<string> {
      const cacheKey = `markdown:${taskId}:${fileName}`
      const cached = readSessionCache<string>(cacheKey)
      if (cached !== null) return cached
      const url = `${API_BASE_URL}/paper_reader/task/${taskId}/markdown/${fileName}`
      const response = await authFetch(url)
      return writeSessionCache(cacheKey, await response.text())
    },

    getPaperReaderTranslations(taskId: string, fileName: string): Promise<PaperReaderTranslationResponse> {
      const params = new URLSearchParams({ file_name: fileName })
      return api.get<PaperReaderTranslationResponse>(`/paper_reader/task/${taskId}/translations?${params.toString()}`)
    },

    generatePaperReaderTranslations(
      taskId: string,
      request: PaperReaderTranslationRequest,
      options?: { signal?: AbortSignal },
    ): Promise<PaperReaderTranslationResponse> {
      return api.post<PaperReaderTranslationResponse>(`/paper_reader/task/${taskId}/translations/generate`, request, {
        signal: options?.signal,
      })
    },

    retranslatePaperReaderBlock(
      taskId: string,
      request: PaperReaderTranslationRetranslateRequest,
    ): Promise<PaperReaderTranslationResponse> {
      return api.post<PaperReaderTranslationResponse>(
        `/paper_reader/task/${encodeURIComponent(taskId)}/translations/retranslate`,
        request,
      )
    },

    deletePaperReaderTranslations(taskId: string, fileName: string): Promise<PaperReaderTranslationDeleted> {
      const params = new URLSearchParams({ file_name: fileName })
      return api.deleteRequest(`/paper_reader/task/${encodeURIComponent(taskId)}/translations?${params.toString()}`)
    },

    getPaperReaderTranslationOptions(): Promise<PaperReaderTranslationOptionsResponse> {
      return api.get<PaperReaderTranslationOptionsResponse>('/paper_reader/settings/translation-options')
    },

    savePaperReaderTranslationOptions(
      options: Partial<PaperReaderTranslationOptionsResponse>,
    ): Promise<PaperReaderTranslationOptionsResponse> {
      return api.put<PaperReaderTranslationOptionsResponse>('/paper_reader/settings/translation-options', options)
    },

    getMinerUSettings(): Promise<MinerUSettingsResponse> {
      return api.get<MinerUSettingsResponse>('/paper_reader/settings/mineru')
    },

    saveMinerUSettings(apiToken: string): Promise<MinerUSettingsResponse> {
      return api.put<MinerUSettingsResponse>('/paper_reader/settings/mineru', { api_token: apiToken })
    },

    exportPaperReaderHtml(request: PaperReaderPdfExportRequest): Promise<Blob> {
      return exportPaperReaderBlob('html', request)
    },

    exportPaperReaderPdf(request: PaperReaderPdfExportRequest): Promise<Blob> {
      return exportPaperReaderBlob('pdf', request)
    },
  }
}
