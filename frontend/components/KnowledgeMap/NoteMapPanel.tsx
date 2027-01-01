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
import { useNoteSuggestions } from '@/hooks/useNoteSuggestions'
import { MindMapCanvas } from './MindMapCanvas'
import { MapNodeCard } from './MapNodeCard'
import { MapScanStatus } from './MapScanStatus'
import { MapLegend } from './MapLegend'
import { MapNotice, MapRefreshAlert } from './MapNotice'
import { PointRelationsDialog } from './PointRelationsDialog'
import { PointRelationSummary } from './PointRelationSummary'
import { RelationSearch } from './RelationSearch'
import { noteNodeId, PREREQUISITES_GROUP_ID } from './mapLayout'
import { buildMindMap, homeSection, type MindMapItem } from './mindMap'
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
  if (point && !point.in_note) {
    const earlier = point.learned_in
    return earlier ? { note: earlier.task_id, sec: earlier.section_id ?? undefined, node: point.id } : null
  }
  const item = point ?? map.suggestions.find((candidate) => candidate.id === nodeId)
  return item ? { note: map.task_id, sec: homeSection(item.occurrences) ?? undefined, node: item.id } : null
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
  return (
    <ReadyNoteMap
      map={state.data}
      refreshError={state.refreshError}
      refresh={refresh}
      reload={reload}
      activeNodeId={activeNodeId}
      onJump={onJump}
      onSelectNode={onSelectNode}
    />
  )
}

interface ReadyNoteMapProps extends Pick<NoteMapPanelProps, 'activeNodeId' | 'onJump' | 'onSelectNode'> {
  map: NoteMap
  refreshError?: string
  refresh: () => void
  reload: () => void
}

function ReadyNoteMap({ map, refreshError, refresh, reload, activeNodeId, onJump, onSelectNode }: ReadyNoteMapProps) {
  const { t } = useTranslation()
  const scan = useNoteSuggestions(map.task_id, undefined, refresh)
  const tree = useMemo(() => buildMindMap(map, { prerequisites: t('Prerequisites') }), [map, t])
  const [relationsOf, setRelationsOf] = useState<{ id: string; term: string } | null>(null)
  const status = <MapScanStatus scan={scan} enabled={map.suggestions_enabled} />
  const staleAlert = refreshError !== undefined && <MapRefreshAlert message={refreshError} onRetry={refresh} />
  const hasPoints = map.points.length > 0
  const hasSuggestions = map.suggestions.length > 0
  const pointHint =
    scan.status === 'idle' && !scan.failure
      ? t('Terms you add as knowledge points show up here once they appear in the note.')
      : null
  if (!hasPoints && !hasSuggestions && map.sections.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col">
        {status}
        {staleAlert}
        <MapNotice title={t('No knowledge points in this note yet')}>{pointHint}</MapNotice>
      </div>
    )
  }

  const activate = (node: MindMapItem): void => {
    const jump = jumpForNode(map, node.id)
    if (jump) onJump(jump)
    else onSelectNode(node.id)
  }
  const selected = map.points.find((point) => point.id === activeNodeId)
  const tones = (['new', 'reviewed', 'unmet', 'suggested'] as const).filter((tone) =>
    tone === 'suggested' ? hasSuggestions : map.points.some((point) => point.status === tone),
  )

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1">
        {tones.length > 0 ? (
          <MapLegend tones={tones} relations={map.edges.map((edge) => edge.kind)} />
        ) : pointHint && (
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
      {status}
      {staleAlert}
      {map.earlier_truncated && (
        <p className="border-b border-border px-3 py-1 text-xs text-muted-foreground">
          {t('Only the first earlier notes of the course were checked.')}
        </p>
      )}
      <MindMapCanvas
        key={map.task_id}
        tree={tree}
        label={t('Knowledge map of {{title}}', { title: map.title })}
        highlightedId={activeNodeId}
        onActivate={activate}
        renderCard={(item, card) => (
          <MapNodeCard map={map} item={item} {...card} onActivate={activate} onChanged={scan.refresh} />
        )}
        className="min-h-0 flex-1"
      />
      {selected && (
        <PointDetail
          map={map}
          point={selected}
          onJump={onJump}
          onRelations={() => setRelationsOf({ id: selected.id, term: selected.term })}
        />
      )}
      {relationsOf && (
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
  const earlier = point.learned_in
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
      {earlier && (
        <button
          type="button"
          className={cn(controlButton, 'h-7 px-2 text-xs')}
          onClick={() =>
            onJump({
              note: earlier.task_id,
              sec: earlier.section_id ?? undefined,
              node: point.id,
            })
          }
        >
          {t('Met before in {{title}}', { title: earlier.title })}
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
