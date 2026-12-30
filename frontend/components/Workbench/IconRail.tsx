import { useId, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { useDndContext, useDraggable, useDroppable } from '@dnd-kit/core'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import type { PanelDefinition } from './panelTypes'
import { iconDndId, panelFromDndId, shortcutAction, slotDndId } from './dropIntent'
import { isPanelVisible, type LayoutAction, type PanelId, type SlotId, type WorkbenchLayout } from './workbenchLayout'

type PointerPoint = { x: number; y: number }

/** The reducer inserts into the list left after removing the dragged icon. */
export function railInsertion(rail: HTMLElement, draggedPanel: PanelId, pointer: PointerPoint) {
  const vertical = rail.getAttribute('aria-orientation') === 'vertical'
  const icons = Array.from(rail.querySelectorAll<HTMLElement>('[data-panel-icon]')).filter(
    (node) => node.dataset.panelIcon !== draggedPanel,
  )
  for (const [index, icon] of icons.entries()) {
    const rect = icon.getBoundingClientRect()
    if (vertical ? pointer.y < rect.top + rect.height / 2 : pointer.x < rect.left + rect.width / 2) {
      return { index, rect, after: false }
    }
  }
  const target = icons.at(-1) ?? rail.querySelector('button')
  return { index: icons.length, rect: target?.getBoundingClientRect(), after: icons.length > 0 }
}

interface RailIconProps {
  definition: PanelDefinition
  layout: WorkbenchLayout
  onAction: (action: LayoutAction) => void
  /** Called after a keyboard move so focus can follow the icon to its new place. */
  onKeyboardMove: (panel: PanelId) => void
  /** The rail's single tab stop; the arrow keys move it between icons. */
  tabStop: boolean
  onFocusIcon: (panel: PanelId) => void
}

/** One panel's icon: click shows it, Shift+click splits, drag or Alt+Shift shortcuts rearrange. */
function RailIcon({ definition, layout, onAction, onKeyboardMove, tabStop, onFocusIcon }: RailIconProps): JSX.Element {
  const { t } = useTranslation()
  const { id, label, icon: Icon, disabled, disabledReason } = definition
  const dndId = iconDndId(id)
  const drag = useDraggable({ id: dndId })
  const drop = useDroppable({ id: dndId })
  const visible = isPanelVisible(layout, id)

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (disabled) return
    onAction({ type: event.shiftKey ? 'toggleSplit' : 'toggle', panel: id })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const action = shortcutAction(layout, id, event)
    if (!action) return
    event.preventDefault()
    onAction(action)
    onKeyboardMove(id)
  }

  const hint =
    disabled && disabledReason
      ? disabledReason
      : visible
        ? t('Click again to collapse')
        : t('Drag to the other side, or stack on another panel')

  return (
    <Tooltip shortcut="Alt+Shift+L/R/T" hint={hint}>
      <button
        ref={(node) => {
          drag.setNodeRef(node)
          drop.setNodeRef(node)
        }}
        type="button"
        {...drag.attributes}
        aria-describedby={undefined}
        {...drag.listeners}
        tabIndex={tabStop ? 0 : -1}
        onFocus={() => onFocusIcon(id)}
        data-panel-icon={id}
        aria-label={label}
        aria-pressed={visible}
        aria-disabled={disabled || undefined}
        aria-keyshortcuts="Alt+Shift+L Alt+Shift+R Alt+Shift+T"
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        className={cn(
          controlBandButton,
          'touch-none',
          disabled && 'opacity-35 hover:bg-transparent',
          drop.isOver && !drag.isDragging && 'ring-2 ring-inset ring-foreground/40',
          drag.isDragging && 'opacity-30',
        )}
      >
        <Icon aria-hidden="true" />
      </button>
    </Tooltip>
  )
}

interface IconRailProps {
  slot: SlotId
  /** `vertical` for the left and right edges, `horizontal` for the top strip. */
  orientation: 'vertical' | 'horizontal'
  layout: WorkbenchLayout
  definitions: Map<PanelId, PanelDefinition>
  onAction: (action: LayoutAction) => void
  onKeyboardMove: (panel: PanelId) => void
  label: string
  /** Controls placed before the icons (collapse toggle). */
  leading?: ReactNode
  /** Controls placed after the icons (reset, collapse toggle). */
  trailing?: ReactNode
  /** A drag is in progress somewhere: show the rail as a drop target. */
  dragging: boolean
  /** Last pointer position of the drag, in viewport coordinates. */
  dragPointer?: PointerPoint | null
  className?: string
}

/** The strip of panel icons on one edge; the whole strip is a drop target for icons and panel titles. */
export function IconRail({
  slot,
  orientation,
  layout,
  definitions,
  onAction,
  onKeyboardMove,
  label,
  leading,
  trailing,
  dragging,
  dragPointer = null,
  className,
}: IconRailProps): JSX.Element {
  const { setNodeRef } = useDroppable({ id: slotDndId(slot) })
  const { active, over } = useDndContext()
  const { t } = useTranslation()
  const instructionsId = useId()
  const vertical = orientation === 'vertical'
  const panels = layout.slots[slot].panels
  const [focused, setFocused] = useState<PanelId | null>(null)
  const railRef = useRef<HTMLDivElement | null>(null)
  // The tab stop is the icon last focused, else the first shown icon, else the first icon.
  const tabStop =
    focused && panels.includes(focused) ? focused : (panels.find((id) => isPanelVisible(layout, id)) ?? panels[0])

  const draggedPanel = panelFromDndId(active?.id)
  const overId = over ? String(over.id) : ''
  const dropHere =
    dragging &&
    (overId === slotDndId(slot) || (overId.startsWith('icon:') && panels.includes(overId.slice(5))))

  let dropLine: { top: number; left: number; width: number; height: number } | null = null
  if (dropHere && railRef.current && draggedPanel && dragPointer) {
    const railRect = railRef.current.getBoundingClientRect()
    const { rect, after } = railInsertion(railRef.current, draggedPanel, dragPointer)
    if (rect) {
      dropLine = vertical
        ? {
            top: (after ? rect.bottom : rect.top) - railRect.top - 1,
            left: rect.left - railRect.left,
            width: rect.width,
            height: 2,
          }
        : {
            left: (after ? rect.right : rect.left) - railRect.left - 1,
            top: rect.top - railRect.top,
            width: 2,
            height: rect.height,
          }
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const current = (event.target as HTMLElement).closest('[data-panel-icon]')?.getAttribute('data-panel-icon')
    const position = panels.findIndex((id) => id === current)
    if (position < 0) return
    const [previousKey, nextKey] = vertical ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight']
    const target =
      event.key === previousKey
        ? Math.max(position - 1, 0)
        : event.key === nextKey
          ? Math.min(position + 1, panels.length - 1)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? panels.length - 1
              : null
    if (target === null) return
    event.preventDefault()
    setFocused(panels[target])
    event.currentTarget.querySelector<HTMLElement>(`[data-panel-icon="${panels[target]}"]`)?.focus()
  }

  return (
    <div
      ref={(node) => {
        railRef.current = node
        setNodeRef(node)
      }}
      role="toolbar"
      aria-label={label}
      aria-describedby={instructionsId}
      aria-orientation={orientation}
      data-slot-rail={slot}
      data-drop-active={dropHere || undefined}
      onKeyDown={handleKeyDown}
      className={cn(
        'relative flex shrink-0 items-center gap-1 bg-background transition-colors',
        vertical ? 'w-11 flex-col py-2' : 'h-9 flex-row px-2',
        dragging && 'bg-foreground/[0.03]',
        dropHere && 'bg-foreground/[0.07]',
        className,
      )}
    >
      <span id={instructionsId} className="sr-only">
        {t('Drag to move this panel between the left rail, right rail and top strip, or onto the upper or lower half of a shown panel to stack both there. With the keyboard, Alt+Shift+L, R or T moves it and Alt+Shift+Arrow keys reorder it.')}
      </span>
      {leading}
      {panels.map((id) => {
        const definition = definitions.get(id)
        return definition ? (
          <RailIcon
            key={id}
            definition={definition}
            layout={layout}
            onAction={onAction}
            onKeyboardMove={onKeyboardMove}
            tabStop={id === tabStop}
            onFocusIcon={setFocused}
          />
        ) : null
      })}
      <div className={cn('flex-1', vertical ? 'min-h-2' : 'min-w-2')} aria-hidden="true" />
      {trailing}
      {dropLine && (
        <span
          data-drop-line=""
          aria-hidden="true"
          className="pointer-events-none absolute z-30 rounded-full bg-foreground"
          style={dropLine}
        />
      )}
    </div>
  )
}
