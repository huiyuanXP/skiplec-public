import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Link, useSearchParams } from 'react-router-dom'
import { CircleAlert, Download, Plus, Trash2, Upload } from 'lucide-react'
import { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { KnowledgePointFormDialog } from '../../components/KnowledgePointFormDialog'
import { useTaskNotifications } from '../../components/NotificationSystem'
import { MistakesDialog } from '../../components/KnowledgePoint/MistakesDialog'
import { PointRelationsDialog } from '../../components/KnowledgeMap/PointRelationsDialog'
import { TrashDialog } from '../../components/TrashDialog'
import {
  controlButton,
  controlIconButton,
  controlPrimaryButton,
  controlQuietButton,
  pageFrame,
  pageTitle,
} from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/EmptyState'
import { OverflowMenu } from '@/components/ui/OverflowMenu'
import { Tooltip } from '@/components/ui/Tooltip'
import { useContextMenu, type MenuEntry } from '@/components/ui/Menu'
import { cn } from '@/lib/utils'
import { apiService, ApiError } from '../../services/api'
import type { KnowledgePointDetail, KnowledgePointListItem } from '../../services/api/knowledgeApi'
import { describeApiError } from '../../lib/describeApiError'
import { captureError } from '../../lib/errors'
import type { RouteRenderContext } from '@/platform/routeCatalog'
import { useEmptyPanelCatalog } from '@/platform/workbenchPanels'
import { ImportCardsDialog } from './ImportCardsDialog'
import { KnowledgeFilters } from './KnowledgeFilters'
import { MergeDialog } from './MergeDialog'
import { PointDetails } from './PointDetails'
import { PointTable, type RowMenu } from './PointTable'
import { SelectionBar } from './SelectionBar'
import {
  courseMenuEntries,
  kindMenuEntries,
  selectionMenu,
  singlePointMenu,
  type CourseOption,
  type PointMenuActions,
} from './pointMenu'
import { usePointOperations } from './usePointOperations'
import { useSelection, type SelectableRow } from './useSelection'
import { DEFAULT_FILTERS, PAGE_SIZE, useKnowledgePoints } from './useKnowledgePoints'
import { useRememberedView } from './useRememberedView'

/** What the open dialog is about; at most one dialog is open at a time. */
type Dialog =
  | { type: 'create' }
  | { type: 'edit'; point: KnowledgePointDetail }
  | { type: 'relations'; point: KnowledgePointListItem }
  | { type: 'merge'; point: KnowledgePointListItem }
  | { type: 'import' }
  | { type: 'trash' }
  | { type: 'mistakes' }
  | { type: 'delete'; points: SelectableRow[] }

function EmptyLibraryReviewLink() {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    let active = true
    const checkHistory = async () => {
      try {
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
        const stats = await apiService.getReviewStats(timezone)
        if (active) setVisible(stats.total_reviews > 0)
      } catch (failure) {
        if (!active) return
        captureError(failure, 'review-stats')
        // The review page lets the reader retry a failed stats request.
        setVisible(true)
      }
    }
    void checkHistory()
    return () => {
      active = false
    }
  }, [])

  if (!visible) return null
  return (
    <Tooltip>
      <Link to="/review" className={controlQuietButton}>
        {t('Review history')}
      </Link>
    </Tooltip>
  )
}

export function KnowledgePage({ renderSlot, useWorkbenchPanels = useEmptyPanelCatalog }: RouteRenderContext): JSX.Element {
  const { t } = useTranslation()
  useRememberedView()
  const [searchParams, setSearchParams] = useSearchParams()
  const pointId = searchParams.get('point')
  const expandedRow = useRef<HTMLTableRowElement>(null)
  const [detailRevision, setDetailRevision] = useState(0)
  const vibeEnabled = useWorkbenchPanels(({ panels }) => panels.some((panel) => panel.id === 'vibe'))
  const list = useKnowledgePoints()
  const selection = useSelection()
  const contextMenu = useContextMenu()
  const [courses, setCourses] = useState<CourseOption[] | null>(null)
  const [coursesFailed, setCoursesFailed] = useState(false)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const { notifySuccess } = useTaskNotifications()

  useEffect(() => {
    let active = true
    apiService
      .listCourses()
      .then((loaded) => {
        if (active) setCourses(loaded.map((course) => ({ id: course.id, name: course.name })))
      })
      .catch(() => {
        if (active) setCoursesFailed(true)
      })
    return () => {
      active = false
    }
  }, [])

  const inline = list.items.some((point) => point.id === pointId)
  const showPoint = (id: string | null, replace = false) => {
    const next = new URLSearchParams(searchParams)
    if (id) next.set('point', id)
    else next.delete('point')
    setSearchParams(next, { replace, state: { clicked: true } })
  }
  const closeDialog = () => setDialog(null)
  const reloadAfterWrite = () => {
    list.reload()
    setDetailRevision((revision) => revision + 1)
  }

  const ops = usePointOperations({ list, selection, pointId, showPoint, closeDialog, reloadAfterWrite, setNotice })
  const { busyOps, writesBusy, undoChange, updatePoints, exportPoints, confirmDelete, selectAllResults } = ops
  const selectedRows = useMemo<SelectableRow[]>(
    () => Array.from(selection.selected, ([id, term]) => ({ id, term })),
    [selection.selected],
  )
  const pageIds = useMemo(() => new Set(list.items.map((point) => point.id)), [list.items])
  const otherPagesCount = selectedRows.filter((row) => !pageIds.has(row.id)).length
  const courseNameById = useMemo(() => new Map((courses ?? []).map((course) => [course.id, course.name])), [courses])

  const notifySaved = (changeId: string | null, terms: ReadonlyMap<string, string>) => {
    if (!changeId) return
    notifySuccess(t('Knowledge point saved'), '', true, { label: t('Undo'), onClick: () => undoChange(changeId, terms) })
  }
  const notifyMerged = (changeId: string | null, term: string, terms: ReadonlyMap<string, string>) => {
    const title = t('Merged into "{{term}}"', { term })
    if (changeId) notifySuccess(title, '', true, { label: t('Undo'), onClick: () => undoChange(changeId, terms) })
    else notifySuccess(title, '')
  }

  const openEdit = async (point: KnowledgePointListItem) => {
    setNotice(null)
    try {
      // The table carries an excerpt; the editor starts from the full definition and its version.
      setDialog({ type: 'edit', point: await apiService.getKnowledgePoint(point.id) })
    } catch (failure) {
      setNotice(describeApiError(failure, 'knowledge-point-load'))
      if (failure instanceof ApiError && failure.statusCode === 404) list.reload()
    }
  }

  const menuActions: PointMenuActions = {
    onEdit: (point) => void openEdit(point),
    onChangeKind: (rows, kind) => updatePoints(rows, { kind }),
    onChangeCourse: (rows, courseId) => updatePoints(rows, { course_id: courseId }),
    onRelations: (point) => setDialog({ type: 'relations', point }),
    onMerge: (point) => setDialog({ type: 'merge', point }),
    onExport: (rows) => exportPoints(rows.map((row) => row.id), new Map(rows.map((row) => [row.id, row.term]))),
    onDelete: (rows) => setDialog({ type: 'delete', points: rows.map((row) => ({ id: row.id, term: row.term })) }),
  }

  const rowMenu = (point: KnowledgePointListItem): RowMenu => {
    if (selection.selected.has(point.id)) {
      return {
        label: t('{{count}} selected', { count: selection.selected.size }),
        entries: selectionMenu(t, selectedRows, courses ?? [], menuActions, writesBusy),
      }
    }
    return { label: t('More actions'), entries: singlePointMenu(t, point, courses ?? [], menuActions, writesBusy) }
  }

  const openRowContextMenu = (event: ReactMouseEvent | ReactKeyboardEvent, point: KnowledgePointListItem) => {
    contextMenu.open(event, rowMenu(point))
  }

  const headerEntries: MenuEntry[] = [
    { id: 'import', label: t('Import CSV'), icon: <Upload aria-hidden="true" />, onSelect: () => setDialog({ type: 'import' }) },
    {
      id: 'export-all',
      label: t('Export all'),
      icon: <Download aria-hidden="true" />,
      disabled: writesBusy,
      onSelect: () => exportPoints(null),
    },
    { id: 'all-mistakes', label: t('All mistakes'), icon: <CircleAlert aria-hidden="true" />, onSelect: () => setDialog({ type: 'mistakes' }) },
  ]

  const pageCount = Math.max(1, Math.ceil(list.total / PAGE_SIZE))
  const now = Date.now()
  const showList = list.total > 0 || list.filtered
  const empty = !showList && !list.loading && !list.error
  const clearFilters = () => {
    list.updateFilters(DEFAULT_FILTERS)
    if (list.error) list.reload()
  }
  const details = pointId && (
    <PointDetails
      key={`${pointId}:${detailRevision}`}
      pointId={pointId}
      expandedRow={expandedRow}
      renderSlot={renderSlot}
      vibeEnabled={vibeEnabled}
      onChanged={list.reload}
      onEdit={(point) => setDialog({ type: 'edit', point })}
      onClose={inline ? undefined : () => showPoint(null)}
    />
  )
  const addButton = (
    <Tooltip>
      <button type="button" className={controlPrimaryButton} onClick={() => setDialog({ type: 'create' })}>
        <Plus aria-hidden="true" />
        {t('Add knowledge point')}
      </button>
    </Tooltip>
  )
  const trashButton = (
    <Tooltip>
      <button type="button" className={controlIconButton} aria-label={t('Trash')} onClick={() => setDialog({ type: 'trash' })}>
        <Trash2 aria-hidden="true" />
      </button>
    </Tooltip>
  )

  return (
    <div className={cn(pageFrame, 'max-w-5xl', selection.selected.size > 0 && 'pb-24')}>
      <header className="flex flex-wrap items-center justify-between gap-row">
        <h1 className={pageTitle}>{t('Knowledge points')}</h1>
        {(showList || empty) && (
          <div className="flex flex-wrap items-center gap-tight">
            {showList && (
              <>
                <Tooltip>
                  <Link to="/review" className={controlButton}>
                    {t('Review due cards')}
                  </Link>
                </Tooltip>
                {addButton}
              </>
            )}
            {empty && <EmptyLibraryReviewLink />}
            {empty && (
              <Tooltip>
                <button type="button" className={controlQuietButton} onClick={() => setDialog({ type: 'import' })}>
                  <Upload aria-hidden="true" />
                  {t('Import CSV')}
                </button>
              </Tooltip>
            )}
            {empty && pointId && addButton}
            {trashButton}
            {showList && <OverflowMenu items={headerEntries} triggerClassName={controlIconButton} />}
          </div>
        )}
      </header>

      {!showList && list.loading && <p className="text-sm text-muted-foreground">{t('Loading...')}</p>}
      {empty && !pointId && (
        <EmptyState title={t('No knowledge points yet')} action={addButton}>
          <p className="text-balance">
            {t('Select a word in a note and choose “Save as knowledge point” to highlight it and get a reminder when it’s due for review.')}
          </p>
        </EmptyState>
      )}

      {showList && (
        <KnowledgeFilters
          filters={list.filters}
          total={list.total}
          error={list.error}
          courses={courses}
          coursesFailed={coursesFailed}
          onChange={list.updateFilters}
          onClear={clearFilters}
        />
      )}

      {notice && (
        <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
          {explainError(notice, t)}
        </p>
      )}
      {list.error && (
        <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive [overflow-wrap:anywhere]">
          <span>{explainError(list.error, t)}</span>
          <Tooltip>
            <button type="button" className={controlButton} onClick={list.reload}>
              {t('Retry')}
            </button>
          </Tooltip>
        </div>
      )}

      {!inline && (showList || !list.loading) && details}
      {list.items.length > 0 && (
        <PointTable
          items={list.items}
          sorting={list.sorting}
          selected={selection.selected}
          expandedPointId={pointId}
          expandedRow={expandedRow}
          expandedContent={details}
          courseNameById={courseNameById}
          now={now}
          onSort={list.sortBy}
          onToggleRow={(point, rows, extend) => selection.toggle(point, rows, extend)}
          onTogglePage={(rows) => selection.togglePage(rows)}
          rowMenu={rowMenu}
          onRowContextMenu={openRowContextMenu}
          onShowPoint={showPoint}
        />
      )}

      {showList && !list.loading && list.total === 0 && (
        <div className="flex flex-wrap items-center justify-center gap-row text-sm text-muted-foreground">
          {!list.error && t('No knowledge points match these filters.')}
          {list.error && (
            <Tooltip>
              <button type="button" className={controlButton} onClick={clearFilters}>
                {t('Clear filters')}
              </button>
            </Tooltip>
          )}
        </div>
      )}

      {pageCount > 1 && (
        <nav className="flex flex-wrap items-center justify-center gap-row text-sm text-muted-foreground" aria-label={t('Pagination')}>
          <Tooltip>
            <button type="button" className={controlButton} disabled={list.page === 0} onClick={() => list.setPage(list.page - 1)}>
              {t('Previous page')}
            </button>
          </Tooltip>
          <span>{t('Page {{page}} of {{pages}}', { page: list.page + 1, pages: pageCount })}</span>
          <Tooltip>
            <button
              type="button"
              className={controlButton}
              disabled={list.page + 1 >= pageCount}
              onClick={() => list.setPage(list.page + 1)}
            >
              {t('Next page')}
            </button>
          </Tooltip>
        </nav>
      )}

      {selection.selected.size > 0 && (
        <SelectionBar
          selectedCount={selection.selected.size}
          otherPagesCount={otherPagesCount}
          total={list.total}
          selectingAll={busyOps.has('selectAll')}
          busy={writesBusy}
          kindEntries={kindMenuEntries(t, selectedRows, undefined, menuActions, writesBusy)}
          courseEntries={courseMenuEntries(t, selectedRows, undefined, courses ?? [], menuActions, writesBusy)}
          onSelectAll={selectAllResults}
          onExport={() => exportPoints(selectedRows.map((row) => row.id), new Map(selectedRows.map((row) => [row.id, row.term])))}
          onDelete={() => setDialog({ type: 'delete', points: selectedRows.map((row) => ({ id: row.id, term: row.term })) })}
          onDone={selection.clear}
        />
      )}

      {contextMenu.element}

      {dialog?.type === 'create' && <KnowledgePointFormDialog onChanged={reloadAfterWrite} onClose={closeDialog} />}
      {dialog?.type === 'edit' && (
        <KnowledgePointFormDialog
          point={dialog.point}
          onChanged={reloadAfterWrite}
          onSaved={(result) => notifySaved(result.change_id, new Map([[dialog.point.id, result.term]]))}
          onClose={closeDialog}
        />
      )}
      {dialog?.type === 'relations' && <PointRelationsDialog point={dialog.point} onClose={closeDialog} />}
      {dialog?.type === 'merge' && (
        <MergeDialog
          source={dialog.point}
          onClose={closeDialog}
          onMerged={(targetId, result) => {
            const source = dialog.point
            const changeId = result.change_id
            selection.remove([source.id])
            if (source.id === pointId) showPoint(targetId, true)
            closeDialog()
            reloadAfterWrite()
            const terms = new Map([
              [source.id, source.term],
              [targetId, result.term],
            ])
            notifyMerged(changeId, result.term, terms)
          }}
        />
      )}
      {dialog?.type === 'import' && <ImportCardsDialog onClose={closeDialog} onImported={() => list.reload()} />}
      {dialog?.type === 'trash' && <TrashDialog onClose={closeDialog} onRestored={reloadAfterWrite} />}
      {dialog?.type === 'mistakes' && <MistakesDialog onChanged={reloadAfterWrite} onClose={closeDialog} />}
      {dialog?.type === 'delete' && (
        <DeleteConfirmDialog
          isOpen
          isDeleting={busyOps.has('delete')}
          noteTitle={dialog.points.length === 1 ? dialog.points[0].term : t('{{count}} knowledge points', { count: dialog.points.length })}
          dialogTitle={dialog.points.length === 1 ? t('Delete knowledge point') : t('Delete knowledge points')}
          recovery="trash"
          onConfirm={() => confirmDelete(dialog.points)}
          onCancel={closeDialog}
        />
      )}
    </div>
  )
}
