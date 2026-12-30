import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type Modifier,
} from '@dnd-kit/core'
import {
  ChevronDown,
  ChevronUp,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { controlBandButton } from '@/components/ui/controls'
import { Divider, type DividerState } from '@/components/ui/Divider'
import { Tooltip } from '@/components/ui/Tooltip'
import { IconRail, railInsertion } from './IconRail'
import { dropCollision } from './collision'
import { halfDndId, panelDndId, panelFromDndId, resolveDrop } from './dropIntent'
import { PanelHeader } from './PanelHeader'
import type { PanelDefinition } from './panelTypes'
import type { PanelLayoutMeta } from '../../platform/workbenchPanels'
import { useTaskNotifications } from '../NotificationSystem'
import {
  allocateExtents,
  NOTE_MIN_WIDTH,
  RAIL_WIDTH,
  SLOT_IDS,
  SLOT_SIZE_LIMITS,
  SLOT_SPLIT_AXIS,
  SPLIT_RATIO_DEFAULT,
  splitRatioLimits,
  splitSizes,
  visiblePanels,
  type LayoutAction,
  type PanelId,
  type SlotId,
  type SplitAxis,
  type SplitHalf,
  type WorkbenchLayout,
} from './workbenchLayout'

interface WorkbenchProps {
  /** Keep the reading surface mounted while a drawer takes over the desktop panels. */
  compact?: boolean
  layout: WorkbenchLayout
  /** Every user-driven layout change goes through here (rail clicks, drags, shortcuts, resizing, reset). */
  onAction: (action: LayoutAction) => void
  panels: PanelDefinition[]
  panelMeta?: readonly PanelLayoutMeta[]
  /** The main reading area between the slots. */
  children: ReactNode | ((topRail: ReactNode) => ReactNode)
}

/** How much one arrow key moves the divider between the panels of a split. */
const SPLIT_RATIO_STEP = 0.02
/** How much one arrow key moves a slot divider, in px. */
const SLOT_SIZE_STEP = 16

/** DOM id of a panel's section, so the divider can name the panel it resizes. */
const panelElementId = (panel: PanelId): string => `workbench-panel-${panel}`

const dragPoint = (activatorEvent: Event, delta: { x: number; y: number }): { x: number; y: number } => {
  const pointer = activatorEvent as MouseEvent
  return { x: pointer.clientX + delta.x, y: pointer.clientY + delta.y }
}

function DropHalf({ panel, half }: { panel: PanelId; half: SplitHalf }): JSX.Element {
  const { setNodeRef, isOver } = useDroppable({ id: halfDndId(panel, half) })
  return (
    <div
      ref={setNodeRef}
      data-drop-half={half}
      className={cn('flex-1 transition-colors', isOver && 'bg-foreground/[0.07] ring-1 ring-inset ring-foreground/30')}
    />
  )
}

/**
 * Preview of where a dragged icon or panel title lands inside a panel: the first or second half
 * along the slot's axis. Dropping on a half splits that slot with the dragged panel on that half.
 */
function DropHalves({ panel, axis }: { panel: PanelId; axis: SplitAxis }): JSX.Element {
  return (
    <div
      aria-hidden="true"
      className={cn('pointer-events-none absolute inset-0 z-10 flex p-1', axis === 'rows' ? 'flex-col' : 'flex-row')}
    >
      <DropHalf panel={panel} half="first" />
      <DropHalf panel={panel} half="second" />
    </div>
  )
}

function createPanelHost() {
  const host = document.createElement('div')
  host.className = 'flex min-h-0 min-w-0 flex-1 flex-col'
  // A live panel can replace its document. Keep offsets only as long as the scrollers themselves live.
  const offsets = new WeakMap<Element, { scrollTop: number; scrollLeft: number }>()
  let moved = false
  host.addEventListener(
    'scroll',
    ({ target }) => {
      if (target instanceof Element && !moved) {
        offsets.set(target, { scrollTop: target.scrollTop, scrollLeft: target.scrollLeft })
      }
    },
    true,
  )

  return {
    element: host,
    attach(parent: HTMLElement | null) {
      if (!parent || host.parentNode === parent) return
      moved = host.parentNode !== null
      parent.appendChild(host)
    },
    restore() {
      // Reparenting clears nested scroll positions. A hidden destination gains its scroll range on reveal.
      if (!moved || !host.parentElement || host.closest('[hidden]')) return
      moved = false
      for (const element of host.querySelectorAll('*')) {
        const offset = offsets.get(element)
        if (offset) Object.assign(element, offset)
      }
    },
  }
}

interface PanelPaneProps {
  definition: PanelDefinition
  visible: boolean
  axis: SplitAxis
  flexGrow?: number
  autoHeader: boolean
  host?: ReturnType<typeof createPanelHost>
  draggingPanel: PanelId | null
  draggingDisabled: boolean
}

/**
 * One panel's section. Its title row (or its own PanelHeader) is the drag handle; presses on
 * controls inside the handle keep their normal action.
 */
function PanelPane({
  definition,
  visible,
  axis,
  flexGrow,
  autoHeader,
  host,
  draggingPanel,
  draggingDisabled,
}: PanelPaneProps): JSX.Element {
  const drag = useDraggable({ id: panelDndId(definition.id) })
  const sectionRef = useRef<HTMLElement | null>(null)
  const listenersRef = useRef(drag.listeners)
  listenersRef.current = drag.listeners

  useEffect(() => {
    const node = sectionRef.current
    if (!node) return
    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.isPrimary === false || event.defaultPrevented) return
      const target = event.target
      if (!(target instanceof Element)) return
      const handle = target.closest('[data-panel-handle]')
      if (!handle || !node.contains(handle)) return
      if (target.closest('button, a, input, textarea, select, [role="tab"], [contenteditable]')) return
      const listener = listenersRef.current?.onPointerDown as
        | ((event: { nativeEvent: PointerEvent }) => void)
        | undefined
      listener?.({ nativeEvent: event })
    }
    node.addEventListener('pointerdown', handlePointerDown)
    return () => node.removeEventListener('pointerdown', handlePointerDown)
  }, [])

  const showDropHalves =
    draggingPanel !== null && draggingPanel !== definition.id && visible && !draggingDisabled

  return (
    <section
      ref={(node) => {
        sectionRef.current = node
        drag.setNodeRef(node)
      }}
      id={panelElementId(definition.id)}
      data-panel={definition.id}
      aria-label={definition.label}
      hidden={!visible}
      style={visible && flexGrow !== undefined ? { flexGrow } : undefined}
      className={cn(
        'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
        !visible && 'hidden',
        drag.isDragging && 'opacity-30',
      )}
    >
      {autoHeader && (
        <PanelHeader>
          <span className="truncate text-sm font-medium">{definition.label}</span>
        </PanelHeader>
      )}
      {host ? (
        <div
          ref={(node) => {
            host.attach(node)
          }}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        />
      ) : (
        definition.render()
      )}
      {showDropHalves && <DropHalves panel={definition.id} axis={axis} />}
    </section>
  )
}

/**
 * The workbench frame has an icon rail on each edge, a top strip above the text, and the
 * panels the layout places in those slots. It renders layout state and reports changes; it
 * owns no layout state itself.
 */
/** A panel dragged by its title is as wide as the panel, so the preview follows the pointer instead of its corner. */
const PREVIEW_MODIFIERS: Modifier[] = [
  ({ activatorEvent, draggingNodeRect, transform }) =>
    draggingNodeRect && activatorEvent instanceof PointerEvent
      ? {
          ...transform,
          x: transform.x + activatorEvent.clientX - draggingNodeRect.left + 12,
          y: transform.y + activatorEvent.clientY - draggingNodeRect.top + 12,
        }
      : transform,
]

export function Workbench({
  compact = false,
  layout,
  onAction,
  panels,
  panelMeta = [],
  children,
}: WorkbenchProps): JSX.Element {
  const { t } = useTranslation()
  const { notifySuccess, removeNotification } = useTaskNotifications()
  const definitions = useMemo(() => new Map(panels.map((panel) => [panel.id, panel])), [panels])
  const [draggingPanel, setDraggingPanel] = useState<PanelId | null>(null)
  const [dragPointer, setDragPointer] = useState<{ x: number; y: number } | null>(null)
  const [liveSize, setLiveSize] = useState<Partial<Record<SlotId, number>>>({})
  const [liveSplit, setLiveSplit] = useState<{ slot: SlotId; ratio: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const slotRefs = useRef<Partial<Record<SlotId, HTMLDivElement | null>>>({})
  const [container, setContainer] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }))
  // React keys are local to a parent. A live panel keeps one portal target as its slot changes.
  const livePanels = useMemo(
    () => (compact ? null : new Map<PanelId, ReturnType<typeof createPanelHost>>()),
    [compact],
  )
  const pendingFocus = useRef<PanelId | null>(null)
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))

  // A divider may disappear mid-drag when the viewport narrows.
  useLayoutEffect(() => {
    if (compact) {
      setDraggingPanel(null)
      setDragPointer(null)
      setLiveSize({})
      setLiveSplit(null)
    }
  }, [compact])

  // Dragging a panel title never selects text in the panel underneath the pointer.
  useEffect(() => {
    if (draggingPanel === null) return
    const previous = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    return () => {
      document.body.style.userSelect = previous
    }
  }, [draggingPanel])

  // Slot widths depend on the room the workbench has, so follow its size.
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const measure = () => {
      const rect = root.getBoundingClientRect()
      setContainer({ width: rect.width || window.innerWidth, height: rect.height || window.innerHeight })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  const extents = allocateExtents(layout, container.width, panelMeta)
  const [measuredSlots, setMeasuredSlots] = useState<Partial<Record<SlotId, number>>>({})

  // A split measures the slot it lives in, so the panel sizes, the values the divider announces
  // and the share a drag produces all describe the same pixels.
  useLayoutEffect(() => {
    const next: Partial<Record<SlotId, number>> = {}
    for (const slot of SLOT_IDS) {
      const element = slotRefs.current[slot]
      if (!element) continue
      const rect = element.getBoundingClientRect()
      const length = Math.round(SLOT_SPLIT_AXIS[slot] === 'rows' ? rect.height : rect.width)
      if (length > 0) next[slot] = length
    }
    setMeasuredSlots((current) => (SLOT_IDS.every((slot) => current[slot] === next[slot]) ? current : next))
    // The slot extents follow the layout, the workbench size and the live drag, so these are the
    // renders whose pixels matter.
  }, [compact, layout, container.width, container.height, liveSize, liveSplit])

  /** Length of a slot along its split axis: its height when panels stack, its width when they sit side by side. */
  const axisLength = (slot: SlotId): number => {
    const measured = measuredSlots[slot]
    if (measured) return measured
    if (SLOT_SPLIT_AXIS[slot] === 'rows') return container.height
    const left = visiblePanels(layout, 'left').length > 0 ? extents.left : 0
    const right = visiblePanels(layout, 'right').length > 0 ? extents.right : 0
    return Math.max(container.width - 2 * RAIL_WIDTH - left - right, 0)
  }

  if (livePanels) {
    for (const slot of SLOT_IDS) {
      for (const id of visiblePanels(layout, slot)) {
        const panel = definitions.get(id)
        // A placeholder shown while the manifest loads has no live content to retain.
        if (!panel?.keepAlive || panel.disabled || livePanels.has(id)) continue
        livePanels.set(id, createPanelHost())
      }
    }
  }

  useLayoutEffect(() => {
    if (livePanels) {
      for (const panel of livePanels.values()) panel.restore()
    }
  })

  // After a keyboard move the icon is a new element in another rail; give it focus again.
  useEffect(() => {
    const panel = pendingFocus.current
    if (!panel) return
    pendingFocus.current = null
    document.querySelector<HTMLElement>(`[data-panel-icon="${panel}"]`)?.focus()
  })
  const handleKeyboardMove = useCallback((panel: PanelId) => {
    pendingFocus.current = panel
  }, [])

  const handleDragStart = (event: DragStartEvent) => {
    setDraggingPanel(panelFromDndId(event.active.id))
    setDragPointer(dragPoint(event.activatorEvent, { x: 0, y: 0 }))
  }
  const handleDragMove = (event: DragMoveEvent) => {
    setDragPointer(dragPoint(event.activatorEvent, event.delta))
  }
  const handleDragEnd = (event: DragEndEvent) => {
    setDraggingPanel(null)
    setDragPointer(null)
    const pointer = dragPoint(event.activatorEvent, event.delta)
    const action = resolveDrop(layout, event.active.id, event.over?.id, panelMeta, (slot, panel) => {
      const rail = rootRef.current?.querySelector<HTMLElement>(`[data-slot-rail="${slot}"]`)
      return rail ? railInsertion(rail, panel, pointer).index : undefined
    })
    if (!action) return
    onAction(action)
    if (action.type === 'move') pendingFocus.current = action.panel
  }

  /** Panels of a slot that must be in the DOM: the visible ones plus kept-alive ones shown earlier. */
  const mountedPanels = (slot: SlotId) => {
    const shown = visiblePanels(layout, slot)
    return layout.slots[slot].panels.flatMap((id) => {
      const definition = definitions.get(id)
      if (!definition) return []
      const visible = shown.includes(id)
      const host = livePanels?.get(id)
      return visible || host ? [{ definition, visible, host }] : []
    })
  }

  const draggedDefinition = draggingPanel ? definitions.get(draggingPanel) : undefined
  const draggingDisabled = Boolean(draggedDefinition?.disabled)

  const renderSlot = (slot: SlotId): JSX.Element | null => {
    const mounted = mountedPanels(slot)
    if (mounted.length === 0) return null
    const anyVisible = mounted.some((entry) => entry.visible)
    const axis = SLOT_SPLIT_AXIS[slot]
    const horizontal = axis === 'columns'
    const extent = `${liveSize[slot] ?? extents[slot]}px`
    const view = layout.slots[slot].view
    // A split renders while both of its panels are on screen; a collapsed slot keeps it for expanding.
    const split =
      anyVisible && view.kind === 'split' && mounted.filter((entry) => entry.visible).length === 2 ? view : null
    const ratio = split ? (liveSplit?.slot === slot ? liveSplit.ratio : split.ratio) : SPLIT_RATIO_DEFAULT
    const sizes = split ? splitSizes(split.panels, axisLength(slot), ratio, panelMeta) : null
    const sizeOf = (panel: PanelId) => (sizes ? (panel === split?.panels[0] ? sizes.first : sizes.second) : undefined)

    const content: ReactNode[] = []
    for (const { definition, visible, host } of mounted) {
      if (split && definition.id === split.panels[1]) {
        const limits = splitRatioLimits(split.panels, axisLength(slot), panelMeta)
        content.push(
          <Divider
            key={`divider-${slot}`}
            orientation={axis === 'rows' ? 'horizontal' : 'vertical'}
            label={t('Resize the split between {{first}} and {{second}}', {
              first: definitions.get(split.panels[0])?.label ?? split.panels[0],
              second: definitions.get(split.panels[1])?.label ?? split.panels[1],
            })}
            value={ratio}
            min={limits.min}
            max={limits.max}
            step={SPLIT_RATIO_STEP}
            unit={Math.max(axisLength(slot), 1)}
            ariaScale={100}
            ariaControls={panelElementId(split.panels[0])}
            splitHandle
            onPreview={(state: DividerState) => setLiveSplit({ slot, ratio: state.value })}
            onChange={(state: DividerState) => {
              setLiveSplit(null)
              if (state.value !== state.startValue) {
                onAction({ type: 'setSplitRatio', slot, ratio: state.value })
              }
            }}
            onReset={() => onAction({ type: 'setSplitRatio', slot, ratio: SPLIT_RATIO_DEFAULT })}
          />,
        )
      }
      content.push(
        <PanelPane
          key={definition.id}
          definition={definition}
          visible={visible}
          axis={axis}
          flexGrow={split && visible ? sizeOf(definition.id) : undefined}
          autoHeader={!definition.ownHeader && !(slot === 'top' && !split)}
          host={host}
          draggingPanel={draggingPanel}
          draggingDisabled={draggingDisabled}
        />,
      )
    }

    return (
      <div
        ref={(node) => {
          slotRefs.current[slot] = node
        }}
        data-slot={slot}
        data-collapsed={!anyVisible}
        hidden={!anyVisible}
        style={horizontal ? { height: extent, maxHeight: '60%' } : { width: extent, maxWidth: '66vw' }}
        className={cn(
          'flex min-h-0 min-w-0 shrink-0 overflow-hidden bg-background',
          horizontal ? 'flex-row' : 'flex-col',
          !anyVisible && 'hidden',
        )}
      >
        {content}
      </div>
    )
  }

  const slotVisible = (slot: SlotId) => visiblePanels(layout, slot).length > 0

  const renderSlotDivider = (slot: 'left' | 'right' | 'top'): JSX.Element | null => {
    if (!slotVisible(slot)) return null
    const other = slot === 'left' ? 'right' : 'left'
    const otherExtent = slot !== 'top' && visiblePanels(layout, other).length > 0 ? extents[other] : 0
    const largest = slot === 'top' ? Infinity : container.width - 2 * RAIL_WIDTH - NOTE_MIN_WIDTH - otherExtent
    const current = liveSize[slot] ?? extents[slot]
    const min = SLOT_SIZE_LIMITS[slot].min
    const max = Math.max(min, Math.min(SLOT_SIZE_LIMITS[slot].max, largest), current)
    const label =
      slot === 'left'
        ? t('Resize sidebar')
        : slot === 'right'
          ? t('Resize chat panel')
          : t('Resize top panel')
    const measure = () => {
      const rect = slotRefs.current[slot]?.getBoundingClientRect()
      const measured = rect ? Math.round(slot === 'top' ? rect.height : rect.width) : 0
      return measured > 0 ? measured : current
    }
    return (
      <Divider
        orientation={slot === 'top' ? 'horizontal' : 'vertical'}
        label={label}
        value={current}
        min={min}
        max={max}
        step={SLOT_SIZE_STEP}
        direction={slot === 'right' ? -1 : 1}
        collapseBelow={min / 2}
        getValue={measure}
        onPreview={(state: DividerState) => {
          setLiveSize((sizes) => ({ ...sizes, [slot]: state.collapsed ? 0 : state.value }))
        }}
        onChange={(state: DividerState) => {
          setLiveSize((sizes) => {
            if (!(slot in sizes)) return sizes
            const next = { ...sizes }
            delete next[slot]
            return next
          })
          if (state.collapsed) {
            onAction({ type: 'collapse', slot })
            return
          }
          if (Math.round(state.value) !== Math.round(state.startValue)) {
            onAction({ type: 'resize', slot, size: state.value })
          }
        }}
        onReset={() => onAction({ type: 'resize', slot, size: null })}
        onEnter={() => onAction({ type: 'collapse', slot })}
      />
    )
  }

  const railProps = {
    layout,
    definitions,
    onAction,
    onKeyboardMove: handleKeyboardMove,
    dragging: draggingPanel !== null,
    dragPointer,
  }

  const toggleSlot = (slot: 'left' | 'right') => {
    const collapsed = layout.slots[slot].collapsed
    const [Open, Close] = slot === 'left' ? [PanelLeftOpen, PanelLeftClose] : [PanelRightOpen, PanelRightClose]
    const name = slot === 'left' ? t('left panel') : t('right panel')
    const label = collapsed ? t('Expand {{panel}}', { panel: name }) : t('Collapse {{panel}}', { panel: name })
    return (
      <Tooltip>
        <button
          type="button"
          className={controlBandButton}
          aria-label={label}
          disabled={layout.slots[slot].panels.length === 0}
          onClick={() => onAction({ type: 'toggleCollapse', slot })}
        >
          {collapsed ? <Open aria-hidden="true" /> : <Close aria-hidden="true" />}
        </button>
      </Tooltip>
    )
  }

  const resetLayout = () => {
    onAction({
      type: 'reset',
      offerUndo: (previous) => {
        let active = true
        const id = notifySuccess(t('Layout reset'), t('Default layout restored'), true, {
          label: t('Undo'),
          onClick: () => {
            if (active) onAction({ type: 'restore', layout: previous })
          },
        })
        return () => {
          active = false
          removeNotification(id)
        }
      },
    })
  }

  const top = layout.slots.top
  const showTopStrip = !compact && (top.panels.length > 0 || draggingPanel !== null)

  const inlineTop = !compact && top.collapsed && top.panels.length > 0 && typeof children === 'function'
  const topRail = showTopStrip && (
    <IconRail
      {...railProps}
      slot="top"
      orientation="horizontal"
      label={t('Top panels')}
      className={inlineTop ? 'h-8 gap-0 border-r border-border bg-card pl-0 pr-1.5' : 'border-b border-border'}
      trailing={
        top.panels.length > 0 ? (
          <Tooltip>
            <button
              type="button"
              className={controlBandButton}
              aria-label={top.collapsed ? t('Expand top panel') : t('Collapse top panel')}
              onClick={() => onAction({ type: 'toggleCollapse', slot: 'top' })}
            >
              {top.collapsed ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
            </button>
          </Tooltip>
        ) : (
          <span className="px-1 text-xs text-muted-foreground">{t('Drop here to dock above the text')}</span>
        )
      }
    />
  )

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={dropCollision}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragEnd={handleDragEnd}
      onDragCancel={() => {
        setDraggingPanel(null)
        setDragPointer(null)
      }}
      accessibility={{
        announcements: {
          onDragStart: ({ active }) => {
            const id = panelFromDndId(active.id)
            return id ? t('Picked up {{panel}}', { panel: definitions.get(id)?.label ?? id }) : undefined
          },
          onDragOver: () => undefined,
          onDragEnd: ({ active }) => {
            const id = panelFromDndId(active.id)
            return id ? t('Dropped {{panel}}', { panel: definitions.get(id)?.label ?? id }) : undefined
          },
          onDragCancel: () => undefined,
        },
      }}
    >
      <div
        ref={rootRef}
        data-testid={compact ? undefined : 'workbench'}
        className="relative flex h-full min-h-0 w-full min-w-0 overflow-hidden"
      >
        {!compact && (
          <>
            <IconRail
              {...railProps}
              slot="left"
              orientation="vertical"
              label={t('Left panels')}
              className="overflow-y-auto border-r border-border"
              leading={toggleSlot('left')}
            />
            {renderSlot('left')}
            {renderSlotDivider('left')}
          </>
        )}

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {!compact && (
            <>
              {!inlineTop && topRail}
              {renderSlot('top')}
              {renderSlotDivider('top')}
            </>
          )}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {typeof children === 'function' ? children(inlineTop ? topRail : null) : children}
          </div>
        </div>

        {!compact && (
          <>
            {renderSlotDivider('right')}
            <div data-onboarding="chat-panel" className="flex min-h-0 shrink-0">
              {renderSlot('right')}
              <IconRail
                {...railProps}
                slot="right"
                orientation="vertical"
                label={t('Right panels')}
                className="border-l border-border"
                leading={toggleSlot('right')}
                trailing={
                  <Tooltip>
                    <button
                      type="button"
                      className={controlBandButton}
                      aria-label={t('Reset layout')}
                      onClick={resetLayout}
                    >
                      <RotateCcw aria-hidden="true" />
                    </button>
                  </Tooltip>
                }
              />
            </div>
          </>
        )}
      </div>
      {livePanels &&
        panels.map((panel) => {
          const host = livePanels.get(panel.id)
          return host && createPortal(panel.render(), host.element, panel.id)
        })}
      {!compact && (
        <DragOverlay dropAnimation={null} modifiers={PREVIEW_MODIFIERS}>
          {draggedDefinition && (
            <div className="flex w-max items-center gap-1.5 rounded-md bg-popover px-2 py-1 text-sm text-popover-foreground shadow-lg ring-1 ring-border">
              <draggedDefinition.icon className="size-4 shrink-0" aria-hidden="true" />
              <span>{draggedDefinition.label}</span>
            </div>
          )}
        </DragOverlay>
      )}
    </DndContext>
  )
}
