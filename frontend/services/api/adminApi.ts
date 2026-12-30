import type { ApiClient } from './client'

interface AdminNoteItem {
  id: string
  user: string
  type: string
  status: string
  model: string
  original_filename: string
  short_id: string | null
  display_name: string | null
  created_at: string
  updated_at: string
  error_message: string | null
}

export interface AdminNotesResponse {
  notes: AdminNoteItem[]
  total: number
  page: number
  page_size: number
}

export interface AdminNoteContent {
  content: string
  format: 'markdown' | 'html'
}

export interface AdminMaterialItem {
  name: string
  size: number
  last_modified: string
  url: string | null
}

export interface AdminMaterialsResponse {
  materials: AdminMaterialItem[]
}

export interface AdminUserItem {
  username: string
  role: string
  token_balance: number
  task_count: number
  created_at: string
  last_active: string
}

export interface AdminUsersResponse {
  users: AdminUserItem[]
  total: number
  page: number
  page_size: number
}

export interface AdminTransactionItem {
  id: number
  amount: number
  transaction_type: string
  description: string | null
  model: string | null
  prompt_tokens: number | null
  completion_tokens: number | null
  created_at: string
}

export interface AdminTransactionsResponse {
  transactions: AdminTransactionItem[]
  total: number
  page: number
  page_size: number
}

interface AdminTaskTokenUsage {
  matched: boolean
  transaction_type: string | null
  cost: number
  prompt_tokens: number | null
  completion_tokens: number | null
  total_tokens: number | null
  model: string | null
  created_at: string | null
}

interface AdminWorkflowTaskItem {
  task_id: string
  task_type: 'slides' | 'recording' | 'note_generation' | string
  status: string
  model: string
  original_filename: string
  display_name: string | null
  error_message: string | null
  created_at: string
  updated_at: string
  token_usage: AdminTaskTokenUsage
}

export interface AdminWorkflowItem {
  username: string
  short_id: string
  title: string
  status: 'completed' | 'failed' | 'in_progress' | 'cancelled' | string
  created_at: string
  updated_at: string
  note_files: string[]
  has_markdown_note: boolean
  all_tasks_completed: boolean
  total_token_spend: number
  total_tokens: number | null
  tasks: AdminWorkflowTaskItem[]
}

interface AdminOverviewSummary {
  total_workflows: number
  successful_workflows: number
  failed_workflows: number
  in_progress_workflows: number
  cancelled_workflows: number
  workflow_success_rate: number
  total_db_tasks: number
  total_token_spend: number
}

export interface AdminStatusBreakdownItem {
  status: string
  count: number
}

export interface AdminTokenBreakdownItem {
  task_type: string
  total_cost: number
  total_tokens: number
  task_count: number
}

export interface AdminModelBreakdownItem {
  model: string
  total_cost: number
  total_tokens: number
  task_count: number
}

export interface AdminActiveUserItem {
  username: string
  workflow_count: number
  successful_workflows: number
  failed_workflows: number
  in_progress_workflows: number
  cancelled_workflows: number
  total_token_spend: number
}

export interface AdminDailyOverviewResponse {
  start_datetime: string       // local ISO datetime as submitted, e.g. "2026-04-04T00:00"
  end_datetime: string         // local ISO datetime as submitted, e.g. "2026-04-04T23:59"
  utc_offset_minutes: number   // UTC offset used for the query, e.g. 480 for UTC+8
  summary: AdminOverviewSummary
  status_breakdown: AdminStatusBreakdownItem[]
  token_breakdown: AdminTokenBreakdownItem[]
  model_breakdown: AdminModelBreakdownItem[]
  active_users: AdminActiveUserItem[]
  workflows: AdminWorkflowItem[]
}

export function registerAdminApi(client: ApiClient) {
  return {
    getAdminDailyOverview(params?: {
      start?: string
      end?: string
      utcOffset?: number
    }): Promise<AdminDailyOverviewResponse> {
      const searchParams = new URLSearchParams()
      if (params?.start) searchParams.set('start', params.start)
      if (params?.end) searchParams.set('end', params.end)
      if (params?.utcOffset !== undefined) searchParams.set('utc_offset', String(params.utcOffset))
      const qs = searchParams.toString()
      return client.get<AdminDailyOverviewResponse>(`/admin/overview/daily${qs ? `?${qs}` : ''}`)
    },

    getAdminNotes(params?: {
      sort_by?: 'user' | 'date'
      status?: string
      page?: number
      page_size?: number
    }): Promise<AdminNotesResponse> {
      const searchParams = new URLSearchParams()
      if (params?.sort_by) searchParams.set('sort_by', params.sort_by)
      if (params?.status) searchParams.set('status', params.status)
      if (params?.page) searchParams.set('page', String(params.page))
      if (params?.page_size) searchParams.set('page_size', String(params.page_size))
      const qs = searchParams.toString()
      return client.get<AdminNotesResponse>(`/admin/notes${qs ? `?${qs}` : ''}`)
    },

    getAdminNoteContent(username: string, taskId: string): Promise<AdminNoteContent> {
      return client.get<AdminNoteContent>(
        `/admin/notes/${encodeURIComponent(username)}/${encodeURIComponent(taskId)}/content`,
      )
    },

    getAdminMaterials(username: string, taskId: string): Promise<AdminMaterialsResponse> {
      return client.get<AdminMaterialsResponse>(
        `/admin/notes/${encodeURIComponent(username)}/${encodeURIComponent(taskId)}/materials`,
      )
    },

    getAdminUsers(params?: { page?: number; page_size?: number }): Promise<AdminUsersResponse> {
      const searchParams = new URLSearchParams()
      if (params?.page) searchParams.set('page', String(params.page))
      if (params?.page_size) searchParams.set('page_size', String(params.page_size))
      const qs = searchParams.toString()
      return client.get<AdminUsersResponse>(`/admin/users${qs ? `?${qs}` : ''}`)
    },

    getAdminUserTransactions(
      username: string,
      params?: { page?: number; page_size?: number },
    ): Promise<AdminTransactionsResponse> {
      const searchParams = new URLSearchParams()
      if (params?.page) searchParams.set('page', String(params.page))
      if (params?.page_size) searchParams.set('page_size', String(params.page_size))
      const qs = searchParams.toString()
      return client.get<AdminTransactionsResponse>(
        `/admin/users/${encodeURIComponent(username)}/transactions${qs ? `?${qs}` : ''}`,
      )
    },

    adjustUserBalance(username: string, amount: number, reason: string): Promise<{ new_balance: number }> {
      return client.post<{ new_balance: number }>(`/admin/users/${encodeURIComponent(username)}/adjust-balance`, {
        amount,
        reason,
      })
    },
  }
}
