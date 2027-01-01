import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { RELATION_KINDS, type RelationKind } from '../../services/api/knowledgeApi'
import type { NotePointStatus } from '../../services/api/knowledgeMapApi'
import { RELATION_STROKE, relationMarkerProps, RelationMarkers } from './relationStrokes'

type LegendTone = NotePointStatus | 'suggested'

const LEGEND: Record<LegendTone, { label: string; swatch: string }> = {
  new: { label: 'New in this note', swatch: 'bg-card ring-foreground/35' },
  reviewed: { label: 'Seen before', swatch: 'bg-foreground/[0.12] ring-foreground/35' },
  unmet: { label: 'Not met yet', swatch: 'border border-dashed border-destructive/60 bg-card ring-0' },
  suggested: {
    label: 'Suggested, not added yet',
    swatch: 'border border-dotted border-foreground/45 bg-transparent ring-0',
  },
}

/** The word beside each line, and the sentence screen readers give. */
const RELATION_LABELS: Record<RelationKind, { short: string; full: string }> = {
  prerequisite: { short: 'Requires', full: 'Requires (arrow points to the dependent)' },
  contains: { short: 'Contains', full: 'Contains (diamond on the whole)' },
  similar: { short: 'Similar', full: 'Similar (dotted line)' },
}

/** A key for the node colors a map uses and the kinds of relation it draws. */
export function MapLegend({ tones, relations }: { tones: LegendTone[]; relations: RelationKind[] }): JSX.Element {
  const { t } = useTranslation()
  const markerId = useId()
  return (
    <ul className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" aria-label={t('Legend')}>
      {tones.map((tone) => (
        <li key={tone} className="flex items-center gap-1">
          <span
            aria-hidden="true"
            className={cn('inline-block size-3 rounded-sm ring-1 ring-inset', LEGEND[tone].swatch)}
          />
          {t(LEGEND[tone].label)}
        </li>
      ))}
      {RELATION_KINDS.filter((kind) => relations.includes(kind)).map((kind) => (
        <li key={kind} className="flex items-center gap-1">
          <svg aria-hidden="true" width="22" height="12" data-legend={kind}>
            <RelationMarkers id={`${markerId}-${kind}`} />
            <path
              d="M1 6L21 6"
              fill="none"
              className={RELATION_STROKE[kind]}
              {...relationMarkerProps(kind, `${markerId}-${kind}`)}
            />
          </svg>
          <span aria-hidden="true">{t(RELATION_LABELS[kind].short)}</span>
          <span className="sr-only">{t(RELATION_LABELS[kind].full)}</span>
        </li>
      ))}
    </ul>
  )
}
