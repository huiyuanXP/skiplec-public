import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'

export const HOVER_CARD_DELAY_MS = 500
const CARD_EDGE_PX = 8

function rowIdFromTarget(root: HTMLElement | null, target: EventTarget | null | undefined): string | null {
  if (!(target instanceof Element)) return null
  const row = target.closest<HTMLElement>('[data-row]')
  if (!row || !root?.contains(row)) return null
  return row.dataset.row ?? null
}

function rowElement(root: HTMLElement | null, id: string): HTMLElement | null {
  if (!root) return null
  return (
    Array.from(root.querySelectorAll<HTMLElement>('[data-row]')).find(
      (row) => row.dataset.row === id,
    ) ?? null
  )
}

export interface UseRowHoverCardOptions {
  rootRef: RefObject<HTMLElement | null>
  listRef: RefObject<HTMLElement | null>
  renderCard?: (id: string) => ReactNode
  hasItem: (id: string) => boolean
  /** Multi-select, rename, dragging or an open context menu keep the card closed. */
  suppressed: boolean
}

export interface RowHoverCard {
  cardFor: string | null
  cardDomId: string
  cardRef: RefObject<HTMLDivElement>
  rootHandlers: {
    onPointerDownCapture: (event: ReactPointerEvent<HTMLDivElement>) => void
    onMouseDownCapture: (event: ReactMouseEvent<HTMLDivElement>) => void
    onClickCapture: (event: ReactMouseEvent<HTMLDivElement>) => void
    onContextMenuCapture: (event: ReactMouseEvent<HTMLDivElement>) => void
    onFocus: (event: ReactFocusEvent<HTMLDivElement>) => void
    onBlur: (event: ReactFocusEvent<HTMLDivElement>) => void
    onKeyDownCapture: () => void
  }
  listHandlers: {
    onPointerOver: (event: ReactPointerEvent<HTMLDivElement>) => void
    onPointerOut: (event: ReactPointerEvent<HTMLDivElement>) => void
  }
}

/** Runs the row hover card: delay, appearance, dismissal and placement beside the list. */
export function useRowHoverCard({
  rootRef,
  listRef,
  renderCard,
  hasItem,
  suppressed,
}: UseRowHoverCardOptions): RowHoverCard {
  const enabled = renderCard !== undefined
  const cardDomId = `${useId()}-study-card`
  const [cardFor, setCardFor] = useState<string | null>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const cardForRef = useRef<string | null>(null)
  const hoverTimerRef = useRef<number | null>(null)
  const hoverTargetRef = useRef<string | null>(null)
  const mutedRowRef = useRef<string | null>(null)
  const lastInputRef = useRef<'pointer' | 'keyboard'>('keyboard')
  const enabledRef = useRef(enabled)
  const suppressedRef = useRef(suppressed)
  const hasItemRef = useRef(hasItem)
  const hideCardRef = useRef<(() => void) | null>(null)
  const keyHandlerRef = useRef<((event: KeyboardEvent) => void) | null>(null)
  const listeningRef = useRef(false)
  enabledRef.current = enabled
  suppressedRef.current = suppressed
  hasItemRef.current = hasItem

  const showCardFor = useCallback((id: string | null) => {
    cardForRef.current = id
    setCardFor(id)
  }, [])

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }, [])

  const setKeyListener = useCallback((active: boolean) => {
    if (listeningRef.current === active) return
    listeningRef.current = active
    if (active) {
      const handler = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return
        hideCardRef.current?.()
      }
      keyHandlerRef.current = handler
      window.addEventListener('keydown', handler, true)
      return
    }
    if (keyHandlerRef.current) {
      window.removeEventListener('keydown', keyHandlerRef.current, true)
      keyHandlerRef.current = null
    }
  }, [])

  const hideCard = useCallback(() => {
    clearHoverTimer()
    hoverTargetRef.current = null
    if (cardForRef.current !== null) showCardFor(null)
    setKeyListener(false)
  }, [clearHoverTimer, setKeyListener, showCardFor])
  hideCardRef.current = hideCard

  const blocked = useCallback(
    () =>
      !enabledRef.current ||
      suppressedRef.current ||
      document.querySelector('[role="menu"]') !== null,
    [],
  )

  const dismiss = useCallback(
    (target?: EventTarget | null) => {
      if (!enabledRef.current) return
      const rowId =
        rowIdFromTarget(rootRef.current, target) ?? hoverTargetRef.current ?? cardForRef.current
      hideCard()
      mutedRowRef.current = rowId
    },
    [hideCard, rootRef],
  )

  const enterRow = useCallback(
    (id: string) => {
      if (blocked()) return
      if (mutedRowRef.current === id) return
      if (mutedRowRef.current !== null) mutedRowRef.current = null
      if (cardForRef.current === id) {
        clearHoverTimer()
        hoverTargetRef.current = null
        return
      }
      if (cardForRef.current !== null) {
        clearHoverTimer()
        hoverTargetRef.current = null
        showCardFor(id)
        return
      }
      if (hoverTargetRef.current === id && hoverTimerRef.current !== null) return
      clearHoverTimer()
      hoverTargetRef.current = id
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null
        if (hoverTargetRef.current !== id) return
        if (blocked() || !hasItemRef.current(id) || !rowElement(rootRef.current, id)) {
          hoverTargetRef.current = null
          if (cardForRef.current === null) setKeyListener(false)
          return
        }
        hoverTargetRef.current = null
        showCardFor(id)
      }, HOVER_CARD_DELAY_MS)
      setKeyListener(true)
    },
    [blocked, clearHoverTimer, rootRef, setKeyListener, showCardFor],
  )

  const leaveRow = useCallback(() => {
    hideCard()
    mutedRowRef.current = null
  }, [hideCard])

  const handlePointerOver = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled) return
    if (event.pointerType === 'touch') return
    const id = rowIdFromTarget(rootRef.current, event.target)
    if (!id) return
    if (rowIdFromTarget(rootRef.current, event.relatedTarget) === id) return
    lastInputRef.current = 'pointer'
    enterRow(id)
  }

  const handlePointerOut = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!enabled) return
    if (event.pointerType === 'touch') return
    const from = rowIdFromTarget(rootRef.current, event.target)
    if (!from) return
    const to = rowIdFromTarget(rootRef.current, event.relatedTarget)
    if (from === to) return
    if (to) {
      enterRow(to)
      return
    }
    leaveRow()
  }

  const handleFocusIn = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (!enabled) return
    const target = event.target
    if (!(target instanceof Element)) return
    const row = target.closest<HTMLElement>('[data-row]')
    if (!row || !rootRef.current?.contains(row)) return
    const id = row.dataset.row
    if (!id) return
    if (lastInputRef.current !== 'keyboard' && !target.matches(':focus-visible')) return
    enterRow(id)
  }

  const handleFocusOut = (event: ReactFocusEvent<HTMLDivElement>) => {
    if (!enabled) return
    const from = rowIdFromTarget(rootRef.current, event.target)
    if (!from) return
    const to = rowIdFromTarget(rootRef.current, event.relatedTarget)
    if (from === to) return
    hideCard()
  }

  const handlePointerSuppression = (
    event: ReactPointerEvent<HTMLDivElement> | ReactMouseEvent<HTMLDivElement>,
  ) => {
    if (!enabled) return
    lastInputRef.current = 'pointer'
    dismiss(event.target)
  }

  const handleClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    dismiss(event.target)
  }

  const handleContextMenuSuppression = (event: ReactMouseEvent<HTMLDivElement>) => {
    dismiss(event.target)
  }

  const handleKeyDownCapture = () => {
    if (!enabled) return
    lastInputRef.current = 'keyboard'
  }

  useEffect(() => {
    if (!enabled) hideCard()
  }, [enabled, hideCard])

  useEffect(() => {
    if (suppressed) dismiss()
  }, [dismiss, suppressed])

  useEffect(() => {
    if (cardFor !== null && !hasItem(cardFor)) hideCard()
  }, [cardFor, hasItem, hideCard])

  useEffect(() => {
    if (!enabled) return
    const onScroll = (event: Event) => {
      if (cardForRef.current === null && hoverTimerRef.current === null) return
      const list = listRef.current
      if (!list) return
      const target = event.target
      if (target === window) {
        dismiss(null)
        return
      }
      if (!(target instanceof Node)) return
      if (target !== list && !target.contains(list) && !list.contains(target)) return
      dismiss(null)
    }
    document.addEventListener('scroll', onScroll, true)
    return () => document.removeEventListener('scroll', onScroll, true)
  }, [dismiss, enabled, listRef])

  useEffect(
    () => () => {
      clearHoverTimer()
      setKeyListener(false)
    },
    [clearHoverTimer, setKeyListener],
  )

  useLayoutEffect(() => {
    const card = cardRef.current
    const root = rootRef.current
    if (!cardFor || !card || !root) return
    const reference = {
      getBoundingClientRect: () => {
        const rootRect = root.getBoundingClientRect()
        const rowRect = rowElement(root, cardFor)?.getBoundingClientRect() ?? rootRect
        return {
          x: rootRect.left,
          y: rowRect.top,
          left: rootRect.left,
          right: rootRect.right,
          top: rowRect.top,
          bottom: rowRect.bottom,
          width: rootRect.width,
          height: rowRect.height,
          toJSON: () => ({}),
        } as DOMRect
      },
    }
    const update = () => {
      const rootRect = root.getBoundingClientRect()
      const side = rootRect.left + rootRect.width / 2 < window.innerWidth / 2 ? 'right' : 'left'
      void computePosition(reference, card, {
        placement: `${side}-start`,
        strategy: 'fixed',
        middleware: [
          offset(CARD_EDGE_PX),
          flip({ padding: CARD_EDGE_PX }),
          shift({ padding: CARD_EDGE_PX, crossAxis: true }),
        ],
      }).then(({ x, y }) => {
        card.style.left = `${Math.round(x)}px`
        card.style.top = `${Math.round(y)}px`
      })
    }
    return autoUpdate(reference, card, update)
  }, [cardFor, rootRef])

  return {
    cardFor,
    cardDomId,
    cardRef,
    rootHandlers: {
      onPointerDownCapture: handlePointerSuppression,
      onMouseDownCapture: handlePointerSuppression,
      onClickCapture: handleClickCapture,
      onContextMenuCapture: handleContextMenuSuppression,
      onFocus: handleFocusIn,
      onBlur: handleFocusOut,
      onKeyDownCapture: handleKeyDownCapture,
    },
    listHandlers: {
      onPointerOver: handlePointerOver,
      onPointerOut: handlePointerOut,
    },
  }
}
