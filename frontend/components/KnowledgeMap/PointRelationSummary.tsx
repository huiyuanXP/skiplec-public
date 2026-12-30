import { useTranslation } from 'react-i18next'
import { Waypoints } from 'lucide-react'
import { controlButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import type { RelationKind } from '../../services/api/knowledgeApi'
import type { MapEdge } from '../../services/api/knowledgeMapApi'
import { relationKey } from './relationText'

/** How the other end reads, seen from the selected point: as the relation's `from`, or as its `to`. */
const PHRASES: Record<RelationKind, { from: string; to: string }> = {
  prerequisite: { from: 'Needed for {{term}}', to: 'Requires {{term}}' },
  contains: { from: 'Contains {{term}}', to: 'Part of {{term}}' },
  similar: { from: 'Similar to {{term}}', to: 'Similar to {{term}}' },
}

/** The detail bar's relations of one map point, and the way into the dialog that manages them. */
export function PointRelationSummary({
  pointId,
  edges,
  terms,
  onOpen,
}: {
  pointId: string
  edges: MapEdge[]
  /** Term of every point on the map. */
  terms: ReadonlyMap<string, string>
  onOpen: () => void
}): JSX.Element {
  const { t } = useTranslation()
  const related = edges.filter((edge) => edge.from_id === pointId || edge.to_id === pointId)
  return (
    <>
      <button
        type="button"
        className={cn(controlButton, 'h-7 px-2 text-xs')}
        aria-haspopup="dialog"
        onClick={onOpen}
      >
        <Waypoints aria-hidden="true" />
        {t('Relations')}
      </button>
      {related.length > 0 && (
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground" aria-label={t('Relations on this map')}>
          {related.map((edge) => {
            const outgoing = edge.from_id === pointId
            const other = outgoing ? edge.to_id : edge.from_id
            return (
              <li key={relationKey(edge)}>{t(PHRASES[edge.kind][outgoing ? 'from' : 'to'], { term: terms.get(other) })}</li>
            )
          })}
        </ul>
      )}
    </>
  )
}
