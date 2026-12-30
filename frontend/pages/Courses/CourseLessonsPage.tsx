import { Link, useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { EmptyState } from '@/components/ui/EmptyState'
import { ProgressRing } from '@/components/ui/ProgressRing'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlPrimaryButton, controlQuietButton, focusRing, pageFrame, rowList } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import type { CourseProgress, LessonProgress } from '../../services/api'
import { CourseMapLink } from './CourseMapLinks'
import { setCurrentCourseId } from './currentCourse'
import {
  BackToCourses,
  noteHref,
  PointReview,
  ProgressHeader,
  ProgressNotice,
  ReviewChips,
  statusLabel,
} from './progressParts'
import { useCourseProgress } from './useProgressData'
import { contentLabel } from '@/lib/contentLabel'

function lessonHref(courseId: string, taskId: string) {
  return `/courses/${encodeURIComponent(courseId)}/lessons/${encodeURIComponent(taskId)}`
}

function LessonRow({ courseId, lesson, onOpen }: { courseId: string; lesson: LessonProgress; onOpen: () => void }) {
  const { t } = useTranslation()
  return (
    <li className="flex items-start gap-row py-row sm:items-center">
      <ProgressRing
        size={32}
        value={lesson.summary.completion}
        toVerify={lesson.summary.to_verify}
        label={`${t('Lesson progress')}: ${lesson.title}`}
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-tight sm:flex-row sm:items-center sm:gap-row">
        <div className="min-w-0 flex-1 space-y-tight">
          <Tooltip hint={`${t('Lesson progress')} ${Math.round(lesson.summary.completion * 100)}%`}>
            <Link
              to={lessonHref(courseId, lesson.task_id)}
              {...contentLabel(lesson.title)}
              className={cn('font-medium hover:underline [overflow-wrap:anywhere]', focusRing)}
            >
              {lesson.title}
            </Link>
          </Tooltip>
          <p className="flex flex-wrap items-center gap-x-row gap-y-tight text-xs text-muted-foreground">
            {lesson.opened ? t(statusLabel[lesson.summary.status]) : t('Not opened yet')}
            {lesson.opened && lesson.summary.total > 0 && (
              <span>
                {t('{{done}} of {{total}} chapters done', {
                  done: lesson.summary.done,
                  total: lesson.summary.total,
                  count: lesson.summary.total,
                })}
              </span>
            )}
            <ReviewChips
              due={lesson.due_count}
              atRisk={lesson.at_risk_count}
              toVerify={lesson.opened && lesson.summary.to_verify}
            />
          </p>
        </div>
        <Tooltip>
          <button type="button" className={cn(controlQuietButton, 'max-sm:-ml-2')} onClick={onOpen}>
            {t('Open note')}
          </button>
        </Tooltip>
      </div>
    </li>
  )
}

function nextLesson(lessons: LessonProgress[]) {
  let next: LessonProgress | undefined
  let latest = -Infinity
  for (const lesson of lessons) {
    if (lesson.summary.status === 'done') continue
    const readAt = lesson.last_read_at ? Date.parse(lesson.last_read_at) : -Infinity
    if (!next || readAt > latest) {
      next = lesson
      latest = readAt
    }
  }
  return next
}

function CourseBody({ course }: { course: CourseProgress }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const next = nextLesson(course.lessons)
  const openNotes = (taskId?: string) => {
    setCurrentCourseId(course.id)
    navigate(taskId ? noteHref(taskId) : '/html-notes')
  }

  return (
    <>
      <ProgressHeader
        title={course.name}
        label={t('Course progress')}
        summary={course.summary}
        actions={
          <>
            {next && (
              <Tooltip hint={next.title}>
                <button type="button" className={controlPrimaryButton} onClick={() => openNotes(next.task_id)}>
                  {t('Continue reading')}
                </button>
              </Tooltip>
            )}
            <div className={next ? undefined : 'max-sm:-ml-2'}>
              <CourseMapLink course={course} />
            </div>
          </>
        }
      >
        {t('{{done}} / {{total}} lessons', {
          done: course.summary.done,
          total: course.summary.total,
          count: course.summary.total,
        })}
        <ReviewChips due={course.due_count} atRisk={course.at_risk_count} toVerify={course.summary.to_verify} />
      </ProgressHeader>

      {course.lessons.length === 0 ? (
        <EmptyState
          title={t('No lessons yet')}
          action={
            <Tooltip>
              <button type="button" className={controlPrimaryButton} onClick={() => openNotes()}>
                {t('Open notes')}
              </button>
            </Tooltip>
          }
        >
          {t('Create a Markdown note in this course or use “Move to course” on an existing note.')}
        </EmptyState>
      ) : (
        <ul className={rowList} aria-label={t('Lessons')}>
          {course.lessons.map((lesson) => (
            <LessonRow
              key={lesson.task_id}
              courseId={course.id}
              lesson={lesson}
              onOpen={() => openNotes(lesson.task_id)}
            />
          ))}
        </ul>
      )}
      {course.truncated && (
        <p className="text-xs text-muted-foreground">{t('Only the first lessons of this course are shown.')}</p>
      )}

      {course.review_queue.length > 0 && (
        <section aria-labelledby="review-queue-heading" className="space-y-tight">
          <h2 id="review-queue-heading" className="font-medium">
            {t('Review queue')}
          </h2>
          <ul className={rowList}>
            {course.review_queue.map((entry) => (
              <li key={`${entry.task_id}:${entry.point.id}`} className="flex items-center gap-row py-row text-sm">
                <div className="flex min-w-0 flex-1 flex-col gap-tight [overflow-wrap:anywhere] sm:flex-row sm:items-center sm:justify-between sm:gap-row">
                  <span {...contentLabel(entry.point.term)}>{entry.point.term}</span>
                  <Tooltip>
                    <Link
                      {...contentLabel(entry.lesson_title)}
                      to={lessonHref(course.id, entry.task_id)}
                      className={cn('text-xs text-muted-foreground hover:text-foreground hover:underline', focusRing)}
                    >
                      {entry.lesson_title}
                    </Link>
                  </Tooltip>
                </div>
                <PointReview review={entry.point.review} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}

export function CourseLessonsPage(): JSX.Element {
  const { t } = useTranslation()
  const { courseId } = useParams<{ courseId: string }>()
  const { data, loading, error, notFound, reload } = useCourseProgress(courseId)

  return (
    <div className={pageFrame}>
      <BackToCourses />
      <ProgressNotice
        loading={loading}
        error={error}
        notFound={notFound}
        notFoundText={t('This course was not found.')}
        onRetry={reload}
      />
      {data && <CourseBody course={data} />}
    </div>
  )
}
