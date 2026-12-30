import { MouseSensor, TouchSensor, type MouseSensorOptions, type TouchSensorOptions } from '@dnd-kit/core'
import type { MouseEvent as ReactMouseEvent, TouchEvent as ReactTouchEvent } from 'react'

export const MOUSE_ACTIVATION = { distance: 6 }
export const TOUCH_ACTIVATION = { delay: 400, tolerance: 8 }

const NO_DRAG_SELECTOR =
  'button:not([data-row-open]):not([data-folder-open]), [role="button"]:not([data-row-open]), a, input, textarea, select, option, label, [role="checkbox"], [role="switch"], [role="combobox"], [role="listbox"], [role="option"], [role="menu"], [role="menuitem"], [role="menuitemradio"], [contenteditable="true"], [data-no-drag]'

function rowDragAllowed(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : null
  return !element?.closest(NO_DRAG_SELECTOR)
}

/** Pointer drags on a row begin after 6px of movement. Inputs and action controls keep their own gestures. */
export class RowMouseSensor extends MouseSensor {
  static activators = [
    {
      eventName: 'onMouseDown' as const,
      handler: ({ nativeEvent: event }: ReactMouseEvent<Element>, options: MouseSensorOptions): boolean => {
        if (event.button !== 0 || !rowDragAllowed(event.target)) return false
        options.onActivation?.({ event })
        return true
      },
    },
  ]
}

/** Touch drags require a 400ms hold that tolerates 8px of scroll; scrolling before that stays native. */
export class RowTouchSensor extends TouchSensor {
  static activators = [
    {
      eventName: 'onTouchStart' as const,
      handler: ({ nativeEvent: event }: ReactTouchEvent<Element>, options: TouchSensorOptions): boolean => {
        if (event.touches.length !== 1 || !rowDragAllowed(event.target)) return false
        options.onActivation?.({ event })
        return true
      },
    },
  ]
}
