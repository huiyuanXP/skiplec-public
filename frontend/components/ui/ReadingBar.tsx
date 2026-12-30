import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

interface ReadingBarProps {
  /** Reading position, 0 at the start and 1 at the end. */
  position: number
}

/** How close the pointer must come to the bar before it thickens. */
const HOVER_ABOVE_PX = 5
const HOVER_BELOW_PX = 7

/** A dialog or menu over the note keeps the bar at rest. */
const OPEN_OVERLAYS = ['[role="dialog"]', '[role="menu"]', '[role="listbox"]']

function overOpenOverlay(target: Element | null): boolean {
  return OPEN_OVERLAYS.some((selector) => Boolean(target?.closest(selector) ?? document.querySelector(selector)))
}

/**
 * A 2px progress line across the reading surface that thickens near the pointer and shows
 * the percentage under its end. It never takes height or catches pointer events, so the
 * controls above and the text below keep their own hits.
 */
export function ReadingBar({ position }: ReadingBarProps) {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const [hot, setHot] = useState(false)
  const value = Math.min(1, Math.max(0, Number.isFinite(position) ? position : 0))
  const percent = Math.round(value * 100)

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const root = rootRef.current
      if (!root || event.pointerType === 'touch' || event.buttons !== 0) {
        setHot(false)
        return
      }
      const target = event.target instanceof Element ? event.target : null
      if (overOpenOverlay(target)) {
        setHot(false)
        return
      }
      const rect = root.getBoundingClientRect()
      const distance = event.clientY - rect.top
      const near =
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        distance >= -HOVER_ABOVE_PX &&
        distance <= HOVER_BELOW_PX
      setHot((current) => (current === near ? current : near))
    }
    const leave = () => setHot(false)
    window.addEventListener('pointermove', onPointerMove, { passive: true })
    document.documentElement.addEventListener('pointerleave', leave)
    window.addEventListener('blur', leave)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      document.documentElement.removeEventListener('pointerleave', leave)
      window.removeEventListener('blur', leave)
    }
  }, [])

  return (
    <div
      ref={rootRef}
      role="progressbar"
      aria-label={t('Reading progress')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      data-hot={hot ? 'true' : undefined}
      className="pointer-events-none relative z-30 h-0 shrink-0"
    >
      <div
        className={cn(
          'absolute inset-x-0 top-0 transition-[height,background-color] duration-150 motion-reduce:transition-none',
          hot ? 'h-1.5 bg-foreground/10' : 'h-0.5 bg-transparent',
        )}
      >
        <div
          data-reading-bar-fill=""
          className={cn(
            'h-full transition-[width,background-color] duration-150 motion-reduce:transition-none',
            hot ? 'bg-foreground/70' : 'bg-foreground/40',
          )}
          style={{ width: `${value * 100}%` }}
        />
      </div>
      <span
        aria-hidden="true"
        data-reading-bar-label=""
        style={{ left: `clamp(4px, calc(${percent}% - 18px), calc(100% - 50px))` }}
        className={cn(
          'absolute top-2.5 rounded-md bg-foreground px-1.5 py-0.5 text-xs tabular-nums text-background transition-opacity duration-150 motion-reduce:transition-none',
          hot ? 'opacity-100' : 'opacity-0',
        )}
      >
        {percent}%
      </span>
    </div>
  )
}
