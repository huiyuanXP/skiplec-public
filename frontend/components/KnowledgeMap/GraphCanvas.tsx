import { useEffect, useId, useRef, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { truncateLabel, type GraphLayout, type LayoutEdge, type LayoutNode, type NodeTone } from './mapLayout'
import { RELATION_STROKE, relationMarkerProps, RelationMarkers } from './relationStrokes'
import { relationOrigin, relationSentence } from './relationText'
import { contentLabel } from '@/lib/contentLabel'

interface GraphCanvasProps {
  layout: GraphLayout
  /** Accessible name of the whole graph. */
  label: string
  /** The node `node=` names; drawn with a strong outline and scrolled into view. */
  highlightedId?: string
  /** Click or Enter/Space on a node. */
  onActivate: (node: LayoutNode) => void
  className?: string
}

const SURFACE: Record<NodeTone, string> = {
  root: 'fill-foreground stroke-foreground',
  section: 'fill-foreground/[0.06] stroke-foreground/25',
  new: 'fill-card stroke-foreground/35',
  reviewed: 'fill-foreground/[0.12] stroke-foreground/35',
  unmet: 'fill-card stroke-destructive/60 [stroke-dasharray:4_3]',
  note: 'fill-foreground/[0.06] stroke-foreground/25',
  course: 'fill-card stroke-foreground/35',
  user: 'fill-foreground stroke-foreground',
}

const TEXT: Record<NodeTone, string> = {
  root: 'fill-background',
  section: 'fill-foreground/80',
  new: 'fill-foreground',
  reviewed: 'fill-foreground',
  unmet: 'fill-foreground/80',
  note: 'fill-foreground/80',
  course: 'fill-foreground',
  user: 'fill-background',
}

const MASTERY_INSET = 8
const GLYPH_WIDTH = 6.4

/** How many label units fit on a node beside its padding and badge. */
function labelUnits(node: LayoutNode): number {
  return Math.floor((node.width - 20 - (node.badge ? 26 : 0)) / GLYPH_WIDTH)
}

/**
 * An interactive SVG of a laid-out graph: nodes are buttons; relations are drawn by kind and, between
 * knowledge points, named with their source.
 */
export function GraphCanvas({ layout, label, highlightedId, onActivate, className }: GraphCanvasProps): JSX.Element {
  const { t } = useTranslation()
  const markerId = useId()
  const scrollerRef = useRef<HTMLDivElement>(null)

  // Bring the highlighted node into the visible part of the scroll area.
  useEffect(() => {
    const scroller = scrollerRef.current
    const node = layout.nodes.find((candidate) => candidate.id === highlightedId)
    if (!scroller || !node || typeof scroller.scrollTo !== 'function') return
    const left = node.x + node.width / 2 - scroller.clientWidth / 2
    const top = node.y + node.height / 2 - scroller.clientHeight / 2
    scroller.scrollTo({ left: Math.max(0, left), top: Math.max(0, top) })
  }, [highlightedId, layout])

  const handleKeyDown = (event: KeyboardEvent<SVGGElement>, node: LayoutNode): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    onActivate(node)
  }

  const labels = new Map(layout.nodes.map((node) => [node.id, node.label]))

  return (
    <div ref={scrollerRef} className={cn('min-h-0 overflow-auto', className)}>
      <svg
        role="group"
        aria-label={label}
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block max-w-none"
      >
        <RelationMarkers id={markerId} />
        {layout.edges.map((edge) => {
          const line = <EdgePath key={edge.id} edge={edge} markerId={markerId} />
          if (edge.kind === 'tree' || !edge.relation) return line
          const name = [
            relationSentence(t, edge.kind, labels.get(edge.from) ?? edge.from, labels.get(edge.to) ?? edge.to),
            relationOrigin(t, edge.relation.source, edge.relation.confidence),
          ].join(' · ')
          return (
            <g key={edge.id} role="img" aria-label={name}>
              <title>{name}</title>
              {/* A wider invisible stroke, so the hint appears without aiming at a thin line. */}
              <path d={edge.d} fill="none" stroke="transparent" strokeWidth={8} />
              {line}
            </g>
          )
        })}
        {layout.nodes.map((node) => {
          const highlighted = node.id === highlightedId
          const text = truncateLabel(node.label, labelUnits(node))
          return (
            <g
              key={node.id}
              role="button"
              tabIndex={0}
              aria-label={node.label}
              aria-current={highlighted ? 'true' : undefined}
              data-node-id={node.id}
              data-tone={node.tone}
              className="cursor-pointer outline-none [&:focus-visible>rect:first-child]:stroke-foreground [&:focus-visible>rect:first-child]:stroke-2"
              onClick={() => onActivate(node)}
              onKeyDown={(event) => handleKeyDown(event, node)}
            >
              <title>{node.label}</title>
              <rect
                x={node.x}
                y={node.y}
                width={node.width}
                height={node.height}
                rx={8}
                className={cn(SURFACE[node.tone], highlighted && 'stroke-foreground stroke-[2.5]')}
              />
              <text
                {...contentLabel(node.label)}
                x={node.tone === 'user' ? node.x + node.width / 2 : node.x + 10}
                y={node.y + node.height / 2 + (node.mastery === undefined ? 4 : 2)}
                textAnchor={node.tone === 'user' ? 'middle' : undefined}
                className={cn('pointer-events-none select-none text-[12px]', TEXT[node.tone])}
              >
                {text}
              </text>
              {node.badge && (
                <text
                  x={node.x + node.width - 8}
                  y={node.y + node.height / 2 + 4}
                  textAnchor="end"
                  className={cn('pointer-events-none select-none text-[10px]', TEXT[node.tone], 'opacity-60')}
                >
                  {node.badge}
                </text>
              )}
              {node.mastery !== undefined && (
                <rect
                  x={node.x + MASTERY_INSET}
                  y={node.y + node.height - 7}
                  width={node.width - MASTERY_INSET * 2}
                  height={3}
                  rx={1.5}
                  className="fill-foreground/10"
                />
              )}
              {node.mastery !== undefined && node.mastery > 0 && (
                <rect
                  x={node.x + MASTERY_INSET}
                  y={node.y + node.height - 7}
                  width={Math.max(2, ((node.width - MASTERY_INSET * 2) * node.mastery) / 100)}
                  height={3}
                  rx={1.5}
                  data-mastery={node.mastery}
                  className={node.needsAttention ? 'fill-foreground/40' : 'fill-foreground/80'}
                />
              )}
            </g>
          )
        })}
      </svg>
    </div>
  )
}

function EdgePath({ edge, markerId }: { edge: LayoutEdge; markerId: string }): JSX.Element {
  const kind = edge.kind
  return (
    <path
      d={edge.d}
      fill="none"
      data-edge={kind}
      data-from={edge.from}
      data-to={edge.to}
      className={kind === 'tree' ? 'stroke-foreground/20 [stroke-dasharray:3_3]' : RELATION_STROKE[kind]}
      {...(kind === 'tree' ? {} : relationMarkerProps(kind, markerId))}
    />
  )
}
