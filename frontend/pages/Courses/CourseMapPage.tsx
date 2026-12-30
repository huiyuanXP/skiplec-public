import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { NotebookPen } from 'lucide-react'
import { apiService } from '../../services/api'
import type { CourseMap, CourseMapPoint } from '../../services/api/knowledgeMapApi'
import { cn } from '@/lib/utils'
import { controlButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { BackToCourses } from './progressParts'
import { GraphCanvas } from '../../components/KnowledgeMap/GraphCanvas'
import { MapLegend } from '../../components/KnowledgeMap/MapLegend'
import { MapNotice, MapRefreshAlert } from '../../components/KnowledgeMap/MapNotice'
import { PointRelationsDialog } from '../../components/KnowledgeMap/PointRelationsDialog'
import { PointRelationSummary } from '../../components/KnowledgeMap/PointRelationSummary'
import { RelationSearch } from '../../components/KnowledgeMap/RelationSearch'
import { layoutCourseMap, type LayoutNode } from '../../components/KnowledgeMap/mapLayout'
import { useMapResource } from '../../components/KnowledgeMap/useMapResource'
import { writeNoteUrlState } from '../HtmlNotes/noteUrlState'
import { GlobalGraphLink } from './CourseMapLinks'
import { setCurrentCourseId } from './currentCourse'
import { contentLabel } from '@/lib/contentLabel'

/** The workbench URL that opens a place of a note with the map panel showing `node`. */
export function notePlaceUrl(note: string, sec: string | undefined, node: string | undefined): string {
  return `/html-notes?${writeNoteUrlState(new URLSearchParams(), { note, sec, panel: 'map', node })}`
}

/** The workbench URL that opens the new-note dialog for a topic. */
export function newNoteUrl(topic: string): string {
  return `/html-notes?${new URLSearchParams({ newNote: topic })}`
}

/**
 * `/courses/:courseId/map`: every knowledge point of the course's notes, one lane per note in learning
 * order. A point opens its places in the notes or starts a new note about it.
 */
export function CourseMapPage(): JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { courseId = '' } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const { state, reload, refresh } = useMapResource(courseId || null, (signal) =>
    apiService.getCourseMap(courseId, { signal }),
  )
  const map = state.status === 'ready' ? state.data : null
  const layout = useMemo(() => (map ? layoutCourseMap(map) : null), [map])
  const activeNodeId = searchParams.get('node') ?? undefined
  /** The point whose relations dialog is open, with the course it was opened from. */
  const [relationsOf, setRelationsOf] = useState<{ course: string; id: string; term: string } | null>(null)

  const openNote = (note: string, sec: string | undefined, node: string | undefined): void => {
    setCurrentCourseId(courseId)
    navigate(notePlaceUrl(note, sec, node))
  }
  const createNote = (topic: string): void => {
    setCurrentCourseId(courseId)
    navigate(newNoteUrl(topic))
  }
  const selectNode = (nodeId: string): void => {
    setSearchParams({ node: nodeId }, { replace: true })
  }

  let body: JSX.Element
  if (state.status === 'idle' || state.status === 'loading') {
    body = <MapNotice title={t('Course map')}>{t('Loading the map...')}</MapNotice>
  } else if (state.status === 'missing') {
    body = <MapNotice title={t('This course was not found.')}>{t('Pick a course on the Courses page.')}</MapNotice>
  } else if (state.status === 'failed') {
    body = (
      <MapNotice title={t('The map could not be loaded.')} role="alert">
        <span className="block break-words">{explainError(state.message, t)}</span>
        <Tooltip>
          <button type="button" className={cn(controlButton, 'mt-row')} onClick={reload}>
            {t('Retry')}
          </button>
        </Tooltip>
      </MapNotice>
    )
  } else if (!map || !layout) {
    body = <></>
  } else if (map.notes.length === 0 || map.points.length === 0) {
    body = (
      <MapNotice title={t('No knowledge points in this course yet')}>
        {t('Add knowledge points to your notes and they connect here across the whole course.')}
      </MapNotice>
    )
  } else {
    const activate = (node: LayoutNode): void => {
      if (node.id.startsWith('note:')) openNote(node.id.slice(5), undefined, undefined)
      else selectNode(node.id)
    }
    const selected = map.points.find((point) => point.id === activeNodeId)
    body = (
      <>
        {map.notes_truncated && (
          <p className="border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
            {t('Only the first notes of the course are shown.')}
          </p>
        )}
        {map.edges.length > 0 && (
          <div className="border-b border-border px-4 py-1.5">
            <MapLegend tones={[]} relations={map.edges.map((edge) => edge.kind)} />
          </div>
        )}
        <GraphCanvas
          layout={layout}
          label={t('Knowledge map of {{title}}', { title: map.name })}
          highlightedId={selected ? selected.id : activeNodeId}
          onActivate={activate}
          className="min-h-0 flex-1"
        />
        {selected && (
          <CoursePointDetail
            map={map}
            point={selected}
            onOpen={openNote}
            onCreate={createNote}
            onRelations={() => setRelationsOf({ course: courseId, id: selected.id, term: selected.term })}
          />
        )}
        {relationsOf?.course === courseId && (
          <PointRelationsDialog point={relationsOf} onClose={() => setRelationsOf(null)} onChanged={refresh} />
        )}
      </>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-x-row gap-y-tight border-b border-border px-4 py-row">
        <BackToCourses />
        <h1 className="min-w-0 font-serif text-lg font-medium [overflow-wrap:anywhere] max-sm:basis-full">
          {map ? t('Knowledge map of {{title}}', { title: map.name }) : t('Course map')}
        </h1>
        <div className="flex flex-wrap items-center gap-tight max-sm:-ml-2 sm:ml-auto">
          <GlobalGraphLink />
          {map?.course_id === courseId && map.points.length > 0 && (
            <RelationSearch scope={{ scope_type: 'course', scope_id: courseId }} onGraphChanged={refresh} />
          )}
        </div>
      </header>
      {state.status === 'ready' && state.refreshError !== undefined && (
        <MapRefreshAlert message={state.refreshError} onRetry={refresh} />
      )}
      {body}
    </div>
  )
}

function CoursePointDetail({
  map,
  point,
  onOpen,
  onCreate,
  onRelations,
}: {
  map: CourseMap
  point: CourseMapPoint
  onOpen: (note: string, sec: string | undefined, node: string) => void
  onCreate: (topic: string) => void
  onRelations: () => void
}): JSX.Element {
  const { t } = useTranslation()
  const titleOf = (taskId: string): string => map.notes.find((note) => note.task_id === taskId)?.title ?? taskId
  return (
    <div
      className="flex max-h-[40%] flex-wrap items-center gap-x-3 gap-y-2 overflow-y-auto border-t border-border px-4 py-3 text-sm"
      data-testid="course-point-detail"
    >
      <span {...contentLabel(point.term)} className="font-medium text-foreground [overflow-wrap:anywhere]">
        {point.term}
      </span>
      <span className="text-xs text-muted-foreground">{t('Mastery {{value}}%', { value: point.mastery })}</span>
      {point.occurrences.map((occurrence) => (
        <Tooltip key={`${occurrence.task_id}:${occurrence.section_id ?? ''}`}>
          <button
            type="button"
            className={cn(controlButton, 'h-7 max-w-full px-2 text-xs')}
            onClick={() => onOpen(occurrence.task_id, occurrence.section_id ?? undefined, point.id)}
          >
            <span {...contentLabel(titleOf(occurrence.task_id))} className="truncate">
              {titleOf(occurrence.task_id)}
            </span>
            {occurrence.count > 1 ? ` ×${occurrence.count}` : ''}
          </button>
        </Tooltip>
      ))}
      <Tooltip>
        <button type="button" className={cn(controlPrimaryButton, 'sm:ml-auto')} onClick={() => onCreate(point.term)}>
          <NotebookPen aria-hidden="true" />
          {t('Create a note about this')}
        </button>
      </Tooltip>
      <PointRelationSummary
        pointId={point.id}
        edges={map.edges}
        terms={new Map(map.points.map((item) => [item.id, item.term]))}
        onOpen={onRelations}
      />
    </div>
  )
}
