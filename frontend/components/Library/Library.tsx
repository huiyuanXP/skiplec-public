import {
  forwardRef,
  useCallback,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  DndContext,
  DragOverlay,
  useSensor,
  useSensors,
  type DragStartEvent,
} from '@dnd-kit/core'
import { ChartPie, FolderOpen, ListChecks } from 'lucide-react'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { EmptyState } from '@/components/ui/EmptyState'
import { useContextMenu, type MenuEntry } from '@/components/ui/Menu'
import { controlField, controlQuietButton } from '@/components/ui/controls'
import { contentLabel } from '@/lib/contentLabel'
import { isFileDrag, useFileDropZone } from '@/lib/fileDrop'
import { explainFailure } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { LibraryFolderSection } from './LibraryFolder'
import { LibraryFooter } from './LibraryFooter'
import { LibraryHeader } from './LibraryHeader'
import { LibraryRow } from './LibraryRow'
import { MOUSE_ACTIVATION, RowMouseSensor, RowTouchSensor, TOUCH_ACTIVATION } from '@/hooks/rowDragSensors'
import { libraryCollision } from './libraryCollision'
import { useRowHoverCard } from './useRowHoverCard'
import {
  buildLibraryListing,
  moveFolderByVisibleStep,
  moveItemByVisibleStep,
  resolveFolderDrop,
  resolveItemDrop,
  selectRange,
} from './libraryModel'
import type {
  LibraryDrop,
  LibraryEditState,
  LibraryFolder,
  LibraryItem,
  LibraryProps,
  LibrarySelectionActions,
} from './types'

const EMPTY_FOLDERS: readonly LibraryFolder[] = []

type Editing =
  | { kind: 'item'; id: string; state: LibraryEditState }
  | { kind: 'folder'; id: string; state: LibraryEditState }
  | { kind: 'new-folder'; state: LibraryEditState; moveIds?: string[] }

type DragState =
  | { kind: 'items'; sourceId: string; ids: string[] }
  | { kind: 'folders'; sourceId: string; ids: [string] }

type DropTarget =
  | { kind: 'row'; id: string; placement: 'before' | 'after' }
  | { kind: 'folder-into'; id: string }
  | { kind: 'folder-sort'; id: string; placement: 'before' | 'after' }

function rowButton(root: HTMLElement | null, id: string) {
  return Array.from(root?.querySelectorAll<HTMLElement>('[data-row-open]') ?? []).find(
    (node) => node.closest<HTMLElement>('[data-row]')?.dataset.row === id,
  )
}

function sameDropTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.kind !== b.kind) return false
  if (a.id !== b.id) return false
  if (a.kind === 'folder-into') return true
  return b.kind !== 'folder-into' && a.placement === b.placement
}

function folderIdAt(target: EventTarget | null): string | null {
  return target instanceof Element
    ? target.closest<HTMLElement>('[data-folder]')?.dataset.folder ?? null
    : null
}

export const Library = forwardRef<LibrarySelectionActions, LibraryProps>(function Library(
  {
    kind,
    items,
    folders,
    selectedId,
    loading = false,
    problem,
    sortMode,
    onSortModeChange,
    query,
    onQueryChange,
    scope,
    sortModes,
    baseSortMode,
    filterGroups,
    itemMenu,
    folderMenu,
    blankMenu,
    onOpen,
    onRename,
    onToggleFolder,
    onRenameFolder,
    onCreateFolder,
    onDrop,
    primary,
    onOpenTrash,
    notice,
    footerContent,
    empty,
    onDropFiles,
    highlightFolderId,
    busy = false,
    headerProps,
    renderCard,
  },
  ref,
) {
  const { t } = useTranslation()
  const folderList = folders ?? EMPTY_FOLDERS
  const supportsFolders = folders !== undefined
  const contextMenu = useContextMenu()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<number | null>(null)
  const anchorRef = useRef<string | null>(null)
  const editingRef = useRef<Editing | null>(null)
  const submittingRef = useRef(false)
  const dragStateRef = useRef<DragState | null>(null)
  const dragPointerRef = useRef<{ x: number; y: number } | null>(null)
  const pendingFocusRef = useRef<{ kind: 'item' | 'folder'; id: string } | null>(null)

  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [editing, setEditing] = useState<Editing | null>(null)
  const [dragState, setDragState] = useState<DragState | null>(null)
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null)
  const [progressId, setProgressId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const [fileDropFolderId, setFileDropFolderId] = useState<string | null>(null)

  const fileDrop = useFileDropZone<HTMLDivElement>(
    onDropFiles
      ? (files, target) => {
          // A note drop creates a note anywhere in the list; a paper drop targets the folder under the pointer.
          if (kind === 'paper') onDropFiles(files, folderIdAt(target))
          else (onDropFiles as (files: File[]) => void)(files)
        }
      : undefined,
  )
  const trackFileDropFolder = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!onDropFiles || kind !== 'paper' || !isFileDrag(event)) return
    setFileDropFolderId(folderIdAt(event.target))
  }
  const fileDropProps = onDropFiles
    ? {
        ...fileDrop.dropProps,
        onDragEnter: (event: ReactDragEvent<HTMLDivElement>) => {
          fileDrop.dropProps.onDragEnter(event)
          trackFileDropFolder(event)
        },
        onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
          fileDrop.dropProps.onDragOver(event)
          trackFileDropFolder(event)
        },
        onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
          fileDrop.dropProps.onDrop(event)
          setFileDropFolderId(null)
        },
      }
    : fileDrop.dropProps

  const deferredQuery = useDeferredValue(query)
  const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items])
  const hasItem = useCallback((id: string) => itemById.has(id), [itemById])
  const hoverCard = useRowHoverCard({
    rootRef,
    listRef,
    renderCard,
    hasItem,
    suppressed: selecting || editing !== null || dragState !== null || contextMenu.isOpen || progressId !== null,
  })
  const { cardFor, cardDomId } = hoverCard
  const folderById = useMemo(() => new Map(folderList.map((folder) => [folder.id, folder])), [folderList])
  const listing = useMemo(
    () => buildLibraryListing(items, folderList, { sortMode, query: deferredQuery }),
    [items, folderList, sortMode, deferredQuery],
  )
  const matchedByFolder = useMemo(() => {
    const groups = new Map<string, string[]>()
    for (const id of listing.matchedIds) {
      const folderId = itemById.get(id)?.folderId
      if (!folderId) continue
      const group = groups.get(folderId)
      if (group) group.push(id)
      else groups.set(folderId, [id])
    }
    return groups
  }, [itemById, listing.matchedIds])
  const selectedIds = useMemo(
    () => items.filter((item) => selected.has(item.id)).map((item) => item.id),
    [items, selected],
  )
  const selectedLookup = useMemo(() => new Set(selectedIds), [selectedIds])
  const hiddenSelectedCount = selectedIds.filter((id) => !listing.matchedIds.has(id)).length
  const sensors = useSensors(
    useSensor(RowMouseSensor, { activationConstraint: MOUSE_ACTIVATION }),
    useSensor(RowTouchSensor, { activationConstraint: TOUCH_ACTIVATION }),
  )

  useEffect(
    () => () => {
      if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current)
    },
    [],
  )

  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return
    let target: HTMLElement | undefined
    if (pending.kind === 'item') {
      target = rowButton(listRef.current, pending.id)
    } else {
      target =
        Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-folder-head]') ?? []).find(
          (node) => node.dataset.folderHead === pending.id,
        )?.querySelector<HTMLElement>('[data-folder-open]') ?? undefined
    }
    if (target) {
      pendingFocusRef.current = null
      target.focus()
    }
  }, [items, folderList])

  const changeEditing = (next: Editing | null) => {
    editingRef.current = next
    setEditing(next)
  }

  const clearAll = () => {
    if (query !== '') onQueryChange('')
    if (sortMode !== baseSortMode) onSortModeChange(baseSortMode)
    if (scope.active) scope.onClear?.()
  }

  const startItemRename = (item: LibraryItem) => {
    if (!onRename) return
    changeEditing({ kind: 'item', id: item.id, state: { value: item.title, saving: false } })
  }

  const startFolderRename = (folder: LibraryFolder) => {
    if (!onRenameFolder) return
    changeEditing({ kind: 'folder', id: folder.id, state: { value: folder.name, saving: false } })
  }

  const startRename = (id: string) => {
    const item = itemById.get(id)
    if (item) {
      startItemRename(item)
      return
    }
    const folder = folderById.get(id)
    if (folder) startFolderRename(folder)
  }

  const startCreateFolder = (moveIds?: string[]) => {
    if (!supportsFolders || !onCreateFolder) return
    changeEditing({ kind: 'new-folder', state: { value: '', saving: false }, moveIds })
  }

  const startSelect = (ids: string[] = []) => {
    const valid = ids.filter((id) => itemById.has(id))
    setSelecting(true)
    setSelected(new Set(valid))
    anchorRef.current = valid[0] ?? null
  }

  const exitSelection = () => {
    setSelecting(false)
    setSelected(new Set())
    anchorRef.current = null
    listRef.current?.focus()
  }

  const onEditChange = (value: string) => {
    const current = editingRef.current
    if (!current) return
    changeEditing({ ...current, state: { ...current.state, value, problem: undefined } } as Editing)
  }

  const cancelEdit = () => {
    changeEditing(null)
  }

  const commitEdit = async () => {
    const current = editingRef.current
    if (!current || current.state.saving || submittingRef.current) return
    const value = current.state.value.trim()
    const editKey = current.kind === 'new-folder' ? 'new-folder' : `${current.kind}:${current.id}`

    if (current.kind === 'new-folder') {
      if (!value || !onCreateFolder) {
        changeEditing(null)
        return
      }
      submittingRef.current = true
      changeEditing({ ...current, state: { ...current.state, saving: true, problem: undefined } })
      try {
        await onCreateFolder(value, current.moveIds)
        const latest = editingRef.current
        if (latest && (latest.kind === 'new-folder' ? 'new-folder' : `${latest.kind}:${latest.id}`) === editKey) {
          changeEditing(null)
        }
      } catch (cause) {
        const latest = editingRef.current
        if (latest && (latest.kind === 'new-folder' ? 'new-folder' : `${latest.kind}:${latest.id}`) === editKey) {
          changeEditing({
            ...latest,
            state: {
              ...latest.state,
              saving: false,
              problem: explainFailure(t('Could not create the folder.'), cause, t),
            },
          } as Editing)
        }
      } finally {
        submittingRef.current = false
      }
      return
    }

    const original =
      current.kind === 'item' ? itemById.get(current.id)?.title : folderById.get(current.id)?.name
    if (original === undefined || !value || value === original.trim()) {
      changeEditing(null)
      return
    }
    const callback = current.kind === 'item' ? onRename : onRenameFolder
    if (!callback) {
      changeEditing(null)
      return
    }
    submittingRef.current = true
    changeEditing({ ...current, state: { ...current.state, saving: true, problem: undefined } })
    try {
      await callback(current.id, value)
      const latest = editingRef.current
      if (latest && (latest.kind === 'new-folder' ? 'new-folder' : `${latest.kind}:${latest.id}`) === editKey) {
        changeEditing(null)
      }
    } catch (cause) {
      const latest = editingRef.current
      if (latest && (latest.kind === 'new-folder' ? 'new-folder' : `${latest.kind}:${latest.id}`) === editKey) {
        changeEditing({
          ...latest,
          state: {
            ...latest.state,
            saving: false,
            problem: explainFailure(t('Could not save the new name.'), cause, t),
          },
        } as Editing)
      }
    } finally {
      submittingRef.current = false
    }
  }

  useImperativeHandle(ref, () => ({ startRename, startSelect, startCreateFolder, exitSelection }))

  const announceMove = (name: string, position: number, total: number) => {
    setAnnouncement(t('Moved {{name}} to position {{position}} of {{total}}', { name, position, total }))
  }

  const rowMenuFor = (item: LibraryItem): readonly MenuEntry[] => {
    if (selectedLookup.has(item.id)) return itemMenu(selectedIds, { selecting: true })
    const entries = itemMenu([item.id])
    if (!renderCard) return entries
    const actions = [...entries]
    const end = actions.findIndex((entry) => entry.kind === 'separator' || ('danger' in entry && entry.danger))
    actions.splice(end < 0 ? actions.length : end, 0, {
      id: 'reading-progress',
      label: t('Reading progress'),
      icon: <ChartPie aria-hidden="true" />,
      onSelect: () => setProgressId(item.id),
    })
    return actions
  }

  const openRowContextMenu = (
    event: ReactMouseEvent | ReactKeyboardEvent,
    item: LibraryItem,
  ) => {
    if (dragStateRef.current) {
      event.preventDefault()
      return
    }
    if (event.target instanceof Element && event.target.closest('input, textarea')) return
    const inSelection = selectedLookup.has(item.id)
    const entries = rowMenuFor(item)
    if (!inSelection && (selectedIds.length > 0 || selecting)) {
      setSelecting(false)
      setSelected(new Set())
      anchorRef.current = null
    }
    if (entries.length === 0) return
    contextMenu.open(event, { label: t('More actions'), entries })
  }

  const handleToggleSelect = (event: ReactMouseEvent | ReactKeyboardEvent, item: LibraryItem) => {
    event.preventDefault()
    event.stopPropagation()
    if (event.shiftKey) {
      const range = selectRange(listing.visibleIds, anchorRef.current ?? selectedId, item.id)
      if (range.length > 0) {
        setSelected(new Set(range))
        setSelecting(true)
      }
      return
    }
    const next = new Set(selected)
    if (next.has(item.id)) next.delete(item.id)
    else next.add(item.id)
    setSelected(next)
    if (event.ctrlKey || event.metaKey) setSelecting(next.size > 0)
    anchorRef.current = item.id
  }

  const handleRowClick = (event: ReactMouseEvent<HTMLButtonElement>, item: LibraryItem) => {
    if (suppressClickRef.current) {
      event.preventDefault()
      return
    }
    if (selecting || event.ctrlKey || event.metaKey || event.shiftKey) {
      handleToggleSelect(event, item)
      return
    }
    if (event.detail > 1) return
    onOpen(item)
  }

  const handleRowDoubleClick = (event: ReactMouseEvent<HTMLButtonElement>, item: LibraryItem) => {
    if (!onRename || selecting) return
    event.preventDefault()
    startItemRename(item)
  }

  const moveItemWithKeyboard = (item: LibraryItem, delta: -1 | 1) => {
    if (!onDrop) return
    const change = moveItemByVisibleStep({
      items,
      folders: folderList,
      sortMode,
      visibleIds: listing.visibleIds,
      matchedIds: listing.matchedIds,
      id: item.id,
      delta,
    })
    if (!change) return
    const index = listing.visibleIds.indexOf(item.id)
    const position = Math.max(1, Math.min(listing.visibleIds.length, index + delta + 1))
    pendingFocusRef.current = { kind: 'item', id: item.id }
    onDrop(change)
    announceMove(item.title, position, listing.visibleIds.length)
  }

  const moveFolderWithKeyboard = (folder: LibraryFolder, delta: -1 | 1) => {
    if (!onDrop) return
    const change = moveFolderByVisibleStep({
      folders: folderList,
      visibleFolderIds: listing.visibleFolderIds,
      id: folder.id,
      delta,
    })
    if (!change) return
    const index = listing.visibleFolderIds.indexOf(folder.id)
    const position = Math.max(1, Math.min(listing.visibleFolderIds.length, index + delta + 1))
    pendingFocusRef.current = { kind: 'folder', id: folder.id }
    onDrop(change)
    announceMove(folder.name, position, listing.visibleFolderIds.length)
  }

  const handleRowKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, item: LibraryItem) => {
    if (selecting && event.key === ' ') {
      handleToggleSelect(event, item)
      return
    }
    if (event.key === 'F2' && onRename) {
      event.preventDefault()
      startItemRename(item)
      return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      openRowContextMenu(event, item)
      return
    }
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault()
      moveItemWithKeyboard(item, event.key === 'ArrowUp' ? -1 : 1)
    }
  }

  const handleFolderToggle = (folder: LibraryFolder) => {
    onToggleFolder?.(folder.id)
  }

  const handleFolderDoubleClick = (event: ReactMouseEvent, folder: LibraryFolder) => {
    if (!onRenameFolder || selecting) return
    event.preventDefault()
    startFolderRename(folder)
  }

  const handleFolderKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, folder: LibraryFolder) => {
    if (event.key === 'F2' && onRenameFolder) {
      event.preventDefault()
      startFolderRename(folder)
      return
    }
    if (selecting && event.key === ' ') {
      event.preventDefault()
      toggleFolderSelected(folder)
      return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      openFolderContextMenu(event, folder)
      return
    }
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault()
      moveFolderWithKeyboard(folder, event.key === 'ArrowUp' ? -1 : 1)
    }
  }

  const openFolderContextMenu = (
    event: ReactMouseEvent | ReactKeyboardEvent,
    folder: LibraryFolder,
  ) => {
    if (dragStateRef.current) {
      event.preventDefault()
      return
    }
    if (!folderMenu) return
    const entries = folderMenu(folder.id)
    if (entries.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    contextMenu.open(event, { label: t('More actions'), entries })
  }

  const toggleFolderSelected = (folder: LibraryFolder) => {
    const ids = matchedByFolder.get(folder.id) ?? []
    if (ids.length === 0) return
    setSelected((previous) => {
      const next = new Set(previous)
      const allSelected = ids.every((id) => next.has(id))
      if (allSelected) ids.forEach((id) => next.delete(id))
      else ids.forEach((id) => next.add(id))
      return next
    })
  }

  const handleFolderToggleSelect = (event: ReactMouseEvent, folder: LibraryFolder) => {
    event.preventDefault()
    event.stopPropagation()
    toggleFolderSelected(folder)
  }

  const handleBlankContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (dragStateRef.current) {
      event.preventDefault()
      return
    }
    if (
      event.target instanceof Element &&
      event.target.closest('[data-row], [data-folder-head], input, textarea, select, [data-library-header]')
    ) {
      return
    }
    if (blankMenu.length === 0) return
    event.preventDefault()
    contextMenu.open(event, { label: t('List actions'), entries: blankMenu })
  }

  const pointInRect = (rect: DOMRect, point: { x: number; y: number }) =>
    rect.width > 0 &&
    rect.height > 0 &&
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom

  const resolveTargetAtPoint = (
    pointer: { x: number; y: number },
    state: DragState,
  ): DropTarget | null => {
    const root = rootRef.current
    if (!root) return null
    const list = listRef.current
    if (!list) return null
    for (const viewport of [root, list]) {
      const rect = viewport.getBoundingClientRect()
      if (rect.width && rect.height && !pointInRect(rect, pointer)) return null
    }
    const folderNodes = Array.from(root.querySelectorAll<HTMLElement>('[data-folder]'))
    const rowNodes = Array.from(root.querySelectorAll<HTMLElement>('[data-row]'))

    if (state.kind === 'items') {
      for (const node of rowNodes) {
        if (!pointInRect(node.getBoundingClientRect(), pointer)) continue
        const id = node.dataset.row
        const item = id ? itemById.get(id) : undefined
        if (!item || state.ids.includes(item.id)) return null
        const rect = node.getBoundingClientRect()
        return {
          kind: 'row',
          id: item.id,
          placement: pointer.y < rect.top + rect.height / 2 ? 'before' : 'after',
        }
      }
      for (const node of folderNodes) {
        if (!pointInRect(node.getBoundingClientRect(), pointer)) continue
        const id = node.dataset.folder
        if (!id || !folderById.has(id)) continue
        const moving = state.ids.map((itemId) => itemById.get(itemId)).filter(Boolean) as LibraryItem[]
        if (moving.length === 0) return null
        if (moving.every((item) => item.folderId === id && !item.pinned)) return null
        return { kind: 'folder-into', id }
      }
      return null
    }

    for (const node of folderNodes) {
      if (!pointInRect(node.getBoundingClientRect(), pointer)) continue
      const id = node.dataset.folder
      if (!id || !folderById.has(id) || id === state.sourceId) return null
      const head = node.querySelector<HTMLElement>('[data-folder-head]')
      const rect = (head ?? node).getBoundingClientRect()
      return {
        kind: 'folder-sort',
        id,
        placement: pointer.y < rect.top + rect.height / 2 ? 'before' : 'after',
      }
    }
    return null
  }

  const handleDragStart = (event: DragStartEvent) => {
    const data = event.active.data.current as { kind?: string; id?: string } | undefined
    let next: DragState | null = null
    if (data?.kind === 'item' && data.id) {
      const ids =
        selectedLookup.has(data.id) && selectedIds.length > 0
          ? listing.visibleIds.filter((id) => selectedLookup.has(id))
          : [data.id]
      next = { kind: 'items', sourceId: data.id, ids: ids.length > 0 ? ids : [data.id] }
    } else if (data?.kind === 'folder' && data.id) {
      next = { kind: 'folders', sourceId: data.id, ids: [data.id] }
    }
    dragStateRef.current = next
    setDragState(next)
    setDropTarget(null)
  }

  const currentDropTarget = () => {
    const state = dragStateRef.current
    const pointer = dragPointerRef.current
    return state && pointer ? resolveTargetAtPoint(pointer, state) : null
  }

  const handleDragMove = () => {
    const next = currentDropTarget()
    setDropTarget((previous) => (sameDropTarget(previous, next) ? previous : next))
  }

  const finishDrag = () => {
    dragStateRef.current = null
    dragPointerRef.current = null
    setDragState(null)
    setDropTarget(null)
    suppressClickRef.current = true
    if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current)
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false
      suppressTimerRef.current = null
    }, 0)
  }

  const handleDragEnd = () => {
    const state = dragStateRef.current
    const target = currentDropTarget()
    finishDrag()
    if (!state || !target || !onDrop) return
    let change: LibraryDrop | null = null
    if (target.kind === 'row') {
      change = resolveItemDrop({
        items,
        folders: folderList,
        sortMode,
        ids: state.ids,
        matchedIds: listing.matchedIds,
        target: { kind: 'row', id: target.id, placement: target.placement },
      })
    } else if (target.kind === 'folder-into') {
      change = resolveItemDrop({
        items,
        folders: folderList,
        sortMode,
        ids: state.ids,
        target: { kind: 'folder', id: target.id },
      })
    } else if (state.kind === 'folders') {
      change = resolveFolderDrop(folderList, state.sourceId, target, listing.visibleFolderIds)
    }
    if (change) onDrop(change)
  }

  const handleDragCancel = () => {
    finishDrag()
  }

  const handleRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && !event.defaultPrevented && selecting && editingRef.current === null) {
      event.preventDefault()
      event.stopPropagation()
      exitSelection()
    }
  }

  const selectionEntries: readonly MenuEntry[] = useMemo(() => {
    if (!selecting) return []
    const entries: MenuEntry[] = [...itemMenu(selectedIds, { selecting: true })]
    if (entries.length > 0) entries.push({ kind: 'separator', id: 'select-all-separator' })
    entries.push({
      id: 'select-all',
      label: t('Select all'),
      icon: <ListChecks aria-hidden="true" />,
      onSelect: () => setSelected((previous) => new Set([...previous, ...listing.matchedIds])),
    })
    return entries
  }, [selecting, selectedIds, itemMenu, t, listing.matchedIds])

  const renderRow = (item: LibraryItem) => {
    const rowDrop =
      dropTarget?.kind === 'row' && dropTarget.id === item.id ? dropTarget.placement : null
    return (
      <LibraryRow
        key={item.id}
        item={item}
        selected={selectedLookup.has(item.id)}
        current={selectedId === item.id}
        describedBy={cardFor === item.id ? cardDomId : undefined}
        selecting={selecting}
        edit={editing?.kind === 'item' && editing.id === item.id ? editing.state : null}
        dropLine={rowDrop}
        menuEntries={rowMenuFor(item)}
        draggable={Boolean(onDrop)}
        onRowClick={handleRowClick}
        onRowDoubleClick={handleRowDoubleClick}
        onRowKeyDown={handleRowKeyDown}
        onRowContextMenu={openRowContextMenu}
        onToggleSelect={handleToggleSelect}
        onEditChange={onEditChange}
        onEditCommit={() => void commitEdit()}
        onEditCancel={cancelEdit}
      />
    )
  }

  const draggingItem = dragState?.kind === 'items' ? itemById.get(dragState.sourceId) : undefined
  const draggingFolder = dragState?.kind === 'folders' ? folderById.get(dragState.sourceId) : undefined
  const narrows = deferredQuery.trim() !== '' || scope.active
  const hasVisibleContent =
    listing.pinned.length > 0 || listing.folders.length > 0 || listing.top.length > 0

  let bodyContent: ReactNode = null
  if (!hasVisibleContent) {
    if (loading && problem == null) {
      bodyContent = (
        <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
          {kind === 'paper' ? t('Loading papers') : t('Loading notes…')}
        </p>
      )
    } else if (problem == null) {
      bodyContent = narrows ? (
        <EmptyState
          title={t('No matching items')}
          action={
            <button type="button" onClick={clearAll} className={controlQuietButton}>
              {t('Clear conditions')}
            </button>
          }
        />
      ) : (
        empty
      )
    } else {
      bodyContent = <div data-empty-hidden="" />
    }
  }

  const listContent = (
    <DndContext
      sensors={sensors}
      collisionDetection={(args) => {
        // dnd-kit's move delta includes scroll, while client rects already reflect it.
        dragPointerRef.current = args.pointerCoordinates
        return libraryCollision(args)
      }}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      {editing?.kind === 'new-folder' && (
        <div data-new-folder="" className="relative mb-1">
          <div className="flex min-h-11 items-center gap-1.5 rounded-md py-1.5 pl-2 pr-1.5">
            <FolderOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              {...contentLabel(editing.state.value)}
              value={editing.state.value}
              readOnly={editing.state.saving}
              placeholder={t('Folder name')}
              aria-label={t('New name')}
              aria-invalid={editing.state.problem ? true : undefined}
              onChange={(event) => onEditChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void commitEdit()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  cancelEdit()
                }
              }}
              onBlur={() => void commitEdit()}
              className={cn(controlField, 'h-7 min-w-0 flex-1 rounded-md px-2 text-xs')}
            />
          </div>
          {editing.state.problem && (
            <p role="alert" className="px-3 pb-1 text-xs text-destructive">
              {editing.state.problem}
            </p>
          )}
        </div>
      )}
      {listing.pinned.length > 0 && (
        <div data-pinned="">
          {listing.pinned.map((item) => renderRow(item))}
        </div>
      )}
      {listing.pinned.length > 0 && <div className="mx-2 my-1 border-t border-border" />}
      {listing.folders.map((group) => {
        const folderIds = matchedByFolder.get(group.folder.id) ?? []
        const selectedInFolder = folderIds.filter((id) => selectedLookup.has(id)).length
        const selectedState =
          selectedInFolder === 0 ? 'none' : selectedInFolder === folderIds.length ? 'all' : 'some'
        const folderEdit = editing?.kind === 'folder' && editing.id === group.folder.id ? editing.state : null
        return (
          <LibraryFolderSection
            key={group.folder.id}
            folder={group.folder}
            collapsed={group.collapsed}
            count={folderIds.length}
            selecting={selecting}
            selectedState={selectedState}
            edit={folderEdit}
            dropInto={
              (dropTarget?.kind === 'folder-into' && dropTarget.id === group.folder.id) ||
              (kind === 'paper' && fileDrop.isOver && fileDropFolderId === group.folder.id)
            }
            dropLine={
              dropTarget?.kind === 'folder-sort' && dropTarget.id === group.folder.id
                ? dropTarget.placement
                : null
            }
            menuEntries={folderMenu ? folderMenu(group.folder.id) : []}
            highlighted={highlightFolderId === group.folder.id}
            draggable={Boolean(onDrop)}
            emptyLabel={kind === 'paper' ? t('Drop papers here') : t('Drop notes here')}
            onToggle={handleFolderToggle}
            onHeaderDoubleClick={handleFolderDoubleClick}
            onHeaderKeyDown={handleFolderKeyDown}
            onContextMenu={openFolderContextMenu}
            onToggleSelect={handleFolderToggleSelect}
            onEditChange={onEditChange}
            onEditCommit={() => void commitEdit()}
            onEditCancel={cancelEdit}
          >
            {group.items.map((item) => renderRow(item))}
          </LibraryFolderSection>
        )
      })}
      <div data-top="" className="min-h-8">
        {listing.top.map((item) => renderRow(item))}
      </div>
      {bodyContent}
      {footerContent}
      <div data-blank="" className="h-14" />
      {/* The wheel keeps scrolling the list underneath the preview. */}
      <DragOverlay dropAnimation={null} style={{ pointerEvents: 'none' }}>
        {dragState && (
          <div
            data-library-drag-overlay=""
            className="flex max-w-64 items-center gap-1.5 rounded-md bg-popover px-3 py-2 text-sm text-foreground shadow-lg ring-1 ring-border"
          >
            {dragState.kind === 'folders' ? (
              <span {...contentLabel(draggingFolder?.name ?? '')} className="truncate">
                {draggingFolder?.name}
              </span>
            ) : (
              <>
                <span className="min-w-0 flex-1">
                  <span {...contentLabel(draggingItem?.title ?? '')} className="block truncate">
                    {draggingItem?.title}
                  </span>
                  {draggingItem?.detail != null && (
                    <span className="block truncate text-xs text-muted-foreground">
                      {typeof draggingItem.detail === 'string' ? draggingItem.detail : null}
                    </span>
                  )}
                </span>
                {dragState.ids.length > 1 && (
                  <span className="shrink-0 rounded-full bg-foreground px-1.5 text-xs text-background">
                    {dragState.ids.length}
                  </span>
                )}
              </>
            )}
          </div>
        )}
      </DragOverlay>
    </DndContext>
  )

  const fileDropIntoFolder = kind === 'paper' && fileDrop.isOver && fileDropFolderId !== null

  return (
    <div
      ref={rootRef}
      {...fileDropProps}
      data-library={kind}
      data-library-root=""
      aria-busy={busy || undefined}
      onKeyDown={handleRootKeyDown}
      {...hoverCard.rootHandlers}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-hidden bg-background"
    >
      {fileDrop.isOver && !fileDropIntoFolder && (
        <div className="pointer-events-none absolute inset-0 z-50 m-2 flex items-center justify-center rounded-xl border-2 border-dashed border-foreground/40 bg-card/90">
          <p className="px-4 text-center text-sm text-foreground/80">
            {kind === 'paper' ? t('Drop files to upload') : t('Drop files to create a new note')}
          </p>
        </div>
      )}
      <LibraryHeader
        kind={kind}
        scope={scope}
        query={query}
        onQueryChange={onQueryChange}
        sortMode={sortMode}
        onSortModeChange={onSortModeChange}
        sortModes={sortModes}
        baseSortMode={baseSortMode}
        filterGroups={filterGroups}
        onCreateFolder={supportsFolders && onCreateFolder ? () => startCreateFolder() : undefined}
        onClearAll={clearAll}
        headerProps={headerProps}
      />
      {(problem != null || notice != null) && (
        <div
          data-library-notice=""
          className="shrink-0 space-y-1 border-b border-border bg-destructive/10 px-3 py-2 text-xs text-foreground"
        >
          {problem != null && <div role="alert" className="min-w-0 break-words">{problem}</div>}
          {notice != null && <div className="min-w-0 break-words">{notice}</div>}
        </div>
      )}
      <div
        ref={listRef}
        tabIndex={-1}
        data-list=""
        onContextMenu={handleBlankContextMenu}
        {...hoverCard.listHandlers}
        // A panel too short for the list scrolls as a whole.
        className="min-h-36 flex-1 overflow-y-auto px-1 py-1.5 outline-none"
      >
        {listContent}
      </div>
      <LibraryFooter
        selecting={selecting}
        selectedCount={selectedIds.length}
        hiddenCount={hiddenSelectedCount}
        selectionEntries={selectionEntries}
        primary={primary}
        onOpenTrash={onOpenTrash}
        onDone={exitSelection}
      />
      <p data-library-announcement="" className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
      {contextMenu.element}
      {progressId !== null && renderCard && createPortal(
        <ModalFrame
          title={t('Reading progress')}
          className="max-w-sm"
          onClose={() => {
            rowButton(listRef.current, progressId)?.focus()
            setProgressId(null)
          }}
        >
          <div className="text-xs">{renderCard(progressId)}</div>
        </ModalFrame>,
        document.body,
      )}
      {cardFor !== null &&
        createPortal(
          <div
            key={cardFor}
            ref={hoverCard.cardRef}
            id={cardDomId}
            role="tooltip"
            data-library-card=""
            className="pointer-events-none fixed left-0 top-0 z-50 w-80 space-y-1 rounded-lg bg-popover p-3 text-xs text-foreground shadow-lg ring-1 ring-border"
          >
            {renderCard?.(cardFor)}
          </div>,
          document.body,
        )}
    </div>
  )
})
