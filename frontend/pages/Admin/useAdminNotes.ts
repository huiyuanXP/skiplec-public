import { useState, useEffect, useCallback } from 'react'
import { apiService, ApiError } from '../../services/api'
import { captureError } from '../../lib/errors'
import type {
  AdminActiveUserItem,
  AdminDailyOverviewResponse,
  AdminMaterialItem,
  AdminModelBreakdownItem,
  AdminNoteContent,
  AdminTokenBreakdownItem,
  AdminWorkflowItem,
} from '../../services/api/adminApi'

interface DateRangeParams {
  start: string        // local ISO datetime, e.g. "2026-04-04T00:00"
  end: string          // local ISO datetime, e.g. "2026-04-04T23:59"
  utcOffset: number    // UTC offset in minutes, e.g. 480 for UTC+8
}

function getDefaultRange(utcOffsetMinutes: number): DateRangeParams {
  const nowLocal = new Date(Date.now() + utcOffsetMinutes * 60 * 1000)
  const dateStr = nowLocal.toISOString().slice(0, 10)
  return { start: `${dateStr}T00:00`, end: `${dateStr}T23:59`, utcOffset: utcOffsetMinutes }
}

// Admins open the dashboard to handle problems: failed tasks lead, then running ones, newest first.
const STATUS_RANK: Record<string, number> = { failed: 0, in_progress: 1 }

function sortWorkflows(workflows: AdminWorkflowItem[]): AdminWorkflowItem[] {
  const rank = (workflow: AdminWorkflowItem) => STATUS_RANK[workflow.status] ?? 2
  return [...workflows].sort((a, b) => rank(a) - rank(b) || b.updated_at.localeCompare(a.updated_at))
}

interface UseAdminOverviewReturn {
  overview: AdminDailyOverviewResponse | null
  summary: AdminDailyOverviewResponse['summary'] | null
  workflows: AdminWorkflowItem[]
  activeUsers: AdminActiveUserItem[]
  tokenBreakdown: AdminTokenBreakdownItem[]
  modelBreakdown: AdminModelBreakdownItem[]
  loading: boolean
  error: string | null
  selectedWorkflow: AdminWorkflowItem | null
  noteContent: AdminNoteContent | null
  loadingContent: boolean
  materials: AdminMaterialItem[]
  loadingMaterials: boolean
  rangeParams: DateRangeParams
  selectWorkflow: (workflow: AdminWorkflowItem | null) => void
  applyDateRange: (start: string, end: string, utcOffset: number) => void
  refreshOverview: () => void
}

export function useAdminOverview(): UseAdminOverviewReturn {
  // getTimezoneOffset() returns minutes *behind* UTC (UTC+8 → -480), so negate it
  const [rangeParams, setRangeParams] = useState<DateRangeParams>(() =>
    getDefaultRange(-new Date().getTimezoneOffset()),
  )
  const [overview, setOverview] = useState<AdminDailyOverviewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedWorkflow, setSelectedWorkflow] = useState<AdminWorkflowItem | null>(null)
  const [noteContent, setNoteContent] = useState<AdminNoteContent | null>(null)
  const [loadingContent, setLoadingContent] = useState(false)
  const [materials, setMaterials] = useState<AdminMaterialItem[]>([])
  const [loadingMaterials, setLoadingMaterials] = useState(false)

  const fetchOverview = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await apiService.getAdminDailyOverview({
        start: rangeParams.start,
        end: rangeParams.end,
        utcOffset: rangeParams.utcOffset,
      })
      const workflows = sortWorkflows(response.workflows)
      setOverview({ ...response, workflows })
      setSelectedWorkflow(
        (current) => workflows.find((workflow) => workflow.short_id === current?.short_id) ?? workflows[0] ?? null,
      )
    } catch (err) {
      const message = captureError(err, 'admin-fetch-daily-overview')
      setError(message)
      setOverview(null)
      setSelectedWorkflow(null)
    } finally {
      setLoading(false)
    }
  }, [rangeParams])

  useEffect(() => {
    fetchOverview()
  }, [fetchOverview])

  const applyDateRange = useCallback((start: string, end: string, utcOffset: number) => {
    setRangeParams({ start, end, utcOffset })
  }, [])

  useEffect(() => {
    if (!selectedWorkflow) {
      setNoteContent(null)
      setMaterials([])
      setLoadingContent(false)
      setLoadingMaterials(false)
      return
    }

    const workflow = selectedWorkflow
    let isCancelled = false

    async function fetchWorkflowArtifacts() {
      setLoadingContent(true)
      setLoadingMaterials(true)
      const [contentResult, materialsResult] = await Promise.allSettled([
        apiService.getAdminNoteContent(workflow.username, workflow.short_id),
        apiService.getAdminMaterials(workflow.username, workflow.short_id),
      ])

      if (isCancelled) return

      if (contentResult.status === 'fulfilled') {
        setNoteContent(contentResult.value)
      } else {
        const is404 = contentResult.reason instanceof ApiError && contentResult.reason.statusCode === 404
        if (!is404) captureError(contentResult.reason, 'admin-fetch-workflow-content')
        setNoteContent(null)
      }
      setLoadingContent(false)

      if (materialsResult.status === 'fulfilled') {
        setMaterials(materialsResult.value.materials)
      } else {
        captureError(materialsResult.reason, 'admin-fetch-workflow-materials')
        setMaterials([])
      }
      setLoadingMaterials(false)
    }

    fetchWorkflowArtifacts()

    return () => {
      isCancelled = true
    }
  }, [selectedWorkflow])

  return {
    overview,
    summary: overview?.summary ?? null,
    workflows: overview?.workflows ?? [],
    activeUsers: overview?.active_users ?? [],
    tokenBreakdown: overview?.token_breakdown ?? [],
    modelBreakdown: overview?.model_breakdown ?? [],
    loading,
    error,
    selectedWorkflow,
    noteContent,
    loadingContent,
    materials,
    loadingMaterials,
    rangeParams,
    selectWorkflow: setSelectedWorkflow,
    applyDateRange,
    refreshOverview: fetchOverview,
  }
}
