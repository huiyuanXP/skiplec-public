import type { RelationKind } from '../../services/api/knowledgeApi'

/** Line style of each relation. The kinds differ by line and end marker, not by color. */
export const RELATION_STROKE: Record<RelationKind, string> = {
  prerequisite: 'stroke-foreground/60 stroke-[1.5]',
  contains: 'stroke-foreground/60 stroke-[1.5]',
  similar: 'stroke-foreground/75 stroke-[2.5] [stroke-dasharray:0.1_6] [stroke-linecap:round]',
}

/** End markers: an arrowhead at the dependent of a prerequisite, a hollow diamond at the whole. */
export function RelationMarkers({ id }: { id: string }): JSX.Element {
  return (
    <defs>
      <marker
        id={`${id}-arrow`}
        viewBox="0 0 10 10"
        refX="9"
        refY="5"
        markerWidth="10"
        markerHeight="10"
        markerUnits="userSpaceOnUse"
        orient="auto"
      >
        <path d="M0 0L10 5L0 10z" className="fill-foreground/70" />
      </marker>
      <marker
        id={`${id}-diamond`}
        viewBox="0 0 16 10"
        refX="1"
        refY="5"
        markerWidth="16"
        markerHeight="10"
        markerUnits="userSpaceOnUse"
        orient="auto"
      >
        <path d="M1 5L8 1L15 5L8 9z" className="fill-background stroke-foreground/80 stroke-[1.3]" />
      </marker>
    </defs>
  )
}

/** The marker references of a relation's path. */
export function relationMarkerProps(kind: RelationKind, id: string): { markerStart?: string; markerEnd?: string } {
  if (kind === 'prerequisite') return { markerEnd: `url(#${id}-arrow)` }
  if (kind === 'contains') return { markerStart: `url(#${id}-diamond)` }
  return {}
}
