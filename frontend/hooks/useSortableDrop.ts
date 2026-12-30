import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  closestCenter,
  getClientRect,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DndContextDescriptor,
  type DragEndEvent,
  type DragStartEvent,
  type UniqueIdentifier,
} from '@dnd-kit/core'
import { MOUSE_ACTIVATION, RowMouseSensor, RowTouchSensor, TOUCH_ACTIVATION } from './rowDragSensors'

const EDITABLE_SELECTOR =
  'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]), textarea, select, option, [contenteditable]:not([contenteditable="false"])'

interface UseSortableDropOptions<T extends UniqueIdentifier> {
  containerRef: RefObject<HTMLElement | null>
  items: readonly T[]
  onMove: (activeId: T, overId: T | null) => void
  onDragStart?: (activeId: T) => void
  /** Rows that cannot move, such as fixed-position or locked entries. */
  canMove?: (id: T) => boolean
  /** Readable row name used by screen reader announcements. */
  nameOf: (id: T) => string
}

const allowMove = () => true

/**
 * Whole-row sortable list rules shared by endpoint, toolbar, outline and suggested-question lists:
 * mouse drags start after 6px, touch drags after a 400ms hold, action controls keep their own
 * gestures, Alt+Arrow Up/Down moves the focused row one step and announces its new position.
 * Drops outside the list keep the original order, quick pointer releases use the release
 * coordinates, and keyboard drags use the sortable collision target.
 */
export function useSortableDrop<T extends UniqueIdentifier>({
  containerRef,
  items,
  onMove,
  onDragStart,
  canMove = allowMove,
  nameOf,
}: UseSortableDropOptions<T>) {
  const { t } = useTranslation()
  const release = useRef<{ x: number; y: number } | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const sensors = useSensors(
    useSensor(RowMouseSensor, { activationConstraint: MOUSE_ACTIVATION }),
    useSensor(RowTouchSensor, { activationConstraint: TOUCH_ACTIVATION }),
  )

  const itemAt = useCallback(
    ({ x, y }: { x: number; y: number }, rects?: DndContextDescriptor['droppableRects']): T | undefined => {
      const container = containerRef.current
      if (!container) return undefined
      const { left, right, top, bottom } = container.getBoundingClientRect()
      if (x < left || x > right || y < top || y > bottom) return undefined
      let nearest: T | undefined
      let distance = Infinity
      for (const [index, id] of items.entries()) {
        const child = container.children[index]
        if (!child) continue
        const rect = rects?.get(id) ?? getClientRect(child, { ignoreTransform: true })
        const delta = Math.abs(y - (rect.top + rect.height / 2))
        if (delta < distance) {
          nearest = id
          distance = delta
        }
      }
      return nearest
    },
    [containerRef, items],
  )

  const collisionDetection: CollisionDetection = useCallback(
    (args) => {
      if (!args.pointerCoordinates) return closestCenter(args)
      const id = itemAt(args.pointerCoordinates, args.droppableRects)
      return id == null ? [] : [{ id }]
    },
    [itemAt],
  )

  const handleDragStart = useCallback(
    ({ active }: DragStartEvent) => {
      release.current = null
      onDragStart?.(active.id as T)
    },
    [onDragStart],
  )

  const onDragEnd = useCallback(
    ({ active, over, activatorEvent }: DragEndEvent) => {
      const id = active.id as T
      const keyboardDrag = (activatorEvent as Event | undefined)?.type === 'keydown'
      const target = keyboardDrag
        ? ((over?.id as T | undefined) ?? null)
        : release.current
          ? (itemAt(release.current) ?? null)
          : ((over?.id as T | undefined) ?? null)
      release.current = null
      onMove(id, target)
    },
    [itemAt, onMove],
  )

  const onPointerUpCapture = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    release.current = { x: event.clientX, y: event.clientY }
  }, [])

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest(EDITABLE_SELECTOR)) return
      const container = containerRef.current
      const row = target?.closest('li') ?? null
      if (!container || !row || !container.contains(row)) return
      const index = Array.from(container.children).indexOf(row)
      if (index < 0 || index >= items.length) return
      event.preventDefault()
      const id = items[index]
      if (!canMove(id)) return
      const nextIndex = index + (event.key === 'ArrowUp' ? -1 : 1)
      if (nextIndex < 0 || nextIndex >= items.length) return
      onMove(id, items[nextIndex])
      setAnnouncement(
        t('Moved {{name}} to position {{position}} of {{total}}', {
          name: nameOf(id),
          position: nextIndex + 1,
          total: items.length,
        }),
      )
    },
    [canMove, containerRef, items, nameOf, onMove, t],
  )

  const accessibility = {
    announcements: {
      onDragStart: ({ active }: { active: { id: UniqueIdentifier } }) =>
        t('Picked up {{name}}', { name: nameOf(active.id as T) }),
      onDragOver: ({ active, over }: { active: { id: UniqueIdentifier }; over: { id: UniqueIdentifier } | null }) =>
        over
          ? t('{{name}} moved over {{over}}', { name: nameOf(active.id as T), over: nameOf(over.id as T) })
          : undefined,
      onDragEnd: ({ active, over }: { active: { id: UniqueIdentifier }; over: { id: UniqueIdentifier } | null }) =>
        over
          ? t('{{name}} dropped over {{over}}', { name: nameOf(active.id as T), over: nameOf(over.id as T) })
          : t('{{name}} dropped', { name: nameOf(active.id as T) }),
      onDragCancel: ({ active }: { active: { id: UniqueIdentifier } }) =>
        t('Moving {{name}} was cancelled', { name: nameOf(active.id as T) }),
    },
    screenReaderInstructions: {
      draggable: t('Press Alt+Arrow Up or Down to move this row one step.'),
    },
  }

  return {
    sensors,
    collisionDetection,
    onDragStart: handleDragStart,
    onDragEnd,
    onPointerUpCapture,
    onKeyDown,
    announcement,
    accessibility,
  }
}
