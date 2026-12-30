import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'

export interface DividerState {
  /** Clamped value after the change. */
  value: number
  /** Value when the drag or key press started. */
  startValue: number
  /** True while the pointer is below `collapseBelow`. */
  collapsed: boolean
}

export interface DividerProps {
  /** `vertical` draws a column-resize seam; `horizontal` draws a row-resize seam. */
  orientation: 'vertical' | 'horizontal'
  label: string
  /** Current value in caller units, used for keyboard steps and aria-valuenow. */
  value: number
  min: number
  max: number
  /** Value change per arrow key press. */
  step: number
  /** Pointer pixels per value unit: 1 for px sizes, the slot length for a share. */
  unit?: number
  /** Pointer direction that grows the value: 1 for right/down, -1 for left/up. */
  direction?: 1 | -1
  /** Raw values below this hide the region during a drag and collapse it on release. */
  collapseBelow?: number
  /** Scale applied to aria-valuenow/min/max, e.g. 100 for a percentage share. */
  ariaScale?: number
  ariaControls?: string
  /** Marks the divider as the seam between the two panels of a split. */
  splitHandle?: boolean
  /** Reads the current value when a drag starts; defaults to `value`. */
  getValue?: () => number
  /** Live drag preview. */
  onPreview?: (state: DividerState) => void
  /** A keyboard step or a completed drag. */
  onChange?: (state: DividerState) => void
  /** Double click, and Enter when `onEnter` is absent. */
  onReset: () => void
  /** Enter on a slot divider. */
  onEnter?: () => void
  hint?: string
  className?: string
  'data-testid'?: string
}

interface ActiveDrag {
  pointerId: number | undefined
  startCoord: number
  startValue: number
  moved: boolean
  latest: DividerState
}

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max)

const coordinateOf = (clientX: number, clientY: number, orientation: DividerProps['orientation']): number | null => {
  const value = orientation === 'vertical' ? clientX : clientY
  return Number.isFinite(value) ? value : null
}

/**
 * One divider for every resize seam: a 1px line with a 12px hit area that takes no layout room.
 * Pointer drags resize and can collapse a hidden slot; arrow keys, Home/End, Enter and double
 * click act from the keyboard and mouse.
 */
export function Divider(props: DividerProps): JSX.Element {
  const {
    orientation,
    label,
    value,
    min,
    max,
    ariaScale = 1,
    ariaControls,
    splitHandle = false,
    hint,
    className,
    'data-testid': testId,
  } = props
  const vertical = orientation === 'vertical'
  const [resizing, setResizing] = useState(false)
  const propsRef = useRef(props)
  propsRef.current = props
  const dragRef = useRef<ActiveDrag | null>(null)
  const listenersRef = useRef<{
    move: (event: PointerEvent) => void
    up: (event: PointerEvent) => void
    cancel: () => void
    blur: () => void
  } | null>(null)
  const captureRef = useRef<{ element: HTMLElement; pointerId: number } | null>(null)
  const bodyRef = useRef<{ cursor: string; userSelect: string } | null>(null)

  const teardown = useCallback(() => {
    const listeners = listenersRef.current
    if (listeners) {
      window.removeEventListener('pointermove', listeners.move)
      window.removeEventListener('pointerup', listeners.up)
      window.removeEventListener('pointercancel', listeners.cancel)
      window.removeEventListener('blur', listeners.blur)
      listenersRef.current = null
    }
    const capture = captureRef.current
    if (capture) {
      try {
        capture.element.releasePointerCapture?.(capture.pointerId)
      } catch {
        // The capture may already be gone with the pointer.
      }
      captureRef.current = null
    }
    const body = bodyRef.current
    if (body) {
      document.body.style.cursor = body.cursor
      document.body.style.userSelect = body.userSelect
      bodyRef.current = null
    }
  }, [])

  const finishDrag = useCallback(
    (commit: boolean) => {
      const drag = dragRef.current
      teardown()
      if (!drag) return
      dragRef.current = null
      setResizing(false)
      if (commit && drag.moved) propsRef.current.onChange?.(drag.latest)
    },
    [teardown],
  )

  const updateDrag = useCallback((event: PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    if (drag.pointerId !== undefined && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return
    const current = propsRef.current
    const coord = coordinateOf(event.clientX, event.clientY, current.orientation)
    if (coord === null) return
    // Every preview is followed by a commit, so a plain click sends neither.
    if (!drag.moved && coord === drag.startCoord) return
    drag.moved = true
    const unit = current.unit && current.unit > 0 ? current.unit : 1
    const direction = current.direction ?? 1
    const raw = drag.startValue + (direction * (coord - drag.startCoord)) / unit
    const collapsed = current.collapseBelow !== undefined && raw < current.collapseBelow
    drag.latest = {
      value: clamp(raw, current.min, current.max),
      startValue: drag.startValue,
      collapsed,
    }
    current.onPreview?.(drag.latest)
    if (event.type === 'pointermove' && event.cancelable) event.preventDefault()
  }, [])

  useEffect(() => () => {
    if (!dragRef.current) return
    teardown()
    dragRef.current = null
  }, [teardown])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || event.isPrimary === false || dragRef.current) return
    const current = propsRef.current
    const coord = coordinateOf(event.clientX, event.clientY, current.orientation)
    if (coord === null) return
    const read = current.getValue?.() ?? current.value
    const startValue = Number.isFinite(read) ? read : current.value
    dragRef.current = {
      pointerId: event.pointerId,
      startCoord: coord,
      startValue,
      moved: false,
      latest: { value: clamp(startValue, current.min, current.max), startValue, collapsed: false },
    }
    setResizing(true)
    const element = event.currentTarget
    if (event.pointerId !== undefined && typeof element.setPointerCapture === 'function') {
      try {
        element.setPointerCapture(event.pointerId)
        captureRef.current = { element, pointerId: event.pointerId }
      } catch {
        // Pointer capture is optional where the pointer cannot be captured.
      }
    }
    bodyRef.current = { cursor: document.body.style.cursor, userSelect: document.body.style.userSelect }
    document.body.style.cursor = current.orientation === 'vertical' ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'

    const move = (moveEvent: PointerEvent) => updateDrag(moveEvent)
    const up = (upEvent: PointerEvent) => {
      updateDrag(upEvent)
      finishDrag(true)
    }
    const cancel = () => finishDrag(true)
    const blur = () => finishDrag(true)
    listenersRef.current = { move, up, cancel, blur }
    window.addEventListener('pointermove', move, { passive: false })
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', blur)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const current = propsRef.current
    const growKey = current.orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown'
    const shrinkKey = current.orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp'
    const direction = current.direction ?? 1
    let next: number
    switch (event.key) {
      case growKey:
        next = current.value + current.step * direction
        break
      case shrinkKey:
        next = current.value - current.step * direction
        break
      case 'Home':
        next = current.min
        break
      case 'End':
        next = current.max
        break
      case 'Enter':
        event.preventDefault()
        ;(current.onEnter ?? current.onReset)()
        return
      default:
        return
    }
    event.preventDefault()
    current.onChange?.({
      value: clamp(next, current.min, current.max),
      startValue: current.value,
      collapsed: false,
    })
  }

  const percent = (amount: number) => Math.round(amount * ariaScale)
  const announced = clamp(value, min, max)

  return (
    <Tooltip hint={hint}>
      <div
        role="separator"
        tabIndex={0}
        aria-orientation={orientation}
        aria-label={label}
        aria-controls={ariaControls}
        aria-valuenow={percent(announced)}
        aria-valuemin={percent(min)}
        aria-valuemax={percent(max)}
        data-resizing={resizing}
        data-testid={testId}
        data-split-handle={splitHandle ? '' : undefined}
        onPointerDown={handlePointerDown}
        onDoubleClick={(event) => {
          event.preventDefault()
          propsRef.current.onReset()
        }}
        onKeyDown={handleKeyDown}
        className={cn(
          'group/d relative z-20 shrink-0 touch-none select-none focus-visible:outline-none',
          vertical ? '-mx-1.5 w-3 cursor-col-resize' : '-my-1.5 h-3 cursor-row-resize',
          className,
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'absolute bg-border transition-colors group-hover/d:bg-foreground/40 group-focus-visible/d:bg-foreground/60 group-data-[resizing=true]/d:bg-foreground/60',
            vertical ? 'inset-y-0 left-1/2 w-px -translate-x-1/2' : 'inset-x-0 top-1/2 h-px -translate-y-1/2',
          )}
        />
      </div>
    </Tooltip>
  )
}
