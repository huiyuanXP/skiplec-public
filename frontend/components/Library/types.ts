import type { HTMLAttributes, ReactNode } from 'react'
import type { MenuEntry } from '@/components/ui/Menu'

export interface LibraryItem {
  id: string
  title: string
  /** Stored title also matched by search when it differs from the displayed title. */
  originalTitle?: string
  folderId: string | null
  pinned?: boolean
  /** Small line under the title. */
  detail?: ReactNode
  /** One direct action at the end of the row, for example a failed parse's Retry. */
  trailing?: ReactNode
  /** Optional timestamps used by the modified and created sort modes. */
  modifiedAt?: Date | string | number
  createdAt?: Date | string | number
}

export interface LibraryFolder {
  id: string
  name: string
  collapsed: boolean
  /** Small muted text after the name, for example the course of a paper folder. */
  detail?: string
}

export type SortMode = 'manual' | 'name' | 'modified' | 'created'

export interface LibraryEditState {
  value: string
  problem?: string
  saving: boolean
}

export type LibraryDrop =
  | {
      type: 'items'
      ids: string[]
      folderId: string | null
      /** Complete item id order after the move, including items hidden by a search. */
      order: string[]
      from: SortMode
      target: { id: string; placement: 'before' | 'after' }
    }
  | { type: 'into-folder'; ids: string[]; folderId: string }
  | { type: 'folders'; order: string[] }

export interface LibraryScope {
  label: string
  /** Null hides the count while the list is still unknown. */
  count: number | null
  /** Entries of the name menu in the title row. */
  entries: readonly MenuEntry[]
  /** The scope narrows the list, for example papers filtered by course. */
  active: boolean
  onClear?: () => void
}

export interface LibraryFilterGroup {
  heading?: string
  entries: readonly MenuEntry[]
}

export interface LibraryPrimaryAction {
  label: string
  icon: ReactNode
  onSelect: () => void
  onboarding?: string
}

export interface LibrarySelectionActions {
  startRename: (id: string) => void
  startSelect: (ids?: string[]) => void
  /** `moveIds` go into the folder once it exists. */
  startCreateFolder: (moveIds?: string[]) => void
  exitSelection: () => void
}

export interface LibraryProps {
  kind: 'note' | 'paper'
  items: readonly LibraryItem[]
  folders?: readonly LibraryFolder[]
  selectedId: string | null
  loading?: boolean
  /** Localized notice for a failed read, with its next step. */
  problem?: ReactNode
  sortMode: SortMode
  onSortModeChange: (mode: SortMode) => void
  query: string
  onQueryChange: (query: string) => void
  scope: LibraryScope
  sortModes: readonly SortMode[]
  baseSortMode: SortMode
  /** Extra groups appended to the filter popover, for example paper courses. */
  filterGroups?: readonly LibraryFilterGroup[]
  itemMenu: (ids: string[], context?: { selecting?: boolean }) => readonly MenuEntry[]
  folderMenu?: (id: string) => readonly MenuEntry[]
  blankMenu: readonly MenuEntry[]
  onOpen: (item: LibraryItem) => void
  onRename?: (id: string, title: string) => void | Promise<void>
  onToggleFolder?: (id: string) => void
  onRenameFolder?: (id: string, name: string) => void | Promise<void>
  onCreateFolder?: (name: string, moveIds?: string[]) => void | Promise<void>
  onDrop?: (change: LibraryDrop) => void
  primary: LibraryPrimaryAction
  onOpenTrash?: () => void
  /** Error or status line between the title row and the list. */
  notice?: ReactNode
  /** Content at the end of the list, before the blank right-click area. */
  footerContent?: ReactNode
  empty: ReactNode
  /** Files from the system; a paper drop passes the folder under the pointer, null elsewhere. */
  onDropFiles?: (files: File[], folderId: string | null) => void
  highlightFolderId?: string | null
  busy?: boolean
  /** Props the workbench puts on a panel's title row to drag the panel by it. */
  headerProps?: HTMLAttributes<HTMLDivElement>
  /** Content of the hover card shown beside a row; omit to turn the card off. */
  renderCard?: (id: string) => ReactNode
}
