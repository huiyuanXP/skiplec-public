import { useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { ContentText } from '@/components/ContentText'
import { PointEvidence } from '@/components/KnowledgePoint/PointEvidence'
import { PointStudy } from '@/components/KnowledgePoint/PointStudy'
import { usePointDetail } from '@/components/KnowledgePoint/usePointDetail'
import { useTaskNotifications } from '@/components/NotificationSystem'
import { controlButton, controlQuietButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { describeApiError } from '@/lib/describeApiError'
import { undoFailureMessage } from '@/lib/knowledgeUndo'
import { explainError } from '@/lib/providerErrors'
import type { SlotRender } from '@/platform/slots'
import { apiService } from '@/services/api'
import type {
  KnowledgeKind,
  KnowledgePointDetail,
  PointChangeSummary,
  PointNotes as Notes,
} from '@/services/api/knowledgeApi'
import { KNOWLEDGE_KIND_LABELS } from '../../components/KnowledgePointFormDialog'
import { PointNotes } from './PointNotes'

function usePointNotes(pointId: string) {
  const [data, setData] = useState<Notes | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError(null)
    apiService.listPointNotes(pointId, { signal }).then(
      (notes) => {
        if (!signal.aborted) setData(notes)
      },
      (failure: unknown) => {
        if (!signal.aborted) setError(describeApiError(failure, 'knowledge-point-notes'))
      },
    )
    return () => controller.abort()
  }, [pointId, attempt])

  return { data, error, retry: () => setAttempt((n) => n + 1) }
}

const CHANGE_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
}

function changeDate(iso: string, language: string): string {
  return new Date(iso).toLocaleString(language, CHANGE_DATE_OPTIONS)
}

function kindLabel(kind: string | null, t: (key: string) => string): string {
  return kind && kind in KNOWLEDGE_KIND_LABELS ? t(KNOWLEDGE_KIND_LABELS[kind as KnowledgeKind]) : kind ?? ''
}

const CHANGE_FIELD_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['term', 'Term'],
  ['kind', 'Kind'],
  ['definition', 'Definition'],
  ['course_id', 'Course'],
]

function changedFieldLabels(before: PointChangeSummary['before']): string[] {
  return CHANGE_FIELD_LABELS
    .filter(([key]) => Object.prototype.hasOwnProperty.call(before, key))
    .map(([, label]) => label)
}

function BeforeChange({
  before,
  courseNames,
}: {
  before: PointChangeSummary['before']
  courseNames: Record<string, string> | null
}) {
  const { t } = useTranslation()
  const has = (field: string) => Object.prototype.hasOwnProperty.call(before, field)
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-md bg-foreground/[0.04] p-2 text-xs [overflow-wrap:anywhere]">
      {has('term') && (
        <>
          <dt className="text-muted-foreground">{t('Term')}</dt>
          <dd {...contentLabel(before.term ?? '')}>{before.term}</dd>
        </>
      )}
      {has('kind') && (
        <>
          <dt className="text-muted-foreground">{t('Kind')}</dt>
          <dd>{kindLabel(before.kind, t)}</dd>
        </>
      )}
      {has('definition') && (
        <>
          <dt className="text-muted-foreground">{t('Definition')}</dt>
          <dd className="whitespace-pre-wrap">
            {before.definition ? <ContentText text={before.definition} /> : t('No definition yet.')}
          </dd>
        </>
      )}
      {has('course_id') && (
        <>
          <dt className="text-muted-foreground">{t('Course')}</dt>
          <dd>
            {before.course_id
              ? courseNames?.[before.course_id] ?? before.course_id
              : t('No course')}
          </dd>
        </>
      )}
    </dl>
  )
}

interface PointChangeProps {
  change: PointChangeSummary
  courseNames: Record<string, string> | null
  language: string
  undoing: boolean
  onUndo: (change: PointChangeSummary) => Promise<string | null>
}

/** One undoable change with its own before-change panel and error message. */
function PointChange({ change, courseNames, language, undoing, onUndo }: PointChangeProps) {
  const { t } = useTranslation()
  const [showBefore, setShowBefore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fields = changedFieldLabels(change.before).map((label) => t(label))
  const when = change.by_user
    ? t('Changed by you on {{date}}', { date: changeDate(change.at, language) })
    : t('Changed by {{name}} on {{date}}', {
        name: change.writer_label ?? t('an agent'),
        date: changeDate(change.at, language),
      })
  const undo = async () => {
    setError(null)
    const failure = await onUndo(change)
    if (failure !== null) setError(failure)
  }
  return (
    <div className="space-y-tight">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span>
          {when}
          {fields.length > 0 ? ` · ${fields.join(', ')}` : ''}
        </span>
        <button
          type="button"
          className={controlQuietButton}
          aria-expanded={showBefore}
          onClick={() => setShowBefore((open) => !open)}
        >
          {t('Before this change')}
        </button>
        <button
          type="button"
          className={controlQuietButton}
          disabled={undoing}
          onClick={() => void undo()}
        >
          {change.point_count > 1
            ? t('Undo for all {{count}} points', { count: change.point_count })
            : t('Undo this change')}
        </button>
      </div>
      {showBefore && <BeforeChange before={change.before} courseNames={courseNames} />}
      {error && (
        <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">
          {explainError(error, t)}
        </p>
      )}
    </div>
  )
}

interface PointDetailsProps {
  pointId: string
  expandedRow: RefObject<HTMLTableRowElement>
  renderSlot?: SlotRender
  vibeEnabled: boolean
  onChanged: () => void
  onEdit: (point: KnowledgePointDetail) => void
  onClose?: () => void
}

export function PointDetails({
  pointId, expandedRow, renderSlot, vibeEnabled, onChanged, onEdit, onClose,
}: PointDetailsProps) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { notifySuccess } = useTaskNotifications()
  const notes = usePointNotes(pointId)
  const taskId = notes.data?.notes.find((note) => note.count > 0)?.task_id ?? null
  const point = usePointDetail(pointId, { taskId, onChanged })
  const { detail, loadError } = point
  const mastered = detail?.mastery === 100
  const ready = Boolean(detail || loadError)
  const { state } = useLocation()
  const clicked = useNavigationType() !== 'POP' && state?.clicked === true
  const scrolled = useRef(false)
  const changes = detail?.changes ?? []
  const newestChange = changes[0] ?? null
  const earlierChanges = changes.slice(1)
  const [showEarlier, setShowEarlier] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const undoingRef = useRef(false)
  const [courseNames, setCourseNames] = useState<Record<string, string> | null>(null)
  const needsCourses = Boolean(
    detail?.course_id ||
      changes.some((change) => change.before.course_id || change.after.course_id),
  )
  const missingPoint = !detail && loadError !== null && loadError.toLowerCase().includes('knowledge point not found')

  useEffect(() => {
    setShowEarlier(false)
  }, [pointId])

  useEffect(() => {
    if (!needsCourses || courseNames) return
    let active = true
    apiService.listCourses().then(
      (list) => {
        if (!active) return
        setCourseNames(Object.fromEntries(list.map((course) => [course.id, course.name])))
      },
      () => undefined,
    )
    return () => {
      active = false
    }
  }, [needsCourses, courseNames])

  // A row opened from a link, another page or history scrolls to the top; a click keeps the page in place.
  // The last row only has room to scroll up once its detail takes up space.
  useEffect(() => {
    if (scrolled.current || (!clicked && !ready)) return
    scrolled.current = true
    expandedRow.current?.scrollIntoView?.({ block: clicked ? 'nearest' : 'start' })
  }, [expandedRow, clicked, ready])

  const describeIds = (ids: string[]): string => {
    if (ids.length === 0) return ''
    const term = detail && ids.includes(pointId) ? detail.term : null
    if (!term) return t('{{count}} knowledge points', { count: ids.length })
    const others = ids.length - 1
    if (others === 0) return term
    return t('{{terms}} and {{count}} more', { terms: term, count: others })
  }

  const undoChange = async (change: PointChangeSummary): Promise<string | null> => {
    if (undoingRef.current) return null
    undoingRef.current = true
    setUndoing(true)
    try {
      const result = await apiService.undoKnowledgeChange(change.change_id)
      const summary = [
        result.changed.length > 0
          ? t('Kept, changed again since: {{terms}}', { terms: describeIds(result.changed) })
          : '',
        result.missing.length > 0
          ? t('Not undone, already deleted: {{terms}}', { terms: describeIds(result.missing) })
          : '',
      ].filter(Boolean).join(' ')
      notifySuccess(t('Change undone'), summary || detail?.term || '')
      await point.reload()
      onChanged()
      return null
    } catch (failure) {
      return undoFailureMessage(failure, t)
    } finally {
      undoingRef.current = false
      setUndoing(false)
    }
  }

  const language = i18n?.language ?? 'en'
  const headerCourse = detail?.course_id ? courseNames?.[detail.course_id] ?? null : null

  return (
    <section className="min-w-0 space-y-row text-sm [overflow-wrap:anywhere]">
      {onClose && !missingPoint && (
        <header className="flex items-start justify-end gap-tight">
          {detail && (
            <div className="mr-auto min-w-0 pt-1">
              <h2 {...contentLabel(detail.term)} className="text-base font-medium">{detail.term}</h2>
              {headerCourse && <p className="text-xs text-muted-foreground">{headerCourse}</p>}
            </div>
          )}
          {detail && (
            <Tooltip>
              <button type="button" className={controlQuietButton} onClick={() => onEdit(detail)}>{t('Edit')}</button>
            </Tooltip>
          )}
          <Tooltip>
            <button type="button" className={controlButton} onClick={onClose}>{t('Close')}</button>
          </Tooltip>
        </header>
      )}
      {loadError && (
        <div role="alert" className="flex items-center gap-row text-destructive">
          {missingPoint ? t('This knowledge point was not found.') : explainError(loadError, t)}
          {missingPoint
            ? onClose && (
              <Tooltip>
                <button type="button" className={controlButton} onClick={onClose}>{t('Close')}</button>
              </Tooltip>
            )
            : (
              <Tooltip>
                <button type="button" className={controlButton} onClick={point.reload}>{t('Retry')}</button>
              </Tooltip>
            )}
        </div>
      )}
      {!ready && <p role="status" className="text-muted-foreground">{t('Loading...')}</p>}
      {detail && (
        <>
          {detail.definition ? (
            <p {...contentLabel(detail.definition)} className="whitespace-pre-wrap leading-relaxed">
              <ContentText text={detail.definition} />
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-tight text-muted-foreground">
              {t('No definition yet.')}
              <Tooltip>
                <button type="button" className={controlQuietButton} onClick={() => onEdit(detail)}>
                  {t('Write a definition')}
                </button>
              </Tooltip>
            </div>
          )}
          {newestChange && (
            <div className="space-y-tight">
              <PointChange
                key={`${pointId}:${newestChange.change_id}`}
                change={newestChange}
                courseNames={courseNames}
                language={language}
                undoing={undoing}
                onUndo={undoChange}
              />
              {earlierChanges.length > 0 && (
                <>
                  <button
                    type="button"
                    className={controlQuietButton}
                    aria-expanded={showEarlier}
                    onClick={() => setShowEarlier((open) => !open)}
                  >
                    {t('Earlier changes ({{count}})', { count: earlierChanges.length })}
                  </button>
                  {showEarlier && earlierChanges.map((change) => (
                    <PointChange
                      key={`${pointId}:${change.change_id}`}
                      change={change}
                      courseNames={courseNames}
                      language={language}
                      undoing={undoing}
                      onUndo={undoChange}
                    />
                  ))}
                </>
              )}
            </div>
          )}
          <PointStudy
            defaultOpen
            detail={detail}
            explanation={point.explanation}
            explaining={point.explaining}
            error={point.error}
            onExplain={point.explain}
            onRestore={point.restoreExplanation}
            renderSlot={renderSlot}
            host={{
              taskId,
              close: () => undefined,
              isPanelVisible: () => false,
              setUrlNode: () => undefined,
              mobilePanel: null,
              openPanel: (panel) => {
                if (taskId) navigate(`/html-notes?note=${encodeURIComponent(taskId)}&panel=${encodeURIComponent(panel)}`)
              },
            }}
          />
          {vibeEnabled && notes.data && !taskId && (
            <p className="text-xs text-muted-foreground">{t('Vibe Study opens beside a note that contains this term.')}</p>
          )}
          <PointNotes {...notes} />
          <PointEvidence
            detail={detail}
            onChanged={() => {
              void point.reload()
              onChanged()
            }}
          />
          <Tooltip>
            <button
              type="button"
              className={controlButton}
              disabled={point.busy}
              onClick={() => void point.setMastery(mastered ? 'reset' : 'mark_mastered')}
            >
              {mastered ? t('Reset to not mastered') : t('Mark as mastered')}
            </button>
          </Tooltip>
        </>
      )}
    </section>
  )
}
