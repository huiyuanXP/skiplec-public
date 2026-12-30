import { ContentText } from '@/components/ContentText'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import {
  controlButton,
  controlField,
  controlPrimaryButton,
  controlQuietButton,
  controlSegmentButton,
  controlSegmentTrack,
  pageFrame,
  pageTitle,
} from '@/components/ui/controls'
import { EmptyState } from '@/components/ui/EmptyState'
import { Tooltip } from '@/components/ui/Tooltip'
import { describeApiError } from '@/lib/describeApiError'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { apiService, type Course, type ReviewCard, type ReviewDue, type ReviewGrade, type ReviewStats } from '../../services/api'
import { knowledgeConflictCode } from '../../services/api/knowledgeApi'
import { ReviewHistory } from './ReviewHistory'
import { GRADES, ReviewSummary } from './ReviewSummary'
import { contentLabel } from '@/lib/contentLabel'

const KIND_LABELS: Record<ReviewCard['point']['kind'], string> = {
  memory: 'Memory',
  concept: 'Concept',
  procedure: 'Procedure',
  design: 'Design',
}

const EMPTY_COUNTS: Record<ReviewGrade, number> = { again: 0, hard: 0, good: 0, easy: 0 }

/** The browser's IANA timezone; the server groups review days by it. */
function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}

function isButtonLike(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && Boolean(target.closest('button, a'))
}

interface CourseFilterProps {
  courses: Course[]
  value: string
  disabled: boolean
  onChange: (value: string) => void
}

function CourseFilter({ courses, value, disabled, onChange }: CourseFilterProps) {
  const { t } = useTranslation()
  const options = [{ id: '', name: t('All courses') }, ...courses]
  if (options.length >= 6) {
    return (
      <select
        {...contentLabel(courses.find((course) => course.id === value)?.name)}
        aria-label={t('Course')}
        className={cn(controlField, 'font-sans ml-auto h-8 w-auto max-w-full sm:max-w-xs')}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map(({ id, name }) => (
          <option {...contentLabel(name)} key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    )
  }

  return (
    <div role="group" aria-label={t('Course')} className={cn(controlSegmentTrack, 'ml-auto max-w-full flex-wrap')}>
      {options.map(({ id, name }) => (
        <Tooltip key={id}>
          <button
            type="button"
            aria-pressed={value === id}
            disabled={disabled}
            className={cn(controlSegmentButton, 'min-w-0 grow')}
            onClick={() => onChange(id)}
          >
            <span {...contentLabel(name)} className="truncate">
              {name}
            </span>
          </button>
        </Tooltip>
      ))}
    </div>
  )
}

function NoDueCards({ stats, clearCourse }: { stats: ReviewStats | null; clearCourse?: () => void }) {
  const { t } = useTranslation()
  const firstReview = stats?.total_reviews === 0
  let message = stats && t("You're all caught up for today.")
  if (firstReview) {
    message = t('Terms you save as knowledge points appear here when spaced repetition schedules them for review.')
  } else if (clearCourse) {
    message = t('No cards are due for this course right now.')
  }

  return (
    <EmptyState
      title={t('No cards are due right now.')}
      action={firstReview || clearCourse ? (
        <div className="flex flex-wrap justify-center gap-row">
          {firstReview && (
            <Tooltip>
              <Link to="/knowledge" className={controlPrimaryButton}>{t('View knowledge points')}</Link>
            </Tooltip>
          )}
          {clearCourse && (
            <Tooltip>
              <button type="button" className={firstReview ? controlQuietButton : controlPrimaryButton} onClick={clearCourse}>
                {t('Show all courses')}
              </button>
            </Tooltip>
          )}
        </div>
      ) : undefined}
    >
      {message}
    </EmptyState>
  )
}

export function ReviewPage(): JSX.Element {
  const { t } = useTranslation()
  const [timeZone] = useState(localTimeZone)
  const [courses, setCourses] = useState<Course[]>([])
  const [courseError, setCourseError] = useState<string | null>(null)
  const [courseToken, setCourseToken] = useState(0)
  const [courseId, setCourseId] = useState('')
  const [due, setDue] = useState<ReviewDue | null>(null)
  const [index, setIndex] = useState(0)
  const [revealed, setRevealed] = useState(false)
  const [grading, setGrading] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [gradeError, setGradeError] = useState<{ message: string; grade: ReviewGrade } | null>(null)
  const [refreshReason, setRefreshReason] = useState<'card_changed' | 'daily_limit_reached' | null>(null)
  const [counts, setCounts] = useState<Record<ReviewGrade, number>>(EMPTY_COUNTS)
  const [reloadToken, setReloadToken] = useState(0)
  const [loadTick, setLoadTick] = useState(0)
  const [stats, setStats] = useState<ReviewStats | null>(null)
  const [statsError, setStatsError] = useState<string | null>(null)
  const [statsToken, setStatsToken] = useState(0)
  const sessionRef = useRef(0)
  const submittingRef = useRef(false)
  const answerRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const cardSectionRef = useRef<HTMLElement>(null)
  const focusCardsAfterLoadRef = useRef(false)

  useEffect(() => {
    let active = true
    setCourseError(null)
    apiService
      .listCourses()
      .then((list) => {
        if (active) setCourses(list)
      })
      .catch((failure) => {
        if (active) setCourseError(describeApiError(failure, 'review-courses'))
      })
    return () => {
      active = false
    }
  }, [courseToken])

  useEffect(() => {
    let active = true
    setStatsError(null)
    apiService
      .getReviewStats(timeZone)
      .then((next) => {
        if (active) setStats(next)
      })
      .catch((failure) => {
        if (active) setStatsError(describeApiError(failure, 'review-stats'))
      })
    return () => {
      active = false
    }
  }, [statsToken, timeZone])

  useEffect(() => {
    const session = ++sessionRef.current
    let active = true
    setLoading(true)
    setLoadError(null)
    apiService
      .getDueReviews(courseId || undefined, 50, timeZone)
      .then((response) => {
        if (!active || session !== sessionRef.current) return
        setDue(response)
        setIndex(0)
        setRevealed(false)
        setGradeError(null)
      })
      .catch((failure) => {
        if (!active || session !== sessionRef.current) return
        setDue(null)
        setLoadError(describeApiError(failure, 'review-due'))
      })
      .finally(() => {
        if (active && session === sessionRef.current) {
          setLoading(false)
          setLoadTick((value) => value + 1)
        }
      })
    return () => {
      active = false
    }
  }, [courseId, reloadToken, timeZone])

  const cards = due?.items ?? []
  const current = cards[index]
  const completed = due && index === cards.length && (cards.length > 0 || Object.values(counts).some(Boolean))

  useEffect(() => {
    if (revealed) answerRef.current?.focus()
  }, [revealed, current?.review_id])

  useEffect(() => {
    if (index > 0 && current) headingRef.current?.focus()
  }, [current, index])

  useEffect(() => {
    if (loading || !focusCardsAfterLoadRef.current) return
    focusCardsAfterLoadRef.current = false
    if (current) headingRef.current?.focus()
    else if (!completed) cardSectionRef.current?.focus()
  }, [loading, current, loadTick, completed])

  const reload = useCallback(() => {
    focusCardsAfterLoadRef.current = true
    setLoading(true)
    setReloadToken((value) => value + 1)
  }, [])

  const gradeCard = useCallback(
    async (grade: ReviewGrade) => {
      if (!current || loading || grading || submittingRef.current) return
      const session = sessionRef.current
      submittingRef.current = true
      setGrading(true)
      setGradeError(null)
      try {
        await apiService.gradeReview(current.review_id, current.point.id, grade, current.card_version, timeZone)
        if (session !== sessionRef.current) return
        setCounts((previous) => ({ ...previous, [grade]: previous[grade] + 1 }))
        setRefreshReason(null)
        setRevealed(false)
        setStatsToken((value) => value + 1)
        setIndex(index + 1)
      } catch (failure) {
        if (session !== sessionRef.current) return
        const code = knowledgeConflictCode(failure)
        if (code === 'card_changed' || code === 'daily_limit_reached') {
          setRevealed(false)
          setRefreshReason(code)
          reload()
        } else {
          setGradeError({ message: describeApiError(failure, 'review-grade'), grade })
        }
      } finally {
        if (session === sessionRef.current) setGrading(false)
        submittingRef.current = false
      }
    },
    [current, grading, index, loading, reload, timeZone],
  )

  const skipCard = useCallback(() => {
    if (!current || loading || grading || submittingRef.current) return
    setGradeError(null)
    setRefreshReason(null)
    setRevealed(false)
    setIndex(index + 1)
  }, [current, grading, index, loading])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditable(event.target) || !current || loading || grading) return
      const key = event.key
      const revealKey = key === ' ' || key === 'Spacebar' || key === 'Enter'
      if (revealKey) {
        if (!revealed && !isButtonLike(event.target)) {
          event.preventDefault()
          setRevealed(true)
        }
        return
      }
      if (!revealed) return
      const chosen = GRADES.find((entry) => entry.key === key)
      if (!chosen) return
      event.preventDefault()
      void gradeCard(chosen.grade)
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [current, grading, gradeCard, loading, revealed])

  const selectCourse = (value: string) => {
    if (grading || loading || courseId === value) return
    focusCardsAfterLoadRef.current = true
    setCounts(EMPTY_COUNTS)
    setRefreshReason(null)
    setCourseId(value)
  }

  const total = cards.length
  const remainingCards = cards.slice(index)
  const newRemaining = remainingCards.filter((card) => card.is_new).length
  const reviewRemaining = remainingCards.length - newRemaining
  const showFilter = courses.length > 0 && Boolean(current || courseId || (loading && due?.course_id))
  const requestError = loadError || (current && courseError)
  const progress = t('Card {{current}} of {{total}}', { current: index + 1, total })
  const restart = () => {
    setCounts(EMPTY_COUNTS)
    setRefreshReason(null)
    reload()
  }

  return (
    <div className={pageFrame}>
      <header className="flex flex-col gap-row">
        <Tooltip>
          <Link to="/knowledge" className="inline-flex w-fit items-center gap-tight text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-4" aria-hidden="true" />
            {t('Back to knowledge')}
          </Link>
        </Tooltip>
        <h1 className={pageTitle}>{t('Review')}</h1>
      </header>

      <section
        ref={cardSectionRef}
        tabIndex={-1}
        aria-label={t('Review cards')}
        aria-busy={loading}
        className="flex flex-col gap-row focus:outline-none"
      >
        {showFilter && (
          <CourseFilter courses={courses} value={courseId} disabled={grading || loading} onChange={selectCourse} />
        )}
        {loading && !current && <p className="text-sm text-muted-foreground">{t('Loading due cards...')}</p>}
        {requestError && (
          <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
            <span className="[overflow-wrap:anywhere]">{explainError(requestError, t)}</span>
            <Tooltip>
              <button
                type="button"
                className={controlButton}
                onClick={loadError ? reload : () => setCourseToken((value) => value + 1)}
              >
                {t('Retry')}
              </button>
            </Tooltip>
          </div>
        )}
        {!loading && !loadError && refreshReason && (
          <p role="status" className="rounded-md bg-foreground/[0.05] px-3 py-2 text-sm text-foreground/85">
            {refreshReason === 'card_changed'
              ? t('This card was edited or reviewed elsewhere. The queue has been updated.')
              : t('You’ve reached today’s new card limit. The queue has been updated.')}
          </p>
        )}
        {!loading && completed && <ReviewSummary counts={counts} onRestart={restart} />}
        {!loading && !loadError && !completed && !current && (
          <NoDueCards stats={stats} clearCourse={courseId ? () => selectCourse('') : undefined} />
        )}
        {current && (
          <>
            <div className="flex items-center gap-row text-xs tabular-nums text-muted-foreground">
              <span>{t('New {{newCount}} · Review {{reviewCount}}', { newCount: newRemaining, reviewCount: reviewRemaining })}</span>
              <div
                role="progressbar"
                aria-label={t('Review progress')}
                aria-valuemin={0}
                aria-valuemax={total}
                aria-valuenow={index + 1}
                aria-valuetext={progress}
                className="h-1 flex-1 overflow-hidden rounded-full bg-foreground/10"
              >
                <div className="h-full rounded-full bg-foreground/70" style={{ width: `${((index + 1) / total) * 100}%` }} />
              </div>
              <span>{progress}</span>
            </div>
            <article
              aria-label={t('Current card')}
              className="flex min-h-80 flex-col gap-block rounded-lg sm:min-h-72 bg-card p-block ring-1 ring-border"
            >
              <div className="flex items-center gap-row text-xs text-muted-foreground">
                {current.is_new && (
                  <span className="rounded-sm bg-foreground/10 px-2 py-0.5 text-foreground">{t('New card')}</span>
                )}
                {t(KIND_LABELS[current.point.kind])}
              </div>
              <div className="flex flex-1 flex-col justify-center gap-row text-center [overflow-wrap:anywhere]">
                <h2
                  {...contentLabel(current.point.term)}
                  ref={headingRef}
                  tabIndex={-1}
                  className="font-serif text-3xl font-medium focus:outline-none"
                >
                  {current.point.term}
                </h2>
                {revealed && (
                  <div
                    ref={answerRef}
                    tabIndex={-1}
                    aria-live="polite"
                    className="border-t border-border pt-row focus:outline-none"
                  >
                    <h3 className="sr-only">{t('Answer')}</h3>
                    <p {...contentLabel(current.point.definition)} className="whitespace-pre-wrap">
                      {current.point.definition ? (
                        <ContentText text={current.point.definition} />
                      ) : (
                        t('No definition yet.')
                      )}
                    </p>
                  </div>
                )}
              </div>
              {!revealed ? (
                <Tooltip shortcut={t('Space')}>
                  <button
                    type="button"
                    className={cn(controlPrimaryButton, 'h-10 gap-row self-center px-4')}
                    aria-label={t('Show answer')}
                    aria-keyshortcuts="Space Enter"
                    disabled={loading}
                    onClick={() => setRevealed(true)}
                  >
                    {t('Show answer')}
                    <kbd aria-hidden="true" className="rounded-sm bg-background/15 px-1.5 py-0.5 text-xs">{t('Space')}</kbd>
                  </button>
                </Tooltip>
              ) : (
                <div role="group" aria-label={t('Grade this card')} className="grid grid-cols-2 gap-row sm:grid-cols-4">
                  {GRADES.map(({ grade, key, label }) => (
                    <Tooltip key={grade} shortcut={key}>
                      <button
                        type="button"
                        className={cn(controlButton, 'h-10 gap-row')}
                        aria-label={t(label)}
                        disabled={grading || loading}
                        onClick={() => void gradeCard(grade)}
                      >
                        {t(label)}
                        <kbd aria-hidden="true" className="rounded-sm bg-foreground/10 px-1.5 py-0.5 text-xs tabular-nums">
                          {key}
                        </kbd>
                      </button>
                    </Tooltip>
                  ))}
                </div>
              )}
              {gradeError && (
                <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
                  <span className="mr-auto [overflow-wrap:anywhere]">{explainError(gradeError.message, t)}</span>
                  <Tooltip>
                    <button type="button" className={controlButton} disabled={loading} onClick={() => void gradeCard(gradeError.grade)}>
                      {t('Retry')}
                    </button>
                  </Tooltip>
                  <Tooltip>
                    <button type="button" className={controlQuietButton} disabled={loading} onClick={skipCard}>
                      {t('Skip card')}
                    </button>
                  </Tooltip>
                </div>
              )}
            </article>
          </>
        )}
      </section>
      {loadTick > 0 && (
        <ReviewHistory stats={stats} error={statsError} onRetry={() => setStatsToken((value) => value + 1)} />
      )}
    </div>
  )
}
