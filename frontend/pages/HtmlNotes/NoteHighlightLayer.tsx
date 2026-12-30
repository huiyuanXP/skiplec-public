import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { HIGHLIGHT_COLORS, isHighlightColor, noteHighlightName, type HighlightColor } from '../../lib/highlightColors'
import { captureError } from '../../lib/errors'
import type { NoteHighlight, NoteHighlightAnchorUpdate } from '../../services/api/types'
import { NoteHighlightPopover } from './NoteHighlightPopover'
import { rangesOverlap } from './noteHighlight'
import { collectRenderedText, locatePassage, offsetsForRange, passageContext } from './renderedText'
import { highlightAt, KNOWLEDGE_HIGHLIGHT_NAME } from './useKnowledgeHighlights'

const RESCAN_DELAY_MS = 400
/** Typing mutates the editor; repaint after a pause instead of on every keystroke. */
const EDIT_RESCAN_DELAY_MS = 1500
/** Wait for edits to settle before writing a relocated anchor back to the sidecar. */
const ANCHOR_WRITE_DELAY_MS = 500
/** Back off once before retrying a failed anchor batch. */
const ANCHOR_RETRY_DELAY_MS = 1000
/** A click that travels farther than this between press and release is a drag, not a click. */
const DRAG_DISTANCE_PX = 4
const INTERACTIVE_SELECTOR = 'a,button,input,textarea,select,summary,[role="button"],[contenteditable="false"]'

type HighlightRegistry = Map<string, unknown>
type HighlightView = Window & {
  CSS?: { highlights?: HighlightRegistry }
  Highlight?: new (...ranges: Range[]) => { priority?: number }
  MutationObserver: typeof MutationObserver
}

interface PaintedNoteHighlight {
  id: string
  color: HighlightColor
  range: Range
  /** DOM text the range covered when it was painted, so a live range can be reused. */
  text: string
  quote: string
}

interface ActiveNoteHighlight {
  id: string
  anchor: DOMRect
  returnFocus: HTMLElement | null
}

interface NoteHighlightLayerProps {
  /** The scroll container that holds the rendered note. */
  scrollerRef: RefObject<HTMLElement>
  /** The rendered note itself (reading mode); the editor mounts its own `.tiptap` root. */
  rootRef?: RefObject<HTMLElement>
  taskId: string
  editable: boolean
  highlights: NoteHighlight[]
  onRecolor: (highlightId: string, color: HighlightColor) => Promise<void>
  onDelete: (highlightId: string) => Promise<void>
  /** Persist relocated rendered-text anchors after edits shifted the quoted text. */
  onAnchorChange?: (updates: NoteHighlightAnchorUpdate[]) => Promise<void> | void
  /** Stored highlight ids whose quotes no longer locate in the rendered note. */
  onUnlocatableChange?: (highlightIds: string[]) => void
  /** Editable notes normally require a modifier click; an active Highlight tool also opens the popover. */
  allowPlainClick?: boolean
}

export interface NoteHighlightLayerHandle {
  /** Stored highlight ids whose currently painted range intersects any selected text range. */
  overlappingHighlightIds: (selection: Range[]) => string[]
}

function entryRectHit(entry: unknown, x: number, y: number): boolean {
  if (!entry || typeof (entry as Iterable<unknown>)[Symbol.iterator] !== 'function') return false
  for (const item of entry as Iterable<unknown>) {
    const range = item as Range | null
    if (!range || typeof range.getClientRects !== 'function') continue
    if (
      Array.from(range.getClientRects()).some(
        (rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
      )
    )
      return true
  }
  return false
}

function registryHasHit(
  registry: HighlightRegistry,
  matches: (name: string) => boolean,
  x: number,
  y: number,
): boolean {
  for (const [name, entry] of registry) {
    if (matches(name) && entryRectHit(entry, x, y)) return true
  }
  return false
}

function anchorRect(range: Range, x: number, y: number): DOMRect {
  const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []
  const rect =
    rects.find((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) ??
    rects[0] ??
    (typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null)
  if (!rect) return new DOMRect(0, 0, 0, 0)
  return new DOMRect(rect.left, rect.top, rect.width ?? rect.right - rect.left, rect.height ?? rect.bottom - rect.top)
}

/**
 * Paints saved note highlights with CSS Custom Highlight API in reading and editing states,
 * relocates them by quote and offset after body changes, and opens a recolor/delete popover
 * when an existing highlight is clicked. Knowledge terms and Vibe Study anchors keep pointer
 * priority over note highlights.
 */
export const NoteHighlightLayer = forwardRef<NoteHighlightLayerHandle, NoteHighlightLayerProps>(
  function NoteHighlightLayer(
    {
      scrollerRef,
      rootRef,
      taskId,
      editable,
      highlights,
      onRecolor,
      onDelete,
      onAnchorChange,
      onUnlocatableChange,
      allowPlainClick = false,
    },
    ref,
  ): JSX.Element | null {
    const rangesRef = useRef<PaintedNoteHighlight[]>([])
    const highlightsRef = useRef(highlights)
    highlightsRef.current = highlights
    const onAnchorChangeRef = useRef(onAnchorChange)
    onAnchorChangeRef.current = onAnchorChange
    const onUnlocatableChangeRef = useRef(onUnlocatableChange)
    onUnlocatableChangeRef.current = onUnlocatableChange
    const scanRef = useRef<(() => void) | null>(null)
    const [active, setActive] = useState<ActiveNoteHighlight | null>(null)
    const activeRef = useRef<ActiveNoteHighlight | null>(null)
    activeRef.current = active

    const restoreFocus = useCallback((focus: HTMLElement | null | undefined) => {
      if (focus?.isConnected && typeof focus.focus === 'function') focus.focus()
    }, [])

    const closeActive = useCallback(() => {
      const current = activeRef.current
      activeRef.current = null
      setActive(null)
      restoreFocus(current?.returnFocus)
    }, [restoreFocus])

    useImperativeHandle(
      ref,
      () => ({
        overlappingHighlightIds: (selection) => {
          const active = selection.filter((range) => !range.collapsed)
          if (!active.length) return []
          return rangesRef.current
            .filter((item) => active.some((range) => rangesOverlap(item.range, range)))
            .map((item) => item.id)
        },
      }),
      [],
    )

    useEffect(() => {
      if (activeRef.current) closeActive()
    }, [taskId, closeActive])

    useEffect(() => {
      if (active && !highlights.some((highlight) => highlight.id === active.id)) closeActive()
    }, [active, highlights, closeActive])

    useEffect(
      () => () => {
        restoreFocus(activeRef.current?.returnFocus)
        activeRef.current = null
      },
      [restoreFocus],
    )

    useEffect(() => {
      const scroller = scrollerRef.current
      const view = scroller?.ownerDocument.defaultView as HighlightView | null | undefined
      const registry = view?.CSS?.highlights
      const HighlightCtor = view?.Highlight
      if (!scroller || !view || !registry || !HighlightCtor) return

      let timer: ReturnType<typeof setTimeout> | undefined
      let anchorTimer: ReturnType<typeof setTimeout> | undefined
      let anchorRetryTimer: ReturnType<typeof setTimeout> | undefined
      let anchorInFlight = false
      let disposed = false
      let lastUnlocatableKey = ''
      let pressedAt: { x: number; y: number; activeElement: HTMLElement | null } | null = null
      const pendingAnchors = new Map<string, NoteHighlightAnchorUpdate>()
      const inFlightAnchors = new Map<string, number>()

      const reportUnlocatable = (ids: string[]) => {
        const key = ids.join(',')
        if (key === lastUnlocatableKey) return
        lastUnlocatableKey = key
        onUnlocatableChangeRef.current?.(ids)
      }

      const clearRegistry = () => {
        for (const { color } of HIGHLIGHT_COLORS) registry.delete(noteHighlightName(color))
      }

      const clearAnchorRetry = () => {
        if (anchorRetryTimer === undefined) return
        clearTimeout(anchorRetryTimer)
        anchorRetryTimer = undefined
      }

      const flushAnchors = (allowRetry: boolean): void => {
        if (disposed || anchorInFlight || !pendingAnchors.size) return
        const onChange = onAnchorChangeRef.current
        if (!onChange) return
        const writes = [...pendingAnchors.values()]
        pendingAnchors.clear()
        anchorInFlight = true
        inFlightAnchors.clear()
        for (const write of writes) inFlightAnchors.set(write.id, write.start)
        void Promise.resolve(onChange(writes)).then(
          () => {
            if (disposed) return
            anchorInFlight = false
            inFlightAnchors.clear()
            if (pendingAnchors.size) flushAnchors(true)
          },
          (failure: unknown) => {
            if (disposed) return
            anchorInFlight = false
            inFlightAnchors.clear()
            captureError(failure, 'note-highlight-anchor')
            if (allowRetry) {
              const activeIds = new Set(highlightsRef.current.map((item) => item.id))
              for (const write of writes) {
                if (activeIds.has(write.id) && !pendingAnchors.has(write.id)) pendingAnchors.set(write.id, write)
              }
              if (!pendingAnchors.size) return
              clearAnchorRetry()
              anchorRetryTimer = setTimeout(() => {
                anchorRetryTimer = undefined
                flushAnchors(false)
              }, ANCHOR_RETRY_DELAY_MS)
              return
            }
            if (pendingAnchors.size) flushAnchors(true)
          },
        )
      }

      const scheduleAnchorWrite = () => {
        if (disposed || anchorInFlight || anchorRetryTimer !== undefined || !pendingAnchors.size) return
        if (anchorTimer !== undefined) clearTimeout(anchorTimer)
        anchorTimer = setTimeout(() => {
          anchorTimer = undefined
          flushAnchors(true)
        }, ANCHOR_WRITE_DELAY_MS)
      }

      const scan = () => {
        if (timer !== undefined) clearTimeout(timer)
        timer = undefined
        const activeHighlights = highlightsRef.current
        if (!activeHighlights.length) {
          rangesRef.current = []
          clearRegistry()
          reportUnlocatable([])
          pendingAnchors.clear()
          clearAnchorRetry()
          if (anchorTimer !== undefined) {
            clearTimeout(anchorTimer)
            anchorTimer = undefined
          }
          return
        }
        const root = editable ? scroller.querySelector<HTMLElement>('.tiptap') : (rootRef?.current ?? scroller)
        const rendered = root ? collectRenderedText(root) : null
        const byColor = new Map<HighlightColor, Range[]>()
        const painted: PaintedNoteHighlight[] = []
        const anchorUpdates = new Map<string, NoteHighlightAnchorUpdate>()
        if (rendered && root) {
          for (const highlight of activeHighlights) {
            if (!isHighlightColor(highlight.color)) continue
            const previous = rangesRef.current.find((item) => item.id === highlight.id)
            const live =
              previous &&
              previous.quote === highlight.quote &&
              previous.text.length > 0 &&
              previous.range.toString() === previous.text &&
              root.contains(previous.range.commonAncestorContainer)
                ? previous.range
                : null
            let range: Range | null = null
            let locatedStart: number | undefined
            let locatedLength: number | undefined
            if (live) {
              range = live
              const offsets = offsetsForRange(rendered, live)
              locatedStart = offsets?.start
              locatedLength = offsets ? offsets.end - offsets.start : undefined
            } else {
              const located = locatePassage(rendered, highlight.quote, {
                start: highlight.start,
                prefix: highlight.prefix ?? '',
                suffix: highlight.suffix ?? '',
              })
              range = located?.range ?? null
              locatedStart = located?.start
              locatedLength = located?.text.length
            }
            if (!range) continue
            if (locatedStart !== undefined && locatedStart !== highlight.start) {
              const context =
                locatedLength === undefined
                  ? { prefix: highlight.prefix ?? '', suffix: highlight.suffix ?? '' }
                  : passageContext(rendered.text, locatedStart, locatedStart + locatedLength)
              anchorUpdates.set(highlight.id, {
                id: highlight.id,
                start: locatedStart,
                prefix: context.prefix,
                suffix: context.suffix,
              })
            }
            painted.push({
              id: highlight.id,
              color: highlight.color,
              range,
              text: range.toString(),
              quote: highlight.quote,
            })
            const ranges = byColor.get(highlight.color) ?? []
            ranges.push(range)
            byColor.set(highlight.color, ranges)
          }
        }
        rangesRef.current = painted
        if (rendered && root) {
          const paintedIds = new Set(painted.map((item) => item.id))
          reportUnlocatable(activeHighlights.filter((item) => !paintedIds.has(item.id)).map((item) => item.id))
        }
        const neededAnchorIds = new Set(anchorUpdates.keys())
        for (const id of [...pendingAnchors.keys()]) {
          if (!neededAnchorIds.has(id)) pendingAnchors.delete(id)
        }
        if (neededAnchorIds.size && onAnchorChangeRef.current) {
          for (const [id, update] of anchorUpdates) {
            if (inFlightAnchors.get(id) === update.start) continue
            pendingAnchors.set(id, update)
          }
        }
        if (!pendingAnchors.size) {
          clearAnchorRetry()
          if (anchorTimer !== undefined) {
            clearTimeout(anchorTimer)
            anchorTimer = undefined
          }
        } else if (onAnchorChangeRef.current) {
          scheduleAnchorWrite()
        }
        for (const { color } of HIGHLIGHT_COLORS) {
          const name = noteHighlightName(color)
          const ranges = byColor.get(color) ?? []
          if (!ranges.length) {
            registry.delete(name)
            continue
          }
          const highlight = new HighlightCtor(...ranges)
          highlight.priority = -1
          registry.set(name, highlight)
        }
      }
      scanRef.current = scan

      const schedule = (delay: number) => {
        clearTimeout(timer)
        timer = setTimeout(scan, delay)
      }
      const observer = new view.MutationObserver(() => schedule(editable ? EDIT_RESCAN_DELAY_MS : RESCAN_DELAY_MS))
      observer.observe(scroller, { childList: true, subtree: true, characterData: true })

      const handleMouseDown = (event: MouseEvent) => {
        const activeElement = view.document.activeElement instanceof HTMLElement ? view.document.activeElement : null
        pressedAt = { x: event.clientX, y: event.clientY, activeElement }
      }
      const handleClick = (event: MouseEvent) => {
        const press = pressedAt
        pressedAt = null
        const target = event.target
        const selection = view.getSelection?.()
        const modifier = event.metaKey || event.altKey || event.ctrlKey || event.shiftKey
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          !(target instanceof Element) ||
          target.closest(INTERACTIVE_SELECTOR) ||
          (selection && !selection.isCollapsed) ||
          (press && Math.hypot(press.x - event.clientX, press.y - event.clientY) > DRAG_DISTANCE_PX) ||
          (editable && !modifier && !allowPlainClick)
        )
          return
        if (timer !== undefined) {
          clearTimeout(timer)
          scan()
        }
        if (
          registryHasHit(
            registry,
            (name) => name === KNOWLEDGE_HIGHLIGHT_NAME || name.startsWith('study-anchor-'),
            event.clientX,
            event.clientY,
          )
        )
          return
        const hit = highlightAt(rangesRef.current, event.clientX, event.clientY)
        if (!hit) return
        const currentFocus = view.document.activeElement instanceof HTMLElement ? view.document.activeElement : null
        const next: ActiveNoteHighlight = {
          id: hit.id,
          anchor: anchorRect(hit.range, event.clientX, event.clientY),
          returnFocus: press?.activeElement ?? currentFocus,
        }
        activeRef.current = next
        setActive(next)
      }
      scroller.addEventListener('mousedown', handleMouseDown)
      scroller.addEventListener('click', handleClick)

      scan()
      return () => {
        disposed = true
        clearTimeout(timer)
        if (anchorTimer !== undefined) clearTimeout(anchorTimer)
        clearAnchorRetry()
        observer.disconnect()
        scroller.removeEventListener('mousedown', handleMouseDown)
        scroller.removeEventListener('click', handleClick)
        scanRef.current = null
        rangesRef.current = []
        pendingAnchors.clear()
        inFlightAnchors.clear()
        clearRegistry()
        onUnlocatableChangeRef.current?.([])
      }
    }, [scrollerRef, rootRef, taskId, editable, allowPlainClick])

    useEffect(() => {
      scanRef.current?.()
    }, [highlights])

    const activeHighlight = active ? highlights.find((highlight) => highlight.id === active.id) : undefined
    if (!active || !activeHighlight) return null
    return createPortal(
      <NoteHighlightPopover
        color={activeHighlight.color}
        anchor={active.anchor}
        onRecolor={async (color) => {
          await onRecolor(activeHighlight.id, color)
        }}
        onDelete={async () => {
          await onDelete(activeHighlight.id)
        }}
        returnFocus={active.returnFocus}
        onClose={closeActive}
      />,
      document.body,
    )
  },
)
