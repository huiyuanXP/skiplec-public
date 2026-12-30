import type { LibraryDrop, LibraryFolder, LibraryItem, SortMode } from './types'

export const LIBRARY_SORT_LABELS: Record<SortMode, string> = {
  manual: 'Manual order',
  name: 'Name',
  modified: 'Recent first',
  created: 'Date created',
}

export interface SortableEntry {
  title: string
  modifiedAt?: Date | string | number
  createdAt?: Date | string | number
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function time(value: Date | string | number | undefined): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  if (typeof value === 'string') return Date.parse(value) || 0
  return 0
}

/** Orders one group of entries. `manual` keeps the given order (the user's drag order). */
export function sortLibraryItems<T extends SortableEntry>(
  items: readonly T[],
  mode: SortMode,
  titleOf: (item: T) => string = (item) => item.title,
): T[] {
  if (mode === 'manual') return items as T[]
  const compare: Record<Exclude<SortMode, 'manual'>, (a: T, b: T) => number> = {
    name: (a, b) => collator.compare(titleOf(a), titleOf(b)),
    modified: (a, b) => time(b.modifiedAt ?? b.createdAt) - time(a.modifiedAt ?? a.createdAt),
    created: (a, b) => time(b.createdAt) - time(a.createdAt),
  }
  return [...items].sort(compare[mode])
}

/** Case-insensitive substring match of a title against the filter text; an empty filter matches everything. */
export function matchesTitle(title: string, filter: string): boolean {
  const needle = filter.trim().toLocaleLowerCase()
  return needle === '' || title.toLocaleLowerCase().includes(needle)
}

export function hasActiveLibraryConditions(args: {
  query: string
  sortMode: SortMode
  baseSortMode: SortMode
  scopeActive: boolean
}): boolean {
  return args.query !== '' || args.sortMode !== args.baseSortMode || args.scopeActive
}

export interface LibraryListingOptions {
  sortMode: SortMode
  query: string
}

export interface LibraryFolderGroup {
  folder: LibraryFolder
  items: LibraryItem[]
  /** The folder name matched the search, so all of its items are shown. */
  nameMatched: boolean
  /** Display state after search forces collapsed folders open. */
  collapsed: boolean
}

export interface LibraryListing {
  pinned: LibraryItem[]
  folders: LibraryFolderGroup[]
  top: LibraryItem[]
  /** All items that pass the search, in display order. */
  matchedIds: Set<string>
  /** Item ids in display order; collapsed folder contents are skipped. */
  visibleIds: string[]
  visibleFolderIds: string[]
}

function isPinned(item: LibraryItem): boolean {
  return Boolean(item.pinned)
}

function folderOf(item: LibraryItem, knownFolderIds: ReadonlySet<string>): string | null {
  if (isPinned(item)) return null
  return item.folderId && knownFolderIds.has(item.folderId) ? item.folderId : null
}

/** Every item in structural group order: pinned, each folder, then top level. */
export function fullLibraryOrder(
  items: readonly LibraryItem[],
  folders: readonly LibraryFolder[],
  sortMode: SortMode,
): string[] {
  const knownFolderIds = new Set(folders.map((folder) => folder.id))
  const pinned = sortLibraryItems(items.filter(isPinned), sortMode)
  const order = pinned.map((item) => item.id)
  for (const folder of folders) {
    const group = sortLibraryItems(
      items.filter((item) => folderOf(item, knownFolderIds) === folder.id),
      sortMode,
    )
    order.push(...group.map((item) => item.id))
  }
  const top = sortLibraryItems(
    items.filter((item) => !isPinned(item) && folderOf(item, knownFolderIds) === null),
    sortMode,
  )
  order.push(...top.map((item) => item.id))
  return order
}

export function buildLibraryListing(
  items: readonly LibraryItem[],
  folders: readonly LibraryFolder[],
  { sortMode, query }: LibraryListingOptions,
): LibraryListing {
  const searching = query.trim() !== ''
  const knownFolderIds = new Set(folders.map((folder) => folder.id))
  const folderNameMatches = new Set(
    folders.filter((folder) => matchesTitle(folder.name, query)).map((folder) => folder.id),
  )
  const matched = items.filter((item) =>
    !searching ||
    (item.folderId !== null && folderNameMatches.has(item.folderId)) ||
    matchesTitle(item.title, query) ||
    (item.originalTitle !== undefined && matchesTitle(item.originalTitle, query)),
  )
  const pinned = sortLibraryItems(matched.filter(isPinned), sortMode)
  const top = sortLibraryItems(
    matched.filter((item) => !isPinned(item) && folderOf(item, knownFolderIds) === null),
    sortMode,
  )
  const folderGroups: LibraryFolderGroup[] = []
  for (const folder of folders) {
    const nameMatched = searching && folderNameMatches.has(folder.id)
    const members = matched.filter((item) => item.folderId === folder.id)
    if (searching && !nameMatched && members.length === 0) continue
    folderGroups.push({
      folder,
      items: sortLibraryItems(members.filter((item) => !isPinned(item)), sortMode),
      nameMatched,
      collapsed: folder.collapsed && !searching,
    })
  }

  const matchedIds = new Set<string>()
  const visibleIds: string[] = []
  for (const item of pinned) {
    matchedIds.add(item.id)
    visibleIds.push(item.id)
  }
  for (const group of folderGroups) {
    for (const item of group.items) matchedIds.add(item.id)
    if (!group.collapsed) visibleIds.push(...group.items.map((item) => item.id))
  }
  for (const item of top) {
    matchedIds.add(item.id)
    visibleIds.push(item.id)
  }
  return {
    pinned,
    folders: folderGroups,
    top,
    matchedIds,
    visibleIds,
    visibleFolderIds: folderGroups.map((group) => group.folder.id),
  }
}

export function selectRange(
  visibleIds: readonly string[],
  anchorId: string | null,
  targetId: string,
): string[] {
  const target = visibleIds.indexOf(targetId)
  if (target < 0) return []
  const anchor = anchorId === null ? -1 : visibleIds.indexOf(anchorId)
  if (anchor < 0) return [targetId]
  return visibleIds.slice(Math.min(anchor, target), Math.max(anchor, target) + 1)
}

export interface OrderTarget {
  id: string
  placement: 'before' | 'after'
}

/** Fill only the original slots of rows in the filtered list. */
export function mergeVisibleOrder(fullOrder: readonly string[], visibleOrder: readonly string[]): string[] {
  const known = new Set(fullOrder)
  const visibleIds = [...new Set(visibleOrder.filter((id) => known.has(id)))]
  const visible = new Set(visibleIds)
  let next = 0
  return fullOrder.map((id) => (visible.has(id) ? visibleIds[next++] : id))
}

function reorderVisible(
  full: readonly string[],
  visible: readonly string[],
  moving: readonly string[],
  target: OrderTarget,
): string[] | null {
  const movingSet = new Set(moving)
  const remaining = visible.filter((id) => !movingSet.has(id))
  const targetIndex = remaining.indexOf(target.id)
  if (targetIndex < 0 || remaining.length + moving.length !== visible.length) return null
  const insertAt = targetIndex + (target.placement === 'after' ? 1 : 0)
  const reordered = [...remaining.slice(0, insertAt), ...moving, ...remaining.slice(insertAt)]
  return visible.length === full.length ? reordered : mergeVisibleOrder(full, reordered)
}

export type ItemDropTarget =
  | ({ kind: 'row' } & OrderTarget)
  | { kind: 'folder'; id: string }

export interface ItemDropRequest {
  items: readonly LibraryItem[]
  folders: readonly LibraryFolder[]
  sortMode: SortMode
  ids: readonly string[]
  matchedIds?: ReadonlySet<string>
  target: ItemDropTarget
}

/** The change a row drop makes, or null when the target is invalid or nothing moves. */
export function resolveItemDrop({
  items,
  folders,
  sortMode,
  ids,
  matchedIds,
  target,
}: ItemDropRequest): LibraryDrop | null {
  const byId = new Map(items.map((item) => [item.id, item]))
  const movingIds = [...new Set(ids)].filter((id) => byId.has(id))
  if (movingIds.length === 0) return null
  const movingSet = new Set(movingIds)
  const full = fullLibraryOrder(items, folders, sortMode)
  const moving = full.filter((id) => movingSet.has(id))

  if (target.kind === 'folder') {
    if (!folders.some((folder) => folder.id === target.id)) return null
    const unchanged = movingIds.every((id) => {
      const item = byId.get(id)
      return item !== undefined && item.folderId === target.id && !item.pinned
    })
    if (unchanged) return null
    return { type: 'into-folder', ids: moving, folderId: target.id }
  }

  const targetItem = byId.get(target.id)
  if (!targetItem || movingSet.has(targetItem.id)) return null
  const knownFolderIds = new Set(folders.map((folder) => folder.id))
  const targetFolderId = targetItem.folderId && knownFolderIds.has(targetItem.folderId) ? targetItem.folderId : null
  // Collapsed folders still belong to the full order when the search is empty.
  const matched = matchedIds && matchedIds.size < full.length ? full.filter((id) => matchedIds.has(id)) : full
  const order = reorderVisible(full, matched, moving, target)
  if (!order) return null
  const groupChanged = movingIds.some((id) => {
    const item = byId.get(id)!
    return isPinned(item) !== isPinned(targetItem) || (!targetItem.pinned && item.folderId !== targetFolderId)
  })
  const orderChanged = order.some((id, index) => id !== full[index])
  if (sortMode === 'manual' && !groupChanged && !orderChanged) return null
  return {
    type: 'items', ids: moving, folderId: targetFolderId, order, from: sortMode,
    target: { id: target.id, placement: target.placement },
  }
}

/** Replay one insertion or restore the moving rows beside their previous neighbours. */
export function replayLibraryOrder({
  latest,
  previous,
  requested,
  ids,
  matchedIds,
  target,
  fromAutomatic = false,
}: {
  latest: string[]
  previous?: string[]
  requested: string[]
  ids: string[]
  matchedIds?: ReadonlySet<string>
  target?: OrderTarget
  fromAutomatic?: boolean
}): string[] {
  const current = new Set(latest)
  if (ids.some((id) => !current.has(id))) throw new Error('Item not found')
  const moving = new Set(ids)
  // Leaving automatic sorting keeps the order the reader saw; rows unknown to this page stay in place.
  if (fromAutomatic) return mergeVisibleOrder(latest, requested)
  if (target && !current.has(target.id)) return [...latest.filter((id) => !moving.has(id)), ...ids]
  if (previous && latest.length === previous.length && latest.every((id, index) => id === previous[index])) return requested

  const matches = (id: string) => !matchedIds || matchedIds.has(id) || moving.has(id)
  const visible = latest.filter(matches)
  if (target) return reorderVisible(latest, visible, ids, target) ?? latest

  const rest = visible.filter((id) => !moving.has(id))
  const append = new Set<string>()
  // A multi-selection can come from several disjoint runs in the original order.
  const original = requested.filter(matches)
  for (const [index, id] of original.entries()) {
    if (!moving.has(id)) continue
    const left = original[index - 1]
    const right = left ? undefined : original.find((other) => !moving.has(other))
    const position = left ? rest.indexOf(left) : right ? rest.indexOf(right) : -1
    if (position < 0) append.add(id)
    else rest.splice(position + (left ? 1 : 0), 0, id)
  }
  return [...mergeVisibleOrder(latest.filter((id) => !append.has(id)), rest), ...append]
}

export function moveItemByVisibleStep(args: {
  items: readonly LibraryItem[]
  folders: readonly LibraryFolder[]
  sortMode: SortMode
  visibleIds: readonly string[]
  matchedIds?: ReadonlySet<string>
  id: string
  delta: -1 | 1
}): LibraryDrop | null {
  const { items, folders, sortMode, visibleIds, id, delta } = args
  const index = visibleIds.indexOf(id)
  const targetIndex = index + delta
  if (index < 0 || targetIndex < 0 || targetIndex >= visibleIds.length) return null
  const targetId = visibleIds[targetIndex]
  return resolveItemDrop({
    items,
    folders,
    sortMode,
    ids: [id],
    matchedIds: args.matchedIds ?? new Set(visibleIds),
    target: { kind: 'row', id: targetId, placement: delta > 0 ? 'after' : 'before' },
  })
}

export function resolveFolderDrop(
  folders: readonly LibraryFolder[],
  draggedId: string,
  target: OrderTarget,
  visibleFolderIds?: readonly string[],
): LibraryDrop | null {
  const ids = folders.map((folder) => folder.id)
  const order = reorderVisible(ids, visibleFolderIds ?? ids, [draggedId], target)
  if (!order || order.every((id, index) => id === ids[index])) return null
  return { type: 'folders', order }
}

export function moveFolderByVisibleStep(args: {
  folders: readonly LibraryFolder[]
  visibleFolderIds: readonly string[]
  id: string
  delta: -1 | 1
}): LibraryDrop | null {
  const { folders, visibleFolderIds, id, delta } = args
  const index = visibleFolderIds.indexOf(id)
  const targetIndex = index + delta
  if (index < 0 || targetIndex < 0 || targetIndex >= visibleFolderIds.length) return null
  const targetId = visibleFolderIds[targetIndex]
  return resolveFolderDrop(folders, id, { id: targetId, placement: delta > 0 ? 'after' : 'before' }, visibleFolderIds)
}
