import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Panzoom, { type PanzoomObject } from '@panzoom/panzoom'
import { isWide } from './mapLayout'
import {
  ancestorIds, defaultFolds, fitScale, foldableIds, FONT_SIZE, FOLD_SPACE, isNarrowMap, layoutMindMap, READABLE_SCALE,
  type MeasureText, type MindMapLayout, type MindMapNode, type MindMapTree,
} from './mindMap'

type Size = { width: number; height: number }

const MIN_SCALE = 0.2

const estimate: MeasureText = (text) => Array.from(text).reduce((width, c) => width + (isWide(c) ? 13 : 7), 0)

function useMapDimensions() {
  const viewport = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const [size, setSize] = useState<Size>({ width: 0, height: 0 })
  const [measure, setMeasure] = useState<MeasureText>(() => estimate)

  useLayoutEffect(() => {
    const frame = viewport.current
    if (!frame) return
    function resize({ width, height }: Size) {
      setSize((prev) => prev.width === width && prev.height === height ? prev : { width, height })
    }
    resize(frame.getBoundingClientRect())
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(([entry]) => resize(entry.contentRect))
    observer?.observe(frame)

    const context = typeof CanvasRenderingContext2D !== 'undefined' && document.createElement('canvas').getContext('2d')
    if (context) {
      const measureLabels = () => {
        if (!svg.current) return
        context.font = `${FONT_SIZE}px ${getComputedStyle(svg.current).fontFamily}`
        setMeasure(() => (text: string) => context.measureText(text).width)
      }
      measureLabels()
      void document.fonts?.ready.then(measureLabels)
    }
    return () => observer?.disconnect()
  }, [])

  return { viewport, svg, size, measure }
}

function usePanzoom(closeCard: () => void) {
  const canvas = useRef<HTMLDivElement>(null)
  const instance = useRef<PanzoomObject | null>(null)
  const manual = useRef(false)
  const gesture = useRef({ dragged: false, touch: false })

  useLayoutEffect(() => {
    const element = canvas.current
    const frame = element?.parentElement
    if (!element || !frame) return
    const zoom = Panzoom(element, {
      canvas: true, origin: '0 0', minScale: MIN_SCALE, maxScale: 2, cursor: 'grab', overflow: 'clip', noBind: true,
    })
    instance.current = zoom
    let start: PointerEvent | undefined
    const pointers = new Set<number>()
    function drag() {
      if (gesture.current.dragged) return
      gesture.current.dragged = true
      manual.current = true
      closeCard()
    }
    function down(event: PointerEvent) {
      if (event.button !== 0) return
      if (!pointers.size) {
        start = event
        gesture.current = { dragged: false, touch: event.pointerType === 'touch' }
      } else drag()
      pointers.add(event.pointerId)
      zoom.handleDown(event)
    }
    function move(event: PointerEvent) {
      if (!start || !pointers.has(event.pointerId)) return
      if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 4) drag()
      if (gesture.current.dragged) zoom.handleMove(event)
    }
    function up(event: PointerEvent) {
      if (!pointers.delete(event.pointerId)) return
      zoom.handleUp(event)
      if (!pointers.size) start = undefined
    }
    function wheel(event: WheelEvent) {
      event.preventDefault()
      manual.current = true
      closeCard()
      if (event.ctrlKey || event.metaKey) zoom.zoomWithWheel(event)
      else zoom.pan(-event.deltaX / zoom.getScale(), -event.deltaY / zoom.getScale(), { relative: true })
    }

    frame.addEventListener('pointerdown', down)
    document.addEventListener('pointermove', move)
    document.addEventListener('pointerup', up)
    document.addEventListener('pointercancel', up)
    frame.addEventListener('wheel', wheel, { passive: false })
    return () => {
      frame.removeEventListener('pointerdown', down)
      document.removeEventListener('pointermove', move)
      document.removeEventListener('pointerup', up)
      document.removeEventListener('pointercancel', up)
      frame.removeEventListener('wheel', wheel)
      zoom.destroy()
      instance.current = null
    }
  }, [closeCard])

  return { canvas, instance, manual, gesture }
}

function fit(zoom: PanzoomObject, layout: MindMapLayout, size: Size, minimum: number) {
  const ideal = fitScale(layout, size)
  const scale = Math.max(minimum, ideal)
  const x = ideal < minimum ? 0 : (size.width / scale - layout.width) / 2
  const root = layout.nodes[0]
  const space = size.height / scale - layout.height
  const centered = size.height / scale / 2 - (root.y + root.height / 2)
  const y = space >= 0 ? space / 2 : Math.max(space, Math.min(0, centered))
  zoom.zoom(scale)
  zoom.pan(x, y)
}

function correction(start: number, length: number, limit: number) {
  if (start < 0 || length > limit) return -start
  return Math.min(0, limit - length - start)
}

export function useMapView(tree: MindMapTree, highlightedId: string | undefined, closeCard: () => void) {
  const { viewport, svg, size, measure } = useMapDimensions()
  const { canvas, instance, manual, gesture } = usePanzoom(closeCard)
  const [folds, setFolds] = useState<Set<string> | null>(null)
  const anchor = useRef<MindMapNode | null>(null)
  // Fit to window may go below the readable size, and later automatic fits keep that choice.
  const smallest = useRef(READABLE_SCALE)
  const previousHighlight = useRef<string>()
  const dimensions = useMemo(() => ({ tree, size, measure }), [tree, size, measure])
  const previousDimensions = useRef<typeof dimensions>()
  const foldable = useMemo(() => foldableIds(tree), [tree])
  const current = useMemo(() => {
    if (folds) return folds
    const auto = defaultFolds(tree, size, measure)
    if (highlightedId) for (const id of ancestorIds(tree, highlightedId)) auto.delete(id)
    return auto
  }, [tree, size, measure, folds, highlightedId])
  const layout = useMemo(() => layoutMindMap(tree, current, measure, size.width), [tree, current, measure, size.width])
  const visible = useMemo(() => new Map(layout.nodes.map((node) => [node.item.id, node])), [layout])
  const ready = size.width > 0 && size.height > 0

  const reveal = useCallback((node: MindMapNode) => {
    const zoom = instance.current
    if (!zoom || !ready) return
    const { x, y } = zoom.getPan()
    const scale = zoom.getScale()
    const extra = node.item.depth && node.item.children.length ? FOLD_SPACE : 0
    const dx = correction(node.x + x, node.width + extra, size.width / scale)
    const dy = correction(node.y + y, node.height, size.height / scale)
    if (dx || dy) zoom.pan(dx, dy, { relative: true })
  }, [instance, ready, size])

  useLayoutEffect(() => {
    const zoom = instance.current
    if (!zoom) return
    const previous = previousDimensions.current
    if (ready && previous && isNarrowMap(previous.size.width) !== isNarrowMap(size.width)) manual.current = false
    const refit = ready && !manual.current && previous !== dimensions
    if (ready) previousDimensions.current = dimensions
    const before = anchor.current
    anchor.current = null
    const after = before && visible.get(before.item.id)
    if (before && after) zoom.pan(before.x - after.x, before.y - after.y, { relative: true })
    if (refit) fit(zoom, layout, size, smallest.current)

    const target = highlightedId && tree.byId.has(highlightedId) ? highlightedId : undefined
    const changed = previousHighlight.current !== target
    const node = target && visible.get(target)
    if (changed && target && !node) {
      const next = new Set(current)
      for (const id of ancestorIds(tree, target)) next.delete(id)
      setFolds(next)
      return
    }
    previousHighlight.current = target
    if (node && (changed || refit)) reveal(node)
    if (refit) {
      // Panzoom defers its initial pan until after the first scale update.
      const { x, y } = zoom.getPan()
      zoom.setOptions({ startX: x, startY: y })
    }
  }, [instance, dimensions, layout, manual, ready, size, visible, tree, highlightedId, current, reveal])

  function changeFolds(next: Set<string>, node: MindMapNode) {
    manual.current = true
    closeCard()
    anchor.current = node
    setFolds(next)
  }

  function toggle(node: MindMapNode) {
    const next = new Set(current)
    if (node.folded) next.delete(node.item.id)
    else next.add(node.item.id)
    changeFolds(next, node)
  }

  function zoomBy(factor: number) {
    closeCard()
    manual.current = true
    const zoom = instance.current
    if (!zoom) return
    const scale = Math.max(MIN_SCALE, Math.min(2, zoom.getScale() * factor))
    zoom.zoom(scale, { focal: { x: size.width * scale / 2, y: size.height * scale / 2 } })
  }

  function fitWindow() {
    closeCard()
    manual.current = false
    smallest.current = MIN_SCALE
    if (ready && instance.current) fit(instance.current, layout, size, MIN_SCALE)
  }

  const expand = foldable.some((id) => current.has(id))
  const toggleAll = foldable.length
    ? () => changeFolds(new Set(expand ? [] : foldable), layout.nodes[0])
    : undefined

  return { viewport, canvas, svg, gesture, layout, visible, toggle, toggleAll, expand, reveal, zoomBy, fitWindow }
}
