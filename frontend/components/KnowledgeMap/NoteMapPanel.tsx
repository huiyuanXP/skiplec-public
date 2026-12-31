import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Link } from 'react-router-dom'
import { ExternalLink, RefreshCw } from 'lucide-react'
import { apiService } from '../../services/api'
import type { NoteMap, NoteMapPoint } from '../../services/api/knowledgeMapApi'
import { cn } from '@/lib/utils'
import { controlButton, controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { GraphCanvas } from './GraphCanvas'
import { MapLegend } from './MapLegend'
import { MapNotice, MapRefreshAlert } from './MapNotice'
import { PointRelationsDialog } from './PointRelationsDialog'
import { PointRelationSummary } from './PointRelationSummary'
import { RelationSearch } from './RelationSearch'
import { layoutNoteMap, noteNodeId, PREREQUISITES_GROUP_ID, sectionNodeId, type LayoutNode } from './mapLayout'
import { useMapResource } from './useMapResource'
import { contentLabel } from '@/lib/contentLabel'

/** A place the map sends the reader to; the host adds the panel and performs the navigation. */
export interface MapJump {
  note: string
  sec?: string
  node?: string
}

interface NoteMapPanelProps {
  taskId: string | null
  /** The node the URL names (`node=`). */
  activeNodeId?: string
  /** Go to a place in a note (a section of this note, or an earlier note). */
  onJump: (jump: MapJump) => void
  /** Name a node without moving (a point that has no place to go to). */
  onSelectNode: (nodeId: string | undefined) => void
  /** Changes when the note's text was saved; the map is read again in the background. */
  revision?: unknown
}

/** Where activating a node leads; null when the node has no place of its own. */
export function jumpForNode(map: NoteMap, nodeId: string): MapJump | null {
  if (nodeId === noteNodeId(map.task_id)) return { note: map.task_id }
  if (nodeId === PREREQUISITES_GROUP_ID) return null
  const section = /^sec(?:@\d+)?:(.*)$/.exec(nodeId)
  if (section) return { note: map.task_id, sec: section[1], node: nodeId }
  const point = map.points.find((candidate) => candidate.id === nodeId)
  if (!point) return null
  if (point.in_note) {
    return { note: map.task_id, sec: point.occurrences[0]?.section_id ?? undefined, node: point.id }
  }
  if (point.learned_in) {
    return { note: point.learned_in.task_id, sec: point.learned_in.section_id ?? undefined, node: point.id }
  }
  return null
}

function sectionTitle(map: NoteMap, sectionId: string | null): string {
  return sectionId === null ? map.title : (map.sections.find((section) => section.id === sectionId)?.title ?? sectionId)
}

export function NoteMapPanel({ taskId, activeNodeId, onJump, onSelectNode, revision }: NoteMapPanelProps): JSX.Element {
  const { t } = useTranslation()
  const { state, reload, refresh } = useMapResource(
    taskId,
    (signal) => apiService.getNoteMap(taskId as string, { signal }),
    revision,
  )

  const map = state.status === 'ready' ? state.data : null
  /** The point whose relations dialog is open, with the note it was opened from. */
  const [relationsOf, setRelationsOf] = useState<{ note: string; id: string; term: string } | null>(null)
  const layout = useMemo(() => (map ? layoutNoteMap(map, { prerequisites: t('Prerequisites') }) : null), [map, t])

  if (state.status === 'idle') return <MapNotice title={t('MindMap')}>{t('Open a note to see its map.')}</MapNotice>
  if (state.status === 'loading') return <MapNotice title={t('MindMap')}>{t('Loading the map...')}</MapNotice>
  if (state.status === 'missing') {
    return <MapNotice title={t('MindMap')}>{t('This note has no map. Only Markdown notes have one.')}</MapNotice>
  }
  if (state.status === 'failed') {
    return (
      <MapNotice title={t('The map could not be loaded.')} role="alert">
        <span className="block break-words">{explainError(state.message, t)}</span>
        <button type="button" className={cn(controlButton, 'mt-3')} onClick={reload}>
          {t('Retry')}
        </button>
      </MapNotice>
    )
  }
  if (!map || !layout) return <></>

  const staleAlert = state.status === 'ready' && state.refreshError !== undefined && (
    <MapRefreshAlert message={state.refreshError} onRetry={refresh} />
  )

  const hasPoints = map.points.length > 0
  const pointHint = t('Terms you add as knowledge points show up here once they appear in the note.')
  if (!hasPoints && map.sections.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col">
        {staleAlert}
        <MapNotice title={t('No knowledge points in this note yet')}>{pointHint}</MapNotice>
      </div>
    )
  }

  const activate = (node: LayoutNode): void => {
    const jump = jumpForNode(map, node.id)
    if (jump) onJump(jump)
    else onSelectNode(node.id)
  }
  const selected = map.points.find((point) => point.id === activeNodeId)
  const relationKinds = map.edges.map((edge) => edge.kind)

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1">
        {hasPoints ? (
          <MapLegend
            tones={(['new', 'reviewed', 'unmet'] as const).filter((tone) => map.points.some((p) => p.status === tone))}
            relations={relationKinds}
          />
        ) : (
          <p className="text-xs text-muted-foreground">{pointHint}</p>
        )}
        <div className="ml-auto flex items-center gap-1">
          {hasPoints && (
            <RelationSearch
              scope={{ scope_type: 'note', scope_id: map.task_id }}
              onGraphChanged={refresh}
              className="h-7 px-2 text-xs"
            />
          )}
          {map.course_id && (
            <Link to={`/courses/${map.course_id}/map`} className={cn(controlButton, 'h-7 px-2 text-xs')}>
              <ExternalLink aria-hidden="true" />
              {t('Course map')}
            </Link>
          )}
          <Tooltip>
            <button
              type="button"
              className={cn(controlIconButton, 'size-7')}
              aria-label={t('Refresh the map')}
              onClick={reload}
            >
              <RefreshCw aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </div>
      {staleAlert}
      {map.earlier_truncated && (
        <p className="border-b border-border px-3 py-1 text-xs text-muted-foreground">
          {t('Only the first earlier notes of the course were checked.')}
        </p>
      )}
      <GraphCanvas
        layout={layout}
        label={t('Knowledge map of {{title}}', { title: map.title })}
        highlightedId={activeNodeId}
        onActivate={activate}
        className="min-h-0 flex-1"
      />
      {selected && (
        <PointDetail
          map={map}
          point={selected}
          onJump={onJump}
          onRelations={() => setRelationsOf({ note: map.task_id, id: selected.id, term: selected.term })}
        />
      )}
      {relationsOf?.note === map.task_id && (
        <PointRelationsDialog point={relationsOf} onClose={() => setRelationsOf(null)} onChanged={refresh} />
      )}
    </div>
  )
}

function PointDetail({
  map,
  point,
  onJump,
  onRelations,
}: {
  map: NoteMap
  point: NoteMapPoint
  onJump: (jump: MapJump) => void
  onRelations: () => void
}): JSX.Element {
  const { t } = useTranslation()
  return (
    <div
      className="flex max-h-[25%] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 overflow-y-auto border-t border-border px-3 py-1 text-xs"
      data-testid="point-detail"
    >
      <span {...contentLabel(point.term)} className="font-medium text-foreground">
        {point.term}
      </span>
      <span className="text-muted-foreground">{t('Mastery {{value}}%', { value: point.mastery })}</span>
      {point.status === 'new' && <span className="text-muted-foreground">{t('First met in this note')}</span>}
      {point.status === 'unmet' && (
        <span className="text-muted-foreground">{t('Not met in the earlier notes of this course')}</span>
      )}
      {point.learned_in && (
        <button
          type="button"
          className={cn(controlButton, 'h-7 px-2 text-xs')}
          onClick={() =>
            onJump({
              note: point.learned_in!.task_id,
              sec: point.learned_in!.section_id ?? undefined,
              node: point.id,
            })
          }
        >
          {t('Met before in {{title}}', { title: point.learned_in.title })}
        </button>
      )}
      {point.occurrences.map((occurrence) => (
        <button
          {...contentLabel(sectionTitle(map, occurrence.section_id))}
          key={occurrence.section_id ?? 'top'}
          type="button"
          className={cn(controlButton, 'font-sans h-7 px-2 text-xs')}
          onClick={() => onJump({ note: map.task_id, sec: occurrence.section_id ?? undefined, node: point.id })}
        >
          {sectionTitle(map, occurrence.section_id)}
          {occurrence.count > 1 ? ` ×${occurrence.count}` : ''}
        </button>
      ))}
      <PointRelationSummary
        pointId={point.id}
        edges={map.edges}
        terms={new Map(map.points.map((item) => [item.id, item.term]))}
        onOpen={onRelations}
      />
    </div>
  )
}

export { sectionNodeId }
