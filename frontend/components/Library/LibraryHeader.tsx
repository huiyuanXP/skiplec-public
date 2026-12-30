import { useTranslation } from 'react-i18next'
import { ChevronDown, FolderPlus, Search, X } from 'lucide-react'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { controlBandButton, controlFieldInner, controlFieldShell, controlQuietButton } from '@/components/ui/controls'
import { PanelHeader } from '@/components/Workbench/PanelHeader'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { FilterIcon } from './FilterIcon'
import { hasActiveLibraryConditions, LIBRARY_SORT_LABELS } from './libraryModel'
import type { HTMLAttributes } from 'react'
import type { LibraryFilterGroup, LibraryScope, SortMode } from './types'

interface LibraryHeaderProps {
  kind: 'note' | 'paper'
  scope: LibraryScope
  query: string
  onQueryChange: (query: string) => void
  sortMode: SortMode
  onSortModeChange: (mode: SortMode) => void
  sortModes: readonly SortMode[]
  baseSortMode: SortMode
  filterGroups?: readonly LibraryFilterGroup[]
  onCreateFolder?: () => void
  onClearAll: () => void
  headerProps?: HTMLAttributes<HTMLDivElement>
}

function keepOpenForChoice(entry: MenuEntry): MenuEntry {
  if ('onSelect' in entry && entry.checked !== undefined) return { ...entry, keepOpen: true }
  return entry
}

export function LibraryHeader({
  kind,
  scope,
  query,
  onQueryChange,
  sortMode,
  onSortModeChange,
  sortModes,
  baseSortMode,
  filterGroups,
  onCreateFolder,
  onClearAll,
  headerProps,
}: LibraryHeaderProps): JSX.Element {
  const { t } = useTranslation()
  const filterActive = hasActiveLibraryConditions({
    query,
    sortMode,
    baseSortMode,
    scopeActive: scope.active,
  })
  const searchPlaceholder = kind === 'paper' ? t('Search paper titles') : t('Search note titles')
  const filterEntries: MenuEntry[] = []
  if (sortModes.length > 0) {
    filterEntries.push({ kind: 'heading', id: 'sort-heading', label: t('Sort') })
    for (const mode of sortModes) {
      filterEntries.push({
        id: `sort-${mode}`,
        label: t(LIBRARY_SORT_LABELS[mode]),
        checked: sortMode === mode,
        keepOpen: true,
        onSelect: () => onSortModeChange(mode),
      })
    }
  }
  for (const [index, group] of (filterGroups ?? []).entries()) {
    if (group.heading) {
      filterEntries.push({ kind: 'heading', id: `group-${index}-heading`, label: group.heading })
    }
    filterEntries.push(...group.entries.map(keepOpenForChoice))
  }
  if (filterActive) {
    if (filterEntries.length > 0) filterEntries.push({ kind: 'separator', id: 'clear-separator' })
    filterEntries.push({
      id: 'clear-all',
      label: t('Clear all'),
      icon: <X aria-hidden="true" />,
      onSelect: onClearAll,
    })
  }
  const searchHeader = (
    <div className="px-2 pb-1 pt-1">
      <label className={cn(controlFieldShell, 'h-8 px-2')}>
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          type="search"
          autoFocus
          maxLength={200}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !query || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            event.preventDefault()
            event.stopPropagation()
            onQueryChange('')
          }}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className={cn(controlFieldInner, 'text-xs [&::-webkit-search-cancel-button]:hidden')}
        />
      </label>
    </div>
  )

  return (
    <PanelHeader {...headerProps} data-library-header={kind} data-band="side">
      <MenuButton
        label={`${scope.label}: ${t('Switch and list actions')}`}
        menuLabel={scope.label}
        entries={scope.entries}
        rootClassName="flex min-w-0"
        className={cn(
          controlQuietButton,
          'h-8 min-w-0 max-w-full justify-start px-1.5 font-medium text-foreground [&_svg]:size-3.5',
        )}
      >
        <span {...contentLabel(scope.label)} className="min-w-0 truncate text-left">
          {scope.label}
        </span>
        {scope.count !== null && (
          <span className="shrink-0 text-xs font-normal text-muted-foreground">{scope.count}</span>
        )}
        <ChevronDown className="shrink-0 text-muted-foreground" aria-hidden="true" />
      </MenuButton>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {onCreateFolder && (
          <Tooltip>
            <button
              type="button"
              onClick={onCreateFolder}
              className={cn(controlBandButton, '[@media(pointer:coarse)]:size-10')}
              aria-label={t('New Folder')}
            >
              <FolderPlus aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        <div className="flex shrink-0 items-center gap-1" data-library-filter-active={filterActive ? 'true' : undefined}>
          <MenuButton
            label={t('Filter and search')}
            menuLabel={t('Filter and search')}
            entries={filterEntries}
            header={searchHeader}
            className={cn(
              controlBandButton,
              '[&_svg]:size-5 [@media(pointer:coarse)]:size-10',
              filterActive && 'bg-foreground text-background hover:bg-foreground/90 hover:text-background',
            )}
          >
            <FilterIcon className="size-5" />
          </MenuButton>
          {filterActive && (
            <Tooltip>
              <button
                type="button"
                onClick={onClearAll}
                className={cn(controlBandButton, 'size-7 [@media(pointer:coarse)]:size-10')}
                aria-label={t('Clear filters and search')}
              >
                <X aria-hidden="true" />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
    </PanelHeader>
  )
}
