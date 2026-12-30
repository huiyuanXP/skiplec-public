/** /courses/:courseId/lessons/:taskId: one lesson's chapters and the mastery of each knowledge point. */

import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check, RotateCcw } from 'lucide-react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Button } from '@/components/ui/button'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { ProgressRing } from '@/components/ui/ProgressRing'
import { EmptyState } from '@/components/ui/EmptyState'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlPrimaryButton, controlQuietButton, pageFrame, rowList } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import { ApiError, apiService, type ChapterProgress, type NoteProgress, type PointProgress } from '../../services/api'
import { describeApiError } from '../../lib/describeApiError'
import { setCurrentCourseId } from './currentCourse'
import { noteHref, PointReview, ProgressHeader, ProgressNotice, ReviewChips, statusLabel } from './progressParts'
import { useNoteProgress } from './useProgressData'
import { contentLabel } from '@/lib/contentLabel'

const kindLabel: Record<PointProgress['kind'], string> = {
  memory: 'Memory',
  concept: 'Concept',
  procedure: 'Procedure',
  design: 'Design',
}

/** How a point's mastery is backed: a recorded answer, the learner's own mark, or nothing yet. */
function evidenceLabel(point: PointProgress): string {
  if (point.verified) return 'Verified by answers'
  if (point.mastery_source === 'manual') return 'Self-marked'
  return 'Not answered yet: to verify'
}

function PointRow({ point }: { point: PointProgress }): JSX.Element {
  const { t } = useTranslation()
  const flagged = point.review === 'due' || point.review === 'at_risk'
  return (
    <li data-point-id={point.id} className="flex items-center gap-row text-sm">
      <div className="min-w-0 flex-1 space-y-tight [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-x-row gap-y-tight">
          <span {...contentLabel(point.term)}>{point.term}</span>
          {flagged && <PointReview review={point.review} />}
        </div>
        <p className="text-xs text-muted-foreground">
          {t(kindLabel[point.kind])} · {t(evidenceLabel(point))}
        </p>
      </div>
      <span
        role="progressbar"
        aria-label={`${t('Mastery')}: ${point.term}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(point.effective_mastery)}
        className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-foreground/10 sm:w-24"
      >
        <span
          className={cn('block h-full rounded-full', point.verified ? 'bg-foreground' : 'bg-foreground/40')}
          style={{ width: `${Math.round(point.effective_mastery)}%` }}
        />
      </span>
      <span className="w-9 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
        {Math.round(point.effective_mastery)}%
      </span>
    </li>
  )
}

interface ChapterSectionProps {
  chapter: ChapterProgress
  busy: boolean
  onToggleComplete: () => void
}

function ChapterSection({ chapter, busy, onToggleComplete }: ChapterSectionProps): JSX.Element {
  const { t } = useTranslation()
  return (
    <section
      data-chapter-index={chapter.index}
      data-manual-complete={chapter.manual_complete ? 'true' : 'false'}
      aria-label={chapter.title}
      className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-row py-block first:pt-0"
    >
      <ProgressRing
        size={36}
        value={chapter.completion}
        toVerify={chapter.to_verify}
        label={`${t('Chapter progress')}: ${chapter.title}`}
      />
      <div className="flex flex-col items-start gap-tight sm:flex-row sm:items-center sm:gap-row">
        <div className="min-w-0 flex-1 space-y-tight">
          <h2 {...contentLabel(chapter.title)} className="font-medium [overflow-wrap:anywhere]">
            {chapter.title}
          </h2>
          <p className="flex flex-wrap items-center gap-x-row gap-y-tight text-xs text-muted-foreground">
            <span data-read-status={chapter.read_status}>
              {t('Read {{percent}}%', { percent: Math.round(chapter.read_fraction * 100) })}
            </span>
            <span>{t(statusLabel[chapter.status])}</span>
            {chapter.manual_complete && <span data-manual-marker="true">{t('Completed manually')}</span>}
            <ReviewChips due={chapter.due_count} atRisk={chapter.at_risk_count} toVerify={chapter.to_verify} />
          </p>
        </div>
        <Tooltip>
          <button
            type="button"
            className={cn(controlQuietButton, 'max-sm:-ml-2 aria-pressed:text-foreground')}
            aria-pressed={chapter.manual_complete}
            aria-label={`${chapter.manual_complete ? t('Unmark chapter complete') : t('Mark chapter complete')}: ${chapter.title}`}
            disabled={busy}
            onClick={onToggleComplete}
          >
            {chapter.manual_complete && <Check aria-hidden="true" />}
            {chapter.manual_complete ? t('Completed') : t('Mark complete')}
          </button>
        </Tooltip>
      </div>
      {chapter.points.length === 0 ? (
        <p className="col-start-2 text-xs text-muted-foreground">{t('No knowledge points in this chapter yet.')}</p>
      ) : (
        <ul className="col-start-2 space-y-row" aria-label={`${t('Knowledge points')}: ${chapter.title}`}>
          {chapter.points.map((point) => (
            <PointRow key={point.id} point={point} />
          ))}
        </ul>
      )}
    </section>
  )
}

function LessonBody({
  courseId,
  lesson,
  onNoteChange,
}: {
  courseId: string
  lesson: NoteProgress
  onNoteChange: (next: NoteProgress) => void
}): JSX.Element {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [resetOpen, setResetOpen] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetError, setResetError] = useState<string | null>(null)
  const [busyChapter, setBusyChapter] = useState<number | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const openNote = () => {
    setCurrentCourseId(courseId)
    navigate(noteHref(lesson.task_id))
  }
  const resetReading = async () => {
    if (resetting || busyRef.current) return
    busyRef.current = true
    setResetting(true)
    setResetError(null)
    try {
      const next = await apiService.resetReading(lesson.task_id)
      if (!mountedRef.current) return
      onNoteChange(next)
      setResetOpen(false)
    } catch (failure) {
      if (mountedRef.current) setResetError(describeApiError(failure, 'progress-reset'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setResetting(false)
    }
  }
  const toggleChapter = async (chapter: ChapterProgress) => {
    if (busyChapter !== null || busyRef.current) return
    busyRef.current = true
    setBusyChapter(chapter.index)
    setActionError(null)
    try {
      const next = await apiService.setChapterCompletion(
        lesson.task_id,
        chapter.index,
        !chapter.manual_complete,
        lesson.note_digest,
        lesson.chapters.length,
      )
      if (mountedRef.current) onNoteChange(next)
    } catch (failure) {
      if (!mountedRef.current) return
      if (failure instanceof ApiError && failure.statusCode === 409) {
        setActionError(t("The note's chapters changed; check the updated list and mark the chapter again."))
        try {
          const next = await apiService.getNoteProgress(lesson.task_id)
          if (mountedRef.current) onNoteChange(next)
        } catch (refreshFailure) {
          if (mountedRef.current) setActionError(describeApiError(refreshFailure, 'progress-chapter-complete'))
        }
        return
      }
      setActionError(describeApiError(failure, 'progress-chapter-complete'))
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusyChapter(null)
    }
  }
  const hasChapters = lesson.opened && lesson.chapters.length > 0
  const openButton = (
    <Tooltip>
      <button type="button" className={controlPrimaryButton} onClick={openNote}>
        {t('Open note')}
      </button>
    </Tooltip>
  )
  return (
    <>
      <ProgressHeader
        title={lesson.title}
        label={t('Lesson progress')}
        summary={lesson.summary}
        actions={
          lesson.opened && (
            <>
              <Tooltip>
                <button
                  type="button"
                  className={cn(controlQuietButton, 'max-sm:-ml-2')}
                  onClick={() => setResetOpen(true)}
                >
                  <RotateCcw aria-hidden="true" />
                  {t('Reset reading progress')}
                </button>
              </Tooltip>
              {hasChapters && openButton}
            </>
          )
        }
      >
        {t('{{done}} of {{total}} chapters done', {
          done: lesson.summary.done,
          total: lesson.summary.total,
          count: lesson.summary.total,
        })}
        <ReviewChips due={lesson.due_count} atRisk={lesson.at_risk_count} toVerify={lesson.summary.to_verify} />
      </ProgressHeader>

      {actionError && (
        <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
          {explainError(actionError, t)}
        </p>
      )}

      {!hasChapters ? (
        <EmptyState title={lesson.opened ? t('No chapters yet') : t('Not opened yet')} action={openButton}>
          {lesson.opened
            ? t('Add text to the note to start tracking your reading progress.')
            : t('Open this note once and its chapters and knowledge points appear here.')}
        </EmptyState>
      ) : (
        <div className={rowList}>
          {lesson.chapters.map((chapter) => (
            <ChapterSection
              key={chapter.index}
              chapter={chapter}
              busy={busyChapter !== null}
              onToggleComplete={() => void toggleChapter(chapter)}
            />
          ))}
        </div>
      )}

      {resetOpen && (
        <ModalFrame
          title={t('Reset reading progress?')}
          onClose={() => {
            if (!resetting) setResetOpen(false)
          }}
          busy={resetting}
          footer={
            <>
              <Tooltip>
                <Button variant="outline" onClick={() => setResetOpen(false)} disabled={resetting}>
                  {t('Cancel')}
                </Button>
              </Tooltip>
              <Tooltip>
                <Button variant="destructive" onClick={() => void resetReading()} disabled={resetting}>
                  {resetting ? t('Resetting...') : t('Reset progress')}
                </Button>
              </Tooltip>
            </>
          }
        >
          <div className="flex flex-col gap-3">
            <p className="text-sm text-muted-foreground">
              {t(
                'Reading progress and manual chapter marks for "{{title}}" return to zero. Chapters and knowledge points stay.',
                {
                  title: lesson.title,
                },
              )}
            </p>
            {resetError && (
              <p role="alert" className="text-sm text-destructive">
                {explainError(resetError, t)}
              </p>
            )}
          </div>
        </ModalFrame>
      )}
    </>
  )
}

export function LessonDetailPage(): JSX.Element {
  const { t } = useTranslation()
  const { courseId = '', taskId } = useParams<{ courseId: string; taskId: string }>()
  const { data, loading, error, notFound, reload, replace } = useNoteProgress(taskId)

  return (
    <div className={pageFrame}>
      <Tooltip>
        <Link to={`/courses/${encodeURIComponent(courseId)}`} className={cn(controlQuietButton, '-ml-2 self-start')}>
          <ArrowLeft aria-hidden="true" />
          {t('Back to lessons')}
        </Link>
      </Tooltip>
      <ProgressNotice
        loading={loading}
        error={error}
        notFound={notFound}
        notFoundText={t('This lesson was not found.')}
        onRetry={reload}
      />
      {data && <LessonBody key={data.task_id} courseId={courseId} lesson={data} onNoteChange={replace} />}
    </div>
  )
}
