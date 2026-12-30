import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { useNavigate } from 'react-router-dom'
import { MoveRight } from 'lucide-react'
import { apiService } from '../../services/api'
import { cn } from '@/lib/utils'
import { controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { BackToCourses } from './progressParts'
import { GraphCanvas } from '../../components/KnowledgeMap/GraphCanvas'
import { MapNotice } from '../../components/KnowledgeMap/MapNotice'
import { layoutGlobalMap, USER_NODE_ID, type LayoutNode } from '../../components/KnowledgeMap/mapLayout'
import { useMapResource } from '../../components/KnowledgeMap/useMapResource'

/**
 * `/courses/graph`: the user's courses as a forest around a virtual user node. Courses without
 * prerequisites hang on the user node; a course that requires another is laid out further out along
 * the dependency direction. A course opens its course map.
 */
export function GlobalGraphPage(): JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { state, reload } = useMapResource('global', (signal) => apiService.getGlobalMap({ signal }))
  const map = state.status === 'ready' ? state.data : null
  const layout = useMemo(() => (map ? layoutGlobalMap(map, { user: t('You') }) : null), [map, t])

  let body: JSX.Element
  if (state.status === 'idle' || state.status === 'loading') {
    body = <MapNotice title={t('Course graph')}>{t('Loading the map...')}</MapNotice>
  } else if (state.status === 'failed' || state.status === 'missing') {
    body = (
      <MapNotice title={t('The map could not be loaded.')} role="alert">
        <span className="block break-words">{state.status === 'failed' ? explainError(state.message, t) : ''}</span>
        <Tooltip>
          <button type="button" className={cn(controlButton, 'mt-row')} onClick={reload}>
            {t('Retry')}
          </button>
        </Tooltip>
      </MapNotice>
    )
  } else if (!map || !layout) {
    body = <></>
  } else if (map.courses.length === 0) {
    body = (
      <MapNotice title={t('No courses yet')}>
        <span className="block">{t('Create a course to see how your courses connect.')}</span>
        <span className="mt-row inline-flex">
          <BackToCourses />
        </span>
      </MapNotice>
    )
  } else {
    const activate = (node: LayoutNode): void => {
      if (node.id !== USER_NODE_ID) navigate(`/courses/${encodeURIComponent(node.id)}/map`)
    }
    body = (
      <>
        <GraphCanvas layout={layout} label={t('Course graph')} onActivate={activate} className="min-h-0 flex-1" />
        {map.uncategorized_note_count > 0 && (
          <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">
            {t('{{count}} notes are not in a course.', { count: map.uncategorized_note_count })}
          </p>
        )}
      </>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-x-row gap-y-tight border-b border-border px-4 py-row">
        <BackToCourses />
        <h1 className="font-serif text-lg font-medium text-foreground">{t('Course graph')}</h1>
        {map && map.courses.length > 0 && (
          <div
            role="img"
            aria-label={t(
              'Arrows point from a prerequisite course to the course that requires it. Open a course to see its map.',
            )}
            className="flex items-center gap-tight text-xs text-muted-foreground"
          >
            <span className="size-1.5 rounded-full bg-current" />
            <MoveRight className="size-5" aria-hidden="true" />
            <span className="size-1.5 rounded-full bg-current" />
            <span className="ml-tight">{t('Prerequisite → Dependent course')}</span>
          </div>
        )}
      </header>
      {body}
    </div>
  )
}
