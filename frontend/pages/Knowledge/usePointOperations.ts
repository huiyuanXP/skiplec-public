import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { downloadTextFile } from '@/lib/imageActions'
import { useTaskNotifications } from '../../components/NotificationSystem'
import { apiService } from '../../services/api'
import type { KnowledgeKind, KnowledgePointListItem } from '../../services/api/knowledgeApi'
import { describeApiError } from '../../lib/describeApiError'
import { undoFailureMessage } from '../../lib/knowledgeUndo'
import { describeMissing } from './pointMenu'
import { pointQuery, type PointFilters, type PointSorting } from './useKnowledgePoints'
import type { SelectableRow } from './useSelection'

const SELECT_ALL_MAX = 2000
const SELECT_ALL_PAGE = 100

interface KnowledgeList {
  items: KnowledgePointListItem[]
  total: number
  filters: PointFilters
  sorting: PointSorting
  reload: () => void
}

interface SelectionApi {
  selected: ReadonlyMap<string, string>
  remove: (ids: readonly string[]) => void
  addMany: (entries: Iterable<readonly [string, string]>) => void
}

interface PointOperationsOptions {
  list: KnowledgeList
  selection: SelectionApi
  pointId: string | null
  showPoint: (id: string | null, replace?: boolean) => void
  closeDialog: () => void
  reloadAfterWrite: () => void
  setNotice: (notice: string | null) => void
}

function viewKey(filters: PointFilters, sorting: PointSorting): string {
  return [
    filters.q.trim(),
    filters.kind,
    filters.band,
    filters.due ? '1' : '',
    filters.course,
    sorting.key,
    sorting.descending ? '1' : '',
  ].join('|')
}

/** The write, export and select-all actions of the knowledge list, guarded per kind of operation. */
export function usePointOperations({
  list,
  selection,
  pointId,
  showPoint,
  closeDialog,
  reloadAfterWrite,
  setNotice,
}: PointOperationsOptions) {
  const { t } = useTranslation()
  const { notifySuccess, notifyError, notifyInfo } = useTaskNotifications()
  const activeOps = useRef(new Set<string>())
  const [busyOps, setBusyOps] = useState<ReadonlySet<string>>(() => new Set())
  const mounted = useRef(true)
  const viewRef = useRef({ filters: list.filters, sorting: list.sorting })
  viewRef.current = { filters: list.filters, sorting: list.sorting }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const runOp = (key: string, action: () => Promise<void>): void => {
    if (activeOps.current.has(key)) return
    activeOps.current.add(key)
    setBusyOps(new Set(activeOps.current))
    void (async () => {
      try {
        await action()
      } catch (failure) {
        if (mounted.current) setNotice(describeApiError(failure, 'knowledge-point-action'))
      } finally {
        activeOps.current.delete(key)
        if (mounted.current) setBusyOps(new Set(activeOps.current))
      }
    })()
  }

  const undoChange = (changeId: string, terms: ReadonlyMap<string, string>) => {
    runOp('undo', async () => {
      try {
        const result = await apiService.undoKnowledgeChange(changeId)
        reloadAfterWrite()
        const changed = describeMissing(t, 'Kept, changed again since: {{terms}}', result.changed.map((id) => terms.get(id) ?? id))
        const missing = describeMissing(t, 'Not undone, already deleted: {{terms}}', result.missing.map((id) => terms.get(id) ?? id))
        notifySuccess(t(result.kind === 'merge' ? 'Merge undone' : 'Change undone'), [changed, missing].filter(Boolean).join(' '), true)
      } catch (failure) {
        notifyError(t('Task failed'), undoFailureMessage(failure, t))
      }
    })
  }

  const restoreDeleted = (ids: string[], terms: ReadonlyMap<string, string>) => {
    runOp('undo', async () => {
      try {
        const result = await apiService.restoreKnowledgePoints(ids)
        reloadAfterWrite()
        const missing = describeMissing(t, 'Not undone, already deleted: {{terms}}', result.missing.map((id) => terms.get(id) ?? id))
        if (result.restored.length > 0) notifySuccess(t('Restore'), missing, true)
        else if (missing) notifyInfo(missing, '')
      } catch (failure) {
        notifyError(t('Task failed'), describeApiError(failure, 'knowledge-point-restore'))
      }
    })
  }

  const updatePoints = (rows: readonly SelectableRow[], changes: { kind?: KnowledgeKind; course_id?: string | null }) => {
    runOp('update', async () => {
      setNotice(null)
      const ids = rows.map((row) => row.id)
      const terms = new Map(rows.map((row) => [row.id, row.term]))
      try {
        const result = await apiService.bulkUpdateKnowledgePoints(ids, changes)
        if (result.missing.length > 0) selection.remove(result.missing)
        reloadAfterWrite()
        const missing = describeMissing(t, 'Not changed, already deleted: {{terms}}', result.missing.map((id) => terms.get(id) ?? id))
        const changeId = result.change_id
        if (changeId || missing) {
          notifySuccess(
            t('Changed {{count}} knowledge points', { count: result.updated.length }),
            missing,
            true,
            changeId ? { label: t('Undo'), onClick: () => undoChange(changeId, terms) } : undefined,
          )
        }
      } catch (failure) {
        setNotice(describeApiError(failure, 'knowledge-point-update'))
      }
    })
  }

  const exportPoints = (ids: string[] | null, terms?: ReadonlyMap<string, string>) => {
    runOp('export', async () => {
      setNotice(null)
      try {
        const result = await apiService.exportKnowledgePoints(ids)
        downloadTextFile(`\uFEFF${result.content}`, result.filename, 'text/csv;charset=utf-8')
        const missing = describeMissing(
          t,
          'Not exported, already deleted: {{terms}}',
          result.missing.map((id) => terms?.get(id) ?? list.items.find((point) => point.id === id)?.term ?? id),
        )
        if (missing) {
          notifyInfo(missing, '')
          list.reload()
        }
      } catch (failure) {
        setNotice(describeApiError(failure, 'knowledge-point-export'))
      }
    })
  }

  const confirmDelete = (targets: readonly SelectableRow[]) => {
    runOp('delete', async () => {
      setNotice(null)
      const ids = targets.map((target) => target.id)
      const terms = new Map(targets.map((target) => [target.id, target.term]))
      try {
        const result = await apiService.deleteKnowledgePoints(ids)
        closeDialog()
        selection.remove(ids)
        if (pointId && ids.includes(pointId)) showPoint(null, true)
        reloadAfterWrite()
        const missing = describeMissing(t, 'Not deleted, already gone: {{terms}}', result.missing.map((id) => terms.get(id) ?? id))
        if (result.deleted.length > 0) {
          const base =
            result.deleted.length === 1
              ? terms.get(result.deleted[0]) ?? result.deleted[0]
              : t('{{count}} knowledge points', { count: result.deleted.length })
          notifySuccess(t('Moved to Trash'), [base, missing].filter(Boolean).join(' '), true, {
            label: t('Undo'),
            onClick: () => restoreDeleted(result.deleted, terms),
          })
        } else if (missing) {
          notifyInfo(missing, '')
        }
      } catch (failure) {
        closeDialog()
        setNotice(describeApiError(failure, 'knowledge-point-delete'))
      }
    })
  }

  const selectAllResults = () => {
    runOp('selectAll', async () => {
      setNotice(null)
      const filters = list.filters
      const sorting = list.sorting
      const snapshot = viewKey(filters, sorting)
      const cap = Math.min(list.total, SELECT_ALL_MAX)
      const collected = new Map<string, string>()
      try {
        for (let offset = 0; offset < cap; offset += SELECT_ALL_PAGE) {
          const query = { ...pointQuery(filters, sorting, 0, filters.q), limit: SELECT_ALL_PAGE, offset }
          const page = await apiService.listKnowledgePoints(query)
          if (!mounted.current) return
          if (viewKey(viewRef.current.filters, viewRef.current.sorting) !== snapshot) {
            setNotice(t('Stopped'))
            return
          }
          for (const item of page.items) collected.set(item.id, item.term)
          if (page.items.length < SELECT_ALL_PAGE) break
        }
        if (!mounted.current) return
        if (viewKey(viewRef.current.filters, viewRef.current.sorting) !== snapshot) {
          setNotice(t('Stopped'))
          return
        }
        selection.addMany(collected)
      } catch (failure) {
        if (mounted.current) setNotice(describeApiError(failure, 'knowledge-point-select-all'))
      }
    })
  }

  const writesBusy = ['update', 'delete', 'export', 'undo'].some((key) => busyOps.has(key))

  return { busyOps, writesBusy, undoChange, updatePoints, exportPoints, confirmDelete, selectAllResults }
}
