import { useEffect, useId, useRef, type RefObject } from 'react'
import { NOTE_OVERLAY_SELECTOR } from '../../lib/noteOverlay'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import { collectRenderedText, locatePassage, type RenderedText } from './renderedText'
import { KNOWLEDGE_HIGHLIGHT_NAME } from './useKnowledgeHighlights'

interface StudyAnchorsProps {
  roots: readonly VibeBranchNode[]
  scrollerRef?: RefObject<HTMLElement>
  rootRef?: RefObject<HTMLElement>
  iframeRef?: RefObject<HTMLIFrameElement>
  onOpen: (id: string) => void
}

function hits(range: Range, element: Element, event: MouseEvent) {
  if (!range.intersectsNode(element)) return false
  const { clientX: x, clientY: y } = event
  return Array.from(range.getClientRects()).some(
    (box) => box.left <= x && x <= box.right && box.top <= y && y <= box.bottom,
  )
}

/** Reopen a saved branch from its source text without inserting marks into the editable note. */
export function StudyAnchors({ roots, scrollerRef, rootRef, iframeRef, onOpen }: StudyAnchorsProps) {
  const name = 'study-anchor-' + useId().replace(/\W/g, '')
  const open = useRef(onOpen)
  open.current = onOpen

  useEffect(() => {
    const branches = roots.filter((n) => n.parent_id === null && n.anchor_source === 'note' && n.anchor_text.trim())
    if (!branches.length) return
    const frame = iframeRef?.current
    let detach: (() => void) | undefined
    const bind = () => {
      detach?.()
      const surface = frame ? frame.contentDocument?.body : scrollerRef?.current
      const view = surface?.ownerDocument.defaultView
      const registry = view?.CSS?.highlights
      if (!surface || !view?.Highlight || !registry) return
      const style = surface.ownerDocument.createElement('style')
      style.textContent = `::highlight(${name}) {
        text-decoration: underline solid oklch(var(--primary, 0.6 0.1 62) / 0.8);
        background-color: oklch(var(--primary, 0.6 0.1 62) / 0.12);
      }
      ${NOTE_OVERLAY_SELECTOR} *::highlight(${name}) { text-decoration: none; background-color: transparent; }`
      surface.ownerDocument.head.appendChild(style)
      let ranges = new Map<string, { range: Range; text: string }>()
      let timer: number | undefined

      const scan = () => {
        timer = undefined
        const body = frame ? surface : (rootRef?.current ?? surface.querySelector<HTMLElement>('.tiptap'))
        const next: typeof ranges = new Map()
        let rendered: RenderedText | null | undefined
        if (body) {
          for (const branch of branches) {
            // Live ranges track edits before a passage even when nearby words are identical.
            const live = ranges.get(branch.id)
            if (live && body.contains(live.range.commonAncestorContainer) && live.range.toString() === live.text) {
              next.set(branch.id, live)
              continue
            }
            if (rendered === undefined) rendered = collectRenderedText(body)
            const found = rendered && locatePassage(rendered, branch.anchor_text, branch.anchor_start ?? undefined)?.range
            if (found) next.set(branch.id, { range: found, text: found.toString() })
          }
        }
        ranges = next
        if (!ranges.size) return registry.delete(name)
        const highlight = new view.Highlight(...Array.from(ranges.values(), (item) => item.range))
        highlight.priority = -1
        registry.set(name, highlight)
      }

      const observer = new view.MutationObserver(() => {
        view.clearTimeout(timer)
        timer = view.setTimeout(scan, 400)
      })
      observer.observe(surface, { childList: true, subtree: true, characterData: true })
      scan()
      let press: MouseEvent | null = null
      const down = (event: MouseEvent) => {
        press = event
      }
      const click = (event: MouseEvent) => {
        const start = press
        press = null
        const target = event.target
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.altKey ||
          event.ctrlKey ||
          event.shiftKey ||
          !(target instanceof view.Element) ||
          target.closest('a,button,input,textarea,select,summary,[role="button"],[contenteditable="false"]') ||
          view.getSelection()?.isCollapsed === false ||
          (start && Math.hypot(start.clientX - event.clientX, start.clientY - event.clientY) > 4)
        )
          return
        if (timer !== undefined) {
          view.clearTimeout(timer)
          scan()
        }
        const hit = Array.from(ranges).find(([, item]) => hits(item.range, target, event))
        if (!hit) return
        const terms = registry.get(KNOWLEDGE_HIGHLIGHT_NAME)
        if (terms && Array.from(terms).some((range) => range instanceof view.Range && hits(range, target, event)))
          return
        open.current(hit[0])
      }
      surface.addEventListener('mousedown', down)
      surface.addEventListener('click', click)
      detach = () => {
        observer.disconnect()
        view.clearTimeout(timer)
        surface.removeEventListener('mousedown', down)
        surface.removeEventListener('click', click)
        registry.delete(name)
        style.remove()
      }
    }
    frame?.addEventListener('load', bind)
    bind()
    return () => {
      detach?.()
      frame?.removeEventListener('load', bind)
    }
  }, [roots, scrollerRef, rootRef, iframeRef, name])
  return null
}
