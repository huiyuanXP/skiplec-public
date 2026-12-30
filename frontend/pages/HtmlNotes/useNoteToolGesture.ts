import { useEffect, useRef, useState, type RefObject } from 'react'
import type { ReadingActionId } from '../../lib/actions/types'
import { isInNoteOverlay } from '../../lib/noteOverlay'
import { blocksInBox, boxBetween, type SelectionBox } from './noteBlockSelection'
import { rangesBetween } from './noteDragRanges'
import { besideNoteText, textPositionAt, type TextPosition } from './noteGestureRange'

/** Tools that act on whole blocks: a tap picks one, a drawn box every block it reaches. */
const BLOCK_TOOLS: ReadonlySet<ReadingActionId> = new Set(['ask-vibe'])

/** Pointer travel below this is a tap on one block rather than a drawn box. */
const TAP_SLOP = 4
const isTap = (box: SelectionBox) => Math.max(box.right - box.left, box.bottom - box.top) < TAP_SLOP

/** How near an edge a held drag already makes the browser scroll towards it. */
const DRAG_SCROLL_BELT = 20

/** Floating scrollbars (the macOS default) take no room and reach this far in over the content. */
const FLOATING_SCROLLBAR_REACH = 16

/**
 * Whether a press at the event's coordinates lands on `element`'s scrollbar: past its client area
 * when the bar takes room, or within reach of that edge when it floats over the content.
 */
function onScrollbar(event: MouseEvent, element: Element): boolean {
  const style = getComputedStyle(element)
  if (style.scrollbarWidth === 'none') return false
  const rect = element.getBoundingClientRect()
  const scrolls = /auto|scroll/
  const borderX = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0)
  const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
  // A scrollbar that takes room sits outside the client area; a floating one lies over the content.
  const takesRoom = (vertical: boolean) =>
    element instanceof HTMLElement &&
    (vertical
      ? element.offsetWidth > element.clientWidth + borderX
      : element.offsetHeight > element.clientHeight + borderY)
  const reach = (content: number, client: number, vertical: boolean) =>
    content > client && !takesRoom(vertical) ? FLOATING_SCROLLBAR_REACH : 0
  const top = rect.top + element.clientTop
  const bottom = top + element.clientHeight
  const left = rect.left + element.clientLeft
  const right = left + element.clientWidth
  const verticalScrollbar =
    scrolls.test(style.overflowY) &&
    element.clientWidth > 0 &&
    event.clientX >= right - reach(element.scrollHeight, element.clientHeight, true) &&
    event.clientX <= rect.right &&
    event.clientY >= top &&
    event.clientY <= bottom
  const horizontalScrollbar =
    scrolls.test(style.overflowX) &&
    element.clientHeight > 0 &&
    event.clientY >= bottom - reach(element.scrollWidth, element.clientWidth, false) &&
    event.clientY <= rect.bottom &&
    event.clientX >= left &&
    event.clientX <= right
  return verticalScrollbar || horizontalScrollbar
}

/**
 * A floating scrollbar lies over the content, so its press can target a child of the scroll container.
 * Check the target and every scrollable ancestor up to the note surface for its scrollbar hit area.
 */
function onScrollbarUnder(event: MouseEvent, target: Node, surface: HTMLElement): boolean {
  let element: Element | null = target instanceof Element ? target : target.parentElement
  while (element && surface.contains(element)) {
    if (onScrollbar(event, element)) return true
    element = element.parentElement
  }
  return false
}

/** The text tool drag as it is painted: exactly the range the tool will act on. */
const PAINT_NAME = 'note-tool-selection'
/** Set on the root element while the paint stands in for the browser's own drag selection. */
const PAINT_ATTRIBUTE = 'data-note-tool-drag'

const paintRegistry = () => (typeof CSS !== 'undefined' && typeof Highlight === 'function' ? CSS.highlights : undefined)

/** The ranges are worked out after the drag is marked, so chrome that steps aside is already out of the way. */
function paintDrag(covered: () => Range[] | null) {
  const registry = paintRegistry()
  if (!registry) return
  document.documentElement.setAttribute(PAINT_ATTRIBUTE, '')
  const ranges = covered()
  if (!ranges?.length) {
    registry.delete(PAINT_NAME)
    return
  }
  const highlight = new Highlight(...ranges)
  // Above the stored highlights and knowledge terms it runs over.
  highlight.priority = 10
  registry.set(PAINT_NAME, highlight)
}

function clearPaint() {
  paintRegistry()?.delete(PAINT_NAME)
  document.documentElement.removeAttribute(PAINT_ATTRIBUTE)
}

export interface NoteBlockMarqueeState {
  /** The note surface in viewport coordinates; the overlay is clipped to it. */
  frame: SelectionBox
  box: SelectionBox
  blocks: SelectionBox[]
}

interface NoteToolGestureOptions {
  surfaceRef: RefObject<HTMLElement>
  /** The note body inside the surface: the editor root or the rendered Markdown. */
  getBody: () => HTMLElement | null
  activeTool: ReadingActionId
  enabled: boolean
  /** A change abandons the gesture in progress. */
  resetKey: unknown
  /** A boxing gesture began. */
  onBoxStart: () => void
  /** A mouse or pen drag with a text tool ended on `end`, covering `ranges`. */
  onDrag: (ranges: Range[], end: TextPosition) => void
  /** A press that stayed put (double or Shift click) or a touch ended; the DOM selection holds what it picked. */
  onSelection: () => void
  onBlocks: (blocks: HTMLElement[]) => void
  /** A gesture abandoned with Escape, or a drag that covers no note text, was released. */
  onCancel: () => void
}

/**
 * Applies the armed note tool to one pointer gesture on the note body. The listeners are native, so
 * events from portals rendered by the panel (the floating toolbar) never reach them, and the release
 * is heard on the document wherever the pointer ends up. Ask Vibe boxes whole blocks; every other tool
 * acts on text: a drag on the text between its two ends, anything else on the DOM selection.
 * `dragging` is true while a text drag is in progress.
 */
export function useNoteToolGesture(options: NoteToolGestureOptions): {
  marquee: NoteBlockMarqueeState | null
  dragging: boolean
} {
  const latest = useRef(options)
  latest.current = options
  const { activeTool, enabled, resetKey } = options
  const [marquee, setMarquee] = useState<NoteBlockMarqueeState | null>(null)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    if (!enabled || activeTool === 'select') return
    const boxing = BLOCK_TOOLS.has(activeTool)

    /** True for the body and the blank space around it, false for buttons, scrollbars and chrome beside it. */
    const onBody = (event: MouseEvent): boolean => {
      const surface = latest.current.surfaceRef.current
      const body = latest.current.getBody()
      const target = event.target
      if (!surface || !body || !(target instanceof Node) || !surface.contains(target)) return false
      // A control drawn over the note (a Quick Check card) keeps its own mouse behaviour.
      if (isInNoteOverlay(target)) return false
      if (target instanceof Element) {
        // A wide table scrolls through its own bar element.
        if (target.closest('button, .mineru-table-scrollbar')) return false
      }
      if (onScrollbarUnder(event, target, surface)) return false
      return body.contains(target) || target.contains(body)
    }

    let release: (() => void) | undefined
    /** Drops a gesture whose release can no longer be read as the end of the drag the reader made. */
    let abandon: (() => void) | undefined
    let pending: number | undefined
    let tapped = false
    /** A text gesture ended: the click that follows its release still belongs to it. */
    let released = false

    const pick = (box: SelectionBox) => {
      const body = latest.current.getBody()
      const blocks = body ? blocksInBox(body, box) : []
      if (blocks.length) latest.current.onBlocks(blocks)
    }

    const start = (down: PointerEvent) => {
      const surface = latest.current.surfaceRef.current
      tapped = false
      if (release) {
        // A second finger leaves the first one's gesture alone. A new primary press means that
        // gesture's release was lost: it must not finish from where it started.
        if (down.isPrimary === false) return
        abandon?.()
      }
      released = false
      if (down.button !== 0 || !surface || !onBody(down)) return
      const touch = down.pointerType === 'touch'
      let cancelled = false
      let drawn = false
      let client = { x: down.clientX, y: down.clientY }
      // The origin is kept in content coordinates so the box follows the note while it scrolls.
      const origin = { x: down.clientX + surface.scrollLeft, y: down.clientY + surface.scrollTop }
      const from = () => ({ x: origin.x - surface.scrollLeft, y: origin.y - surface.scrollTop })
      const box = () => boxBetween(from(), client)
      // The moving corner stays in the visible note, so the box only reaches content the reader has seen.
      const withinNote = ({ clientX, clientY }: PointerEvent) => {
        const rect = surface.getBoundingClientRect()
        const left = rect.left + surface.clientLeft
        const top = rect.top + surface.clientTop
        return {
          x: Math.min(Math.max(clientX, left), left + surface.clientWidth),
          y: Math.min(Math.max(clientY, top), top + surface.clientHeight),
        }
      }

      // Read at the press, so scrolling under a held pointer keeps the drag anchored to its first character.
      const startBody = latest.current.getBody()
      const anchor = !boxing && !touch && startBody ? textPositionAt(surface, startBody, client) : null
      const covered = (): { ranges: Range[]; end: TextPosition } | null => {
        const body = latest.current.getBody()
        if (!body || !anchor || besideNoteText(body, from(), client)) return null
        const end = textPositionAt(surface, body, client)
        if (!end) return null
        const ranges = rangesBetween(body, anchor, end)
        return ranges.length ? { ranges, end } : null
      }

      /**
       * A wide table lets the note scroll sideways, so a drag held past the right edge can carry the end of
       * its line, or the whole text column, out of view. The drag still ends beyond the end of its line: the
       * column comes back to where the press found it. Returns whether it did.
       */
      const bringTextBack = () => {
        const pressedAtLeft = origin.x - down.clientX
        const { right } = surface.getBoundingClientRect()
        if (client.x < right - DRAG_SCROLL_BELT || surface.scrollLeft === pressedAtLeft) return false
        surface.scrollLeft = pressedAtLeft
        return true
      }

      const draw = () => {
        const body = latest.current.getBody()
        if (touch || cancelled || !body) return
        const current = box()
        drawn ||= !isTap(current)
        if (!drawn) return
        if (!boxing) {
          setDragging(true)
          paintDrag(() => covered()?.ranges ?? null)
          return
        }
        setMarquee({
          frame: surface.getBoundingClientRect(),
          box: current,
          blocks: blocksInBox(body, current).map((block) => block.getBoundingClientRect()),
        })
      }
      const move = (event: PointerEvent) => {
        if (event.pointerId !== down.pointerId) return
        // The primary button is up and no release said so (another button held, or the event was lost).
        if (!(event.buttons & 1)) {
          abandon?.()
          return
        }
        client = boxing ? withinNote(event) : { x: event.clientX, y: event.clientY }
        draw()
      }
      const up = (event: PointerEvent) => {
        if (event.pointerId !== down.pointerId) return
        client = boxing ? withinNote(event) : { x: event.clientX, y: event.clientY }
        const current = box()
        drawn ||= !touch && !isTap(current)
        const dragged = !boxing && drawn && !cancelled
        let drag = dragged ? covered() : null
        // What the drag covers where it ended is what was painted; only an empty cover looks further.
        if (dragged && !drag && bringTextBack()) drag = covered()
        release?.()
        if (cancelled) {
          clearPaint()
          pending = window.setTimeout(() => latest.current.onCancel())
          return
        }
        if (!boxing) {
          // The browser and the editor settle their selection in the events that follow this one.
          pending = window.setTimeout(() => {
            clearPaint()
            if (!drawn) latest.current.onSelection()
            else if (drag) latest.current.onDrag(drag.ranges, drag.end)
            else latest.current.onCancel()
          })
          return
        }
        // A tap picks on its click: a touch click is dispatched after the release, and would land on
        // whatever the pick opens (the mobile sheet's backdrop) and close it.
        tapped = touch || isTap(current)
        if (!tapped) pick(current)
      }
      const abort = () => {
        release?.()
        clearPaint()
      }
      const pointerCancel = (event: PointerEvent) => {
        if (event.pointerId === down.pointerId) abort()
      }
      abandon = () => {
        abort()
        latest.current.onCancel()
      }
      // A context menu takes the release with it. A touch long press raises one too, and keeps its release.
      const menu = () => {
        if (!touch) abandon?.()
      }
      const escape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        if (cancelled) return
        cancelled = true
        setMarquee(null)
        // Nothing will be processed, so nothing shows as selected for the rest of the press.
        if (!boxing && !touch) paintDrag(() => null)
      }

      document.addEventListener('pointermove', move)
      document.addEventListener('pointerup', up)
      document.addEventListener('pointercancel', pointerCancel)
      document.addEventListener('contextmenu', menu, true)
      window.addEventListener('keydown', escape, true)
      // Capture also hears the note's own scrollers (wide tables, code blocks).
      surface.addEventListener('scroll', draw, true)
      release = () => {
        release = undefined
        abandon = undefined
        released = !boxing && (drawn || cancelled)
        document.removeEventListener('pointermove', move)
        document.removeEventListener('pointerup', up)
        document.removeEventListener('pointercancel', pointerCancel)
        document.removeEventListener('contextmenu', menu, true)
        window.removeEventListener('keydown', escape, true)
        surface.removeEventListener('scroll', draw, true)
        setMarquee(null)
        setDragging(false)
      }
      if (boxing) latest.current.onBoxStart()
    }

    // While boxing, the body's own mouse behaviour (caret, links, citations, image preview,
    // highlight popovers, drag and drop) stays quiet. A text tool stops drag and drop (a drag
    // that starts on selected text is a new gesture, never a move of that text) and the one click
    // that follows the release of a drag or a cancelled gesture; a plain click stays.
    const swallow = (event: MouseEvent) => {
      // A click without a pointer (keyboard activation of a citation) keeps working.
      if (event.type === 'click' && event.detail === 0) return
      if (event.button !== 0 || !onBody(event)) return
      if (!boxing && event.type === 'click') {
        if (!released) return
        released = false
      }
      event.preventDefault()
      // The press still bubbles so open menus see it as outside; ProseMirror skips prevented events.
      if (event.type !== 'mousedown') event.stopPropagation()
      if (event.type === 'click' && tapped) {
        tapped = false
        const at = { x: event.clientX, y: event.clientY }
        pick(boxBetween(at, at))
      }
    }
    const swallowed = boxing ? (['mousedown', 'click', 'dragstart'] as const) : (['click', 'dragstart'] as const)

    document.addEventListener('pointerdown', start)
    for (const type of swallowed) document.addEventListener(type, swallow, true)
    return () => {
      document.removeEventListener('pointerdown', start)
      for (const type of swallowed) document.removeEventListener(type, swallow, true)
      release?.()
      window.clearTimeout(pending)
      clearPaint()
    }
  }, [activeTool, enabled, resetKey])

  return { marquee, dragging }
}
