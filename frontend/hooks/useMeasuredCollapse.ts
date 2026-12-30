import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

export type MeasuredCollapseMode = 'full' | 'icons' | 'overflow'

/** Hidden trial row a header renders so the hook can measure its natural width. */
export const measuredCollapseMeasureClass =
  'pointer-events-none invisible absolute left-0 top-0 -z-10 flex h-0 w-max items-center gap-2 overflow-hidden whitespace-nowrap'

interface MeasuredCollapse {
  containerRef: RefObject<HTMLDivElement>
  fullMeasureRef: RefObject<HTMLDivElement>
  iconsMeasureRef: RefObject<HTMLDivElement>
  /** Optional trial row of the overflow controls, for headers that can drop more of them. */
  overflowMeasureRef: RefObject<HTMLDivElement>
  mode: MeasuredCollapseMode
  /** False while that overflow trial row is wider than the header. */
  overflowFits: boolean
}

function measuredWidth(element: HTMLElement | null): number {
  if (!element) return 0
  const rect = element.getBoundingClientRect()
  return rect.width || element.scrollWidth || element.offsetWidth || 0
}

function contentWidth(element: HTMLElement): number {
  const rect = element.getBoundingClientRect()
  const style = typeof window === 'undefined' ? null : window.getComputedStyle(element)
  const padding = style ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) : 0
  return Math.max(0, (rect.width || element.clientWidth || 0) - padding)
}

/**
 * Picks how a panel header renders its controls from the header's measured width:
 * full text while the full trial row fits, icon-only while the icon trial row fits,
 * otherwise an overflow menu. A zero width (initial render, tests without layout)
 * keeps the full labels visible.
 */
export function useMeasuredCollapse(): MeasuredCollapse {
  const containerRef = useRef<HTMLDivElement>(null)
  const fullMeasureRef = useRef<HTMLDivElement>(null)
  const iconsMeasureRef = useRef<HTMLDivElement>(null)
  const overflowMeasureRef = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<MeasuredCollapseMode>('full')
  const [overflowFits, setOverflowFits] = useState(true)

  useLayoutEffect(() => {
    const element = containerRef.current
    if (!element) return
    const update = () => {
      const availableWidth = contentWidth(element)
      if (availableWidth <= 0) {
        setMode('full')
        setOverflowFits(true)
        return
      }
      setOverflowFits(measuredWidth(overflowMeasureRef.current) <= availableWidth + 0.5)
      const fullWidth = measuredWidth(fullMeasureRef.current)
      const iconsWidth = measuredWidth(iconsMeasureRef.current)
      const next: MeasuredCollapseMode =
        fullWidth > 0 && fullWidth <= availableWidth + 0.5
          ? 'full'
          : iconsWidth > 0 && iconsWidth <= availableWidth + 0.5
            ? 'icons'
            : 'overflow'
      setMode((current) => (current === next ? current : next))
    }
    update()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update)
      return () => window.removeEventListener('resize', update)
    }
    const observer = new ResizeObserver(update)
    for (const target of [element, fullMeasureRef.current, iconsMeasureRef.current, overflowMeasureRef.current]) {
      if (target) observer.observe(target)
    }
    return () => observer.disconnect()
  }, [])

  return { containerRef, fullMeasureRef, iconsMeasureRef, overflowMeasureRef, mode, overflowFits }
}
