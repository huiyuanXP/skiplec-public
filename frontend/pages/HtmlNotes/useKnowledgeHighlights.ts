import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { apiService } from '../../services/api'
import {
  MAX_KNOWLEDGE_MATCH_CHARS,
  type KnowledgeMatchResult,
  type KnowledgeSuggestion,
  type SuggestionDecisionResult,
} from '../../services/api/knowledgeApi'
import { collectRenderedText, rangeForOffsets, type RenderedText } from './renderedText'

export const KNOWLEDGE_HIGHLIGHT_NAME = 'knowledge-term'
const SUGGESTION_HIGHLIGHT_NAME = 'knowledge-suggestion'
const RESCAN_DELAY_MS = 400
/** Typing keeps mutating the editor; matching waits for a pause instead of following every keystroke. */
const EDIT_RESCAN_DELAY_MS = 1500
/** A click that travels farther than this between press and release is a drag, not a click. */
const DRAG_DISTANCE_PX = 4
const HOVER_DELAY_MS = 300

export interface ActiveKnowledgeTerm {
  pointId: string
  term: string
  suggestion?: KnowledgeSuggestion
  range: Range
  via: 'hover' | 'press' | 'keyboard'
}

type KnowledgeHighlightRange = Omit<ActiveKnowledgeTerm, 'via'> & { start: number }

function matchedRanges({ matches, suggestions }: KnowledgeMatchResult, rendered: RenderedText) {
  const ranges: KnowledgeHighlightRange[] = []
  for (const { point, occurrences } of matches) {
    if (!point.needs_attention) continue
    for (const { start, end } of occurrences) {
      const range = rangeForOffsets(rendered, start, end)
      if (range) ranges.push({ pointId: point.id, term: point.term, range, start })
    }
  }
  if (!suggestions?.length) return ranges

  // Use visible heading text so overlays and hidden headings cannot split a section.
  const sections: number[] = []
  let heading: Element | null = null
  for (const { node, start } of rendered.nodes) {
    const current = node.parentElement?.closest('h2')
    if (current && current !== heading) {
      sections.push(start)
      heading = current
    }
  }
  for (const { suggestion, occurrences } of suggestions) {
    let section = 0
    let painted = -1
    // Readers meet a term in the running text; a heading is marked only when the note's text lacks the term.
    let inHeading: KnowledgeHighlightRange | undefined
    for (const { start, end } of [...occurrences].sort((a, b) => a.start - b.start)) {
      while (section < sections.length && start >= sections[section]) section++
      if (painted === section) continue
      const range = rangeForOffsets(rendered, start, end)
      if (!range) continue
      const hit = { pointId: suggestion.id, term: suggestion.term, suggestion, range, start }
      if (range.startContainer.parentElement?.closest('h1,h2,h3,h4,h5,h6')) {
        inHeading ??= hit
        continue
      }
      painted = section
      ranges.push(hit)
    }
    if (painted < 0 && inHeading) ranges.push(inHeading)
  }
  return ranges
}

/** The occurrence of the same point nearest to `hit`'s text offset, which survives DOM replacement. */
function nearestOccurrence(ranges: KnowledgeHighlightRange[], hit: KnowledgeHighlightRange) {
  return ranges
    .filter((candidate) => candidate.pointId === hit.pointId)
    .sort((a, b) => Math.abs(a.start - hit.start) - Math.abs(b.start - hit.start))[0]
}

type HighlightView = Window & {
  CSS?: { highlights?: Map<string, unknown> }
  Highlight?: new (...ranges: Range[]) => unknown
}

// Both note surfaces paint into a single registry owned by their document.
const surfaces = new WeakMap<Document, Map<HTMLElement, KnowledgeHighlightRange[]>>()

/** The highlighted term under a viewport point, judged by the rectangles its range occupies. */
export function highlightAt<T extends { range: Range }>(ranges: T[], x: number, y: number): T | null {
  const contains = (rect: DOMRect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
  // Many terms share a paragraph. Skip the cost of measuring text fragments outside the pointer's block.
  let previous: Element | null = null
  let outside = false
  for (const hit of ranges) {
    const node = hit.range.commonAncestorContainer
    const container = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
    if (container !== previous) {
      const box = container?.getBoundingClientRect()
      outside = !!box?.width && !!box.height && !contains(box)
      previous = container
    }
    if (!outside && Array.from(hit.range.getClientRects()).some(contains)) return hit
  }
  return null
}

function scrollHorizontally(scroller: HTMLElement, range: Range, rect: DOMRect) {
  const start = range.startContainer
  let container = start.nodeType === Node.ELEMENT_NODE ? (start as Element) : start.parentElement
  while (container) {
    if (container.scrollWidth > container.clientWidth) {
      const box = container.getBoundingClientRect()
      if (rect.left < box.left) container.scrollLeft += rect.left - box.left
      else if (rect.right > box.right) container.scrollLeft += rect.right - box.right
    }
    if (container === scroller) break
    container = container.parentElement
  }
}

function nextTerm(scroller: HTMLElement, ranges: KnowledgeHighlightRange[], current?: Range) {
  const viewport = scroller.getBoundingClientRect()
  const selection = scroller.ownerDocument.getSelection()
  const caret = selection?.rangeCount ? selection.getRangeAt(0) : null
  let target: KnowledgeHighlightRange | undefined
  if (current) {
    target = ranges[ranges.findIndex(({ range }) => range === current) + 1]
  } else if (caret && scroller.contains(caret.startContainer)) {
    // The end offset belongs to the text after the term.
    target = ranges.find(({ range }) => range.compareBoundaryPoints(Range.START_TO_END, caret) > 0)
  } else {
    target = ranges.find(({ range }) => {
      const rect = range.getBoundingClientRect()
      return rect.bottom > viewport.top && rect.top < viewport.bottom
    })
  }
  target ??= ranges[0]
  const rect = target.range.getBoundingClientRect()
  scrollHorizontally(scroller, target.range, rect)
  if (rect.top < viewport.top || rect.bottom > viewport.bottom) {
    scroller.scrollTop += rect.top - viewport.top + (rect.height - viewport.height) / 2
  }
  return target
}

/** Whether the text is within the server's limit, which counts code points (JS length counts UTF-16 units). */
function withinMatchLimit(text: string): boolean {
  if (text.length <= MAX_KNOWLEDGE_MATCH_CHARS) return true
  return Array.from(text).length <= MAX_KNOWLEDGE_MATCH_CHARS
}

/**
 * Highlights the user's knowledge points that still need attention in the rendered note, without
 * editing the document: the server matches the visible text (no model call) and the CSS Custom
 * Highlight API paints the returned ranges.
 */
export function useKnowledgeHighlights(
  scrollerRef: RefObject<HTMLElement>,
  { taskId, editable, rootRef }: { taskId: string; editable: boolean; rootRef?: RefObject<HTMLElement> },
) {
  const [hasHighlights, setHasHighlights] = useState(false)
  const [active, setActive] = useState<ActiveKnowledgeTerm | null>(null)
  const rescan = useRef<(decision?: SuggestionDecisionResult) => void>()
  const rangesRef = useRef<KnowledgeHighlightRange[]>([])
  // Survives effect re-runs: unchanged text reuses the last server answer.
  const lastScanRef = useRef<{ taskId: string; text: string; result: KnowledgeMatchResult } | null>(null)
  const activeHit = useRef<KnowledgeHighlightRange | null>(null)
  const pinned = useRef(false)
  const pending = useRef<{ hit: KnowledgeHighlightRange; timer: ReturnType<typeof setTimeout> } | null>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout>>()
  const cancelOpen = useCallback(() => {
    clearTimeout(pending.current?.timer)
    pending.current = null
  }, [])
  const cancelClose = useCallback(() => {
    clearTimeout(closeTimer.current)
    closeTimer.current = undefined
  }, [])
  const dismiss = useCallback(() => {
    cancelClose()
    activeHit.current = null
    pinned.current = false
    setActive(null)
  }, [cancelClose])
  const close = useCallback(() => {
    cancelOpen()
    dismiss()
  }, [cancelOpen, dismiss])
  const pin = useCallback(() => {
    cancelOpen()
    cancelClose()
    pinned.current = !!activeHit.current
  }, [cancelOpen, cancelClose])
  const open = useCallback(
    (hit: KnowledgeHighlightRange, via: ActiveKnowledgeTerm['via']) => {
      cancelOpen()
      cancelClose()
      activeHit.current = hit
      pinned.current = via !== 'hover'
      setActive({ ...hit, via })
    },
    [cancelOpen, cancelClose],
  )
  const openNext = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller || !rangesRef.current.length) return
    open(nextTerm(scroller, rangesRef.current, activeHit.current?.range), 'keyboard')
  }, [scrollerRef, open])
  const leave = useCallback(() => {
    if (!activeHit.current || pinned.current || closeTimer.current !== undefined) return
    closeTimer.current = setTimeout(close, HOVER_DELAY_MS)
  }, [close])

  const refresh = useCallback((decision?: SuggestionDecisionResult) => {
    lastScanRef.current = null
    rescan.current?.(decision)
  }, [])

  useEffect(() => {
    const scroller = scrollerRef.current
    const view = scroller?.ownerDocument.defaultView as HighlightView | null | undefined
    const registry = view?.CSS?.highlights
    const HighlightCtor = view?.Highlight
    if (!scroller || !registry || !HighlightCtor) return

    let cancelled = false
    const layers = surfaces.get(scroller.ownerDocument) ?? new Map<HTMLElement, KnowledgeHighlightRange[]>()
    surfaces.set(scroller.ownerDocument, layers)
    const paint = () => {
      const all = Array.from(layers.values()).flat()
      for (const name of [KNOWLEDGE_HIGHLIGHT_NAME, SUGGESTION_HIGHLIGHT_NAME]) {
        const hits = all.filter((hit) => !!hit.suggestion === (name === SUGGESTION_HIGHLIGHT_NAME))
        if (hits.length) registry.set(name, new HighlightCtor(...hits.map(({ range }) => range)))
        else registry.delete(name)
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const controller = new AbortController()
    let latestScan = 0

    const updateRanges = (ranges: KnowledgeHighlightRange[]) => {
      ranges.sort((a, b) => a.start - b.start)
      const waiting = pending.current
      if (waiting) {
        const nearest = nearestOccurrence(ranges, waiting.hit)
        if (nearest) waiting.hit = nearest
        else cancelOpen()
      }
      rangesRef.current = ranges
      setHasHighlights(ranges.length > 0)
      layers.set(scroller, ranges)
      paint()
      if (!ranges.length) scroller.removeAttribute('data-over-term')

      // DOM replacement collapses live ranges, so use the original text offset to identify a repeated term.
      const old = activeHit.current
      if (!old) return
      const nearest = nearestOccurrence(ranges, old)
      if (!nearest) return dismiss()
      activeHit.current = nearest
      setActive((active) => active && { ...nearest, via: active.via })
    }

    const scan = async () => {
      const scanId = ++latestScan
      const cached = lastScanRef.current?.taskId === taskId ? lastScanRef.current.result : null
      if (cached?.point_count === 0 && cached.suggestion_count === 0) return
      const root = editable ? scroller.querySelector<HTMLElement>('.tiptap') : (rootRef?.current ?? scroller)
      const rendered = root ? collectRenderedText(root) : null
      if (!rendered || !rendered.text.trim()) return updateRanges([])
      if (!withinMatchLimit(rendered.text)) {
        console.warn(`Knowledge term matching skipped: the note text exceeds ${MAX_KNOWLEDGE_MATCH_CHARS} characters`)
        return updateRanges([])
      }
      let result = cached
      if (!result || lastScanRef.current?.text !== rendered.text) {
        try {
          result = await apiService.matchKnowledgeText(rendered.text, {
            taskId,
            signal: controller.signal,
          })
        } catch (error) {
          if (!cancelled) console.warn('Knowledge term matching failed', error)
          return
        }
        if (cancelled || scanId !== latestScan) return
        lastScanRef.current = { taskId, text: rendered.text, result }
      }
      updateRanges(matchedRanges(result, rendered))
    }

    const schedule = (delay: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => void scan(), delay)
    }
    const observer = new MutationObserver(() => schedule(editable ? EDIT_RESCAN_DELAY_MS : RESCAN_DELAY_MS))
    observer.observe(scroller, { childList: true, subtree: true, characterData: true })

    rescan.current = (decision) => {
      clearTimeout(timer)
      // Keep a confirmed decision visible even if re-matching the rest of the note fails.
      if (decision && decision.state !== 'suggested') {
        updateRanges(rangesRef.current.flatMap((hit) => {
          if (hit.suggestion?.id !== decision.suggestion_id) return [hit]
          return decision.point ? [{ ...hit, term: decision.point.term, suggestion: undefined }] : []
        }))
      }
      void scan()
    }
    schedule(RESCAN_DELAY_MS)
    return () => {
      cancelled = true
      rescan.current = undefined
      controller.abort()
      clearTimeout(timer)
      observer.disconnect()
      cancelOpen()
      scroller.removeAttribute('data-over-term')
      rangesRef.current = []
      layers.delete(scroller)
      paint()
    }
  }, [scrollerRef, rootRef, taskId, editable, cancelOpen, dismiss])

  useEffect(() => {
    const doc = scrollerRef.current?.ownerDocument
    if (!doc) return
    // Returning to the page picks up points whose mastery or review due time changed elsewhere.
    const onVisible = () => {
      if (doc.visibilityState === 'visible') refresh()
    }
    doc.addEventListener('visibilitychange', onVisible)
    return () => doc.removeEventListener('visibilitychange', onVisible)
  }, [scrollerRef, refresh])

  useEffect(() => {
    const scroller = scrollerRef.current
    const doc = scroller?.ownerDocument
    const view = doc?.defaultView
    if (!scroller || !doc || !view) return

    const selecting = () =>
      doc.documentElement.hasAttribute('data-note-tool-drag') || doc.getSelection()?.isCollapsed === false
    let frame: number | undefined
    let pointer: PointerEvent
    const checkPointer = () => {
      frame = undefined
      const hit = highlightAt(rangesRef.current, pointer.clientX, pointer.clientY)
      scroller.toggleAttribute('data-over-term', !!hit)
      if (pinned.current) return
      if (!hit || selecting()) {
        cancelOpen()
        leave()
        return
      }
      cancelClose()
      if (pending.current?.hit === hit) return
      cancelOpen()
      if (activeHit.current === hit) return
      const timer = setTimeout(() => {
        const waiting = pending.current?.hit
        pending.current = null
        if (!waiting || selecting()) return
        // A re-match can move the term; open only while the pointer still rests on it.
        if (highlightAt([waiting], pointer.clientX, pointer.clientY) !== waiting) return
        open(waiting, 'hover')
      }, HOVER_DELAY_MS)
      pending.current = { hit, timer }
    }
    const stopHover = () => {
      if (frame !== undefined) view.cancelAnimationFrame(frame)
      frame = undefined
      cancelOpen()
    }
    const handleMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return
      if (event.buttons) return stopHover()
      pointer = event
      frame ??= view.requestAnimationFrame(checkPointer)
    }
    // A card that resizes can slide over a resting pointer and off again, which sends no pointermove.
    const handleOver = (event: PointerEvent) => {
      if (activeHit.current) handleMove(event)
    }
    const handleLeave = () => {
      stopHover()
      scroller.removeAttribute('data-over-term')
      leave()
    }
    const handleKey = (event: KeyboardEvent) => {
      stopHover()
      if (event.defaultPrevented) return
      if (event.code !== 'KeyK' || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (!rangesRef.current.length || doc.querySelector('[aria-modal="true"]')) return
      event.preventDefault()
      openNext()
    }

    let pressedAt: { x: number; y: number } | null = null
    const handleMouseDown = (event: MouseEvent) => {
      stopHover()
      pressedAt = { x: event.clientX, y: event.clientY }
    }
    // In the editor a click that ends a drag or leaves text selected belongs to editing.
    const isEditingGesture = (event: MouseEvent) => {
      if (!editable) return false
      const selection = doc.getSelection()
      if (selection && !selection.isCollapsed) return true
      return (
        pressedAt !== null && Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y) > DRAG_DISTANCE_PX
      )
    }
    const handleClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || isEditingGesture(event)) return
      if (event.target instanceof view.Element &&
        event.target.closest('a,button,input,textarea,select,summary,[role="button"],[contenteditable="false"]')) return
      const hit = highlightAt(rangesRef.current, event.clientX, event.clientY)
      if (!hit) return
      // Overlapping annotations and branch anchors defer to the term during bubbling.
      event.preventDefault()
      open(hit, 'press')
    }
    const controller = new view.AbortController()
    const { signal } = controller
    scroller.addEventListener('mousedown', handleMouseDown, { signal })
    scroller.addEventListener('click', handleClick, { signal, capture: true })
    scroller.addEventListener('pointermove', handleMove, { signal })
    scroller.addEventListener('pointerover', handleOver, { signal })
    scroller.addEventListener('pointerleave', handleLeave, { signal })
    scroller.addEventListener('pointerdown', stopHover, { signal, capture: true })
    scroller.addEventListener('scroll', handleLeave, { signal, capture: true })
    doc.addEventListener('keydown', handleKey, { signal })
    return () => {
      controller.abort()
      stopHover()
      cancelClose()
    }
  }, [scrollerRef, taskId, editable, cancelOpen, cancelClose, leave, open, openNext])

  useEffect(() => {
    close()
    setHasHighlights(false)
  }, [taskId, close])

  return {
    active,
    hasHighlights,
    close,
    refresh,
    pin,
    openNext,
    // React reports `enter` before the note's native `pointerleave`; `over` follows it and cancels the closing it starts.
    cardHover: { onPointerOver: cancelClose, onPointerLeave: leave },
  }
}
