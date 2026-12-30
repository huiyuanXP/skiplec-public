import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { controlPrimaryButton, focusRing } from '@/components/ui/controls'
import { ProgressRing } from '@/components/ui/ProgressRing'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import type { Course, CourseCard } from '../../services/api'
import { setCurrentCourseId } from './currentCourse'
import { noteHref, ReviewChips } from './progressParts'
import { contentLabel } from '@/lib/contentLabel'

export function RecentLesson({ courses, cards }: { courses: Course[]; cards: Map<string, CourseCard> }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  // The course list reflects renames and deletions made since progress was loaded.
  let latest: { course: Course; lesson: NonNullable<CourseCard['last_read']> } | undefined
  for (const course of courses) {
    const lesson = cards.get(course.id)?.last_read
    if (lesson && (!latest || Date.parse(lesson.at) > Date.parse(latest.lesson.at))) {
      latest = { course, lesson }
    }
  }
  if (!latest) return null
  const { course, lesson } = latest

  return (
    <section className="flex items-center gap-block border-b border-border pb-block">
      <ProgressRing size={72} value={lesson.completion} label={`${t('Lesson progress')}: ${lesson.title}`} />
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="text-sm text-muted-foreground">
          {course.name} · {t('Last read')}
        </p>
        <h2 {...contentLabel(lesson.title)} className="mt-tight font-serif text-xl">
          {lesson.title}
        </h2>
        <Tooltip>
          <button
            type="button"
            className={cn(controlPrimaryButton, 'mt-row')}
            onClick={() => {
              setCurrentCourseId(course.id)
              navigate(noteHref(lesson.task_id))
            }}
          >
            {t('Continue reading')}
          </button>
        </Tooltip>
      </div>
    </section>
  )
}

export function CourseLessonPreview({ card }: { card: CourseCard }) {
  const { t } = useTranslation()
  const remaining = card.lesson_count - card.lessons.length
  if (card.lesson_count === 0) return <p className="text-sm text-muted-foreground">{t('No lessons yet')}</p>

  return (
    <div className="flex flex-wrap items-center gap-x-row gap-y-tight text-xs text-muted-foreground">
      <div className="flex flex-1 basis-40 gap-tight">
        {card.lessons.map((lesson) => {
          const percent = `${Math.round(lesson.completion * 100)}%`
          return (
            <Tooltip key={lesson.task_id}>
              <Link
                to={`/courses/${encodeURIComponent(card.id)}/lessons/${encodeURIComponent(lesson.task_id)}`}
                aria-label={`${lesson.title} ${percent}`}
                className={cn('group flex h-6 flex-1 items-center rounded-md', focusRing)}
              >
                <span className="h-1.5 w-full rounded-full bg-foreground/10 group-hover:bg-foreground/20">
                  <span
                    className={cn(
                      'block h-full rounded-full',
                      lesson.status === 'done' ? 'bg-foreground' : 'bg-foreground/50',
                    )}
                    style={{ width: percent }}
                  />
                </span>
              </Link>
            </Tooltip>
          )
        })}
        {remaining > 0 && (
          <Tooltip>
            <Link
              to={`/courses/${encodeURIComponent(card.id)}`}
              aria-label={t('{{count}} more lessons', { count: remaining })}
              className={cn('inline-flex h-6 items-center px-1 tabular-nums hover:underline', focusRing)}
            >
              +{remaining}
            </Link>
          </Tooltip>
        )}
      </div>
      <span className="tabular-nums">
        {t('{{done}} / {{total}} lessons', { done: card.summary.done, total: card.lesson_count, count: card.lesson_count })}
      </span>
      <ReviewChips due={card.due_count} atRisk={card.at_risk_count} toVerify={false} />
    </div>
  )
}
