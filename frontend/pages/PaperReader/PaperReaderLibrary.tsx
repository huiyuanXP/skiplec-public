import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  BookOpen,
  FolderInput,
  FolderPlus,
  ListChecks,
  Loader2,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  controlButton,
  controlChip,
} from '@/components/ui/controls'
import { DeleteConfirmDialog } from '@/components/DeleteConfirmDialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { replayLibraryOrder } from '@/components/Library/libraryModel'
import { useLibraryMoves } from '@/components/Library/useLibraryMoves'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { explainError, explainFailure } from '@/lib/providerErrors'
import {
  Library,
  StudyCard,
  buildLibraryListing,
  fullLibraryOrder,
  type LibraryDrop,
  type LibraryFolder,
  type LibraryItem,
  type LibraryScope,
  type LibrarySelectionActions,
} from '@/components/Library'
import type { MenuEntry } from '@/components/ui/Menu'
import {
  DEFAULT_PAPER_SORT_MODE,
  PAPER_SORT_MODES,
  loadPaperSortMode,
  mergePaperOrder,
  savePaperSortMode,
  type PaperSortMode,
} from '../../lib/paperReaderLibrary'
import { ApiError } from '../../services/api'
import type {
  Course,
  PaperFolder,
  PaperMove,
  PaperMoveResult,
  PaperReaderParseStatus,
  PaperUploadTarget,
} from '../../services/api/types'
import {
  applyIntentToState,
  applyMoveResults,
  buildForwardMoves,
  buildUndoMoves,
  placementDiffers,
  refreshPlacementState,
  sameIds,
  snapshotPlacementState,
  type PaperMoveIntent,
  type PaperMoveState,
  type PaperPlacement,
} from './paperPlacement'

export type { PaperPlacement } from './paperPlacement'

export interface PaperLibraryDocument {
  id: string
  title: string
  taskId: string
  mtime: number
  courseId: string | null
  parseStatus: PaperReaderParseStatus
  parseError: string | null
  parseTaskId: string | null
  folderId: string | null
  placementVersion: number
}

interface PaperReaderLibraryProps {
  documents: PaperLibraryDocument[]
  courses: Course[]
  selectedDocumentId: string | null
  loading: boolean
  error: string | null
  folders: PaperFolder[]
  foldersReady: boolean
  foldersError?: unknown
  onSelect: (document: PaperLibraryDocument) => void
  onUpload: (target: PaperUploadTarget) => void
  onUploadFiles?: (files: File[], target: PaperUploadTarget) => void
  onRefresh: () => void
  onRename: (document: PaperLibraryDocument, newTitle: string) => Promise<void>
  onDelete: (document: PaperLibraryDocument) => void
  onDeleteSelected: (documents: PaperLibraryDocument[]) => Promise<string[]>
  onRetryParse: (document: PaperLibraryDocument) => void
  onOpenTrash: () => void
  onCreateFolder: (name: string, courseId: string | null) => Promise<PaperFolder>
  onRenameFolder: (id: string, name: string) => Promise<void>
  onDeleteFolder: (id: string) => Promise<void>
  onToggleFolder: (id: string) => void
  onReorderFolders: (ids: string[]) => Promise<void>
  readPlacements: () => Promise<PaperPlacement[]>
  onMovePapers: (moves: PaperMove[]) => Promise<PaperMoveResult[]>
  onPlacementsChange: (changes: PaperPlacement[]) => void
  onReorder: (taskIds: string[]) => Promise<void>
  onReorderDocuments: (ids: string[]) => void
  highlightFolderId?: string | null
  filterResetToken?: number
  retryingDocumentIds?: string[]
  headerProps?: HTMLAttributes<HTMLDivElement>
}

export function PaperReaderLibrary({
  documents,
  courses,
  selectedDocumentId,
  loading,
  error,
  folders,
  foldersReady,
  foldersError,
  onSelect,
  onUpload,
  onUploadFiles,
  onRefresh,
  onRename,
  onDelete,
  onDeleteSelected,
  onRetryParse,
  onOpenTrash,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onToggleFolder,
  onReorderFolders,
  readPlacements,
  onMovePapers,
  onPlacementsChange,
  onReorder,
  onReorderDocuments,
  highlightFolderId,
  filterResetToken,
  retryingDocumentIds = [],
  headerProps,
}: PaperReaderLibraryProps): JSX.Element {
  const { t } = useTranslation()
  const libraryRef = useRef<LibrarySelectionActions>(null)
  const mountedRef = useRef(true)
  const [sortMode, setSortModeState] = useState<PaperSortMode>(loadPaperSortMode)
  const [query, setQuery] = useState('')
  const [courseFilter, setCourseFilter] = useState('all')
  const [notice, setNotice] = useState<string | null>(null)
  const { move } = useLibraryMoves<PaperMoveState>(setNotice)
  const [deleteTargets, setDeleteTargets] = useState<PaperLibraryDocument[] | null>(null)
  const [isDeletingSelection, setIsDeletingSelection] = useState(false)
  const [folderToDelete, setFolderToDelete] = useState<PaperFolder | null>(null)
  const [isDeletingFolder, setIsDeletingFolder] = useState(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setQuery('')
    setCourseFilter('all')
  }, [filterResetToken])

  const setSortMode = (mode: PaperSortMode): void => {
    setSortModeState(mode)
    savePaperSortMode(mode)
  }

  const courseNames = useMemo(() => new Map(courses.map((course) => [course.id, course.name])), [courses])
  const documentById = useMemo(() => new Map(documents.map((document) => [document.id, document])), [documents])
  const documentsByTaskId = useMemo(
    () => new Map(documents.map((document) => [document.taskId, document])),
    [documents],
  )
  const taskIdToDocId = useMemo(
    () => new Map(documents.map((document) => [document.taskId, document.id])),
    [documents],
  )
  const allFolders = useMemo(
    () => [...folders].sort((a, b) => a.sort_order - b.sort_order),
    [folders],
  )

  const allFoldersRef = useRef(allFolders)
  allFoldersRef.current = allFolders
  const courseNamesRef = useRef(courseNames)
  courseNamesRef.current = courseNames
  const documentsByTaskIdRef = useRef(documentsByTaskId)
  documentsByTaskIdRef.current = documentsByTaskId
  const taskIdToDocIdRef = useRef(taskIdToDocId)
  taskIdToDocIdRef.current = taskIdToDocId
  const lastPlacementVersionsRef = useRef(new Map<string, number>())

  const activeCourseFilter =
    courseFilter === 'all' || courseFilter === 'none' || courseNames.has(courseFilter) ? courseFilter : 'all'
  const filterCourseId =
    activeCourseFilter !== 'all' && activeCourseFilter !== 'none' ? activeCourseFilter : null

  const scopedFolders = useMemo(() => {
    if (activeCourseFilter === 'all') return allFolders
    const target = activeCourseFilter === 'none' ? null : activeCourseFilter
    return allFolders.filter((folder) => (folder.course_id ?? null) === target)
  }, [allFolders, activeCourseFilter])

  const foldersLoading = !foldersReady && foldersError == null
  const listLoading = loading || foldersLoading

  const filteredDocuments = useMemo(
    () =>
      documents.filter((document) => {
        if (activeCourseFilter === 'all') return true
        if (activeCourseFilter === 'none') return !document.courseId
        return document.courseId === activeCourseFilter
      }),
    [documents, activeCourseFilter],
  )

  const makeLibraryItem = useCallback(
    (document: PaperLibraryDocument, knownFolderIds: ReadonlySet<string>): LibraryItem => {
      const courseName = document.courseId ? courseNames.get(document.courseId) : undefined
      const parseError = document.parseError ? explainError(document.parseError, t) : ''
      const lines: ReactNode[] = []
      if (courseName) {
        lines.push(
          <span key="course" {...contentLabel(courseName)} className="block truncate text-[11px]">
            {courseName}
          </span>,
        )
      }
      if (document.parseStatus === 'parsing') {
        lines.push(
          <span key="parsing" className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            {t('Parsing…')}
          </span>,
        )
      }
      if (document.parseStatus === 'failed') {
        lines.push(
          <span
            key="failed"
            className="block truncate text-[11px] text-destructive"
            title={parseError || undefined}
          >
            {parseError ? t('Parsing failed: {{reason}}', { reason: parseError }) : t('Parsing failed')}
          </span>,
        )
      }
      const detail = lines.length > 0 ? lines : undefined
      const trailing =
        document.parseStatus === 'failed' ? (
          <button
            type="button"
            onClick={() => onRetryParse(document)}
            disabled={retryingDocumentIds.includes(document.id)}
            aria-label={`${t('Retry parsing')} ${document.title}`}
            className={cn(
              controlChip,
              'h-7 shrink-0 px-2 text-[11px] disabled:pointer-events-none disabled:opacity-50',
            )}
          >
            {t('Retry')}
          </button>
        ) : undefined
      return {
        id: document.id,
        title: document.title,
        folderId: document.folderId && knownFolderIds.has(document.folderId) ? document.folderId : null,
        detail,
        trailing,
        modifiedAt: document.mtime,
      }
    },
    [courseNames, t, retryingDocumentIds, onRetryParse],
  )

  const allKnownFolderIds = useMemo(() => new Set(allFolders.map((folder) => folder.id)), [allFolders])
  const scopedKnownFolderIds = useMemo(() => new Set(scopedFolders.map((folder) => folder.id)), [scopedFolders])
  const allLibraryItems = useMemo(
    () => documents.map((document) => makeLibraryItem(document, allKnownFolderIds)),
    [documents, makeLibraryItem, allKnownFolderIds],
  )
  const displayItems = useMemo(
    () => filteredDocuments.map((document) => makeLibraryItem(document, scopedKnownFolderIds)),
    [filteredDocuments, makeLibraryItem, scopedKnownFolderIds],
  )
  const allLibraryFolders = useMemo<LibraryFolder[]>(
    () => allFolders.map((folder) => ({ id: folder.id, name: folder.name, collapsed: folder.is_collapsed })),
    [allFolders],
  )
  const libraryFolders = useMemo<LibraryFolder[]>(
    () =>
      scopedFolders.map((folder) => ({
        id: folder.id,
        name: folder.name,
        collapsed: folder.is_collapsed,
        detail: folder.course_id ? courseNames.get(folder.course_id) : undefined,
      })),
    [scopedFolders, courseNames],
  )

  const countsKnown = !foldersLoading && (documents.length > 0 || (!loading && error == null))
  const deferredQuery = useDeferredValue(query)
  const matchedIds = useMemo(
    () => buildLibraryListing(displayItems, libraryFolders, { sortMode: 'manual', query: deferredQuery }).matchedIds,
    [displayItems, libraryFolders, deferredQuery],
  )
  const visibleCount = countsKnown ? matchedIds.size : null
  const items = foldersLoading ? [] : displayItems
  const foldersForList = foldersLoading ? [] : libraryFolders

  const failureNotice = (taskIds: readonly string[]): string => {
    const titles = taskIds.map((taskId) => documentsByTaskIdRef.current.get(taskId)?.title ?? taskId)
    return t('Could not update these papers: {{titles}}. Retry the remaining selection.', {
      titles: titles.join(', '),
    })
  }

  const selectFailed = (taskIds: readonly string[]) => {
    const docIds = taskIds.flatMap((taskId) => {
      const docId = taskIdToDocIdRef.current.get(taskId)
      return docId ? [docId] : []
    })
    if (docIds.length > 0) libraryRef.current?.startSelect(docIds)
  }

  function resolveTaskIds(ids: readonly string[]): string[] {
    const seen = new Set<string>()
    const result: string[] = []
    for (const id of ids) {
      const taskId = documentById.get(id)?.taskId
      if (!taskId || seen.has(taskId)) continue
      seen.add(taskId)
      result.push(taskId)
    }
    return result
  }

  function uploadTarget(): PaperUploadTarget {
    const selected = selectedDocumentId ? documentById.get(selectedDocumentId) : undefined
    const folderId =
      selected?.folderId && scopedFolders.some((folder) => folder.id === selected.folderId)
        ? selected.folderId
        : null
    return { folderId, courseId: filterCourseId }
  }

  function createCourseFor(moveIds?: readonly string[]): string | null {
    if (activeCourseFilter === 'none') return null
    if (activeCourseFilter !== 'all') return activeCourseFilter
    if (!moveIds || moveIds.length === 0) return null
    const courseIds = moveIds.map((id) => documentById.get(id)?.courseId ?? null)
    return courseIds.every((courseId) => courseId === courseIds[0]) ? courseIds[0] : null
  }

  function describeMoveCourse(savedState: PaperMoveState, actualState: PaperMoveState): string | undefined {
    const changed: (string | null)[] = []
    for (const [taskId, courseId] of actualState.courseById) {
      const before = savedState.courseById.get(taskId) ?? null
      const after = courseId ?? null
      if (before !== after) changed.push(after)
    }
    if (changed.length === 0) return undefined
    const [first] = changed
    if (!changed.every((courseId) => courseId === first)) return undefined
    if (first === null) return t('Moved. The paper is now uncategorized.')
    const name = courseNamesRef.current.get(first)
    return name ? t('Moved. The course is now {{name}}.', { name }) : undefined
  }

  function applyState(from: PaperMoveState, to: PaperMoveState, previous: PaperMoveState, next: PaperMoveState) {
    const docByTask = taskIdToDocIdRef.current
    const taskIds = new Set<string>([
      ...from.folderById.keys(),
      ...to.folderById.keys(),
      ...from.courseById.keys(),
      ...to.courseById.keys(),
      ...from.versionById.keys(),
      ...to.versionById.keys(),
    ])
    const updates: PaperPlacement[] = []
    for (const taskId of taskIds) {
      if (!docByTask.has(taskId)) continue
      const folderDiff = (from.folderById.get(taskId) ?? null) !== (to.folderById.get(taskId) ?? null)
      const courseDiff = (from.courseById.get(taskId) ?? null) !== (to.courseById.get(taskId) ?? null)
      const versionDiff = (from.versionById.get(taskId) ?? 0) !== (to.versionById.get(taskId) ?? 0)
      const originalDiff =
        (previous.folderById.get(taskId) ?? null) !== (next.folderById.get(taskId) ?? null) ||
        (previous.courseById.get(taskId) ?? null) !== (next.courseById.get(taskId) ?? null)
      if (!folderDiff && !courseDiff && !versionDiff && !originalDiff) continue
      updates.push({
        taskId,
        folderId: to.folderById.get(taskId) ?? null,
        courseId: to.courseById.get(taskId) ?? null,
        placementVersion: to.versionById.get(taskId) ?? from.versionById.get(taskId) ?? 0,
      })
    }
    if (updates.length > 0) onPlacementsChange(updates)
    if (!sameIds(from.ids, to.ids)) {
      const docIds = to.ids.flatMap((taskId) => {
        const docId = docByTask.get(taskId)
        return docId ? [docId] : []
      })
      onReorderDocuments(docIds)
    }
    if (from.sortMode !== to.sortMode || previous.sortMode !== next.sortMode) {
      setSortMode(to.sortMode)
    }
  }

  function runMove(rawIntent: PaperMoveIntent): void {
    const taskIds = resolveTaskIds(rawIntent.ids)
    if (taskIds.length === 0) return
    const previous = snapshotPlacementState(documents, allFolders, sortMode)

    let intent = rawIntent
    if (rawIntent.kind === 'items') {
      const fullOrder = fullLibraryOrder(allLibraryItems, allLibraryFolders, sortMode)
      const mergedOrder = mergePaperOrder(fullOrder, rawIntent.orderTaskIds)
      const orderTaskIds = mergedOrder.flatMap((id) => {
        const taskId = documentById.get(id)?.taskId
        return taskId ? [taskId] : []
      })
      const targetTaskId = documentById.get(rawIntent.target.id)?.taskId ?? rawIntent.target.id
      intent = {
        ...rawIntent,
        orderTaskIds,
        target: { ...rawIntent.target, id: targetTaskId },
      }
    }

    const next = applyIntentToState(previous, intent, taskIds, allFolders)
    const placementChanged = taskIds.some((taskId) => placementDiffers(previous, next, taskId))
    if (intent.kind !== 'items') {
      if (!placementChanged) return
    } else if (
      sameIds(previous.ids, next.ids) &&
      previous.sortMode === next.sortMode &&
      !placementChanged
    ) {
      return
    }

    const batch = intent.batch || taskIds.length > 1
    const itemsTarget =
      intent.kind === 'items' ? { id: intent.target.id, placement: intent.target.placement } : undefined
    const replayMatchedIds =
      activeCourseFilter === 'all' && !deferredQuery.trim()
        ? undefined
        : new Set(
            [...matchedIds].flatMap((id) => {
              const taskId = documentById.get(id)?.taskId
              return taskId ? [taskId] : []
            }),
          )

    let movedTaskIds = [...taskIds]
    let writtenTaskIds: string[] = []

    void move({
      previous,
      next,
      apply: (from, to) => applyState(from, to, previous, next),
      refresh: async (savedState) => refreshPlacementState(savedState, await readPlacements()),
      describe: describeMoveCourse,
      failureLabel: placementChanged ? 'Failed to move this paper.' : undefined,
      save: async (savedState, requestedState, undo, baseline, beforeWrite) => {
        const candidateIds = undo ? writtenTaskIds : movedTaskIds
        const pending = candidateIds.filter((taskId) => placementDiffers(savedState, requestedState, taskId))
        let actualState: PaperMoveState = {
          ...savedState,
          folderById: new Map(savedState.folderById),
          courseById: new Map(savedState.courseById),
          versionById: new Map(savedState.versionById),
        }
        let failedTaskIds: string[] = []
        let conflictTaskIds: string[] = []
        let otherTaskIds: string[] = []

        if (pending.length > 0) {
          const moves = undo
            ? buildUndoMoves(pending, savedState, requestedState, lastPlacementVersionsRef.current, allFoldersRef.current)
            : buildForwardMoves(pending, savedState, requestedState)
          let results
          try {
            results = await onMovePapers(moves)
          } catch (cause) {
            if (mountedRef.current) {
              const label = batch && pending.length > 1 ? failureNotice(pending) : 'Failed to move this paper.'
              setNotice(explainFailure(label, cause, t))
              if (!undo && batch) selectFailed(pending)
              // The target folder or course is gone, so the next attempt needs the current lists.
              if (cause instanceof ApiError && cause.statusCode === 404) onRefresh()
            }
            return null
          }
          const outcome = applyMoveResults(savedState, moves, results)
          actualState = outcome.actual
          failedTaskIds = outcome.failedTaskIds
          conflictTaskIds = outcome.conflictTaskIds
          otherTaskIds = outcome.otherTaskIds
          writtenTaskIds = outcome.writtenTaskIds
          for (const [taskId, version] of outcome.savedVersions) {
            lastPlacementVersionsRef.current.set(taskId, version)
          }
          if (failedTaskIds.length > 0) {
            movedTaskIds = movedTaskIds.filter((taskId) => !failedTaskIds.includes(taskId))
            const parts: string[] = []
            if (conflictTaskIds.length > 0) {
              const titles = conflictTaskIds.map(
                (taskId) => documentsByTaskIdRef.current.get(taskId)?.title ?? taskId,
              )
              parts.push(
                t('These papers were moved in another tab: {{titles}}. The latest location is shown.', {
                  titles: titles.join(', '),
                }),
              )
            }
            if (otherTaskIds.length > 0) parts.push(failureNotice(otherTaskIds))
            if (mountedRef.current) {
              setNotice(parts.join(' '))
              if (!undo && batch) selectFailed(failedTaskIds)
            }
          }
          if (movedTaskIds.length === 0) {
            beforeWrite(actualState)
            return null
          }
        }

        if (intent.kind === 'items') {
          beforeWrite(actualState, 'Could not save the new order.')
          const ids = replayLibraryOrder({
            latest: savedState.ids,
            previous: failedTaskIds.length > 0 ? undefined : baseline.ids,
            requested: requestedState.ids,
            ids: movedTaskIds,
            matchedIds: replayMatchedIds,
            target: undo ? undefined : itemsTarget,
            fromAutomatic: !undo && failedTaskIds.length === 0 && intent.from !== 'manual',
          })
          await onReorder(ids)
          actualState.ids = mergePaperOrder(actualState.ids, ids)
          actualState.sortMode = requestedState.sortMode
        }

        if (!undo && batch && failedTaskIds.length === 0 && mountedRef.current) {
          libraryRef.current?.exitSelection()
        }
        return actualState
      },
    })
  }

  function handleDrop(change: LibraryDrop): void {
    if (change.type === 'folders') {
      const previous = snapshotPlacementState(documents, allFolders, sortMode)
      const order = mergePaperOrder(previous.folderOrder, change.order)
      if (sameIds(order, previous.folderOrder)) return
      const next = { ...previous, folderOrder: order }
      void move({
        previous,
        next,
        apply: () => undefined,
        save: async (savedState, requestedState) => {
          await onReorderFolders(requestedState.folderOrder)
          return { ...savedState, folderOrder: requestedState.folderOrder }
        },
      })
      return
    }
    if (change.type === 'into-folder') {
      runMove({
        kind: 'folder',
        ids: change.ids,
        folderId: change.folderId,
        batch: change.ids.length > 1,
      })
      return
    }
    if (change.type === 'items') {
      runMove({
        kind: 'items',
        ids: change.ids,
        folderId: change.folderId,
        orderTaskIds: change.order,
        from: change.from === 'created' ? DEFAULT_PAPER_SORT_MODE : change.from,
        target: change.target,
        batch: change.ids.length > 1,
      })
    }
  }

  function deleteDocuments(docs: PaperLibraryDocument[], batch: boolean): void {
    if (docs.length === 0) return
    setNotice(null)
    if (!batch && docs.length === 1) {
      onDelete(docs[0])
      return
    }
    setDeleteTargets(docs)
  }

  async function confirmDeleteSelection(): Promise<void> {
    const targets = deleteTargets
    if (!targets) return
    setIsDeletingSelection(true)
    setNotice(null)
    try {
      const failed = await onDeleteSelected(targets)
      if (!mountedRef.current) return
      if (failed.length > 0) {
        libraryRef.current?.startSelect(failed)
        const titles = failed.map((id) => documentById.get(id)?.title ?? id)
        setNotice(
          t('Could not update these papers: {{titles}}. Retry the remaining selection.', {
            titles: titles.join(', '),
          }),
        )
      } else {
        libraryRef.current?.exitSelection()
      }
    } catch (cause) {
      if (mountedRef.current) setNotice(explainFailure('Failed to delete this paper.', cause, t))
    } finally {
      if (mountedRef.current) {
        setIsDeletingSelection(false)
        setDeleteTargets(null)
      }
    }
  }

  async function confirmDeleteFolder(): Promise<void> {
    const folder = folderToDelete
    if (!folder) return
    setIsDeletingFolder(true)
    setNotice(null)
    try {
      await onDeleteFolder(folder.id)
    } catch (cause) {
      if (mountedRef.current) setNotice(explainFailure('Could not delete the folder', cause, t))
    } finally {
      if (mountedRef.current) {
        setIsDeletingFolder(false)
        setFolderToDelete(null)
      }
    }
  }

  const createFolder = async (name: string, moveIds?: string[]): Promise<void> => {
    const courseId = createCourseFor(moveIds)
    const created = await onCreateFolder(name, courseId)
    if (moveIds && moveIds.length > 0) {
      runMove({
        kind: 'folder',
        ids: moveIds,
        folderId: created.id,
        folderCourse: created.course_id ?? null,
        batch: moveIds.length > 1,
      })
    }
  }

  function buildFolderEntries(docs: PaperLibraryDocument[], batch: boolean): MenuEntry[] {
    const currentFolders = docs.map((document) =>
      document.folderId && scopedFolders.some((folder) => folder.id === document.folderId)
        ? document.folderId
        : null,
    )
    const commonFolder =
      currentFolders.length > 0 && currentFolders.every((folderId) => folderId === currentFolders[0])
        ? currentFolders[0]
        : undefined
    const entries: MenuEntry[] = scopedFolders.map((folder) => ({
      id: `move-folder:${folder.id}`,
      label: folder.name,
      userContent: true,
      checked: commonFolder === folder.id,
      hint: activeCourseFilter === 'all' && folder.course_id ? courseNames.get(folder.course_id) : undefined,
      onSelect: () =>
        runMove({
          kind: 'folder',
          ids: docs.map((document) => document.id),
          folderId: folder.id,
          batch,
        }),
    }))
    entries.push({
      id: 'move-folder:top',
      label: t('Top level'),
      checked: commonFolder === null,
      onSelect: () =>
        runMove({
          kind: 'folder',
          ids: docs.map((document) => document.id),
          folderId: null,
          batch,
        }),
    })
    entries.push({ kind: 'separator', id: 'move-folder:new-separator' })
    entries.push({
      id: 'move-folder:new',
      label: t('New folder…'),
      icon: <FolderPlus aria-hidden="true" />,
      onSelect: () => libraryRef.current?.startCreateFolder(docs.map((document) => document.id)),
    })
    return entries
  }

  function buildCourseEntries(docs: PaperLibraryDocument[], batch: boolean): MenuEntry[] {
    const courseIds = docs.map((document) => document.courseId)
    const common = courseIds.length > 0 && courseIds.every((id) => id === courseIds[0]) ? courseIds[0] : undefined
    const entries: MenuEntry[] = courses.map((course) => ({
      id: `move-course:${course.id}`,
      label: course.name,
      userContent: true,
      checked: common === course.id,
      onSelect: () =>
        runMove({
          kind: 'course',
          ids: docs.map((document) => document.id),
          courseId: course.id,
          batch,
        }),
    }))
    entries.push({
      id: 'move-course:uncategorized',
      label: t('Uncategorized'),
      checked: common === null,
      onSelect: () =>
        runMove({
          kind: 'course',
          ids: docs.map((document) => document.id),
          courseId: null,
          batch,
        }),
    })
    return entries
  }

  const itemMenu = (ids: string[], context?: { selecting?: boolean }): MenuEntry[] => {
    const validDocs = ids
      .map((id) => documentById.get(id))
      .filter((document): document is PaperLibraryDocument => document !== undefined)
    if (validDocs.length === 0) return []
    const multiple = validDocs.length > 1 || Boolean(context?.selecting)
    const entries: MenuEntry[] = []
    const first = validDocs[0]
    if (!multiple) {
      entries.push({
        id: 'rename',
        label: t('Rename'),
        icon: <Pencil aria-hidden="true" />,
        onSelect: () => libraryRef.current?.startRename(first.id),
      })
    }
    entries.push({
      id: 'move-folder',
      kind: 'submenu',
      label: t('Move to folder'),
      icon: <FolderInput aria-hidden="true" />,
      entries: buildFolderEntries(validDocs, multiple),
    })
    entries.push({
      id: 'move-course',
      kind: 'submenu',
      label: t('Move to course'),
      ariaLabel: multiple ? t('Move to course') : `${t('Move to course')}: ${first.title}`,
      icon: <BookOpen aria-hidden="true" />,
      entries: buildCourseEntries(validDocs, multiple),
    })
    if (!multiple) {
      if (first.parseStatus === 'failed') {
        entries.push({
          id: 'reparse',
          label: t('Reparse'),
          icon: <RefreshCw aria-hidden="true" />,
          disabled: retryingDocumentIds.includes(first.id),
          onSelect: () => onRetryParse(first),
        })
      }
      entries.push({
        id: 'select-multiple',
        label: t('Select multiple'),
        icon: <ListChecks aria-hidden="true" />,
        onSelect: () => libraryRef.current?.startSelect([first.id]),
      })
    }
    if (entries.length > 0) entries.push({ kind: 'separator', id: 'delete-separator' })
    entries.push({
      id: 'delete',
      label:
        validDocs.length > 1 ? t('Delete {{count}} papers', { count: validDocs.length }) : t('Delete'),
      icon: <Trash2 aria-hidden="true" />,
      danger: true,
      onSelect: () => deleteDocuments(validDocs, multiple),
    })
    return entries
  }

  const folderMenu = (id: string): MenuEntry[] => {
    const folder = allFolders.find((entry) => entry.id === id)
    if (!folder) return []
    const entries: MenuEntry[] = [
      {
        id: 'rename',
        label: t('Rename'),
        icon: <Pencil aria-hidden="true" />,
        onSelect: () => libraryRef.current?.startRename(id),
      },
      {
        id: 'upload-here',
        label: t('Upload PDF here'),
        icon: <Upload aria-hidden="true" />,
        onSelect: () => onUpload({ folderId: folder.id, courseId: filterCourseId }),
      },
    ]
    entries.push({ kind: 'separator', id: 'delete-separator' })
    entries.push({
      id: 'delete',
      label: t('Delete Folder'),
      icon: <Trash2 aria-hidden="true" />,
      danger: true,
      onSelect: () => setFolderToDelete(folder),
    })
    return entries
  }

  const blankMenu: MenuEntry[] = [
    {
      id: 'new-folder',
      label: t('New Folder'),
      icon: <FolderPlus aria-hidden="true" />,
      onSelect: () => libraryRef.current?.startCreateFolder(),
    },
    {
      id: 'select-multiple',
      label: t('Select multiple'),
      icon: <ListChecks aria-hidden="true" />,
      disabled: documents.length === 0,
      onSelect: () => libraryRef.current?.startSelect([]),
    },
    {
      id: 'refresh',
      label: t('Refresh'),
      icon: <RefreshCw className={listLoading ? 'animate-spin' : undefined} aria-hidden="true" />,
      disabled: listLoading,
      onSelect: onRefresh,
    },
  ]

  const scopeEntries: MenuEntry[] = [...blankMenu]
  const scope: LibraryScope = {
    label: t('Paper library'),
    count: visibleCount,
    entries: scopeEntries,
    active: activeCourseFilter !== 'all',
    onClear: () => setCourseFilter('all'),
  }

  const courseEntries: MenuEntry[] = [
    {
      id: 'course:all',
      label: t('All courses'),
      checked: activeCourseFilter === 'all',
      onSelect: () => setCourseFilter('all'),
    },
    ...courses.map((course): MenuEntry => ({
      id: `course:${course.id}`,
      label: course.name,
      userContent: true,
      checked: activeCourseFilter === course.id,
      onSelect: () => setCourseFilter(course.id),
    })),
    {
      id: 'course:none',
      label: t('Uncategorized'),
      checked: activeCourseFilter === 'none',
      onSelect: () => setCourseFilter('none'),
    },
  ]

  const problems: ReactNode[] = []
  if (error) {
    problems.push(
      <div key="papers-error" className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words">{explainError(error, t)}</span>
        <button
          type="button"
          onClick={onRefresh}
          disabled={listLoading}
          className={cn(controlButton, 'h-7 px-2 text-xs')}
        >
          {t('Retry')}
        </button>
      </div>,
    )
  }
  if (foldersError != null) {
    problems.push(
      <div key="folders-error" className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words">
          {explainFailure('Paper folders could not be loaded.', foldersError, t)}
        </span>
        <button
          type="button"
          onClick={onRefresh}
          disabled={listLoading}
          className={cn(controlButton, 'h-7 px-2 text-xs')}
        >
          {t('Retry')}
        </button>
      </div>,
    )
  }
  const problemNode = problems.length > 0 ? <div className="space-y-1">{problems}</div> : undefined

  const noticeNode = notice ? (
    <div role="alert" className="flex items-start justify-between gap-2">
      <span className="min-w-0 break-words">{notice}</span>
      <Tooltip>
        <button
          type="button"
          onClick={() => setNotice(null)}
          className="shrink-0 rounded-md p-0.5 hover:bg-destructive/10"
          aria-label={t('Dismiss')}
        >
          <X className="size-3" aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  ) : undefined

  const empty = (
    <EmptyState title={t('Paper library')}>
      {t('No papers yet. Upload a PDF to start reading here.')}
    </EmptyState>
  )

  return (
    <>
      <Library
        ref={libraryRef}
        kind="paper"
        items={items}
        folders={foldersForList}
        selectedId={selectedDocumentId}
        loading={listLoading}
        problem={problemNode}
        sortMode={sortMode}
        onSortModeChange={(mode) => setSortMode(mode === 'created' ? DEFAULT_PAPER_SORT_MODE : mode)}
        query={query}
        onQueryChange={setQuery}
        scope={scope}
        sortModes={PAPER_SORT_MODES}
        baseSortMode={DEFAULT_PAPER_SORT_MODE}
        filterGroups={[{ heading: t('Course'), entries: courseEntries }]}
        itemMenu={itemMenu}
        folderMenu={folderMenu}
        blankMenu={blankMenu}
        onOpen={(item) => {
          const document = documentById.get(item.id)
          if (document) onSelect(document)
        }}
        onRename={(id, title) => {
          const document = documentById.get(id)
          if (!document) return
          return onRename(document, title)
        }}
        onToggleFolder={onToggleFolder}
        onRenameFolder={onRenameFolder}
        onCreateFolder={createFolder}
        onDrop={handleDrop}
        primary={{
          label: t('Upload PDF'),
          icon: <Upload aria-hidden="true" />,
          onSelect: () => onUpload(uploadTarget()),
        }}
        onOpenTrash={onOpenTrash}
        notice={noticeNode}
        empty={empty}
        onDropFiles={
          onUploadFiles
            ? (files, folderId) => onUploadFiles(files, { folderId, courseId: filterCourseId })
            : undefined
        }
        highlightFolderId={highlightFolderId}
        busy={isDeletingSelection || isDeletingFolder}
        headerProps={headerProps}
        renderCard={(id) => {
          const document = documentById.get(id)
          if (!document) return null
          return (
            <StudyCard
              kind="paper"
              id={document.taskId}
              title={document.title}
              parseStatus={document.parseStatus}
            />
          )
        }}
      />
      <DeleteConfirmDialog
        isOpen={deleteTargets !== null}
        noteTitle={deleteTargets ? t('{{count}} selected', { count: deleteTargets.length }) : ''}
        isDeleting={isDeletingSelection}
        dialogTitle={deleteTargets && deleteTargets.length > 1 ? t('Delete selected') : 'Delete Paper'}
        recovery="trash"
        onConfirm={() => void confirmDeleteSelection()}
        onCancel={() => {
          if (!isDeletingSelection) setDeleteTargets(null)
        }}
      />
      <DeleteConfirmDialog
        isOpen={folderToDelete !== null}
        noteTitle={folderToDelete?.name ?? ''}
        isDeleting={isDeletingFolder}
        dialogTitle="Delete Folder"
        recovery="trash"
        description="Its papers stay and move to the top level."
        onConfirm={() => void confirmDeleteFolder()}
        onCancel={() => {
          if (!isDeletingFolder) setFolderToDelete(null)
        }}
      />
    </>
  )
}
