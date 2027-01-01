import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type PointerEvent, type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import type { MindMapItem, MindMapTree } from './mindMap'

export type RenderMapCard = (item: MindMapItem, card: { touch: boolean; close: () => void }) => ReactNode

interface ActiveCard {
  id: string
  anchor: SVGGElement
  via: 'hover' | 'keyboard' | 'touch'
}

function focusable(card: HTMLDivElement) {
  const candidates = card.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [tabindex]')
  return Array.from(candidates).filter((element) =>
    element.tabIndex >= 0 && !element.matches(':disabled, [type="hidden"]') &&
    !element.closest('[hidden], [inert], [aria-hidden="true"]'),
  )
}

export function useMindMapCard(tree: MindMapTree, renderCard: RenderMapCard, remember: (id: string) => void) {
  const card = useRef<HTMLDivElement>(null)
  const controls = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<ActiveCard | null>(null)
  const timer = useRef<number>()
  const returning = useRef(false)
  const cancel = useCallback(() => window.clearTimeout(timer.current), [])
  const close = useCallback(() => {
    cancel()
    setActive(null)
  }, [cancel])

  const returnTo = useCallback((anchor: SVGGElement) => {
    returning.current = true
    anchor.focus({ preventScroll: true })
    returning.current = false
  }, [])

  useEffect(() => cancel, [cancel])
  useLayoutEffect(() => {
    if (active && !active.anchor.isConnected) close()
  })

  useEffect(() => {
    function outside(event: globalThis.PointerEvent) {
      if (!card.current?.contains(event.target as Node)) close()
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      cancel()
      if (!active || !card.current) return
      event.preventDefault()
      event.stopPropagation()
      close()
      if (active.via === 'keyboard' || card.current?.contains(document.activeElement)) returnTo(active.anchor)
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [active, cancel, close, returnTo])

  function open(id: string, anchor: SVGGElement, via: ActiveCard['via']) {
    cancel()
    if (!returning.current && anchor.isConnected) setActive({ id, anchor, via })
  }

  function hover(event: PointerEvent<SVGGElement>, id: string) {
    if (event.pointerType === 'touch' || event.buttons || active?.via === 'touch') return
    if (card.current?.contains(document.activeElement)) return
    cancel()
    const anchor = event.currentTarget
    if (active?.anchor !== anchor) timer.current = window.setTimeout(() => open(id, anchor, 'hover'), 300)
  }

  function leave() {
    cancel()
    if (active?.via !== 'hover' || card.current?.contains(document.activeElement)) return
    timer.current = window.setTimeout(close, 300)
  }

  function tabFromNode(event: KeyboardEvent<SVGGElement>) {
    if (!event.shiftKey && active?.anchor === event.currentTarget && card.current) {
      const first = focusable(card.current)[0]
      if (first) {
        event.preventDefault()
        first.focus()
        return
      }
    }
    close()
  }

  function tabFromCard(event: KeyboardEvent) {
    if (event.key !== 'Tab' || !card.current || !active) return
    const items = focusable(card.current)
    if (event.shiftKey && document.activeElement === items[0]) {
      event.preventDefault()
      returnTo(active.anchor)
    } else if (!event.shiftKey && document.activeElement === items[items.length - 1]) {
      // The portal sits at the end of body. Resume the tab order just after the tree.
      event.preventDefault()
      close()
      controls.current?.querySelector('button')?.focus()
    }
  }

  function dismiss() {
    if (active && card.current?.contains(document.activeElement)) returnTo(active.anchor)
    close()
  }

  const item = active && tree.byId.get(active.id)
  const content = active && item && renderCard(item, { touch: active.via === 'touch', close: dismiss })
  const hasContent = Boolean(content)
  const branch = Boolean(item?.children.length)
  useLayoutEffect(() => {
    const element = card.current
    if (!element || !active) return
    const gap = 8
    const padding = 12
    return autoUpdate(active.anchor, element, () => {
      const { left, right } = active.anchor.getBoundingClientRect()
      const beside = !branch && Math.max(left, window.innerWidth - right) >= element.offsetWidth + gap + padding
      void computePosition(active.anchor, element, {
        placement: branch ? 'top-start' : beside ? 'right-start' : 'bottom-start',
        strategy: 'fixed',
        middleware: [
          offset(gap),
          flip({
            padding,
            crossAxis: false,
            flipAlignment: false,
            fallbackPlacements: beside ? ['left-start', 'bottom-start', 'top-start'] : undefined,
          }),
          shift({ padding }),
          size({
            padding,
            apply({ availableHeight }) {
              element.style.maxHeight = `${Math.max(0, Math.min(460, availableHeight))}px`
            },
          }),
        ],
      }).then(({ x, y }) => {
        element.style.left = `${Math.round(x)}px`
        element.style.top = `${Math.round(y)}px`
      })
    })
  }, [active, hasContent, branch])

  const dialog = item && hasContent ? createPortal(
    <div
      ref={card}
      role="dialog"
      key={item.id}
      aria-label={item.label}
      onPointerEnter={cancel}
      onPointerLeave={leave}
      onFocus={() => {
        cancel()
        remember(item.id)
      }}
      onKeyDown={tabFromCard}
      className="fixed left-0 top-0 z-50 flex w-[320px] max-w-[calc(100vw-24px)] flex-col overflow-y-auto overscroll-contain rounded-lg bg-popover text-sm text-popover-foreground shadow-lg ring-1 ring-border [overflow-wrap:anywhere]"
    >
      {content}
    </div>,
    document.body,
  ) : null

  return { dialog, card, controls, close, open, hover, leave, tabFromNode, returnTo }
}
