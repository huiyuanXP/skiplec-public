import { ContentText } from '@/components/ContentText'
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import Panzoom, { type PanzoomObject } from '@panzoom/panzoom'
import { ChevronLeft, ChevronRight, GitBranch, Maximize2, Minus, Plus, X } from 'lucide-react'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { sanitizeSvg } from '../../lib/sanitizeSvg'
import type { VibeDiagram } from '../../services/api/vibeStudyApi'
import { diagramTopics, positionPins, type DiagramTopic } from './diagramTopics'
import { applyStepVisibility } from './stepVisibility'
import { contentLabel } from '@/lib/contentLabel'
import { blockLanguage, contentLanguage } from '@/lib/contentLanguage'
import { setRuntimeLanguage } from '@/lib/interfaceLanguage'

interface DiagramViewProps {
  guided?: boolean
  diagram: VibeDiagram
  /** Whiteboard page to show (1-based); omitted for a single diagram, which shows everything. */
  page?: number
  children?: ReactNode
  onExplore?: (term: string) => void
  currentTerm?: string
  currentExplanation?: string
  preserveLabels?: boolean
}

/** Preserve authored coordinates. Labels sharing the same baseline and space get one numbered callout. */
function fitDrawing(svg: SVGSVGElement, paged: boolean): string[][] {
  const [x, y, width, height] = (svg.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  const bounds = svg.getBBox()
  if (width > 0 && height > 0 && bounds.width && bounds.height) {
    const pad = Math.min(width, height) * 0.01
    const left = Math.min(x, bounds.x - pad)
    const top = Math.min(y, bounds.y - pad)
    const right = Math.max(x + width, bounds.x + bounds.width + pad)
    const bottom = Math.max(y + height, bounds.y + bounds.height + pad)
    svg.setAttribute('viewBox', [left, top, right - left, bottom - top].join(' '))
  }

  // Steps can intentionally replace each other at the same coordinates.
  if (paged) return []
  const labels = Array.from(svg.querySelectorAll<SVGTextElement>('text[y]:not([dy]):not([rotate])'))
    .filter(
      (el) =>
        !el.childElementCount &&
        el.textContent?.trim() &&
        !el.closest('defs, marker, [transform], [data-step], [data-say]'),
    )
    .map((el) => ({ el, y: el.getAttribute('y') ?? '', box: el.getBBox() }))
    .sort((a, b) => Number(a.y) - Number(b.y) || a.box.x - b.box.x)
  const lines = new Map<string, { right: number; group: SVGTextElement[] }>()
  const collisions: SVGTextElement[][] = []
  for (const { el, y, box } of labels) {
    const last = lines.get(y)
    const right = box.x + box.width
    if (!last || last.right <= box.x) {
      lines.set(y, { right, group: [el] })
    } else {
      if (last.group.length === 1) collisions.push(last.group)
      last.group.push(el)
      last.right = Math.max(last.right, right)
    }
  }
  return collisions.map((group, index) =>
    group.map((el, i) => {
      const text = el.textContent ?? ''
      el.textContent = i === 0 ? '[' + (index + 1) + ']' : ''
      return text
    }),
  )
}

function useDrawing(
  { diagram, page, currentTerm, currentExplanation, onExplore, preserveLabels, guided }: DiagramViewProps,
  enlarged = false,
  onEnlarge?: () => void,
) {
  const scope = `vs${useId().replace(/\W/g, '')}`
  const markup = useMemo(() => sanitizeSvg(diagram.svg, scope), [diagram.svg, scope])
  const rootRef = useRef<HTMLSpanElement>(null)

  const [labels, setLabels] = useState<string[][]>([])
  const [topics, setTopics] = useState<DiagramTopic[]>([])
  const [layout, setLayout] = useState<ReturnType<typeof positionPins>>(null)
  const [hovered, setHovered] = useState('')
  const gesture = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const [index, setIndex] = useState(0)
  const topic = guided && !enlarged && topics.length > 1 ? topics[index] : undefined
  const focusTerm = currentTerm || topic?.term
  const interactive = !!onExplore
  const paged = page !== undefined
  const { t } = useTranslation()

  useLayoutEffect(() => {
    setLabels([])
    const root = rootRef.current
    const svg = root?.querySelector('svg')
    if (!root || !svg) return
    // Measure in the same face that will draw each label, including in the enlarged view.
    const labels = Array.from(svg.querySelectorAll('text'))
    const language = contentLanguage(labels.map((label) => label.textContent).join('\n'))
    setRuntimeLanguage(svg, language)
    for (const label of labels) setRuntimeLanguage(label, blockLanguage(label.textContent ?? '', language))
    if (typeof svg.getBBox !== 'function') return
    // Hidden panels and native dialogs acquire their first measurable frame only when shown.
    if (typeof ResizeObserver === 'undefined') {
      setLabels(fitDrawing(svg, paged))
      return
    }
    const observer = new ResizeObserver(([entry]) => {
      if (!entry?.contentRect.width) return
      observer.disconnect()
      setLabels(fitDrawing(svg, paged))
    })
    observer.observe(root)
    return () => observer.disconnect()
  }, [markup, paged])

  useLayoutEffect(() => {
    const root = rootRef.current
    const svg = root?.querySelector('svg')
    setTopics([])
    setLayout(null)
    setHovered('')
    setIndex(0)
    if (!root || !svg) return
    if (page !== undefined) applyStepVisibility(root, page)
    if (!interactive) return
    const entries = diagramTopics(svg, currentTerm?.trim())
    setTopics(entries)
    if (
      preserveLabels ||
      enlarged ||
      svg.getAttribute('data-layout') === 'concept-map' ||
      typeof ResizeObserver === 'undefined'
    ) {
      return
    }
    const observer = new ResizeObserver(() => setLayout(positionPins(svg, entries)))
    observer.observe(root)
    return () => observer.disconnect()
  }, [markup, interactive, enlarged, page, currentTerm, preserveLabels])

  const topicActions = (term: string) => ({
    onClick: () => onExplore?.(term),
    onFocus: () => setHovered(term),
    onBlur: () => setHovered(''),
    onPointerEnter: () => setHovered(term),
    onPointerLeave: () => setHovered(''),
  })
  const compact = !!layout
  const fallback = paged ? currentExplanation : diagram.title || diagram.alt
  const legend = !layout?.named && onExplore && (topics.length > 0 || !!fallback) && (
    <div
      className={cn('flex flex-wrap gap-1.5', enlarged ? 'max-h-[20dvh] shrink-0 overflow-y-auto px-3 py-2' : 'pt-2')}
      role="group"
      aria-label={t('Explore concepts')}
    >
      {!topics.length && fallback && (
        <button
          type="button"
          className={cn(
            controlBandButton,
            'h-auto min-h-8 w-auto gap-1.5 bg-foreground/[0.05] px-2 text-left text-[13px]',
          )}
          onClick={() => onExplore(fallback)}
        >
          <GitBranch aria-hidden="true" />
          {paged ? t('Ask about this step') : t('Ask about this diagram')}
        </button>
      )}
      {topics.map(({ term, hint }, index) => (
        <Tooltip key={term} hint={hint}>
          <button
            type="button"
            aria-label={t('Explore {{term}}', { term })}
            {...topicActions(term)}
            data-active={term === (hovered || focusTerm)}
            className={cn(
              controlBandButton,
              'h-auto min-h-8 w-auto max-w-full gap-1.5 rounded-lg bg-foreground/[0.04] px-2 py-1 text-left text-[13px] leading-5 ring-1 ring-inset ring-border',
            )}
          >
            {compact && <span className="font-mono text-xs font-semibold text-muted-foreground">{index + 1}</span>}
            <span {...contentLabel(term)} className="min-w-0 break-words">
              {term}
            </span>
            <GitBranch className="shrink-0 opacity-60" aria-hidden="true" />
          </button>
        </Tooltip>
      ))}
    </div>
  )
  const captions = !compact && labels.length > 0 && (
    <ol
      aria-label={t('Diagram labels')}
      className={cn(
        'space-y-2 break-words text-sm text-foreground/85',
        enlarged ? 'max-h-[28dvh] shrink-0 overflow-y-auto border-t border-border px-4 py-3' : 'mt-2 text-xs',
      )}
    >
      {labels.map((texts, index) => (
        <li key={index} className="flex gap-2">
          <span className="shrink-0 font-medium tabular-nums">[{index + 1}]</span>
          <span {...contentLabel(texts.join('\n'))} className="whitespace-pre-line">
            <ContentText text={texts.join('\n')} />
          </span>
        </li>
      ))}
    </ol>
  )
  const drawing = markup && (
    <div className={enlarged ? 'h-full w-full' : 'overflow-hidden p-2'}>
      <div className="relative h-full" style={layout?.inset ? { marginTop: -layout.inset } : undefined}>
        <span
          ref={rootRef}
          role="img"
          aria-label={diagram.alt || diagram.title}
          data-testid="vibe-diagram"
          data-pins={compact || undefined}
          onPointerDownCapture={(e) => {
            gesture.current = { x: e.clientX, y: e.clientY, moved: e.isPrimary === false }
          }}
          onPointerMoveCapture={(e) => {
            const down = gesture.current
            if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) down.moved = true
          }}
          onPointerCancelCapture={() => {
            if (gesture.current) gesture.current.moved = true
          }}
          onClick={(e) => {
            if (gesture.current?.moved || (e.target as Element).closest('[aria-hidden="true"]')) return
            const hit = (e.target as Element).closest('[data-vs-topic]')
            const term = hit?.getAttribute('data-vs-topic')
            if (term && onExplore) onExplore(term)
            else onEnlarge?.()
          }}
          className={cn(
            'vibe-diagram block',
            enlarged ? 'h-full w-full [&>svg]:!h-full' : 'cursor-zoom-in overflow-hidden',
          )}
          dangerouslySetInnerHTML={{ __html: markup }}
        />
        {layout?.pins.map((pin, index) => {
          const term = topics[index]?.term
          if (!pin || !term || !onExplore) return null
          return (
            <Tooltip key={term}>
              <button
                {...contentLabel(layout.named ? term : undefined)}
                type="button"
                style={pin}
                aria-label={
                  layout.named
                    ? t('Explore {{term}}', { term })
                    : t('Diagram point {{index}} · {{term}}', { index: index + 1, term })
                }
                {...topicActions(term)}
                className={cn(
                  'font-sans absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-card bg-foreground text-xs font-medium tabular-nums text-background shadow-sm transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring',
                  layout.named &&
                    'whitespace-nowrap overflow-hidden rounded-md border border-foreground/25 bg-card text-foreground hover:scale-100',
                  term === (hovered || focusTerm) && 'bg-foreground text-background ring-2 ring-primary',
                )}
              >
                {layout.named ? term : index + 1}
              </button>
            </Tooltip>
          )
        })}
      </div>
    </div>
  )
  const guide = topic && onExplore && (
    <div className="space-y-2 border-t border-border p-3">
      <div className="flex items-center gap-1.5">
        <Tooltip>
          <button
            type="button"
            className={controlBandButton}
            disabled={index === 0}
            onClick={() => setIndex(index - 1)}
            aria-label={t('Previous concept')}
          >
            <ChevronLeft aria-hidden="true" />
          </button>
        </Tooltip>
        <div className="min-w-0 flex-1 text-center" aria-live="polite">
          <div className="text-xs tabular-nums text-muted-foreground">
            {t('Concept {{current}} of {{total}}', { current: index + 1, total: topics.length })}
          </div>
          <div {...contentLabel(topic.term)} className="break-words text-sm font-semibold">
            {topic.term}
          </div>
        </div>
        <Tooltip>
          <button
            type="button"
            className={controlBandButton}
            disabled={index + 1 === topics.length}
            onClick={() => setIndex(index + 1)}
            aria-label={t('Next concept')}
          >
            <ChevronRight aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
      {topic.hint && (
        <p
          {...contentLabel(topic.hint)}
          data-study-summary
          className="break-words text-sm leading-relaxed text-foreground/80"
        >
          {topic.hint}
        </p>
      )}
      <button
        type="button"
        className={cn(controlBandButton, 'w-full gap-1.5 bg-foreground/[0.06] text-sm font-medium')}
        onClick={() => onExplore(topic.term)}
      >
        <GitBranch aria-hidden="true" />
        {t('Study this concept')}
      </button>
    </div>
  )
  return { drawing, captions, legend, guide, named: layout?.named }
}

const MAX_SCALE = 8

function DiagramReader({ onClose, ...props }: DiagramViewProps & { onClose: () => void }) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const panzoom = useRef<PanzoomObject | null>(null)
  const [scale, setScale] = useState(1)
  const { drawing, captions, legend } = useDrawing(
    {
      ...props,
      onExplore:
        props.onExplore &&
        ((term) => {
          close()
          props.onExplore?.(term)
        }),
    },
    true,
  )
  const title = props.diagram.title || props.diagram.alt || t('Diagram')

  useLayoutEffect(() => {
    const modal = dialog.current
    const element = canvas.current
    if (!modal || !element) return
    // The top layer keeps the reader outside the panel's clipping and traps focus inside it.
    modal.showModal()
    const zoom = Panzoom(element, { minScale: 1, maxScale: MAX_SCALE, contain: 'outside', panOnlyWhenZoomed: true })
    panzoom.current = zoom
    const update = () => setScale(zoom.getScale())
    const wheel = (event: WheelEvent) => zoom.zoomWithWheel(event)
    element.addEventListener('panzoomchange', update)
    element.addEventListener('wheel', wheel, { passive: false })
    return () => {
      element.removeEventListener('panzoomchange', update)
      element.removeEventListener('wheel', wheel)
      zoom.destroy()
      panzoom.current = null
      modal.close()
    }
  }, [])

  function close() {
    dialog.current?.close()
    onClose()
  }

  return (
    <dialog
      ref={dialog}
      aria-label={title}
      className="m-auto h-[92dvh] max-h-none w-[96vw] max-w-6xl overflow-hidden rounded-2xl bg-card p-0 text-foreground shadow-lg ring-1 ring-border backdrop:bg-black/60"
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          event.preventDefault()
          close()
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div className="flex h-full flex-col">
        <div className="flex items-center gap-1 border-b border-border px-2 py-2 sm:px-4">
          <h2
            {...contentLabel(title)}
            className="min-w-0 flex-1 truncate font-serif text-sm font-medium sm:text-base"
            title={title}
          >
            {title}
          </h2>
          <Tooltip>
            <button
              type="button"
              className={cn(controlBandButton, 'order-last ml-1')}
              aria-label={t('Close')}
              onClick={close}
            >
              <X aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="button"
              className={controlBandButton}
              aria-label={t('Zoom out')}
              disabled={scale <= 1}
              onClick={() => panzoom.current?.zoomOut()}
            >
              <Minus aria-hidden="true" />
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="button"
              className={cn(controlBandButton, 'w-12 text-xs tabular-nums')}
              aria-label={t('Fit diagram')}
              onClick={() => panzoom.current?.reset()}
            >
              {Math.round(scale * 100)}%
            </button>
          </Tooltip>
          <Tooltip>
            <button
              type="button"
              className={controlBandButton}
              aria-label={t('Zoom in')}
              disabled={scale >= MAX_SCALE}
              onClick={() => panzoom.current?.zoomIn()}
            >
              <Plus aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <div ref={canvas} className="h-full w-full select-none p-2 sm:p-5">
            {drawing}
          </div>
        </div>
        {captions}
        {legend}
        {props.children && (
          <div className="shrink-0 border-t border-border px-3 py-2">
            <div className="mx-auto max-w-2xl">{props.children}</div>
          </div>
        )}
      </div>
    </dialog>
  )
}

export function DiagramView(props: DiagramViewProps): JSX.Element {
  const { t } = useTranslation()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const { drawing, captions, legend, guide, named } = useDrawing(props, false, () => setOpen(true))

  return (
    <>
      {drawing ? (
        <div className="overflow-hidden rounded-xl bg-card ring-1 ring-inset ring-border">
          <Tooltip>
            <button
              ref={trigger}
              type="button"
              className="group flex w-full cursor-zoom-in items-center gap-2 rounded-lg px-3 pt-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-foreground/40"
              aria-label={t('Enlarge diagram')}
              aria-haspopup="dialog"
              onClick={() => setOpen(true)}
            >
              <span
                {...contentLabel(props.diagram.title)}
                className="min-w-0 flex-1 break-words text-sm font-medium leading-5"
              >
                {props.diagram.title || t('Enlarge diagram')}
              </span>
              <Maximize2
                className="size-4 shrink-0 text-muted-foreground group-hover:text-foreground"
                aria-hidden="true"
              />
            </button>
          </Tooltip>
          {drawing}
          {named && !guide && (
            <p className="flex items-center gap-1.5 px-3 pb-2.5 text-xs text-muted-foreground">
              <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
              {t('Explore concepts')}
            </p>
          )}
          {(captions || legend) && (
            <div className="px-2 pb-2">
              {captions}
              {legend}
            </div>
          )}
          {guide}
          {props.children && <div className="space-y-2 border-t border-border p-2.5">{props.children}</div>}
        </div>
      ) : (
        <>
          <p role="alert" className="rounded-lg bg-foreground/[0.04] p-3 text-sm text-muted-foreground">
            {t('The diagram could not be shown.')}
          </p>
          {props.children}
        </>
      )}
      {open && drawing && (
        <DiagramReader
          {...props}
          onClose={() => {
            setOpen(false)
            trigger.current?.focus({ preventScroll: true })
          }}
        />
      )}
    </>
  )
}
