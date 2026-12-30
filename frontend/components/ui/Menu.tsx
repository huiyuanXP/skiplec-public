import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import { Check, ChevronRight } from 'lucide-react'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { Tooltip } from '@/components/ui/Tooltip'
import { isAimingAtSubmenu, type Box, type Point } from './menuAim'

export interface MenuItemBase {
  id: string
  label: string
  icon?: ReactNode
  disabled?: boolean
  /** Right-aligned secondary text such as the current value or a shortcut. */
  hint?: string
  /** The label is a user-chosen name: mark its language and use the interface sans font. */
  userContent?: boolean
  /** Accessible name, defaults to label. */
  ariaLabel?: string
}

export interface MenuAction extends MenuItemBase {
  kind?: 'action'
  onSelect: () => void
  danger?: boolean
  /** When set, the item is a radio choice; with multiple it is a checkbox. */
  checked?: boolean
  multiple?: boolean
  /** Keep the menu open after selecting, for example font size adjustments. */
  keepOpen?: boolean
}

export interface MenuSubmenu extends MenuItemBase {
  kind: 'submenu'
  entries: readonly MenuEntry[]
}

export type MenuEntry = MenuAction | MenuSubmenu | { kind: 'separator'; id: string } | { kind: 'heading'; id: string; label: string }
export type MenuAnchor = RefObject<HTMLElement> | { x: number; y: number }

interface MenuProps {
  anchor: MenuAnchor
  label: string
  entries?: readonly MenuEntry[]
  children?: ReactNode
  align?: 'start' | 'end'
  onClose: (restoreFocus: boolean) => void
  initialFocus?: 'items' | 'container'
  /** Drawn above the entries, for example a search field; a field with autoFocus keeps the focus. */
  header?: ReactNode
  /** The dialog a coordinate-anchored menu was opened in. */
  container?: Element | null
}

interface MenuButtonProps {
  label: string
  menuLabel?: string
  entries?: readonly MenuEntry[]
  menu?: (close: () => void) => ReactNode
  header?: ReactNode
  children: ReactNode
  className?: string
  rootClassName?: string
  align?: 'start' | 'end'
  disabled?: boolean
  hint?: string
}

interface ContextMenuState {
  anchor: { x: number; y: number }
  menu: { label: string; entries: readonly MenuEntry[]; onClose?: () => void }
  initialFocus: 'items' | 'container'
  opener: HTMLElement | null
  container: Element | null
}

interface PendingHover {
  depth: number
  id: number
  itemId: string | null
}

interface FocusRequest {
  depth: number
  itemId?: string
  first?: boolean
}

type SelectableEntry = MenuAction | MenuSubmenu

const MENU_PANEL_CLASS =
  'fixed left-0 top-0 z-[100] max-h-[calc(100dvh_-_1rem)] w-max min-w-56 max-w-[min(20rem,calc(100vw_-_1rem))] overflow-y-auto overscroll-contain rounded-lg bg-popover py-1 text-sm text-foreground shadow-lg ring-1 ring-border outline-none'

/** Also for items a slot renders itself inside a `MenuButton`. */
export const MENU_ITEM_CLASS =
  'flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-sm outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.08] aria-expanded:bg-foreground/[0.08] disabled:pointer-events-none disabled:opacity-40 [@media(pointer:coarse)]:py-2.5'

const SUBMENU_DELAY_MS = 300
const TYPEAHEAD_RESET_MS = 500

function isRefAnchor(anchor: MenuAnchor): anchor is RefObject<HTMLElement> {
  return 'current' in anchor
}

function isSelectableEntry(entry: MenuEntry): entry is SelectableEntry {
  return entry.kind !== 'separator' && entry.kind !== 'heading'
}

function findSubmenu(entries: readonly MenuEntry[], id: string | undefined): MenuSubmenu | undefined {
  if (!id) return undefined
  for (const entry of entries) {
    if (entry.kind === 'submenu' && entry.id === id) return entry
  }
  return undefined
}

function entriesAt(entries: readonly MenuEntry[], depth: number, path: readonly string[]): readonly MenuEntry[] | null {
  let list: readonly MenuEntry[] = entries
  for (let level = 0; level < depth; level++) {
    const submenu = findSubmenu(list, path[level])
    if (!submenu) return null
    list = submenu.entries
  }
  return list
}

function openPanels(entries: readonly MenuEntry[], path: readonly string[]): Array<{ entries: readonly MenuEntry[]; label?: string }> {
  const panels: Array<{ entries: readonly MenuEntry[]; label?: string }> = [{ entries }]
  for (const id of path) {
    const submenu = findSubmenu(panels[panels.length - 1].entries, id)
    if (!submenu) break
    panels.push({ entries: submenu.entries, label: submenu.ariaLabel ?? submenu.label })
  }
  return panels
}

function focusMenuItem(item: HTMLElement) {
  item.focus({ preventScroll: true })
  item.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}

function enabledMenuItems(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>('[role^="menuitem"]')).filter(
    (item) => !item.matches(':disabled, [aria-disabled="true"]') && !item.hasAttribute('hidden'),
  )
}

function pointReference(point: Point) {
  return {
    getBoundingClientRect: () => ({
      x: point.x,
      y: point.y,
      width: 0,
      height: 0,
      top: point.y,
      right: point.x,
      bottom: point.y,
      left: point.x,
    }),
  }
}

const isTextField = (element: Element | null) => Boolean(element?.matches('input, textarea'))

function isPointInsideSelection(selection: Selection, x: number, y: number, target: EventTarget | null): boolean {
  if (selection.isCollapsed || !selection.toString()) return false
  for (let index = 0; index < selection.rangeCount; index++) {
    const range = selection.getRangeAt(index)
    const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []
    if (rects.length > 0) {
      if (rects.some((rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)) return true
    } else if (target instanceof Node && selection.containsNode(target, true)) {
      return true
    }
  }
  return false
}

export function Menu({ anchor, label, entries, children, align = 'start', onClose, initialFocus = 'items', header, container }: MenuProps): JSX.Element {
  const [path, setPath] = useState<string[]>([])
  const [pinnedDepth, setPinnedDepth] = useState<number | null>(null)
  const pathRef = useRef<string[]>([])
  const pinnedRef = useRef<number | null>(null)
  const panelRefs = useRef<Array<HTMLDivElement | null>>([])
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())
  const lastPointerRef = useRef<Point | null>(null)
  const hoverRef = useRef<{ depth: number; id: string | null } | null>(null)
  const pendingHoverRef = useRef<PendingHover | null>(null)
  const focusRequestRef = useRef<FocusRequest | null>(null)
  const pointerTypeRef = useRef('mouse')
  const typeaheadRef = useRef<{ text: string; timer: number | null }>({ text: '', timer: null })
  const closedRef = useRef(false)

  const panels = entries ? openPanels(entries, path) : []
  const openDepth = panels.length > 0 ? panels.length - 1 : 0

  const clearPendingHover = useCallback(() => {
    const pending = pendingHoverRef.current
    if (pending) {
      window.clearTimeout(pending.id)
      pendingHoverRef.current = null
    }
  }, [])

  const clearTypeahead = useCallback(() => {
    const current = typeaheadRef.current
    if (current.timer !== null) window.clearTimeout(current.timer)
    typeaheadRef.current = { text: '', timer: null }
  }, [])

  const close = useCallback(
    (restoreFocus: boolean) => {
      if (closedRef.current) return
      closedRef.current = true
      clearPendingHover()
      clearTypeahead()
      onClose(restoreFocus)
    },
    [clearPendingHover, clearTypeahead, onClose],
  )

  const commit = useCallback((nextPath: string[], nextPinned: number | null) => {
    // A hover switch can remove the keyboard-focused item together with its panel.
    const changed = pathRef.current.findIndex((id, depth) => id !== nextPath[depth])
    if (changed >= 0 && !focusRequestRef.current &&
        panelRefs.current.some((panel, depth) => depth > changed && panel?.contains(document.activeElement))) {
      focusRequestRef.current = { depth: changed, itemId: nextPath[changed] ?? pathRef.current[changed] }
    }
    pathRef.current = nextPath
    pinnedRef.current = nextPinned
    setPath(nextPath)
    setPinnedDepth(nextPinned)
  }, [])

  useEffect(
    () => () => {
      const pending = pendingHoverRef.current
      if (pending) window.clearTimeout(pending.id)
      const typeahead = typeaheadRef.current
      if (typeahead.timer !== null) window.clearTimeout(typeahead.timer)
    },
    [],
  )

  useLayoutEffect(() => {
    const root = panelRefs.current[0]
    if (!root || root.contains(document.activeElement)) return
    if (initialFocus === 'container') {
      root.focus({ preventScroll: true })
      return
    }
    const selected = root.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)')
    const first = enabledMenuItems(root)[0]
    focusMenuItem(selected ?? first ?? root)
  }, [initialFocus])

  useLayoutEffect(() => {
    const request = focusRequestRef.current
    if (!request) return
    focusRequestRef.current = null
    const panel = panelRefs.current[request.depth]
    if (!panel) return
    const requested = request.itemId ? itemRefs.current.get(`${request.depth}:${request.itemId}`) : undefined
    const target = requested ?? enabledMenuItems(panel)[0]
    focusMenuItem(target ?? panel)
  }, [path, pinnedDepth])

  useLayoutEffect(() => {
    const panel = panelRefs.current[0]
    if (!panel) return
    let active = true
    let stop: (() => void) | undefined
    if (isRefAnchor(anchor)) {
      const trigger = anchor.current
      if (!trigger) return
      const update = () => {
        void computePosition(trigger, panel, {
          placement: align === 'end' ? 'bottom-end' : 'bottom-start',
          strategy: 'fixed',
          middleware: [
            offset(4),
            flip({ padding: 8 }),
            size({
              padding: 8,
              apply({ availableHeight }) {
                panel.style.maxHeight = `${Math.max(0, Math.floor(availableHeight))}px`
              },
            }),
            shift({ padding: 8, crossAxis: true }),
          ],
        }).then(({ x, y }) => {
          if (!active || closedRef.current) return
          panel.style.left = `${Math.round(x)}px`
          panel.style.top = `${Math.round(y)}px`
        })
      }
      stop = autoUpdate(trigger, panel, update)
    } else {
      const reference = pointReference(anchor)
      void computePosition(reference, panel, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: [shift({ padding: 8, crossAxis: true })],
      }).then(({ x, y }) => {
        if (!active || closedRef.current) return
        panel.style.left = `${Math.round(x)}px`
        panel.style.top = `${Math.round(y)}px`
      })
    }
    return () => {
      active = false
      stop?.()
    }
  }, [anchor, align])

  useLayoutEffect(() => {
    if (!entries) return
    let active = true
    const cleanups: Array<() => void> = []
    for (let depth = 1; depth <= openDepth; depth++) {
      const panel = panelRefs.current[depth]
      const parentId = path[depth - 1]
      const parentItem = parentId ? itemRefs.current.get(`${depth - 1}:${parentId}`) : undefined
      if (!panel || !parentItem) continue
      const update = () => {
        void computePosition(parentItem, panel, {
          placement: 'right-start',
          strategy: 'fixed',
          middleware: [
            flip({ fallbackPlacements: ['left-start'], padding: 8 }),
            shift({ padding: 8, crossAxis: true }),
          ],
        }).then(({ x, y }) => {
          if (!active || closedRef.current) return
          panel.style.left = `${Math.round(x)}px`
          panel.style.top = `${Math.round(y)}px`
        })
      }
      cleanups.push(autoUpdate(parentItem, panel, update))
    }
    return () => {
      active = false
      cleanups.forEach((cleanup) => cleanup())
    }
  }, [entries, openDepth, path])

  useEffect(() => {
    const insidePanels = (node: Node) => panelRefs.current.some((panel) => panel?.contains(node))
    const handleOutside = (event: Event) => {
      if (closedRef.current) return
      const target = event.target
      if (!(target instanceof Node)) return
      if (insidePanels(target)) return
      if (isRefAnchor(anchor) && anchor.current?.contains(target)) return
      close(false)
    }
    // Typing in a menu's own field opens the on-screen keyboard, which resizes the window.
    const handleResize = () => {
      const active = document.activeElement
      if (!active || !isTextField(active) || !insidePanels(active)) close(false)
    }
    const handleScroll = (event: Event) => {
      if (closedRef.current) return
      const target = event.target
      if (target instanceof Node && insidePanels(target)) return
      if (isRefAnchor(anchor)) {
        const trigger = anchor.current
        if (!trigger) return
        if (target instanceof Node && (target === document || target.contains(trigger))) close(false)
        return
      }
      close(false)
    }
    document.addEventListener('mousedown', handleOutside, true)
    document.addEventListener('focusin', handleOutside, true)
    document.addEventListener('pointerdown', handleOutside, true)
    window.addEventListener('resize', handleResize)
    document.addEventListener('scroll', handleScroll, true)
    window.addEventListener('scroll', handleScroll, true)
    return () => {
      document.removeEventListener('mousedown', handleOutside, true)
      document.removeEventListener('focusin', handleOutside, true)
      document.removeEventListener('pointerdown', handleOutside, true)
      window.removeEventListener('resize', handleResize)
      document.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [anchor, close])

  const goBack = (depth: number) => {
    const currentPath = pathRef.current
    const parentItemId = currentPath[depth - 1]
    const nextPath = currentPath.slice(0, depth - 1)
    const currentPinned = pinnedRef.current
    const nextPinned = currentPinned === null ? null : Math.min(currentPinned, depth - 1)
    clearPendingHover()
    if (parentItemId) focusRequestRef.current = { depth: depth - 1, itemId: parentItemId }
    commit(nextPath, nextPinned === 0 ? null : nextPinned)
  }

  const openEntry = (depth: number, entry: MenuSubmenu) => {
    clearPendingHover()
    const nextPath = [...pathRef.current.slice(0, depth), entry.id]
    commit(nextPath, pinnedRef.current)
  }

  const handleKeyDown = (depth: number, event: ReactKeyboardEvent<HTMLDivElement>) => {
    const native = event.nativeEvent
    if (native.isComposing || native.keyCode === 229) return
    // Plain keys belong to the open menu; only Ctrl/Cmd shortcuts reach the page behind it.
    if (!native.ctrlKey && !native.metaKey) event.stopPropagation()
    const consume = () => {
      event.stopPropagation()
      event.preventDefault()
    }
    const panel = event.currentTarget
    const key = event.key
    const items = enabledMenuItems(panel)
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const activeItem = activeElement && panel.contains(activeElement) ? activeElement : null
    const index = activeItem ? items.indexOf(activeItem) : -1

    if (key === 'Escape') {
      consume()
      const deepest = pathRef.current.length
      if (deepest > 0) goBack(deepest)
      else close(true)
      return
    }
    if (key === 'Tab') {
      close(false)
      return
    }
    if (isTextField(event.target as Element) && key !== 'ArrowDown' && key !== 'ArrowUp') return
    if (key === 'ArrowLeft') {
      if (depth > 0) {
        consume()
        goBack(depth)
      }
      return
    }
    if (key === 'ArrowRight' || key === 'Enter') {
      if (entries && activeItem) {
        const itemId = activeItem.dataset.menuItemId
        const list = itemId ? entriesAt(entries, depth, pathRef.current) : null
        const entry = itemId ? findSubmenu(list ?? [], itemId) : undefined
        if (entry && !entry.disabled) {
          consume()
          focusRequestRef.current = { depth: depth + 1, first: true }
          openEntry(depth, entry)
        }
      }
      return
    }
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      consume()
      if (pathRef.current.length > depth) {
        const currentPinned = pinnedRef.current
        const nextPinned = currentPinned !== null && currentPinned > depth ? (depth === 0 ? null : depth) : currentPinned
        clearPendingHover()
        commit(pathRef.current.slice(0, depth), nextPinned)
      }
      const currentItems = enabledMenuItems(panel)
      if (currentItems.length === 0) return
      let nextIndex: number
      if (key === 'Home') nextIndex = 0
      else if (key === 'End') nextIndex = currentItems.length - 1
      else if (key === 'ArrowDown') nextIndex = index < 0 ? 0 : (index + 1) % currentItems.length
      else nextIndex = index < 0 ? currentItems.length - 1 : (index - 1 + currentItems.length) % currentItems.length
      focusMenuItem(currentItems[nextIndex])
      return
    }
    if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && /\S/.test(key)) {
      const buffer = typeaheadRef.current
      if (buffer.timer !== null) window.clearTimeout(buffer.timer)
      buffer.text += key.toLowerCase()
      buffer.timer = window.setTimeout(() => {
        typeaheadRef.current = { text: '', timer: null }
      }, TYPEAHEAD_RESET_MS)
      const match = (start: number) => {
        const query = typeaheadRef.current.text
        for (let offset = 0; offset < items.length; offset++) {
          const candidate = items[(start + offset) % items.length]
          const name = (candidate.getAttribute('aria-label') ?? candidate.textContent ?? '').trim().toLowerCase()
          if (name.startsWith(query)) return candidate
        }
        return undefined
      }
      const target = match(index < 0 ? 0 : index + 1) ?? (typeaheadRef.current.text.length > 1 ? match(0) : undefined)
      if (target) {
        consume()
        focusMenuItem(target)
      }
    }
  }

  const handlePanelPointerMove = (depth: number, event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation()
    const current: Point = { x: event.clientX, y: event.clientY }
    const previous = lastPointerRef.current
    lastPointerRef.current = current
    if (pendingHoverRef.current && pendingHoverRef.current.depth < depth) clearPendingHover()
    if (event.pointerType === 'touch' || !entries) {
      hoverRef.current = { depth, id: null }
      return
    }
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-menu-item-id]') : null
    const itemId = target && target.dataset.menuDepth === String(depth) ? target.dataset.menuItemId ?? null : null
    hoverRef.current = { depth, id: itemId }
    const list = entriesAt(entries, depth, pathRef.current)
    const entry = itemId ? list?.find((candidate) => isSelectableEntry(candidate) && candidate.id === itemId) : undefined
    if (entry && isSelectableEntry(entry) && entry.disabled) return
    const currentPath = pathRef.current
    const currentPinned = pinnedRef.current
    if (currentPinned !== null && depth < currentPinned) {
      clearPendingHover()
      return
    }
    const openId = depth < currentPath.length ? currentPath[depth] : undefined
    let targetId: string | null
    if (entry && entry.kind === 'submenu') {
      if (openId === entry.id) {
        clearPendingHover()
        return
      }
      targetId = entry.id
    } else {
      if (openId === undefined) {
        clearPendingHover()
        return
      }
      targetId = null
    }
    clearPendingHover()
    const submenuPanel = panelRefs.current[depth + 1]
    const aiming = submenuPanel && previous ? isAimingAtSubmenu(previous, current, submenuPanel.getBoundingClientRect() as Box) : false
    const base = currentPath.slice(0, depth)
    if (openId !== undefined && (aiming || itemId === null)) {
      const scheduledItemId = itemId
      const scheduledDepth = depth
      let timerId = 0
      timerId = window.setTimeout(() => {
        const pending = pendingHoverRef.current
        if (!pending || pending.id !== timerId || pending.depth !== scheduledDepth || pending.itemId !== scheduledItemId) return
        pendingHoverRef.current = null
        if (closedRef.current) return
        const hover = hoverRef.current
        if (!hover || hover.depth !== scheduledDepth || hover.id !== scheduledItemId) return
        const pin = pinnedRef.current
        if (pin !== null && scheduledDepth < pin) return
        const latestBase = pathRef.current.slice(0, scheduledDepth)
        const nextPath = targetId ? [...latestBase, targetId] : latestBase
        commit(nextPath, pin)
      }, SUBMENU_DELAY_MS)
      pendingHoverRef.current = { depth, id: timerId, itemId }
      return
    }
    const nextPath = targetId ? [...base, targetId] : base
    commit(nextPath, currentPinned)
  }

  const handlePanelPointerLeave = (depth: number, event: ReactPointerEvent<HTMLDivElement>) => {
    event.stopPropagation()
    if (pendingHoverRef.current?.depth === depth) clearPendingHover()
    if (hoverRef.current?.depth === depth) hoverRef.current = null
  }

  const handleItemClick = (depth: number, entry: SelectableEntry, event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (entry.disabled) return
    clearPendingHover()
    if (entry.kind === 'submenu') {
      const pointerType = (event.nativeEvent as PointerEvent).pointerType || pointerTypeRef.current
      const isTouchLike = pointerType === 'touch' || pointerType === 'pen'
      const openPinnedHere = pinnedRef.current === depth + 1 && pathRef.current[depth] === entry.id
      if (openPinnedHere) {
        if (!isTouchLike) return
        commit(pathRef.current.slice(0, depth), depth === 0 ? null : depth)
        return
      }
      commit([...pathRef.current.slice(0, depth), entry.id], depth + 1)
      return
    }
    if (entry.keepOpen) {
      entry.onSelect()
      return
    }
    close(true)
    entry.onSelect()
  }

  const stopEvent = (event: SyntheticEvent) => event.stopPropagation()
  const stopContextMenu = (event: ReactMouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
  }

  const renderEntry = (depth: number, entry: MenuEntry) => {
    if (entry.kind === 'separator') {
      return <div key={`separator:${entry.id}`} role="separator" className="mx-3 my-1 border-t border-border" />
    }
    if (entry.kind === 'heading') {
      return (
        <p key={`heading:${entry.id}`} className="px-3 pb-1 pt-2 text-xs text-muted-foreground">
          {entry.label}
        </p>
      )
    }
    const submenuEntry: MenuSubmenu | null = entry.kind === 'submenu' ? entry : null
    const actionEntry: MenuAction | null = entry.kind === 'submenu' ? null : entry
    const expanded = submenuEntry !== null && path[depth] === submenuEntry.id
    const role = submenuEntry
      ? 'menuitem'
      : actionEntry?.checked !== undefined
        ? actionEntry.multiple
          ? 'menuitemcheckbox'
          : 'menuitemradio'
        : 'menuitem'
    const refKey = `${depth}:${entry.id}`
    return (
      <button
        key={`${entry.kind ?? 'action'}:${entry.id}`}
        ref={(element) => {
          if (element) itemRefs.current.set(refKey, element)
          else itemRefs.current.delete(refKey)
        }}
        type="button"
        role={role}
        aria-label={entry.ariaLabel ?? entry.label}
        aria-description={entry.hint}
        aria-checked={actionEntry?.checked !== undefined ? actionEntry.checked : undefined}
        aria-haspopup={submenuEntry ? 'menu' : undefined}
        aria-expanded={submenuEntry ? expanded : undefined}
        disabled={entry.disabled}
        data-menu-item-id={entry.id}
        data-menu-depth={depth}
        className={cn(
          MENU_ITEM_CLASS,
          actionEntry?.danger ? 'text-destructive hover:bg-destructive/10 focus-visible:bg-destructive/10' : 'text-foreground',
        )}
        onPointerDown={(event) => {
          pointerTypeRef.current = event.pointerType || 'mouse'
        }}
        onClick={(event) => handleItemClick(depth, entry, event)}
      >
        {entry.icon && (
          <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4" aria-hidden="true">
            {entry.icon}
          </span>
        )}
        <span
          {...(entry.userContent ? contentLabel(entry.label) : {})}
          className={cn('min-w-0 flex-1 truncate', entry.userContent && 'font-sans')}
        >
          {entry.label}
        </span>
        {entry.hint && <span className="shrink-0 text-xs text-muted-foreground">{entry.hint}</span>}
        {submenuEntry && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
        {actionEntry?.checked === true && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
      </button>
    )
  }

  const panelElements: ReactNode[] = []
  if (entries) {
    panels.forEach((panel, depth) => {
      panelElements.push(
        <div
          key={depth}
          ref={(element) => {
            panelRefs.current[depth] = element
          }}
          role="menu"
          aria-label={depth === 0 ? label : panel.label ?? label}
          tabIndex={-1}
          className={MENU_PANEL_CLASS}
          onKeyDown={(event) => handleKeyDown(depth, event)}
          onPointerMove={(event) => handlePanelPointerMove(depth, event)}
          onPointerLeave={(event) => handlePanelPointerLeave(depth, event)}
          onPointerDown={stopEvent}
          onPointerUp={stopEvent}
          onPointerCancel={stopEvent}
          onPointerOver={stopEvent}
          onMouseDown={stopEvent}
          onMouseUp={stopEvent}
          onMouseMove={stopEvent}
          onMouseOver={stopEvent}
          onMouseEnter={stopEvent}
          onDragStart={stopEvent}
          onClick={stopEvent}
          onDoubleClick={stopEvent}
          onContextMenu={stopContextMenu}
        >
          {depth === 0 && header}
          {panel.entries.map((entry) => renderEntry(depth, entry))}
        </div>,
      )
    })
  } else {
    panelElements.push(
      <div
        key="root"
        ref={(element) => {
          panelRefs.current[0] = element
        }}
        role="menu"
        aria-label={label}
        tabIndex={-1}
        className={MENU_PANEL_CLASS}
        onKeyDown={(event) => handleKeyDown(0, event)}
        onPointerMove={(event) => handlePanelPointerMove(0, event)}
        onPointerLeave={(event) => handlePanelPointerLeave(0, event)}
        onPointerDown={stopEvent}
        onPointerUp={stopEvent}
        onPointerCancel={stopEvent}
        onPointerOver={stopEvent}
        onMouseDown={stopEvent}
        onMouseUp={stopEvent}
        onMouseMove={stopEvent}
        onMouseOver={stopEvent}
        onMouseEnter={stopEvent}
        onDragStart={stopEvent}
        onClick={stopEvent}
        onDoubleClick={stopEvent}
        onContextMenu={stopContextMenu}
      >
        {children}
      </div>,
    )
  }

  const trigger = isRefAnchor(anchor) ? anchor.current : null
  const portalTarget = trigger?.closest('[role="dialog"], dialog') ?? container ?? document.body
  return createPortal(<>{panelElements}</>, portalTarget)
}

export function MenuButton({
  label,
  menuLabel,
  entries,
  menu,
  header,
  children,
  className,
  rootClassName,
  align = 'start',
  disabled = false,
  hint,
}: MenuButtonProps): JSX.Element {
  const [isOpen, setIsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const close = useCallback((restoreFocus: boolean) => {
    setIsOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  const closeFromMenu = useCallback(() => {
    setIsOpen(false)
    triggerRef.current?.focus()
  }, [])

  const content = !isOpen
    ? null
    : entries
      ? <Menu anchor={triggerRef} label={menuLabel ?? label} entries={entries} header={header} align={align} onClose={close} />
      : menu
        ? <Menu anchor={triggerRef} label={menuLabel ?? label} align={align} onClose={close}>{menu(closeFromMenu)}</Menu>
        : null

  return (
    <div className={cn('relative', rootClassName)}>
      <Tooltip hint={hint}>
        <button
          ref={triggerRef}
          type="button"
          className={className}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={isOpen}
          disabled={disabled}
          onClick={() => {
            if (disabled) return
            setIsOpen((open) => !open)
          }}
          onKeyDown={(event) => {
            if (disabled) return
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !isOpen) {
              event.preventDefault()
              setIsOpen(true)
            }
          }}
        >
          {children}
        </button>
      </Tooltip>
      {isOpen && content}
    </div>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function useContextMenu(): {
  open: (
    event: ReactMouseEvent | ReactKeyboardEvent,
    menu: { label: string; entries: readonly MenuEntry[]; onClose?: () => void },
  ) => void
  close: () => void
  isOpen: boolean
  element: ReactNode
} {
  const [state, setState] = useState<ContextMenuState | null>(null)
  const stateRef = useRef<ContextMenuState | null>(null)

  const dismiss = useCallback((restoreFocus: boolean) => {
    const current = stateRef.current
    if (!current) return
    stateRef.current = null
    setState(null)
    if (restoreFocus && current.opener?.isConnected) current.opener.focus()
    current.menu.onClose?.()
  }, [])

  const open = useCallback(
    (event: ReactMouseEvent | ReactKeyboardEvent, menu: { label: string; entries: readonly MenuEntry[]; onClose?: () => void }) => {
      const target = event.target
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return
      const keyboard = event.type === 'keydown'
      let anchor: { x: number; y: number }
      if (keyboard) {
        const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null
        const rect = focused?.getBoundingClientRect()
        anchor = { x: rect?.left ?? 0, y: rect?.bottom ?? 0 }
      } else {
        const mouseEvent = event as ReactMouseEvent
        const x = mouseEvent.clientX
        const y = mouseEvent.clientY
        const selection = window.getSelection()
        if (selection && isPointInsideSelection(selection, x, y, target)) return
        anchor = { x, y }
      }
      event.preventDefault()
      const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const next: ContextMenuState = {
        anchor,
        menu,
        initialFocus: keyboard ? 'items' : 'container',
        opener,
        container: target instanceof Element ? target.closest('[role="dialog"], dialog') : null,
      }
      stateRef.current = next
      setState(next)
    },
    [],
  )

  const close = useCallback(() => dismiss(true), [dismiss])

  const element = state ? (
    <Menu
      anchor={state.anchor}
      label={state.menu.label}
      entries={state.menu.entries}
      initialFocus={state.initialFocus}
      container={state.container}
      onClose={dismiss}
    />
  ) : null

  return { open, close, isOpen: state !== null, element }
}
