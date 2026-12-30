import { useLayoutEffect, type RefObject } from 'react'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'

const PANEL_GAP_PX = 4
const VIEWPORT_PADDING_PX = 8

interface FloatingPanelOptions {
  triggerRef: RefObject<HTMLElement>
  panelRef: RefObject<HTMLElement>
  isOpen: boolean
  openUpward?: boolean
  /** The trigger edge the panel lines up with. */
  align?: 'start' | 'end'
}

export function useFloatingPanel({ triggerRef, panelRef, isOpen, openUpward = false, align = 'end' }: FloatingPanelOptions): void {
  useLayoutEffect(() => {
    if (!isOpen) return
    const trigger = triggerRef.current
    const panel = panelRef.current
    if (!trigger || !panel) return
    const position = () => {
      void computePosition(trigger, panel, {
        placement: `${openUpward ? 'top' : 'bottom'}-${align}`,
        strategy: 'fixed',
        middleware: [
          offset(PANEL_GAP_PX),
          flip({ padding: VIEWPORT_PADDING_PX, flipAlignment: false }),
          shift({ padding: VIEWPORT_PADDING_PX, crossAxis: true }),
        ],
      }).then(({ x, y }) => {
        panel.style.left = `${Math.round(x)}px`
        panel.style.top = `${Math.round(y)}px`
      })
    }
    return autoUpdate(trigger, panel, position)
  }, [triggerRef, panelRef, isOpen, openUpward, align])
}
