import { useCallback, useEffect, useState, type KeyboardEvent } from 'react'

const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'])

/**
 * Roving tabindex for a toolbar's visible buttons. Only one item sits in the Tab order;
 * arrow keys, Home and End move focus between buttons marked `data-toolbar-item`.
 */
export function useToolbarRoving(count: number) {
  const [activeIndex, setActiveIndex] = useState(0)
  const bounded = Math.max(0, Math.min(activeIndex, Math.max(0, count - 1)))

  useEffect(() => {
    if (activeIndex > count - 1) setActiveIndex(0)
  }, [activeIndex, count])

  const itemProps = useCallback(
    (index: number) => ({
      'data-toolbar-item': '',
      tabIndex: index === bounded ? 0 : -1,
      onFocus: () => setActiveIndex(index),
    }),
    [bounded],
  )

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (!NAV_KEYS.has(event.key)) return
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[data-toolbar-item]:not([disabled])'),
    )
    if (items.length === 0) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement as HTMLElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
            ? (Math.max(current, 0) - 1 + items.length) % items.length
            : (Math.max(current, 0) + 1) % items.length
    items[next]?.focus()
    setActiveIndex(next)
  }, [])

  return { itemProps, onKeyDown, activeIndex: bounded, setActiveIndex }
}
