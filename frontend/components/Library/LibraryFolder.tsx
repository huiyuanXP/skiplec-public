import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useDraggable, useDroppable } from '@dnd-kit/core'
import { Check, Folder, FolderOpen, Minus, MoreHorizontal } from 'lucide-react'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { controlBandButton, controlField } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { FOLDER_DRAG_PREFIX, FOLDER_DROP_PREFIX } from './libraryCollision'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import type { LibraryEditState, LibraryFolder } from './types'

interface LibraryFolderSectionProps {
  folder: LibraryFolder
  /** Display state after search forces a collapsed folder open. */
  collapsed: boolean
  count: number
  selecting: boolean
  selectedState: 'none' | 'some' | 'all'
  edit: LibraryEditState | null
  dropInto: boolean
  dropLine: 'before' | 'after' | null
  menuEntries: readonly MenuEntry[]
  highlighted: boolean
  draggable: boolean
  emptyLabel: string
  onToggle: (folder: LibraryFolder) => void
  onHeaderDoubleClick: (event: ReactMouseEvent, folder: LibraryFolder) => void
  onHeaderKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, folder: LibraryFolder) => void
  onContextMenu: (event: ReactMouseEvent, folder: LibraryFolder) => void
  onToggleSelect: (event: ReactMouseEvent, folder: LibraryFolder) => void
  onEditChange: (value: string) => void
  onEditCommit: () => void
  onEditCancel: () => void
  children?: ReactNode
}

export function LibraryFolderSection({
  folder,
  collapsed,
  count,
  selecting,
  selectedState,
  edit,
  dropInto,
  dropLine,
  menuEntries,
  highlighted,
  draggable,
  emptyLabel,
  onToggle,
  onHeaderDoubleClick,
  onHeaderKeyDown,
  onContextMenu,
  onToggleSelect,
  onEditChange,
  onEditCommit,
  onEditCancel,
  children,
}: LibraryFolderSectionProps): JSX.Element {
  const { t } = useTranslation()
  const sectionRef = useRef<HTMLDivElement | null>(null)
  const drop = useDroppable({ id: `${FOLDER_DROP_PREFIX}${folder.id}`, data: { kind: 'folder', id: folder.id } })
  const drag = useDraggable({
    id: `${FOLDER_DRAG_PREFIX}${folder.id}`,
    data: { kind: 'folder', id: folder.id },
    disabled: !draggable || edit !== null,
  })

  useEffect(() => {
    if (highlighted) sectionRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [highlighted])

  const isEmpty = count === 0
  const showChildren = !collapsed && !isEmpty
  const highlightHeader = dropInto || highlighted

  return (
    <div
      ref={(node) => {
        sectionRef.current = node
        drop.setNodeRef(node)
      }}
      data-folder={folder.id}
      data-drop-into={dropInto ? 'true' : undefined}
      className={cn('relative mb-1 rounded-md', collapsed && isEmpty && 'mb-0')}
    >
      {dropLine && (
        <span
          data-drop-line={dropLine}
          className={cn(
            'pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-foreground',
            dropLine === 'before' ? '-top-px' : '-bottom-px',
          )}
        />
      )}
      <div
        ref={drag.setNodeRef}
        {...drag.listeners}
        data-folder-head={folder.id}
        onContextMenu={(event) => {
          if (event.target instanceof Element && event.target.closest('input')) return
          onContextMenu(event, folder)
        }}
        className={cn(
          'group/folder relative flex min-h-11 select-none items-center gap-1.5 rounded-md py-1.5 pl-2 pr-1.5 [@media(pointer:coarse)]:py-0.5 text-foreground/80 transition-colors hover:bg-foreground/[0.06]',
          highlightHeader && 'bg-foreground/[0.07] ring-1 ring-inset ring-ring',
          dropInto && 'bg-foreground/10 ring-foreground/30',
          drag.isDragging && 'opacity-30',
        )}
      >
        {selecting && (
          <Tooltip>
            <button
              type="button"
              role="checkbox"
              aria-checked={selectedState === 'all' ? true : selectedState === 'some' ? 'mixed' : false}
              aria-label={`${t('Select')} ${folder.name}`}
              disabled={count === 0}
              onClick={(event) => onToggleSelect(event, folder)}
              className="relative z-10 flex size-4 shrink-0 items-center justify-center disabled:opacity-40 [@media(pointer:coarse)]:size-10"
            >
              <span className={cn(
                'flex size-4 items-center justify-center rounded-sm ring-1 ring-inset ring-foreground/30 transition-colors',
                selectedState !== 'none' && 'bg-foreground text-background',
              )}>
                {selectedState === 'all' && <Check className="size-3" aria-hidden="true" />}
                {selectedState === 'some' && <Minus className="size-3" aria-hidden="true" />}
              </span>
            </button>
          </Tooltip>
        )}
        {edit ? (
          <input
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            {...contentLabel(edit.value)}
            value={edit.value}
            readOnly={edit.saving}
            aria-label={t('New name')}
            aria-invalid={edit.problem ? true : undefined}
            onChange={(event) => onEditChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
              if (event.key === 'Enter') {
                event.preventDefault()
                onEditCommit()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                onEditCancel()
              }
            }}
            onBlur={onEditCommit}
            className={cn(controlField, 'h-7 min-w-0 flex-1 rounded-md px-2 text-xs')}
          />
        ) : (
          <button
            type="button"
            data-folder-open=""
            onClick={() => onToggle(folder)}
            onDoubleClick={(event) => onHeaderDoubleClick(event, folder)}
            onKeyDown={(event) => onHeaderKeyDown(event, folder)}
            aria-expanded={!collapsed}
            className="relative z-0 flex min-w-0 flex-1 items-center gap-2 rounded-md text-left text-sm font-medium outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-foreground/40"
          >
            {collapsed ? (
              <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : (
              <FolderOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span {...contentLabel(folder.name)} className="min-w-0 truncate">
              {folder.name}
            </span>
            {folder.detail && (
              <span
                {...contentLabel(folder.detail)}
                className="min-w-0 truncate text-xs font-normal text-muted-foreground/70"
              >
                {folder.detail}
              </span>
            )}
            <span className="text-xs font-normal text-muted-foreground/70">{count}</span>
          </button>
        )}
        {!edit && (
          <div className="relative z-10 flex w-7 shrink-0 justify-center [@media(pointer:coarse)]:w-10">
            {menuEntries.length > 0 && (
              <MenuButton
                label={t('More actions for {{title}}', { title: folder.name })}
                menuLabel={t('More actions')}
                entries={menuEntries}
                rootClassName="flex"
                className={cn(
                  controlBandButton,
                  'size-7 opacity-0 [@media(pointer:coarse)]:size-10 group-hover/folder:opacity-100 group-focus-within/folder:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100',
                )}
              >
                <MoreHorizontal aria-hidden="true" />
              </MenuButton>
            )}
          </div>
        )}
      </div>
      {edit?.problem && (
        <p role="alert" className="px-3 pb-1 text-xs text-destructive">
          {edit.problem}
        </p>
      )}
      {!collapsed && (
        <div className="pl-4">
          {isEmpty ? (
            <p
              className={cn(
                'rounded-md px-3 py-1.5 text-xs text-muted-foreground/60',
                dropInto && 'bg-foreground/10 ring-1 ring-inset ring-foreground/30',
              )}
            >
              {emptyLabel}
            </p>
          ) : (
            showChildren && children
          )}
        </div>
      )}
    </div>
  )
}
