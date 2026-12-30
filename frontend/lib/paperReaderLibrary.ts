import type { SortMode } from '@/components/Library'

export { mergeVisibleOrder as mergePaperOrder } from '@/components/Library/libraryModel'

export type PaperSortMode = Extract<SortMode, 'manual' | 'name' | 'modified'>

export const PAPER_SORT_MODES: readonly PaperSortMode[] = ['modified', 'name', 'manual']
export const DEFAULT_PAPER_SORT_MODE: PaperSortMode = 'modified'

const PAPER_SORT_STORAGE_KEY = 'skiplec.papers.sortMode'

export function loadPaperSortMode(): PaperSortMode {
  try {
    const stored = localStorage.getItem(PAPER_SORT_STORAGE_KEY)
    return PAPER_SORT_MODES.find((mode) => mode === stored) ?? DEFAULT_PAPER_SORT_MODE
  } catch {
    return DEFAULT_PAPER_SORT_MODE
  }
}

export function savePaperSortMode(mode: PaperSortMode): void {
  try {
    localStorage.setItem(PAPER_SORT_STORAGE_KEY, mode)
  } catch {
    // The choice then lasts for this session only.
  }
}

export interface PaperOrderEntry {
  id: string
  sortOrder?: number | null
  mtime: number
}

/** Order the papers as the reader arranged them; papers without a saved position fall back to newest first. */
export function sortPapersInManualOrder<T extends PaperOrderEntry>(papers: readonly T[]): T[] {
  return [...papers].sort((a, b) => {
    const orderA = a.sortOrder ?? 0
    const orderB = b.sortOrder ?? 0
    if (orderA !== orderB) return orderA - orderB
    return b.mtime - a.mtime
  })
}

/** Order papers by `order`; papers missing from it keep their relative order at the end. */
export function orderPaperDocuments<T extends { id: string }>(papers: readonly T[], order: readonly string[]): T[] {
  const byId = new Map(papers.map((paper) => [paper.id, paper]))
  const placed = new Set<string>()
  const ordered: T[] = []
  for (const id of order) {
    const paper = byId.get(id)
    if (!paper || placed.has(id)) continue
    placed.add(id)
    ordered.push(paper)
  }
  for (const paper of papers) {
    if (!placed.has(paper.id)) ordered.push(paper)
  }
  return ordered
}
