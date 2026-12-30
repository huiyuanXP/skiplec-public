import { useTranslation } from 'react-i18next'
import { useDraggable, useDroppable } from '@dnd-kit/core'
import { Check, MoreHorizontal, Pin } from 'lucide-react'
import { MenuButton, type MenuEntry } from '@/components/ui/Menu'
import { controlBandButton, controlField } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { ITEM_DRAG_PREFIX, ROW_DROP_PREFIX } from './libraryCollision'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import type { LibraryEditState, LibraryItem } from './types'

interface LibraryRowProps {
  item: LibraryItem
  selected: boolean
  current: boolean
  describedBy?: string
  selecting: boolean
  edit: LibraryEditState | null
  dropLine: 'before' | 'after' | null
  menuEntries: readonly MenuEntry[]
  draggable: boolean
  onRowClick: (event: ReactMouseEvent<HTMLButtonElement>, item: LibraryItem) => void
  onRowDoubleClick: (event: ReactMouseEvent<HTMLButtonElement>, item: LibraryItem) => void
  onRowKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>, item: LibraryItem) => void
  onRowContextMenu: (event: ReactMouseEvent, item: LibraryItem) => void
  onToggleSelect: (event: ReactMouseEvent | ReactKeyboardEvent, item: LibraryItem) => void
  onEditChange: (value: string) => void
  onEditCommit: () => void
  onEditCancel: () => void
}

export function LibraryRow({
  item,
  selected,
  current,
  describedBy,
  selecting,
  edit,
  dropLine,
  menuEntries,
  draggable,
  onRowClick,
  onRowDoubleClick,
  onRowKeyDown,
  onRowContextMenu,
  onToggleSelect,
  onEditChange,
  onEditCommit,
  onEditCancel,
}: LibraryRowProps): JSX.Element {
  const { t } = useTranslation()
  const drag = useDraggable({
    id: `${ITEM_DRAG_PREFIX}${item.id}`,
    data: { kind: 'item', id: item.id },
    disabled: !draggable || edit !== null,
  })
  const drop = useDroppable({ id: `${ROW_DROP_PREFIX}${item.id}`, data: { kind: 'row', id: item.id } })

  const detailText = typeof item.detail === 'string' ? item.detail : undefined
  const accessibleTitle = detailText ? `${item.title} ${detailText}` : item.title
  const detail =
    item.detail == null ? null : (
      <div className="min-w-0 truncate text-xs text-muted-foreground">
        {typeof item.detail === 'string' ? (
          <span {...contentLabel(item.detail)} className="block truncate">
            {item.detail}
          </span>
        ) : (
          item.detail
        )}
      </div>
    )

  return (
    <div className="relative">
      <div
        ref={(node) => {
          drag.setNodeRef(node)
          drop.setNodeRef(node)
        }}
        {...drag.listeners}
        data-row={item.id}
        onContextMenu={(event) => onRowContextMenu(event, item)}
        className={cn(
          'group/row relative flex min-h-11 select-none items-center gap-1.5 rounded-md py-2 pl-3 pr-1.5 [@media(pointer:coarse)]:py-0.5 text-sm transition-colors',
          selected
            ? 'bg-foreground/[0.14] text-foreground'
            : current && !selecting
              ? 'bg-foreground/10 text-foreground'
              : 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground',
          drag.isDragging && 'opacity-30',
        )}
      >
        {dropLine && (
          <span
            data-drop-line={dropLine}
            className={cn(
              'pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-foreground',
              dropLine === 'before' ? '-top-px' : '-bottom-px',
            )}
          />
        )}
        {selecting && (
          <Tooltip>
            <button
              type="button"
              role="checkbox"
              aria-checked={selected}
              aria-label={`${t('Select')} ${accessibleTitle}`}
              onClick={(event) => onToggleSelect(event, item)}
              onKeyDown={(event) => {
                if (event.key === ' ' && event.shiftKey) onToggleSelect(event, item)
              }}
              className={cn(
                'relative z-10 flex size-4 shrink-0 items-center justify-center rounded-sm ring-1 ring-inset ring-foreground/30 transition-colors',
                selected && 'bg-foreground text-background',
              )}
            >
              {selected && <Check className="size-3" aria-hidden="true" />}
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
            className={cn(controlField, 'h-7 min-w-0 flex-1 rounded-md px-2 text-sm')}
          />
        ) : (
          <button
            type="button"
            data-row-open=""
            onClick={(event) => onRowClick(event, item)}
            onDoubleClick={(event) => onRowDoubleClick(event, item)}
            onKeyDown={(event) => onRowKeyDown(event, item)}
            aria-current={current ? 'true' : undefined}
            aria-describedby={describedBy}
            className="relative z-0 flex min-w-0 flex-1 items-center gap-1.5 rounded-md text-left outline-none after:absolute after:inset-0 after:content-[''] focus-visible:ring-2 focus-visible:ring-foreground/40"
          >
            <span className="min-w-0 flex-1">
              <span {...contentLabel(item.title)} className="block truncate" title={item.title}>
                {item.title}
              </span>
              {detail}
            </span>
          </button>
        )}
        {item.pinned && (
          <Pin className="size-3 shrink-0 fill-current text-muted-foreground/60" aria-label={t('Pinned')} />
        )}
        {item.trailing && !edit && (
          <span className="relative z-10 flex shrink-0 items-center">{item.trailing}</span>
        )}
        {!edit && (
          <div className="relative z-10 flex w-7 shrink-0 justify-center [@media(pointer:coarse)]:w-10">
            {menuEntries.length > 0 && (
              <MenuButton
                label={t('More actions for {{title}}', { title: accessibleTitle })}
                menuLabel={t('More actions')}
                entries={menuEntries}
                rootClassName="flex"
                className={cn(
                  controlBandButton,
                  'size-7 opacity-0 [@media(pointer:coarse)]:size-10 group-hover/row:opacity-100 group-focus-within/row:opacity-100 aria-expanded:opacity-100 [@media(hover:none)]:opacity-100',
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
    </div>
  )
}
