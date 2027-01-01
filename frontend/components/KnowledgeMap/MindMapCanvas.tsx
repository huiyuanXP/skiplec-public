import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { FoldVertical, Scan, UnfoldVertical, ZoomIn, ZoomOut } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { controlIconButton } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'
import { useMindMapCard, type RenderMapCard } from './MindMapCard'
import {
  ancestorIds, FOLD_SPACE, FONT_SIZE, LINE_HEIGHT, NODE_PAD_Y,
  type MindMapItem, type MindMapLayout, type MindMapNode, type MindMapTone, type MindMapTree,
} from './mindMap'
import { RELATION_STROKE, relationMarkerProps, RelationMarkers } from './relationStrokes'
import { relationOrigin, relationSentence } from './relationText'
import { useMapView } from './useMapView'

interface MindMapCanvasProps {
  tree: MindMapTree
  label: string
  highlightedId?: string
  onActivate: (item: MindMapItem) => void
  renderCard: RenderMapCard
  className?: string
}

const section = 'fill-foreground/[0.06] stroke-foreground/25'
const surface: Record<MindMapTone, string> = {
  root: 'fill-foreground stroke-foreground',
  section,
  group: section,
  new: 'fill-card stroke-foreground/35',
  reviewed: 'fill-foreground/[0.12] stroke-foreground/35',
  unmet: 'fill-card stroke-destructive/60 [stroke-dasharray:4_3]',
  suggested: 'fill-transparent stroke-foreground/45 [stroke-dasharray:1.5_3] [stroke-linecap:round]',
}

function Edges({ layout, tree }: { layout: MindMapLayout; tree: MindMapTree }) {
  const { t } = useTranslation()
  const markerId = useId()
  return (
    <>
      <RelationMarkers id={markerId} />
      {layout.edges.map(({ id, d, from, to, kind, relation }) => {
        const path = { d, fill: 'none', 'data-edge': kind, 'data-from': from, 'data-to': to }
        if (kind === 'tree') return <path key={id} {...path} className="stroke-foreground/20" />
        const name = [
          relationSentence(t, kind, tree.byId.get(from)?.label ?? from, tree.byId.get(to)?.label ?? to),
          relation && relationOrigin(t, relation.source, relation.confidence),
        ].filter(Boolean).join(' · ')
        return (
          <g key={id} role="img" aria-label={name}>
            <title>{name}</title>
            <path d={d} fill="none" stroke="transparent" strokeWidth={8} />
            <path {...path} className={RELATION_STROKE[kind]} {...relationMarkerProps(kind, markerId)} />
          </g>
        )
      })}
    </>
  )
}

function NodeShape({ node, highlighted }: { node: MindMapNode; highlighted: boolean }) {
  const { width, height, lines, item: { tone, label, mastery, needsAttention, badge } } = node
  const color = tone === 'new' || tone === 'reviewed' ? 'fill-foreground' : 'fill-foreground/80'
  return (
    <>
      <rect width={width} height={height} rx={8} className={cn(surface[tone], highlighted && 'stroke-foreground stroke-[2.5]')} />
      <text
        {...contentLabel(label)}
        fontSize={FONT_SIZE}
        textAnchor="middle"
        className={cn('pointer-events-none select-none', tone === 'root' ? 'fill-background' : color, highlighted && 'font-bold')}
      >
        {lines.map((line, i) => (
          <tspan key={i} x={width / 2} y={NODE_PAD_Y + FONT_SIZE + i * LINE_HEIGHT}>{line}</tspan>
        ))}
      </text>
      {badge && (
        <text x={width - 3} y={4} textAnchor="end" className="fill-foreground/70 stroke-card stroke-[3] text-[10px] [paint-order:stroke]">
          {badge}
        </text>
      )}
      {mastery !== undefined && (
        <rect x={8} y={height - 7} width={width - 16} height={3} rx={1.5} className="fill-foreground/10" />
      )}
      {mastery !== undefined && mastery > 0 && (
        <rect
          x={8} y={height - 7} width={Math.max(2, (width - 16) * mastery / 100)} height={3} rx={1.5}
          data-mastery={mastery} className={needsAttention ? 'fill-foreground/40' : 'fill-foreground/80'}
        />
      )}
    </>
  )
}

function FoldButton({ node, toggle }: { node: MindMapNode; toggle: () => void }) {
  const { t } = useTranslation()
  const { item, width, height, folded } = node
  if (!item.parentId || !item.children.length) return null
  const name = item.label
  return (
    <g
      role="button"
      tabIndex={-1}
      aria-label={folded ? t('Expand {{name}}', { name }) : t('Collapse {{name}}', { name })}
      transform={`translate(${width + FOLD_SPACE / 2} ${height / 2})`}
      onClick={(event) => {
        event.stopPropagation()
        toggle()
      }}
    >
      <rect x={-12} y={-12} width={24} height={24} fill="transparent" />
      <path d="M-1 0H1" stroke="transparent" strokeWidth={24} strokeLinecap="square" vectorEffect="non-scaling-stroke" />
      <circle r={9} className="fill-card stroke-foreground/35" />
      <text y={3.5} textAnchor="middle" fontSize={folded && item.pointCount > 99 ? 8 : 10} className="fill-foreground">
        {folded ? item.pointCount || '+' : '−'}
      </text>
    </g>
  )
}

function MapControls({ view }: { view: ReturnType<typeof useMapView> }) {
  const { t } = useTranslation()
  const actions = [
    { id: 'out', label: t('Zoom out'), Icon: ZoomOut, run: () => view.zoomBy(1 / 1.25) },
    { id: 'in', label: t('Zoom in'), Icon: ZoomIn, run: () => view.zoomBy(1.25) },
    { id: 'fit', label: t('Fit to window'), Icon: Scan, run: view.fitWindow },
    {
      id: 'fold',
      label: view.expand ? t('Expand all') : t('Collapse all'),
      Icon: view.expand ? UnfoldVertical : FoldVertical,
      run: view.toggleAll,
    },
  ]
  return (
    <div role="group" aria-label={t('Map view')} className="flex rounded-md bg-card ring-1 ring-border">
      {actions.map(({ id, label, Icon, run }) => run && (
        <Tooltip key={id}>
          <button type="button" className={cn(controlIconButton, 'size-7 ring-0')} aria-label={label} onClick={run}>
            <Icon aria-hidden="true" />
          </button>
        </Tooltip>
      ))}
    </div>
  )
}

export function MindMapCanvas({ tree, label, highlightedId, onActivate, renderCard, className }: MindMapCanvasProps) {
  const { t } = useTranslation()
  const [path, setPath] = useState([tree.root.id])
  const remember = (id: string) => setPath([id, ...ancestorIds(tree, id)])
  const card = useMindMapCard(tree, renderCard, remember)
  const { card: cardRef, close } = card
  const view = useMapView(tree, highlightedId, close)
  const { layout, visible, svg } = view
  const elements = useRef(new Map<string, SVGGElement>())
  const current = path.find((id) => visible.has(id)) ?? tree.root.id
  const ownedFocus = useRef(false)

  useLayoutEffect(() => {
    function track(event: FocusEvent) {
      const target = event.target as Node
      ownedFocus.current = !!(svg.current?.contains(target) || cardRef.current?.contains(target))
      if (!ownedFocus.current) close()
    }
    document.addEventListener('focusin', track)
    return () => document.removeEventListener('focusin', track)
  }, [svg, cardRef, close])

  useLayoutEffect(() => {
    if (path[0] === current) return
    setPath([current, ...ancestorIds(tree, current)])
    if (ownedFocus.current) elements.current.get(current)?.focus({ preventScroll: true })
  }, [current, path, tree])

  function keyDown(event: KeyboardEvent<SVGGElement>, node: MindMapNode, index: number) {
    const { item, folded } = node
    let target: string | null | undefined
    switch (event.key) {
      case 'Tab': return card.tabFromNode(event)
      case 'ArrowDown': target = layout.nodes[index + 1]?.item.id; break
      case 'ArrowUp': target = layout.nodes[index - 1]?.item.id; break
      case 'Home': target = tree.root.id; break
      case 'End': target = layout.nodes[layout.nodes.length - 1].item.id; break
      case 'ArrowRight':
        if (folded) view.toggle(node)
        else target = item.children[0]?.id
        break
      case 'ArrowLeft':
        if (item.parentId && item.children.length && !folded) view.toggle(node)
        else target = item.parentId
        break
      case 'Enter':
      case ' ': onActivate(item); break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    if (target) elements.current.get(target)?.focus({ preventScroll: true })
  }

  return (
    <div className={cn('relative min-h-0 min-w-0 overflow-hidden', className)}>
      <div
        ref={view.viewport}
        className="absolute inset-0 bottom-10"
        onClickCapture={(event) => {
          if (view.gesture.current.dragged) event.stopPropagation()
        }}
      >
        {/* A zero-sized transform box keeps Panzoom's HTML focal point at the SVG origin. */}
        <div ref={view.canvas} className="size-0">
          <svg ref={svg} role="tree" aria-label={label} width={layout.width} height={layout.height} className="block max-w-none">
            <Edges layout={layout} tree={tree} />
            {layout.nodes.map((node, index) => {
              const { item, folded } = node
              const { id, tone, pointCount } = item
              const highlighted = id === highlightedId
              const name = folded && pointCount
                ? `${item.label}, ${t('{{count}} knowledge points inside', { count: pointCount })}`
                : item.label
              return (
                <g
                  key={id}
                  ref={(element) => {
                    if (element) elements.current.set(id, element)
                    else elements.current.delete(id)
                  }}
                  transform={`translate(${node.x} ${node.y})`}
                  data-node-id={id}
                  data-tone={tone}
                  role="treeitem"
                  tabIndex={current === id ? 0 : -1}
                  aria-label={name}
                  aria-level={item.depth + 1}
                  aria-expanded={item.children.length ? !folded : undefined}
                  aria-current={highlighted || undefined}
                  className="cursor-pointer outline-none [&:focus-visible>rect:first-child]:stroke-foreground [&:focus-visible>rect:first-child]:stroke-2"
                  onPointerEnter={(event) => card.hover(event, id)}
                  onPointerLeave={card.leave}
                  onFocus={(event) => {
                    remember(id)
                    if (event.currentTarget.matches(':focus-visible')) {
                      view.reveal(node)
                      card.open(id, event.currentTarget, 'keyboard')
                    }
                  }}
                  onKeyDown={(event) => keyDown(event, node, index)}
                  onClick={(event) => {
                    card.returnTo(event.currentTarget)
                    if (view.gesture.current.touch && tone !== 'root' && tone !== 'section' && tone !== 'group') {
                      card.open(id, event.currentTarget, 'touch')
                    } else onActivate(item)
                  }}
                >
                  <NodeShape node={node} highlighted={highlighted} />
                  <FoldButton node={node} toggle={() => view.toggle(node)} />
                </g>
              )
            })}
          </svg>
        </div>
      </div>
      <div ref={card.controls} className="absolute bottom-1.5 right-2">
        <MapControls view={view} />
      </div>
      {card.dialog}
    </div>
  )
}
