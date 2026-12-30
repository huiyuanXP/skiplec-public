import type { ApiClient } from './client'
import { API_BASE_URL, authFetch } from './client'
import type {
  HtmlNoteItem,
  NoteBatchAction,
  NoteBatchResult,
  DeleteNoteResponse,
  AllPagesJson,
  NoteFolder,
  Course,
  NoteShareStatus,
  SharedImportResponse,
  SharedRebuildResponse,
  SharedPdfAttachmentResponse,
  SharedNote,
  MineruLayoutResponse,
  VideoManifestResponse,
  TrashEntry,
  TrashKind,
  NoteHighlightAnchorUpdate,
  NoteHighlightAnchorsResponse,
  NoteHighlightChangeResponse,
  NoteHighlightCreateInput,
  NoteHighlightCreateResponse,
  NoteHighlightsResponse,
  NoteHighlightUndoResponse,
  NoteHighlightUpdate,
  NoteHighlightUpdateResponse,
} from './types'
import { uploadFilePresigned, type PresignedUploadProgress } from './presignedUpload'

export interface NoteSearchResult {
  task_id: string
  file_name: string
  title: string
  snippet: string
  note_type: 'markdown' | 'html'
}

export interface NoteSearchRequest {
  q: string
  scope: 'file' | 'folder' | 'all'
  task_id?: string
  file_name?: string
  offset?: number
}

/** One hit of `GET /api/search`; which fields are present depends on `type`. */
export interface UnifiedSearchItem {
  type: 'note' | 'folder' | 'knowledge' | 'conversation' | 'paper' | 'course'
  id: string
  title: string
  snippet?: string
  task_id?: string
  file_name?: string
  note_type?: string
  course_id?: string | null
  course_name?: string | null
  folder_id?: string | null
  folder_name?: string | null
  folder_kind?: 'note' | 'paper'
  note_count?: number | null
  paper_count?: number | null
  note_id?: string | null
  note_kind?: 'note' | 'paper' | null
  message_count?: number
  kind?: string
  mastery?: number
  updated_at?: string | null
}

export interface UnifiedSearchGroup {
  type: UnifiedSearchItem['type']
  status: 'ok' | 'failed' | 'skipped'
  items: UnifiedSearchItem[]
  next_cursor: number | null
  index_status?: string
  unsupported_filters?: string[]
}

export interface UnifiedSearchRequest {
  q: string
  types?: string
  /** Course of the hit; the empty string means uncategorized. */
  course_id?: string
  /** Folder of the hit; the empty string means uncategorized. */
  folder_id?: string
  /** Only hits inside this note. */
  note_id?: string
  /** ISO 8601, inclusive. */
  modified_after?: string
  /** ISO 8601, exclusive. */
  modified_before?: string
  limit?: number
  cursors?: Record<string, number>
}

export function registerHtmlNotesApi(api: ApiClient) {
  return {
    searchNotes(request: NoteSearchRequest): Promise<{
      results: NoteSearchResult[]
      has_more: boolean
      index_status?: 'building' | 'ready'
      indexed_remaining?: number
    }> {
      const params = new URLSearchParams({ q: request.q, scope: request.scope, offset: String(request.offset ?? 0) })
      if (request.task_id) params.set('task_id', request.task_id)
      if (request.file_name) params.set('file_name', request.file_name)
      return api.get(`/html_notes/search?${params}`)
    },

    searchAll(request: UnifiedSearchRequest): Promise<{ query: string; limit: number; groups: UnifiedSearchGroup[] }> {
      const params = new URLSearchParams({ q: request.q })
      if (request.types) params.set('types', request.types)
      if (request.course_id !== undefined) params.set('course_id', request.course_id)
      if (request.folder_id !== undefined) params.set('folder_id', request.folder_id)
      if (request.note_id) params.set('note_id', request.note_id)
      if (request.modified_after) params.set('modified_after', request.modified_after)
      if (request.modified_before) params.set('modified_before', request.modified_before)
      if (request.limit) params.set('limit', String(request.limit))
      if (request.cursors && Object.keys(request.cursors).length) {
        params.set('cursors', JSON.stringify(request.cursors))
      }
      return api.get(`/search?${params}`)
    },

    listChatNoteIds(): Promise<Record<string, string | null>> {
      return api.get('/html_notes/chat-note-ids')
    },

    listHtmlNotes(): Promise<HtmlNoteItem[]> {
      return api.get('/html_notes/list')
    },

    deleteHtmlNote(taskId: string): Promise<DeleteNoteResponse> {
      return api.deleteRequest(`/html_notes/task/${taskId}`)
    },

    renameNote(
      taskId: string,
      newTitle: string,
    ): Promise<{ success: boolean; new_title: string; new_file_name: string }> {
      return api.patch(`/html_notes/task/${taskId}/title`, { new_title: newTitle })
    },

    /** Pins or unpins a note; pinned notes lead their course's sidebar list. */
    pinNote(taskId: string, pinned: boolean): Promise<{ success: boolean; pinned: boolean }> {
      return api.patch(`/html_notes/task/${taskId}/pin`, { pinned })
    },

    /** Copies a note with its materials into a new note titled "<title> (copy)" in the same folder and course. */
    duplicateNote(taskId: string): Promise<HtmlNoteItem> {
      return api.post(`/html_notes/task/${taskId}/duplicate`)
    },

    batchNotes(
      taskIds: string[],
      action: NoteBatchAction | 'restore',
      targetId?: string | null,
    ): Promise<{ results: NoteBatchResult[] }> {
      return api.post('/html_notes/batch', { task_ids: taskIds, action, target_id: targetId })
    },

    // --- Trash API ---

    listTrash(): Promise<TrashEntry[]> {
      return api.get('/html_notes/trash/')
    },

    restoreTrashItem(kind: TrashKind, id: string, name?: string): Promise<{ success: boolean }> {
      return api.post(`/html_notes/trash/${kind}/${encodeURIComponent(id)}/restore`, name === undefined ? {} : { name })
    },

    deleteTrashItem(kind: TrashKind, id: string): Promise<{ success: boolean }> {
      return api.deleteRequest(`/html_notes/trash/${kind}/${encodeURIComponent(id)}`)
    },

    emptyTrash(): Promise<{ success: boolean; purged: number }> {
      return api.deleteRequest('/html_notes/trash/')
    },

    // --- Folder API ---

    listFolders(): Promise<NoteFolder[]> {
      return api.get('/html_notes/folders/')
    },

    createFolder(name: string, sortOrder = 0, courseId: string | null = null): Promise<NoteFolder> {
      return api.post('/html_notes/folders/', { name, sort_order: sortOrder, course_id: courseId })
    },

    updateFolder(
      folderId: string,
      updates: { name?: string; sort_order?: number; is_collapsed?: boolean },
    ): Promise<NoteFolder> {
      return api.patch(`/html_notes/folders/${folderId}`, updates)
    },

    deleteFolder(folderId: string): Promise<{ success: boolean }> {
      return api.deleteRequest(`/html_notes/folders/${folderId}`)
    },

    moveNoteToFolder(taskId: string, folderId: string | null): Promise<{ success: boolean }> {
      return api.patch(`/html_notes/task/${taskId}/folder`, { folder_id: folderId })
    },

    // --- Course API ---

    listCourses(): Promise<Course[]> {
      return api.get('/html_notes/courses/')
    },

    createCourse(name: string, sortOrder = 0): Promise<Course> {
      return api.post('/html_notes/courses/', { name, sort_order: sortOrder })
    },

    updateCourse(courseId: string, updates: { name?: string; sort_order?: number }): Promise<Course> {
      return api.patch(`/html_notes/courses/${courseId}`, updates)
    },

    deleteCourse(courseId: string): Promise<{ success: boolean }> {
      return api.deleteRequest(`/html_notes/courses/${courseId}`)
    },

    /** Display order only; prerequisite edges are untouched. Returns the courses in their new order. */
    reorderCourses(courseIds: string[]): Promise<Course[]> {
      return api.put('/html_notes/courses/order', { course_ids: courseIds })
    },

    /** Replaces the prerequisite set; rejects self-loops (422), unknown courses (404) and cycles (409). */
    setCoursePrerequisites(courseId: string, prerequisiteIds: string[]): Promise<Course> {
      return api.put(`/html_notes/courses/${courseId}/prerequisites`, { prerequisite_ids: prerequisiteIds })
    },

    moveNoteToCourse(taskId: string, courseId: string | null): Promise<{ success: boolean }> {
      return api.patch(`/html_notes/task/${taskId}/course`, { course_id: courseId })
    },

    moveFolderToCourse(folderId: string, courseId: string | null): Promise<{ success: boolean }> {
      return api.patch(`/html_notes/folders/${folderId}/course`, { course_id: courseId })
    },

    reorderNotes(taskIds: string[]): Promise<{ success: boolean }> {
      return api.patch('/html_notes/reorder-notes', { task_ids: taskIds })
    },

    getAllPagesJson(taskId: string, folder: 'slides_img' | 'frames'): Promise<AllPagesJson | null> {
      return api.get(`/html_notes/task/${taskId}/file/${folder}/all_pages.json`)
    },

    getPdfManifest(
      taskId: string,
      options: RequestInit = {},
    ): Promise<Record<string, { original_name: string; hash_name: string; pages: number; aliases?: string[] }>> {
      return api.get(`/html_notes/task/${taskId}/pdf-manifest`, { signal: options.signal })
    },

    getVideoManifest(taskId: string): Promise<VideoManifestResponse> {
      return api.get(`/html_notes/task/${taskId}/video-manifest`)
    },

    getMineruLayout(taskId: string): Promise<MineruLayoutResponse> {
      return api.get(`/html_notes/task/${taskId}/mineru-layout`)
    },

    listNoteHighlights(taskId: string, options: RequestInit = {}): Promise<NoteHighlightsResponse> {
      return api.get(`/html_notes/task/${encodeURIComponent(taskId)}/highlights`, options)
    },

    createNoteHighlight(
      taskId: string,
      input: NoteHighlightCreateInput,
      options: RequestInit = {},
    ): Promise<NoteHighlightCreateResponse> {
      return api.post(`/html_notes/task/${encodeURIComponent(taskId)}/highlights`, input, options)
    },

    updateNoteHighlight(
      taskId: string,
      highlightId: string,
      changes: NoteHighlightUpdate,
      options: RequestInit = {},
    ): Promise<NoteHighlightUpdateResponse> {
      return api.patch(
        `/html_notes/task/${encodeURIComponent(taskId)}/highlights/${encodeURIComponent(highlightId)}`,
        changes,
        options,
      )
    },

    updateNoteHighlightAnchors(
      taskId: string,
      updates: NoteHighlightAnchorUpdate[],
      options: RequestInit = {},
    ): Promise<NoteHighlightAnchorsResponse> {
      return api.patch(`/html_notes/task/${encodeURIComponent(taskId)}/highlights/anchors`, { updates }, options)
    },

    deleteNoteHighlights(
      taskId: string,
      ids: string[],
      options: RequestInit = {},
    ): Promise<NoteHighlightChangeResponse> {
      return api.post(`/html_notes/task/${encodeURIComponent(taskId)}/highlights/delete`, { ids }, options)
    },

    undoNoteHighlights(taskId: string, groupId: string, options: RequestInit = {}): Promise<NoteHighlightUndoResponse> {
      return api.post(`/html_notes/task/${encodeURIComponent(taskId)}/highlights/undo`, { group_id: groupId }, options)
    },

    async getMarkdownContent(taskId: string, fileName: string): Promise<string> {
      const url = `${API_BASE_URL}/html_notes/task/${taskId}/markdown/${encodeURIComponent(fileName)}`
      const response = await authFetch(url)
      return response.text()
    },

    listShares(): Promise<NoteShareStatus[]> {
      return api.get('/html_notes/shares')
    },

    getShareStatus(taskId: string): Promise<NoteShareStatus> {
      return api.get(`/html_notes/task/${encodeURIComponent(taskId)}/share`)
    },

    createShare(taskId: string, durationDays: number, shareId?: string): Promise<NoteShareStatus> {
      return api.post(`/html_notes/task/${encodeURIComponent(taskId)}/share`, {
        duration_days: durationDays,
        share_id: shareId,
      })
    },

    disableShare(taskId: string, shareId: string): Promise<{ success: boolean }> {
      return api.deleteRequest(`/html_notes/task/${encodeURIComponent(taskId)}/share`, {
        share_id: shareId,
      })
    },

    getSharedNote(shareId: string, signal?: AbortSignal): Promise<SharedNote> {
      return api.get(`/html_notes/shared/${shareId}`, { signal })
    },

    importSharedNote(shareId: string): Promise<SharedImportResponse> {
      return api.post(`/html_notes/shared/${shareId}/import`)
    },

    async attachSharedPdf(
      taskId: string,
      file: File,
      onProgress?: (percent: number) => void,
    ): Promise<SharedPdfAttachmentResponse> {
      const uploaded = await uploadFilePresigned(file, taskId, (progress: PresignedUploadProgress) =>
        onProgress?.(Math.round(progress.percent * 0.95)),
      )
      const result = await api.post<SharedPdfAttachmentResponse>(`/html_notes/task/${taskId}/shared-media/pdf`, {
        s3_key: uploaded.s3Key,
        original_name: uploaded.filename,
      })
      onProgress?.(100)
      return result
    },

    rebuildSharedMedia(taskId: string): Promise<SharedRebuildResponse> {
      return api.post(`/html_notes/task/${taskId}/shared-media/rebuild`)
    },
  }
}
