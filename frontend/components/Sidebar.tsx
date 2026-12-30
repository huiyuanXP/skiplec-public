import { useDeferredValue, useEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { useWorkspaceNavigation } from '@/contexts/WorkspaceExitContext'
import {
  BookOpen,
  Copy,
  Download,
  FolderInput,
  FolderPlus,
  ListChecks,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  X,
} from 'lucide-react'
import { Note, GeneratingNote } from '../types'
import type { HtmlNoteItem, NoteBatchAction, NoteFolder, TrashKind } from '../services/api'
import type { CourseScope } from './CourseSwitcher'
import {
  Library,
  StudyCard,
  buildLibraryListing,
  type LibraryDrop,
  type LibraryFolder,
  type LibraryItem,
  type LibraryScope,
  type LibrarySelectionActions,
} from './Library'
import { mergeVisibleOrder, replayLibraryOrder } from './Library/libraryModel'
import { useLibraryMoves } from './Library/useLibraryMoves'
import type { ChapterProgress } from '@/lib/chapterProgress'
import {
  NOTE_SORT_MODES,
  loadNoteSortMode,
  noteDetails,
  noteLabel,
  saveNoteSortMode,
  type NoteSortMode,
} from './sidebarNotes'
import { UnfinishedTasks } from './UnfinishedTasks'
import { EmptyState } from './ui/EmptyState'
import { Tooltip } from './ui/Tooltip'
import { DeleteConfirmDialog } from './DeleteConfirmDialog'
import { TrashDialog } from './TrashDialog'
import { useTaskNotifications } from './NotificationSystem'
import { explainError, explainFailure } from '../lib/providerErrors'
import { cn } from '@/lib/utils'
import { controlButton, controlQuietButton } from './ui/controls'
import type { MenuEntry } from './ui/Menu'

interface SidebarProps {
  selectedNoteId: string | null
  onSelectNote: (noteId: string) => void
  onNewNote: (folderId?: string | null) => void
  notes: Note[]
  onNotesChange?: (notes: Note[]) => void
  onBatchNotes?: (ids: string[], action: NoteBatchAction, targetId?: string | null) => Promise<string[]>
  onExportNotes?: (ids: string[]) => void
  onDeleteNote?: (noteId: string, noteTitle: string) => void
  onRenameNote?: (noteId: string, newTitle: string) => Promise<void>
  onTogglePinNote?: (noteId: string, pinned: boolean) => Promise<void>
  onDuplicateNote?: (noteId: string) => Promise<void>
  generatingNotes?: GeneratingNote[]
  selectedGeneratingNoteId?: string | null
  onSelectGeneratingNote?: (id: string) => void
  onDeleteGeneratingNote?: (id: string, title: string) => void
  onRefresh?: () => void
  loadingNotes?: boolean
  notesError?: unknown
  folders?: NoteFolder[]
  onCreateFolder?: (name: string, courseId?: string | null) => Promise<NoteFolder | null>
  onRenameFolder?: (folderId: string, name: string) => Promise<void>
  onDeleteFolder?: (folderId: string) => Promise<void>
  onToggleFolderCollapse?: (folderId: string) => Promise<void>
  onReorderFolders?: (folderIds: string[]) => Promise<void>
  onMoveNoteToFolder?: (noteId: string, folderId: string | null) => Promise<void>
  readNoteOrder?: () => Promise<Pick<HtmlNoteItem, 'task_id' | 'folder_id' | 'course_id' | 'pinned'>[]>
  onSaveMovePin?: (taskId: string, pinned: boolean) => Promise<void>
  onReorderNotes?: (taskIds: string[]) => Promise<void>
  highlightFolderId?: string | null
  clearFilterToken?: number
  courseScope?: CourseScope
  onDropFiles?: (files: File[]) => void
  onTrashRestored?: (kind: TrashKind) => void | Promise<void>
  /** Live reading progress of the open note, shown on its hover card. */
  noteProgress?: ChapterProgress
}

interface NotePlacement {
  ids: string[]
  sortMode: NoteSortMode
  folderOrder: string[]
  pinned: Set<string>
  folderById: Map<string, string | null>
}

type NoteMove = LibraryDrop | { type: 'into-folder'; ids: string[]; folderId: string | null; batch: boolean }

// A delayed undo keeps edits and notes added since the drag.
function placeNotes(notes: Note[], order: string[], changes: Map<string, Partial<Note>>): Note[] {
  const moved = notes.map((note) => changes.has(note.id) ? { ...note, ...changes.get(note.id) } : note)
  if (!order.length) return moved
  const byId = new Map(moved.map((note) => [note.id, note]))
  return mergeVisibleOrder(moved.map((note) => note.id), order).map((id) => byId.get(id)!)
}

const pinnedGroup = Symbol('pinned')
function groupOf(placement: NotePlacement, id: string) {
  return placement.pinned.has(id) ? pinnedGroup : placement.folderById.get(id) ?? null
}

export function Sidebar({
  selectedNoteId,
  onSelectNote,
  onNewNote,
  notes,
  onNotesChange,
  onBatchNotes,
  onExportNotes,
  onDeleteNote,
  onRenameNote,
  onTogglePinNote,
  onDuplicateNote,
  generatingNotes = [],
  selectedGeneratingNoteId,
  onSelectGeneratingNote,
  onDeleteGeneratingNote,
  onRefresh,
  loadingNotes = false,
  notesError,
  folders = [],
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onToggleFolderCollapse,
  onReorderFolders,
  onMoveNoteToFolder,
  readNoteOrder,
  onSaveMovePin,
  onReorderNotes,
  highlightFolderId,
  clearFilterToken,
  courseScope,
  onDropFiles,
  onTrashRestored,
  noteProgress,
}: SidebarProps): JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { navigate: workspaceNavigate } = useWorkspaceNavigation()
  const { notifyError } = useTaskNotifications()
  const libraryRef = useRef<LibrarySelectionActions>(null)
  const [sortMode, setSortMode] = useState<NoteSortMode>(loadNoteSortMode)
  const [query, setQuery] = useState('')
  const [batchNotice, setBatchNotice] = useState<string | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchDeleteIds, setBatchDeleteIds] = useState<string[] | null>(null)
  const [folderToDelete, setFolderToDelete] = useState<NoteFolder | null>(null)
  const [isDeletingFolder, setIsDeletingFolder] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const batchTokenRef = useRef(0)
  const courseSessionRef = useRef(0)
  const mountedRef = useRef(true)
  const latestNotes = useRef(notes)
  latestNotes.current = notes

  const scopedCourseId = courseScope ? courseScope.currentCourseId : undefined
  const { move, dismissUndo } = useLibraryMoves<NotePlacement>(setBatchNotice, scopedCourseId)
  const currentCourse = courseScope?.courses.find((course) => course.id === courseScope.currentCourseId) ?? null
  const scopedFolders = useMemo(
    () =>
      scopedCourseId === undefined
        ? folders
        : folders.filter((folder) => (folder.course_id ?? null) === scopedCourseId),
    [folders, scopedCourseId],
  )
  const scopedNotes = useMemo(
    () =>
      scopedCourseId === undefined
        ? notes
        : notes.filter((note) => (note.courseId ?? null) === scopedCourseId),
    [notes, scopedCourseId],
  )
  const noteById = useMemo(() => new Map(notes.map((note) => [note.id, note])), [notes])
  const details = useMemo(() => noteDetails(scopedNotes, i18n?.language), [scopedNotes, i18n?.language])
  const libraryItems = useMemo<LibraryItem[]>(
    () =>
      scopedNotes.map((note) => {
        const folderId = note.folderId && scopedFolders.some((folder) => folder.id === note.folderId)
          ? note.folderId
          : null
        return {
          id: note.id,
          title: noteLabel(note),
          originalTitle: note.title,
          folderId,
          pinned: Boolean(note.pinned),
          detail: details.get(note.id),
          modifiedAt: note.modifiedAt,
          createdAt: note.createdAt,
        }
      }),
    [scopedNotes, scopedFolders, details],
  )
  const libraryFolders = useMemo<LibraryFolder[]>(
    () => scopedFolders.map((folder) => ({ id: folder.id, name: folder.name, collapsed: folder.is_collapsed })),
    [scopedFolders],
  )
  const libraryItemById = useMemo(
    () => new Map(libraryItems.map((item) => [item.id, item])),
    [libraryItems],
  )
  const countsKnown = scopedNotes.length > 0 || (!loadingNotes && notesError == null)
  const deferredQuery = useDeferredValue(query)
  const matchedIds = useMemo(
    () => buildLibraryListing(libraryItems, libraryFolders, { sortMode: 'manual', query: deferredQuery }).matchedIds,
    [libraryItems, libraryFolders, deferredQuery],
  )
  const visibleCount = countsKnown ? matchedIds.size : null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      courseSessionRef.current += 1
    }
  }, [])

  useEffect(() => {
    courseSessionRef.current += 1
    setQuery('')
    setBatchNotice(null)
    setBatchDeleteIds(null)
    setFolderToDelete(null)
  }, [scopedCourseId])

  useEffect(() => {
    setQuery('')
  }, [clearFilterToken])

  function changeSortMode(mode: NoteSortMode): void {
    setSortMode(mode)
    saveNoteSortMode(mode)
  }

  function failedNotice(failedIds: readonly string[]): string {
    const titles = failedIds.map((id) => {
      const note = noteById.get(id)
      return note ? noteLabel(note) : id
    })
    return t('Could not update these notes: {{titles}}. Retry the remaining selection.', {
      titles: titles.join(', '),
    })
  }

  async function runBatch(
    ids: string[],
    action: NoteBatchAction,
    targetId?: string | null,
    session = courseSessionRef.current,
  ): Promise<string[]> {
    if (!onBatchNotes || ids.length === 0) return ids
    const token = session === courseSessionRef.current ? ++batchTokenRef.current : null
    if (token !== null) {
      setBatchBusy(true)
      setBatchNotice(null)
    }
    try {
      const failed = await onBatchNotes(ids, action, targetId)
      if (!mountedRef.current || courseSessionRef.current !== session) {
        if (failed.length > 0) notifyError(t('Task failed'), failedNotice(failed))
        return failed
      }
      if (failed.length === 0) {
        libraryRef.current?.exitSelection()
        return failed
      }
      libraryRef.current?.startSelect(failed)
      setBatchNotice(failedNotice(failed))
      return failed
    } catch (error) {
      const message =
        error instanceof Error && error.name === 'BatchUserMessageError'
          ? explainError(error, t)
          : explainFailure('Could not update notes.', error, t)
      const remaining =
        typeof error === 'object' && error !== null && 'remainingIds' in error
          ? (error as { remainingIds?: unknown }).remainingIds
          : undefined
      const failed = Array.isArray(remaining) ? remaining as string[] : ids
      if (!mountedRef.current || courseSessionRef.current !== session) {
        notifyError(t('Task failed'), message)
      } else {
        if (Array.isArray(remaining)) libraryRef.current?.startSelect(failed)
        setBatchNotice(message)
      }
      return failed
    } finally {
      if (mountedRef.current && batchTokenRef.current === token) setBatchBusy(false)
    }
  }

  function moveToFolder(ids: string[], folderId: string | null, batch = ids.length > 1): void {
    if (ids.length === 0) return
    handleDrop({ type: 'into-folder', ids, folderId, batch })
  }

  function moveToCourse(ids: string[], courseId: string | null, batch = ids.length > 1): void {
    if (ids.length === 0) return
    if (courseId === courseScope?.currentCourseId) return
    dismissUndo()
    if (batch && onBatchNotes) {
      void runBatch(ids, 'move_course', courseId)
      return
    }
    if (courseScope) void courseScope.onMoveNoteToCourse(ids[0], courseId)
  }

  function pinNotes(ids: string[]): void {
    if (!onTogglePinNote || ids.length === 0) return
    const pinned = ids.every((id) => Boolean(noteById.get(id)?.pinned))
    const target = !pinned
    for (const id of ids) {
      if (Boolean(noteById.get(id)?.pinned) !== target) void onTogglePinNote(id, target)
    }
  }

  function deleteNotes(ids: string[], batch = ids.length > 1): void {
    if (ids.length === 0) return
    if (batch) {
      if (onBatchNotes) setBatchDeleteIds(ids)
      return
    }
    const note = noteById.get(ids[0])
    if (note && onDeleteNote) onDeleteNote(note.id, noteLabel(note))
  }

  function exportNotes(ids: string[]): void {
    if (!onExportNotes) return
    onExportNotes(ids)
    libraryRef.current?.exitSelection()
  }

  function handleDrop(change: NoteMove): void {
    const session = courseSessionRef.current
    const previous: NotePlacement = {
      ids: scopedNotes.map((note) => note.id),
      sortMode,
      folderOrder: scopedFolders.map((folder) => folder.id),
      folderById: new Map(libraryItems.map((item) => [item.id, item.folderId])),
      pinned: new Set(libraryItems.filter((item) => item.pinned).map((item) => item.id)),
    }
    const next = { ...previous }
    const target = change.type === 'items' ? change.target : undefined
    const pin = target && previous.pinned.has(target.id)
    let moved = change.type === 'folders' ? [] : change.ids
    if (change.type === 'folders') {
      next.folderOrder = change.order
    } else {
      next.folderById = new Map(previous.folderById)
      next.pinned = new Set(previous.pinned)
      for (const id of change.ids) {
        if (!pin) next.folderById.set(id, change.folderId)
        if (pin) next.pinned.add(id)
        else if (!('batch' in change)) next.pinned.delete(id)
      }
      if (change.type === 'items') {
        next.ids = change.order
        next.sortMode = 'manual'
      } else if (change.ids.every((id) =>
        previous.folderById.get(id) === change.folderId && previous.pinned.has(id) === next.pinned.has(id)
      )) return
    }

    const taskId = (id: string) => noteById.get(id)?.taskId ?? id
    void move({
      previous,
      next,
      refresh: change.type === 'items' && readNoteOrder ? async (saved) => {
        const rows = (await readNoteOrder()).filter((row) =>
          scopedCourseId === undefined || (row.course_id ?? null) === scopedCourseId,
        )
        const byTask = new Map(scopedNotes.map((note) => [note.taskId, note.id]))
        const ids = rows.map((row) => byTask.get(row.task_id) ?? row.task_id)
        if (moved.some((id) => !ids.includes(id))) throw new Error('Note not found')
        return {
          ...saved, ids,
          folderById: new Map(rows.map((row, i) => [ids[i], row.folder_id ?? null])),
          pinned: new Set(ids.filter((_, i) => rows[i].pinned)),
        }
      } : undefined,
      apply: (from, to) => {
        const changes = new Map<string, Partial<Note>>()
        for (const [id, folderId] of to.folderById) {
          const update: Partial<Note> = {}
          // A fast undo can settle before React renders the optimistic change.
          if (from.folderById.get(id) !== folderId || previous.folderById.get(id) !== next.folderById.get(id)) {
            update.folderId = folderId
          }
          if (from.pinned.has(id) !== to.pinned.has(id) || previous.pinned.has(id) !== next.pinned.has(id)) {
            update.pinned = to.pinned.has(id)
          }
          if (Object.keys(update).length) changes.set(id, update)
        }
        const reorder = change.type === 'items' || from.ids !== to.ids
        if (reorder || changes.size) onNotesChange?.(placeNotes(latestNotes.current, reorder ? to.ids : [], changes))
        if (from.ids !== to.ids || from.sortMode !== to.sortMode) changeSortMode(to.sortMode)
      },
      save: async (saved, requested, undo, baseline, beforeWrite) => {
        if (change.type === 'folders') {
          await onReorderFolders?.(requested.folderOrder)
          return { ...saved, folderOrder: requested.folderOrder }
        }

        const actual = { ...saved, folderById: new Map(saved.folderById), pinned: new Set(saved.pinned) }
        const moving = moved.filter((id) =>
          (undo || !pin) && saved.folderById.get(id) !== requested.folderById.get(id),
        )
        const batch = 'batch' in change ? change.batch : moving.length > 1
        const useBatch = !undo && batch && onBatchNotes && moving.length > 0
        const failed = useBatch ? await runBatch(moving, 'move_folder', change.folderId, session) : []
        moved = moved.filter((id) => !failed.includes(id))
        if (!moved.length) return null
        for (const id of moving) {
          if (failed.includes(id)) continue
          const folderId = requested.folderById.get(id) ?? null
          if (!useBatch) {
            beforeWrite(actual, 'Could not move the note')
            await onMoveNoteToFolder?.(id, folderId)
          }
          actual.folderById.set(id, folderId)
        }
        for (const id of moved) {
          const pinned = requested.pinned.has(id)
          if (saved.pinned.has(id) === pinned) continue
          beforeWrite(actual, 'Failed to update pin')
          if (onSaveMovePin) await onSaveMovePin(taskId(id), pinned)
          else if (onTogglePinNote) await onTogglePinNote(id, pinned)
          else throw new Error('Failed to update pin')
          if (pinned) actual.pinned.add(id)
          else actual.pinned.delete(id)
        }
        if (change.type === 'items') {
          beforeWrite(actual)
          const groups = new Set(moved.map((id) => groupOf(actual, id)))
          for (const group of groups) {
            const inGroup = (id: string) => groupOf(actual, id) === group
            const latest = saved.ids.filter(inGroup)
            const ids = replayLibraryOrder({
              latest,
              previous: failed.length ? undefined : baseline.ids.filter(inGroup),
              requested: requested.ids.filter(inGroup),
              ids: moved.filter(inGroup),
              matchedIds: deferredQuery.trim() ? matchedIds : undefined,
              target: undo ? undefined : target,
              fromAutomatic: !undo && !failed.length && change.from !== 'manual',
            })
            await onReorderNotes?.(ids.map(taskId))
            actual.ids = mergeVisibleOrder(actual.ids, ids)
          }
          actual.sortMode = requested.sortMode
        }
        return actual
      },
    })
  }

  const canSelect = countsKnown && Boolean(onBatchNotes) && Boolean(onExportNotes)

  const blankMenu: MenuEntry[] = []
  if (onCreateFolder) {
    blankMenu.push({
      id: 'new-folder',
      label: t('New Folder'),
      icon: <FolderPlus aria-hidden="true" />,
      onSelect: () => libraryRef.current?.startCreateFolder(),
    })
  }
  if (canSelect) {
    blankMenu.push({
      id: 'select-multiple',
      label: t('Select multiple'),
      icon: <ListChecks aria-hidden="true" />,
      onSelect: () => libraryRef.current?.startSelect([]),
    })
  }
  if (onRefresh) {
    blankMenu.push({
      id: 'refresh',
      label: t('Refresh'),
      icon: <RefreshCw className={loadingNotes ? 'animate-spin' : undefined} aria-hidden="true" />,
      disabled: loadingNotes,
      onSelect: onRefresh,
    })
  }

  const folderChoices = scopedFolders.length > 0 || Boolean(onCreateFolder)
  const buildFolderEntries = (ids: string[], batch: boolean): MenuEntry[] => {
    const currentFolders = ids.map((id) => {
      const folderId = noteById.get(id)?.folderId ?? null
      return folderId && scopedFolders.some((folder) => folder.id === folderId) ? folderId : null
    })
    const commonFolder =
      currentFolders.length > 0 && currentFolders.every((folderId) => folderId === currentFolders[0])
        ? currentFolders[0]
        : undefined
    const entries: MenuEntry[] = scopedFolders.map((folder) => ({
      id: `move-folder:${folder.id}`,
      label: folder.name,
      userContent: true,
      checked: commonFolder === folder.id,
      onSelect: () => moveToFolder(ids, folder.id, batch),
    }))
    entries.push({
      id: 'move-folder:top',
      label: t('Top level'),
      checked: commonFolder === null,
      onSelect: () => moveToFolder(ids, null, batch),
    })
    if (onCreateFolder) {
      entries.push({ kind: 'separator', id: 'move-folder:new-separator' })
      entries.push({
        id: 'move-folder:new',
        label: t('New folder…'),
        icon: <FolderPlus aria-hidden="true" />,
        onSelect: () => libraryRef.current?.startCreateFolder(ids),
      })
    }
    return entries
  }

  const buildCourseEntries = (ids: string[], batch: boolean): MenuEntry[] => {
    if (!courseScope) return []
    const entries: MenuEntry[] = courseScope.courses.map((course) => ({
      id: `move-course:${course.id}`,
      label: course.name,
      userContent: true,
      checked: courseScope.currentCourseId === course.id,
      onSelect: () => moveToCourse(ids, course.id, batch),
    }))
    entries.push({
      id: 'move-course:uncategorized',
      label: t('Uncategorized'),
      checked: courseScope.currentCourseId === null,
      onSelect: () => moveToCourse(ids, null, batch),
    })
    return entries
  }

  const canMoveFolder = Boolean(onMoveNoteToFolder) && (folderChoices || scopedNotes.some((note) => Boolean(note.folderId)))

  const itemMenu = (ids: string[], context?: { selecting?: boolean }): MenuEntry[] => {
    const validIds = ids.filter((id) => noteById.has(id))
    if (validIds.length === 0) return []
    const entries: MenuEntry[] = []
    const inSelection = Boolean(context?.selecting)
    const multiple = validIds.length > 1 || inSelection
    const firstNote = noteById.get(validIds[0])
    const firstLabel = firstNote ? noteLabel(firstNote) : ''
    if (!multiple) {
      const id = validIds[0]
      const note = noteById.get(id)
      if (!note) return []
      const label = noteLabel(note)
      if (onRenameNote) {
        entries.push({
          id: 'rename',
          label: t('Rename'),
          ariaLabel: `${t('Rename Note')}: ${label}`,
          icon: <Pencil aria-hidden="true" />,
          onSelect: () => libraryRef.current?.startRename(id),
        })
      }
    }
    if (onTogglePinNote) {
      const allPinned = validIds.every((id) => Boolean(noteById.get(id)?.pinned))
      entries.push({
        id: 'pin',
        label: allPinned ? t('Unpin') : t('Pin to top'),
        icon: allPinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />,
        onSelect: () => pinNotes(validIds),
      })
    }
    if (!multiple && onDuplicateNote) {
      entries.push({
        id: 'duplicate',
        label: t('Duplicate'),
        icon: <Copy aria-hidden="true" />,
        onSelect: () => void onDuplicateNote(validIds[0]),
      })
    }
    if (canMoveFolder) {
      entries.push({
        id: 'move-folder',
        kind: 'submenu',
        label: t('Move to folder'),
        icon: <FolderInput aria-hidden="true" />,
        entries: buildFolderEntries(validIds, inSelection),
      })
    }
    if (courseScope) {
      entries.push({
        id: 'move-course',
        kind: 'submenu',
        label: t('Move to course'),
        ariaLabel: multiple ? t('Move to course') : `${t('Move to course')}: ${firstLabel}`,
        icon: <BookOpen aria-hidden="true" />,
        entries: buildCourseEntries(validIds, inSelection),
      })
    }
    if (!multiple && canSelect) {
      entries.push({
        id: 'select-multiple',
        label: t('Select multiple'),
        icon: <ListChecks aria-hidden="true" />,
        onSelect: () => libraryRef.current?.startSelect([validIds[0]]),
      })
    }
    if (inSelection && onExportNotes) {
      entries.push({
        id: 'export',
        label: t('Export'),
        icon: <Download aria-hidden="true" />,
        onSelect: () => exportNotes(validIds),
      })
    }
    if (multiple ? Boolean(onBatchNotes) : Boolean(onDeleteNote)) {
      if (entries.length > 0) entries.push({ kind: 'separator', id: 'delete-separator' })
      entries.push({
        id: 'delete',
        label:
          validIds.length > 1
            ? t('Delete {{count}} notes', { count: validIds.length })
            : t('Delete'),
        ariaLabel: validIds.length > 1 ? undefined : `${t('Delete Note')}: ${firstLabel}`,
        icon: <Trash2 aria-hidden="true" />,
        danger: true,
        onSelect: () => deleteNotes(validIds, inSelection),
      })
    }
    return entries
  }

  const folderMenu = (id: string): MenuEntry[] => {
    const folder = scopedFolders.find((entry) => entry.id === id)
    if (!folder) return []
    const entries: MenuEntry[] = []
    if (onRenameFolder) {
      entries.push({
        id: 'rename',
        label: t('Rename'),
        icon: <Pencil aria-hidden="true" />,
        onSelect: () => libraryRef.current?.startRename(id),
      })
    }
    entries.push({
      id: 'new-note-in-folder',
      label: t('New note in folder'),
      icon: <Plus aria-hidden="true" />,
      onSelect: () => onNewNote(id),
    })
    if (onDeleteFolder) {
      if (entries.length > 0) entries.push({ kind: 'separator', id: 'delete-separator' })
      entries.push({
        id: 'delete',
        label: t('Delete Folder'),
        icon: <Trash2 aria-hidden="true" />,
        danger: true,
        onSelect: () => setFolderToDelete(folder),
      })
    }
    return entries
  }

  const scopeLabel = courseScope ? currentCourse?.name ?? t('Uncategorized') : t('All notes')
  const courseCounts = new Map<string | null, number>()
  for (const note of notes) {
    const courseId = note.courseId ?? null
    courseCounts.set(courseId, (courseCounts.get(courseId) ?? 0) + 1)
  }
  const scopeEntries: MenuEntry[] = []
  if (courseScope) {
    for (const course of courseScope.courses) {
      scopeEntries.push({
        id: `scope-course:${course.id}`,
        label: course.name,
        userContent: true,
        hint: String(courseCounts.get(course.id) ?? 0),
        checked: courseScope.currentCourseId === course.id,
        onSelect: () => courseScope.onSelectCourse(course.id),
      })
    }
    scopeEntries.push({
      id: 'scope-course:uncategorized',
      label: t('Uncategorized'),
      hint: String(courseCounts.get(null) ?? 0),
      checked: courseScope.currentCourseId === null,
      onSelect: () => courseScope.onSelectCourse(null),
    })
    scopeEntries.push({ kind: 'separator', id: 'scope-manage-separator' })
  }
  scopeEntries.push({
    id: 'manage-courses',
    label: t(courseScope && courseScope.courses.length === 0 ? 'Create your first course' : 'Manage courses'),
    icon: <Settings2 aria-hidden="true" />,
    onSelect: () => workspaceNavigate('/courses'),
  })
  if (blankMenu.length > 0) {
    scopeEntries.push({ kind: 'separator', id: 'scope-list-separator' })
    scopeEntries.push(...blankMenu)
  }

  const scope: LibraryScope = {
    label: scopeLabel,
    count: visibleCount,
    entries: scopeEntries,
    active: false,
  }

  const noticeParts: ReactNode[] = []
  if (courseScope?.moveError != null) {
    noticeParts.push(
      <div key="move-error" role="alert" className="flex items-start justify-between gap-2">
        <span className="min-w-0 break-words">
          {explainFailure('Could not move the note', courseScope.moveError, t)}
        </span>
        {courseScope.onDismissMoveError && (
          <Tooltip>
            <button
              type="button"
              className="shrink-0 rounded-md p-0.5 hover:bg-destructive/10"
              aria-label={t('Dismiss')}
              onClick={courseScope.onDismissMoveError}
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>,
    )
  }
  if (batchNotice) {
    noticeParts.push(
      <div key="batch-notice" role="alert" className="flex items-start justify-between gap-2">
        <span className="min-w-0 break-words">{batchNotice}</span>
        <Tooltip>
          <button
            type="button"
            className="shrink-0 rounded-md p-0.5 hover:bg-destructive/10"
            aria-label={t('Dismiss')}
            onClick={() => setBatchNotice(null)}
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </Tooltip>
      </div>,
    )
  }
  const noticeNode = noticeParts.length > 0 ? <div className="space-y-1">{noticeParts}</div> : undefined

  const errorNode =
    notesError != null ? (
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words">
          {explainFailure('Your notes could not be loaded.', notesError, t)}
        </span>
        {onRefresh && (
          <button
            type="button"
            className={cn(controlButton, 'h-7 px-2 text-xs')}
            onClick={onRefresh}
            disabled={loadingNotes}
          >
            {t('Retry')}
          </button>
        )}
      </div>
    ) : undefined

  const empty = (
    <EmptyState
      title={t('No notes yet')}
      action={
        <Tooltip>
          <button type="button" onClick={() => navigate('/paper-reader')} className={controlQuietButton}>
            {t('Open Paper Reader')}
          </button>
        </Tooltip>
      }
    >
      {t('Create a note or generate one from your materials.')}
    </EmptyState>
  )

  const footerContent =
    generatingNotes.length > 0 ? (
      <UnfinishedTasks
        tasks={generatingNotes}
        selectedId={selectedGeneratingNoteId}
        onSelect={onSelectGeneratingNote}
        onDelete={onDeleteGeneratingNote}
      />
    ) : undefined

  const createFolder = onCreateFolder
    ? async (name: string, moveIds?: string[]): Promise<void> => {
        const created = await onCreateFolder(name, scopedCourseId ?? null)
        if (created === null) throw new Error(t('Could not create the folder.'))
        if (moveIds) moveToFolder(moveIds, created.id)
      }
    : undefined

  async function confirmDeleteFolder(): Promise<void> {
    if (!folderToDelete || !onDeleteFolder) return
    setIsDeletingFolder(true)
    try {
      await onDeleteFolder(folderToDelete.id)
    } catch (error) {
      if (mountedRef.current) setBatchNotice(explainFailure('Could not delete the folder', error, t))
    } finally {
      if (mountedRef.current) {
        setIsDeletingFolder(false)
        setFolderToDelete(null)
      }
    }
  }

  async function confirmBatchDelete(): Promise<void> {
    const ids = batchDeleteIds
    if (!ids) return
    await runBatch(ids, 'delete')
    if (mountedRef.current) setBatchDeleteIds(null)
  }

  return (
    <aside
      data-onboarding="sidebar"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <Library
        key={scopedCourseId ?? '__all__'}
        ref={libraryRef}
        kind="note"
        items={libraryItems}
        folders={countsKnown ? libraryFolders : []}
        selectedId={selectedNoteId}
        loading={loadingNotes || Boolean(courseScope?.loading && scopedNotes.length === 0)}
        problem={errorNode}
        sortMode={sortMode}
        onSortModeChange={changeSortMode}
        query={query}
        onQueryChange={setQuery}
        scope={scope}
        sortModes={NOTE_SORT_MODES}
        baseSortMode="manual"
        itemMenu={itemMenu}
        folderMenu={folderMenu}
        blankMenu={blankMenu}
        onOpen={(item) => onSelectNote(item.id)}
        onRename={onRenameNote}
        onToggleFolder={onToggleFolderCollapse ? (id) => void onToggleFolderCollapse(id) : undefined}
        onRenameFolder={onRenameFolder}
        onCreateFolder={createFolder}
        onDrop={handleDrop}
        primary={{
          label: t('New Note'),
          icon: <Plus aria-hidden="true" />,
          onSelect: () => onNewNote(),
          onboarding: 'new-note',
        }}
        onOpenTrash={onTrashRestored ? () => setTrashOpen(true) : undefined}
        notice={noticeNode}
        footerContent={footerContent}
        empty={empty}
        onDropFiles={onDropFiles}
        highlightFolderId={highlightFolderId}
        busy={batchBusy}
        headerProps={{ 'data-testid': 'sidebar-header' } as HTMLAttributes<HTMLDivElement>}
        renderCard={(id) => {
          const item = libraryItemById.get(id)
          if (!item) return null
          return <StudyCard kind="note" id={id} title={item.title} liveNoteProgress={noteProgress} />
        }}
      />
      <DeleteConfirmDialog
        isOpen={folderToDelete !== null}
        noteTitle={folderToDelete?.name ?? ''}
        isDeleting={isDeletingFolder}
        dialogTitle="Delete Folder"
        recovery="trash"
        description="Its notes stay and move to the top level."
        onConfirm={() => void confirmDeleteFolder()}
        onCancel={() => setFolderToDelete(null)}
      />
      <DeleteConfirmDialog
        isOpen={batchDeleteIds !== null}
        noteTitle={t('{{count}} selected', { count: batchDeleteIds?.length ?? 0 })}
        isDeleting={batchBusy}
        dialogTitle="Delete selected"
        recovery="trash"
        onConfirm={() => void confirmBatchDelete()}
        onCancel={() => {
          if (!batchBusy) setBatchDeleteIds(null)
        }}
      />
      {trashOpen && onTrashRestored && (
        <TrashDialog onClose={() => setTrashOpen(false)} onRestored={onTrashRestored} />
      )}
    </aside>
  )
}
