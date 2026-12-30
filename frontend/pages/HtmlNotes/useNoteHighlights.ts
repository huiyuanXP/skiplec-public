import { useCallback, useEffect, useRef, useState } from 'react'
import type { HighlightColor } from '../../lib/highlightColors'
import { apiService } from '../../services/api'
import type {
  NoteHighlight,
  NoteHighlightAnchorUpdate,
  NoteHighlightAnchorsResponse,
  NoteHighlightCreateInput,
} from '../../services/api/types'

export interface NoteHighlightsController {
  highlights: NoteHighlight[]
  loading: boolean
  error: string | null
  createHighlight: (input: NoteHighlightCreateInput) => Promise<{ highlight: NoteHighlight; undoGroupId: string }>
  recolorHighlight: (highlightId: string, color: HighlightColor) => Promise<string | null>
  updateHighlightAnchors: (updates: NoteHighlightAnchorUpdate[]) => Promise<NoteHighlightAnchorsResponse>
  deleteHighlights: (ids: string[]) => Promise<string | null>
  undoHighlights: (taskId: string, groupId: string) => Promise<boolean>
  reload: () => void
}

function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure)
}

function isNotFound(failure: unknown): boolean {
  return (
    typeof failure === 'object' &&
    failure !== null &&
    'statusCode' in failure &&
    (failure as { statusCode?: unknown }).statusCode === 404
  )
}

export function useNoteHighlights(
  taskId: string | null | undefined,
  { enabled = true }: { enabled?: boolean } = {},
): NoteHighlightsController {
  const [highlights, setHighlights] = useState<NoteHighlight[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const taskRef = useRef<string | null>(taskId ?? null)
  taskRef.current = taskId ?? null
  const noteVisitRef = useRef(0)
  const loadedTaskRef = useRef<string | null>(null)
  const nextWriteRef = useRef(0)
  const appliedWriteRef = useRef(0)
  const localOverridesRef = useRef(new Map<string, NoteHighlight>())
  const removedRef = useRef(new Set<string>())
  const highlightsRef = useRef<NoteHighlight[]>([])

  const reload = useCallback(() => setReloadToken((token) => token + 1), [])

  useEffect(() => {
    const activeTask = taskId ?? null
    if (loadedTaskRef.current !== activeTask) {
      noteVisitRef.current += 1
      loadedTaskRef.current = activeTask
      highlightsRef.current = []
      setHighlights([])
    }
    localOverridesRef.current.clear()
    removedRef.current.clear()
    setError(null)
    if (!activeTask || !enabled) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    apiService
      .listNoteHighlights(activeTask, { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted || taskRef.current !== activeTask) return
        const overrides = localOverridesRef.current
        const merged = [...overrides.values()]
        for (const item of response.highlights) {
          if (!overrides.has(item.id) && !removedRef.current.has(item.id)) merged.push(item)
        }
        highlightsRef.current = merged
        setHighlights(merged)
        setLoading(false)
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted || taskRef.current !== activeTask) return
        setError(errorMessage(failure))
        setLoading(false)
      })
    return () => controller.abort()
  }, [taskId, enabled, reloadToken])

  const beginWrite = useCallback(
    (target: string) => {
      const visit = noteVisitRef.current
      const order = ++nextWriteRef.current
      // Each response is a complete snapshot. A slower, earlier request must preserve a newer confirmed write.
      return (next: NoteHighlight[], missingIds: string[] = []) => {
        if (taskRef.current !== target) return false
        if (noteVisitRef.current !== visit || order < appliedWriteRef.current) {
          // The server may have handled the requests in another order, so only a fresh list is certain.
          reload()
          return false
        }
        appliedWriteRef.current = order
        const removed = removedRef.current
        for (const item of highlightsRef.current) removed.add(item.id)
        for (const id of missingIds) removed.add(id)
        const overrides = localOverridesRef.current
        overrides.clear()
        for (const item of next) {
          // Undo can restore an id while the list request still sees it as deleted.
          removed.delete(item.id)
          overrides.set(item.id, item)
        }
        highlightsRef.current = next
        setHighlights(next)
        return true
      }
    },
    [reload],
  )

  const createHighlight = useCallback(
    async (input: NoteHighlightCreateInput) => {
      if (!taskId) throw new Error('No note selected')
      const apply = beginWrite(taskId)
      const result = await apiService.createNoteHighlight(taskId, input)
      apply(result.highlights, result.replaced_ids)
      return { highlight: result.highlight, undoGroupId: result.undo_group_id }
    },
    [beginWrite, taskId],
  )

  const recolorHighlight = useCallback(
    async (highlightId: string, color: HighlightColor) => {
      if (!taskId) throw new Error('No note selected')
      const apply = beginWrite(taskId)
      try {
        const result = await apiService.updateNoteHighlight(taskId, highlightId, { color })
        apply(result.highlights)
        return result.undo_group_id
      } catch (failure) {
        if (!isNotFound(failure)) throw failure
        const remaining = highlightsRef.current.filter((item) => item.id !== highlightId)
        if (apply(remaining, [highlightId])) reload()
        return null
      }
    },
    [beginWrite, reload, taskId],
  )

  const updateHighlightAnchors = useCallback(
    async (updates: NoteHighlightAnchorUpdate[]) => {
      if (!taskId) throw new Error('No note selected')
      const apply = beginWrite(taskId)
      const result = await apiService.updateNoteHighlightAnchors(taskId, updates)
      apply(result.highlights, result.skipped_ids)
      return result
    },
    [beginWrite, taskId],
  )

  const deleteHighlights = useCallback(
    async (ids: string[]) => {
      if (!taskId) throw new Error('No note selected')
      const apply = beginWrite(taskId)
      const result = await apiService.deleteNoteHighlights(taskId, ids)
      apply(result.highlights, ids)
      return result.undo_group_id
    },
    [beginWrite, taskId],
  )

  const undoHighlights = useCallback(
    async (target: string, groupId: string) => {
      const apply = beginWrite(target)
      const result = await apiService.undoNoteHighlights(target, groupId)
      apply(result.highlights)
      return result.undone
    },
    [beginWrite],
  )

  return {
    highlights,
    loading,
    error,
    createHighlight,
    recolorHighlight,
    updateHighlightAnchors,
    deleteHighlights,
    undoHighlights,
    reload,
  }
}
