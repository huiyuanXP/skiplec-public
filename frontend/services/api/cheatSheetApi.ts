import { API_BASE_URL, authFetch, type ApiClient } from './client'

export type CheatSheetScopeType = 'note' | 'course'

export interface CheatSheetScope {
  type: CheatSheetScopeType
  id: string
}

export interface CheatSheetSummary {
  id: string
  scope_type: CheatSheetScopeType
  scope_id: string
  title: string
  model: string
  created_at: string
  total_tokens: number
  note_count: number
  /** Knowledge points of the user that appear in the scope's notes and shaped the sheet. */
  point_count: number
  /** Well-mastered points left out because one sheet holds a bounded number of points. */
  omitted_points: number
  /** False when none of the user's knowledge points appear in the notes. */
  personalized: boolean
  /** True when notes were cut to fit the source budget. */
  sources_truncated: boolean
}

export interface CheatSheet extends CheatSheetSummary {
  markdown: string
}

/** The queued generation task; follow it with `getTaskStatus(task_id)`, its `result.sheet_id` names the sheet. */
export interface CheatSheetGeneration {
  task_id: string
  status: string
  /** True when an in-flight task for the same note or course and model was returned. */
  existing: boolean
}

export interface CheatSheetDownload {
  blob: Blob
  /** The file name the server chose for the Markdown attachment. */
  fileName: string
}

export function parseDownloadFileName(header: string | null, fallback: string): string {
  if (!header) return fallback
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1].trim())
    } catch {
      // Fall through to the ASCII fallback.
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header)
  return plain?.[1]?.trim() || fallback
}

export function registerCheatSheetApi(api: ApiClient) {
  return {
    listCheatSheets(scope: CheatSheetScope): Promise<CheatSheetSummary[]> {
      const query = new URLSearchParams({ scope_type: scope.type, scope_id: scope.id })
      return api.get(`/cheatsheets?${query.toString()}`)
    },

    getCheatSheet(sheetId: string): Promise<CheatSheet> {
      return api.get(`/cheatsheets/${encodeURIComponent(sheetId)}`)
    },

    /** Queues the generation task (202); a request already in flight answers with that task. */
    startCheatSheetGeneration(
      scope: CheatSheetScope,
      model?: { model: string; provider?: string },
    ): Promise<CheatSheetGeneration> {
      return api.post('/cheatsheets', { scope, ...(model?.model ? model : {}) })
    },

    deleteCheatSheet(sheetId: string): Promise<{ success: boolean }> {
      return api.deleteRequest(`/cheatsheets/${encodeURIComponent(sheetId)}`)
    },

    async downloadCheatSheet(sheetId: string): Promise<CheatSheetDownload> {
      const response = await authFetch(`${API_BASE_URL}/cheatsheets/${encodeURIComponent(sheetId)}/download`)
      const fallback = `cheatsheet-${sheetId}.md`
      return {
        blob: await response.blob(),
        fileName: parseDownloadFileName(response.headers.get('content-disposition'), fallback),
      }
    },
  }
}
