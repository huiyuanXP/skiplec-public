import { useCallback, useEffect, useState, type RefObject } from 'react'
import { cloneNoteContents, isInNoteOverlay } from '../lib/noteOverlay'

export interface ReadingSelectionRect {
  x: number
  y: number
  top: number
  left: number
  right: number
  bottom: number
  width: number
  height: number
}

export interface ReadingSelectionState {
  rect: ReadingSelectionRect
  text: string
  range: Range
  /** Element that owns the rendered passage (selector body or surface). */
  surface: HTMLElement
  ownerDocument: Document
  /** Element to refocus when the toolbar is dismissed with Escape. */
  focusTarget: HTMLElement | null
}

interface Options {
  root?: RefObject<HTMLElement | null>
  iframe?: RefObject<HTMLIFrameElement | null>
  /** When set, selections must lie inside an element matching this selector. */
  selector?: string
  enabled?: boolean
  /** Rebind listeners when the owning document changes while refs remain the same object. */
  resetKey?: unknown
  /** Treat a media-only range as a selection; readers without image actions disable it. */
  allowImageSelection?: boolean
}

function rectFromDOMRect(rect: DOMRect, frameRect?: DOMRect): ReadingSelectionRect {
  const left = rect.left + (frameRect?.left ?? 0)
  const top = rect.top + (frameRect?.top ?? 0)
  return {
    x: left,
    y: top,
    top,
    left,
    right: left + rect.width,
    bottom: top + rect.height,
    width: rect.width,
    height: rect.height,
  }
}

function sameSelection(current: ReadingSelectionState | null, next: ReadingSelectionState | null): boolean {
  if (!current || !next) return current === next
  return (
    current.text === next.text &&
    current.rect.top === next.rect.top &&
    current.rect.left === next.rect.left &&
    current.rect.width === next.rect.width &&
    current.rect.height === next.rect.height &&
    current.surface === next.surface
  )
}

/**
 * Tracks a non-empty native text selection inside a markdown surface, iframe body, or
 * Vibe Study answer body for the shared floating selection toolbar.
 */
export function useReadingSelection({
  root,
  iframe,
  selector,
  enabled = true,
  resetKey,
  allowImageSelection = true,
}: Options) {
  const [selection, setSelection] = useState<ReadingSelectionState | null>(null)

  useEffect(() => {
    if (!enabled) {
      setSelection(null)
      return
    }
    const frame = iframe?.current ?? null
    const host = root?.current ?? null
    let detach: (() => void) | undefined

    const readSelection = (): ReadingSelectionState | null => {
      const surfaceRoot = frame ? (frame.contentDocument?.body ?? null) : host
      const doc = surfaceRoot?.ownerDocument ?? (frame ? frame.contentDocument : document)
      if (!surfaceRoot || !doc) return null
      const active = doc.getSelection()
      if (!active || active.isCollapsed || active.rangeCount === 0) return null
      let text = active.toString().trim()
      const range = active.getRangeAt(0)
      if (!text) {
        if (!allowImageSelection) return null
        const media = cloneNoteContents(range).querySelector('img')
        if (!media) return null
        text = media.getAttribute('alt')?.trim() || media.getAttribute('title')?.trim() || 'image'
      }
      const container = range.commonAncestorContainer
      const element = container.nodeType === Node.ELEMENT_NODE ? (container as HTMLElement) : container.parentElement
      if (!element || !surfaceRoot.contains(element) || isInNoteOverlay(element)) return null
      const surface = selector ? element.closest<HTMLElement>(selector) : surfaceRoot
      if (!surface || !surfaceRoot.contains(surface) || !surface.contains(element)) return null
      const rects = (
        typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : []
      ).filter((rect) => rect.width > 0 && rect.height > 0)
      const bounding = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null
      const rawRect = rects[rects.length - 1] ?? (bounding && bounding.width > 0 && bounding.height > 0 ? bounding : null)
      const anchorRect =
        rawRect ??
        ({
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
        } as DOMRect)
      const focusTarget = frame
        ? frame
        : host instanceof HTMLElement && host.isConnected
          ? host
          : doc.activeElement instanceof HTMLElement
            ? doc.activeElement
            : null
      return {
        rect: rectFromDOMRect(anchorRect, frame?.getBoundingClientRect()),
        text,
        range: range.cloneRange(),
        surface,
        ownerDocument: doc,
        focusTarget,
      }
    }

    const update = () => {
      const next = readSelection()
      setSelection((current) => (sameSelection(current, next) ? current : next))
    }

    const schedule = () => update()

    const bind = () => {
      detach?.()
      detach = undefined
      const surfaceRoot = frame ? (frame.contentDocument?.body ?? null) : host
      if (!surfaceRoot) return
      const doc = surfaceRoot.ownerDocument
      const handleMouseUp = () => schedule()
      const handleKeyUp = () => schedule()
      const handleSelectionChange = () => schedule()
      const handleScroll = () => schedule()
      doc.addEventListener('selectionchange', handleSelectionChange)
      surfaceRoot.addEventListener('mouseup', handleMouseUp)
      surfaceRoot.addEventListener('keyup', handleKeyUp)
      doc.addEventListener('scroll', handleScroll, true)
      schedule()
      detach = () => {
        doc.removeEventListener('selectionchange', handleSelectionChange)
        surfaceRoot.removeEventListener('mouseup', handleMouseUp)
        surfaceRoot.removeEventListener('keyup', handleKeyUp)
        doc.removeEventListener('scroll', handleScroll, true)
      }
    }

    frame?.addEventListener('load', bind)
    bind()
    const handleResize = () => schedule()
    window.addEventListener('resize', handleResize)
    return () => {
      detach?.()
      frame?.removeEventListener('load', bind)
      window.removeEventListener('resize', handleResize)
    }
  }, [allowImageSelection, enabled, iframe, resetKey, root, selector])

  const clearSelection = useCallback(() => setSelection(null), [])

  return { selection, clearSelection }
}
