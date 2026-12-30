import { describe, expect, it } from 'vitest'
import {
  buildLibraryListing,
  fullLibraryOrder,
  hasActiveLibraryConditions,
  matchesTitle,
  moveFolderByVisibleStep,
  moveItemByVisibleStep,
  replayLibraryOrder,
  resolveFolderDrop,
  resolveItemDrop,
  selectRange,
  sortLibraryItems,
} from './libraryModel'
import type { LibraryFolder, LibraryItem } from './types'

const item = (id: string, title: string, folderId: string | null = null, pinned = false): LibraryItem => ({
  id,
  title,
  folderId,
  pinned,
})

const folders: LibraryFolder[] = [
  { id: 'f1', name: 'Review', collapsed: false },
  { id: 'f2', name: 'Class', collapsed: true },
  { id: 'f3', name: 'Archive', collapsed: false },
]

const items: LibraryItem[] = [
  item('p', 'Pinned', null, true),
  item('a', 'Alpha'),
  item('b', 'Beta'),
  item('c', 'Gamma', 'f1'),
  item('d', 'Delta', 'f1'),
  item('e', 'Epsilon', 'f2'),
]

const order = (ids: string[], foldersOverride = folders, sort: 'manual' | 'name' | 'modified' | 'created' = 'manual') =>
  resolveItemDrop({ items, folders: foldersOverride, sortMode: sort, ids, target: { kind: 'row', id: '__unused__', placement: 'before' } })

describe('sortLibraryItems and matchesTitle', () => {
  const entries = [
    { id: 'b', title: 'Beta 10', createdAt: 100, modifiedAt: 900 },
    { id: 'a', title: 'alpha', createdAt: 300, modifiedAt: 100 },
    { id: 'c', title: 'Beta 9', createdAt: 200, modifiedAt: 500 },
  ]
  const ids = (list: typeof entries) => list.map((entry) => entry.id)

  it('keeps the input array order and identity in manual mode', () => {
    expect(sortLibraryItems(entries, 'manual')).toBe(entries)
  })

  it('sorts by title with the caller title accessor, case-insensitively and numerically', () => {
    expect(ids(sortLibraryItems(entries, 'name'))).toEqual(['a', 'c', 'b'])
    expect(ids(sortLibraryItems([{ id: 'x', title: 'note', label: 'Zeta' }, { id: 'y', title: 'note', label: 'alpha' }], 'name', (entry) => entry.label))).toEqual(['y', 'x'])
  })

  it('sorts by modified time, falling back to created time', () => {
    expect(ids(sortLibraryItems(entries, 'modified'))).toEqual(['b', 'c', 'a'])
    expect(ids(sortLibraryItems([{ id: 'x', title: 'x', createdAt: 10 }, { id: 'y', title: 'y', createdAt: 50 }, { id: 'z', title: 'z', createdAt: 1, modifiedAt: 30 }], 'modified'))).toEqual(['y', 'z', 'x'])
  })

  it('sorts by created time and accepts ISO strings and Date values', () => {
    expect(ids(sortLibraryItems(entries, 'created'))).toEqual(['a', 'c', 'b'])
    expect(ids(sortLibraryItems([
      { id: 'old', title: 'old', createdAt: new Date('2020-01-01') },
      { id: 'new', title: 'new', createdAt: '2024-01-01' },
      { id: 'mid', title: 'mid', createdAt: Date.parse('2022-01-01') },
    ], 'created'))).toEqual(['new', 'mid', 'old'])
  })

  it('matches titles case-insensitively and trims the query', () => {
    expect(matchesTitle('Linear Algebra', ' ALGE ')).toBe(true)
    expect(matchesTitle('Linear Algebra', 'calculus')).toBe(false)
    expect(matchesTitle('Linear Algebra', '   ')).toBe(true)
  })
})

describe('buildLibraryListing', () => {
  it('groups pinned, folders and top-level items and sorts each group', () => {
    const listing = buildLibraryListing(items, folders, { sortMode: 'name', query: '' })
    expect(listing.pinned.map((entry) => entry.id)).toEqual(['p'])
    expect(listing.folders.map((group) => [group.folder.id, group.items.map((entry) => entry.id)])).toEqual([
      ['f1', ['d', 'c']],
      ['f2', ['e']],
      ['f3', []],
    ])
    expect(listing.top.map((entry) => entry.id)).toEqual(['a', 'b'])
    expect(listing.visibleIds).toEqual(['p', 'd', 'c', 'a', 'b'])
  })

  it('keeps a collapsed folder collapsed and its items out of the visible order', () => {
    const listing = buildLibraryListing(items, folders, { sortMode: 'manual', query: '' })
    expect(listing.folders.find((group) => group.folder.id === 'f2')?.collapsed).toBe(true)
    expect(listing.visibleIds).toEqual(['p', 'c', 'd', 'a', 'b'])
    expect(listing.matchedIds.has('e')).toBe(true)
  })

  it('opens a collapsed folder while searching so matching items show', () => {
    const listing = buildLibraryListing(items, folders, { sortMode: 'manual', query: 'epsilon' })
    expect(listing.folders).toHaveLength(1)
    expect(listing.folders[0].folder.id).toBe('f2')
    expect(listing.folders[0].collapsed).toBe(false)
    expect(listing.visibleIds).toEqual(['e'])
    expect(listing.matchedIds).toEqual(new Set(['e']))
  })

  it('matches pinned members by folder and original title without duplicating rows', () => {
    const members = [{ ...item('x', 'A', 'f1', true), originalTitle: 'Original' }, ...items]
    const listing = buildLibraryListing(members, folders, { sortMode: 'manual', query: ' ReViEw ' })
    expect(listing.visibleIds).toEqual(['x', 'c', 'd'])
    expect([...listing.matchedIds]).toEqual(['x', 'c', 'd'])
    expect(buildLibraryListing(members, folders, { sortMode: 'manual', query: ' oriG ' }).visibleIds).toEqual(['x'])
  })

  it('shows all items of a folder whose name matches the search', () => {
    const listing = buildLibraryListing(items, folders, { sortMode: 'manual', query: 'review' })
    expect(listing.folders.map((group) => [group.folder.id, group.nameMatched, group.items.map((entry) => entry.id)])).toEqual([
      ['f1', true, ['c', 'd']],
    ])
    expect(listing.visibleIds).toEqual(['c', 'd'])
  })

  it('keeps an empty folder whose name matches and hides folders with no matching item', () => {
    const listing = buildLibraryListing(items, folders, { sortMode: 'manual', query: 'archive' })
    expect(listing.folders.map((group) => [group.folder.id, group.collapsed, group.items])).toEqual([['f3', false, []]])
    expect(listing.visibleIds).toEqual([])
  })

  it('hides folders and items with no match', () => {
    const listing = buildLibraryListing(items, folders, { sortMode: 'manual', query: 'nothing here' })
    expect(listing.visibleIds).toEqual([])
    expect(listing.folders).toEqual([])
    expect(listing.top).toEqual([])
    expect(listing.pinned).toEqual([])
  })
})

describe('selectRange', () => {
  it('selects the range in the current visual order and skips collapsed folders', () => {
    const visible = ['p', 'c', 'd', 'a', 'b']
    expect(selectRange(visible, 'c', 'b')).toEqual(['c', 'd', 'a', 'b'])
    expect(selectRange(visible, 'b', 'c')).toEqual(['c', 'd', 'a', 'b'])
    expect(selectRange(visible, null, 'a')).toEqual(['a'])
    expect(selectRange(visible, 'missing', 'a')).toEqual(['a'])
  })
})

describe('resolveItemDrop', () => {
  it('moves a row before or after another row in its group', () => {
    const before = resolveItemDrop({
      items,
      folders,
      sortMode: 'manual',
      ids: ['b'],
      target: { kind: 'row', id: 'a', placement: 'before' },
    })
    expect(before).toEqual({ type: 'items', target: { id: 'a', placement: 'before' }, ids: ['b'], folderId: null, order: ['p', 'c', 'd', 'e', 'b', 'a'], from: 'manual' })

    const after = resolveItemDrop({
      items,
      folders,
      sortMode: 'manual',
      ids: ['a'],
      target: { kind: 'row', id: 'b', placement: 'after' },
    })
    expect(after).toEqual({ type: 'items', target: { id: 'b', placement: 'after' }, ids: ['a'], folderId: null, order: ['p', 'c', 'd', 'e', 'b', 'a'], from: 'manual' })
  })

  it('moves a row into another folder at the target row position', () => {
    const change = resolveItemDrop({
      items,
      folders,
      sortMode: 'manual',
      ids: ['a'],
      target: { kind: 'row', id: 'c', placement: 'after' },
    })
    expect(change).toEqual({ type: 'items', target: { id: 'c', placement: 'after' }, ids: ['a'], folderId: 'f1', order: ['p', 'c', 'a', 'd', 'e', 'b'], from: 'manual' })
  })

  it('moves multiple rows together and keeps their current order', () => {
    const change = resolveItemDrop({
      items,
      folders,
      sortMode: 'manual',
      ids: ['b', 'a'],
      target: { kind: 'row', id: 'c', placement: 'after' },
    })
    expect(change).toEqual({
      type: 'items', target: { id: 'c', placement: 'after' },
      ids: ['a', 'b'],
      folderId: 'f1',
      order: ['p', 'c', 'a', 'b', 'd', 'e'],
      from: 'manual',
    })
  })

  it.each(['before', 'after'] as const)('keeps hidden slots on partial success %s a folder row', (placement) => {
    const matchedIds = new Set(['a', 'b', 'c', 'e'])
    const result = replayLibraryOrder({
      latest: ['p', 'c', 'd', 'e', 'a', 'b'],
      requested: ['p', 'c', 'd', 'e', 'b', 'a'], ids: ['b'], matchedIds,
      target: { id: 'c', placement },
    })
    expect(result).toEqual(
      placement === 'before' ? ['p', 'b', 'd', 'c', 'e', 'a'] : ['p', 'c', 'd', 'b', 'e', 'a'],
    )
  })

  it('keeps filtered-out rows in their original slots when dragging with a search', () => {
    const searched = [
      item('a', 'Alpha'),
      item('hidden', 'Hidden'),
      item('b', 'Beta'),
      item('c', 'Campus'),
    ]
    const change = resolveItemDrop({
      items: searched,
      matchedIds: buildLibraryListing(searched, [], { sortMode: 'manual', query: 'a' }).matchedIds,
      folders: [],
      sortMode: 'manual',
      ids: ['c'],
      target: { kind: 'row', id: 'a', placement: 'before' },
    })
    expect(change).toEqual({
      type: 'items', target: { id: 'a', placement: 'before' },
      ids: ['c'],
      folderId: null,
      order: ['c', 'hidden', 'a', 'b'],
      from: 'manual',
    })
  })

  it('starts from the sorted order when dropping while sorted by name, and reports the old sort', () => {
    const sorted = [item('a', 'Zeta'), item('b', 'Alpha'), item('c', 'Middle')]
    const change = resolveItemDrop({
      items: sorted,
      folders: [],
      sortMode: 'name',
      ids: ['c'],
      target: { kind: 'row', id: 'a', placement: 'before' },
    })
    expect(change).toEqual({
      type: 'items', target: { id: 'a', placement: 'before' },
      ids: ['c'],
      folderId: null,
      order: ['b', 'c', 'a'],
      from: 'name',
    })
  })

  it('drops into a folder and ignores a folder that already holds every dragged row', () => {
    const change = resolveItemDrop({
      items,
      folders,
      sortMode: 'manual',
      ids: ['a', 'b'],
      target: { kind: 'folder', id: 'f2' },
    })
    expect(change).toEqual({ type: 'into-folder', ids: ['a', 'b'], folderId: 'f2' })

    expect(
      resolveItemDrop({
        items,
        folders,
        sortMode: 'manual',
        ids: ['c'],
        target: { kind: 'folder', id: 'f1' },
      }),
    ).toBeNull()
  })

  it('retains the exact pinned target even when the order already matches', () => {
    const change = resolveItemDrop({
      items: [item('p', 'Pin', null, true), item('a', 'Alpha')], folders: [],
      sortMode: 'manual', ids: ['a'], target: { kind: 'row', id: 'p', placement: 'after' },
    })
    expect(change).toMatchObject({ type: 'items', target: { id: 'p', placement: 'after' }, order: ['p', 'a'] })
  })

  it('ignores dropping onto itself, another dragged row or a no-op position', () => {
    expect(resolveItemDrop({ items, folders, sortMode: 'manual', ids: ['a'], target: { kind: 'row', id: 'a', placement: 'after' } })).toBeNull()
    expect(resolveItemDrop({ items, folders, sortMode: 'manual', ids: ['a', 'b'], target: { kind: 'row', id: 'b', placement: 'before' } })).toBeNull()
    expect(resolveItemDrop({ items, folders, sortMode: 'manual', ids: ['b'], target: { kind: 'row', id: 'a', placement: 'after' } })).toBeNull()
  })

  it('keeps the manual order of items hidden in a collapsed folder when moving around them', () => {
    expect(fullLibraryOrder(items, folders, 'manual')).toEqual(['p', 'c', 'd', 'e', 'a', 'b'])
    expect(order(['a'])).toBeNull()
  })
})

describe('replayLibraryOrder', () => {
  it('keeps new entries between their current neighbours in an unfiltered list', () => {
    expect(replayLibraryOrder({
      latest: ['a', 'new', 'b', 'c'], previous: ['a', 'b', 'c'], requested: ['c', 'a', 'b'],
      ids: ['c'], target: { id: 'a', placement: 'before' },
    })).toEqual(['c', 'a', 'new', 'b'])
  })

  it('undoes to the group end when a previous neighbour vanished during a search', () => {
    expect(replayLibraryOrder({
      latest: ['b', 'c', 'hidden'], previous: ['b', 'a', 'c', 'hidden'],
      requested: ['a', 'b', 'c', 'hidden'], ids: ['b'], matchedIds: new Set(['a', 'b', 'c']),
    })).toEqual(['c', 'hidden', 'b'])
  })

  it('restores separate selected runs while preserving an unrelated edit', () => {
    expect(replayLibraryOrder({
      latest: ['a', 'b', 'd', 'c', 'f', 'e'], previous: ['a', 'b', 'd', 'c', 'e', 'f'],
      requested: ['a', 'b', 'c', 'd', 'e', 'f'], ids: ['b', 'd'],
      matchedIds: new Set(['a', 'b', 'c', 'd', 'e', 'f']),
    })).toEqual(['a', 'b', 'c', 'd', 'f', 'e'])
  })
})

describe('folder drops', () => {
  it('moves a folder before or after another folder', () => {
    expect(resolveFolderDrop(folders, 'f1', { id: 'f3', placement: 'after' })).toEqual({
      type: 'folders',
      order: ['f2', 'f3', 'f1'],
    })
    expect(resolveFolderDrop(folders, 'f1', { id: 'f3', placement: 'before' })).toEqual({
      type: 'folders',
      order: ['f2', 'f1', 'f3'],
    })
    expect(resolveFolderDrop(folders, 'f1', { id: 'f2', placement: 'before' })).toBeNull()
    expect(resolveFolderDrop(folders, 'f1', { id: 'f1', placement: 'after' })).toBeNull()
  })
})

describe('keyboard movement', () => {
  it('moves an item one visible position across groups and respects list ends', () => {
    const visibleIds = ['p', 'c', 'd', 'a', 'b']
    expect(
      moveItemByVisibleStep({ items, folders, sortMode: 'manual', visibleIds, id: 'd', delta: -1 }),
    ).toEqual({ type: 'items', target: { id: 'c', placement: 'before' }, ids: ['d'], folderId: 'f1', order: ['p', 'd', 'c', 'e', 'a', 'b'], from: 'manual' })
    expect(moveItemByVisibleStep({ items, folders, sortMode: 'manual', visibleIds, id: 'c', delta: -1 }))
      .toMatchObject({ ids: ['c'], target: { id: 'p', placement: 'before' } })
    expect(moveItemByVisibleStep({ items, folders, sortMode: 'manual', visibleIds, id: 'b', delta: 1 })).toBeNull()
  })

  it('keeps hidden folders in place when moving between search results', () => {
    expect(
      moveFolderByVisibleStep({ folders, visibleFolderIds: ['f1', 'f3'], id: 'f3', delta: -1 }),
    ).toEqual({ type: 'folders', order: ['f3', 'f2', 'f1'] })
  })

  it('moves a folder one visible position and ignores the ends', () => {
    expect(
      moveFolderByVisibleStep({ folders, visibleFolderIds: ['f1', 'f2', 'f3'], id: 'f1', delta: 1 }),
    ).toEqual({ type: 'folders', order: ['f2', 'f1', 'f3'] })
    expect(moveFolderByVisibleStep({ folders, visibleFolderIds: ['f1', 'f2', 'f3'], id: 'f1', delta: -1 })).toBeNull()
    expect(moveFolderByVisibleStep({ folders, visibleFolderIds: ['f1', 'f2', 'f3'], id: 'f3', delta: 1 })).toBeNull()
  })
})

describe('filter conditions', () => {
  it('reports active conditions for a query, non-default sort or active scope', () => {
    expect(hasActiveLibraryConditions({ query: '', sortMode: 'manual', baseSortMode: 'manual', scopeActive: false })).toBe(false)
    expect(hasActiveLibraryConditions({ query: 'x', sortMode: 'manual', baseSortMode: 'manual', scopeActive: false })).toBe(true)
    expect(hasActiveLibraryConditions({ query: '', sortMode: 'name', baseSortMode: 'manual', scopeActive: false })).toBe(true)
    expect(hasActiveLibraryConditions({ query: '', sortMode: 'manual', baseSortMode: 'manual', scopeActive: true })).toBe(true)
  })
})
