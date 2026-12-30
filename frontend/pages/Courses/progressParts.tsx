/** Small pieces the Courses progress views share: review chips and the status wording. */

import type { ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { ProgressRing } from '@/components/ui/ProgressRing'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlButton, controlQuietButton, pageTitle } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import type { ProgressStatus, ProgressSummary, ReviewStatus } from '../../services/api'
import { contentLabel } from '@/lib/contentLabel'

export function BackToCourses() {
  const { t } = useTranslation()
  return (
    <Tooltip>
      <Link to="/courses" className={cn(controlQuietButton, '-ml-2 self-start')}>
        <ArrowLeft aria-hidden="true" />
        {t('Courses')}
      </Link>
    </Tooltip>
  )
}

interface ProgressHeaderProps {
  title: string
  label: string
  summary: ProgressSummary
  children: ReactNode
  actions: ReactNode
}

export function ProgressHeader({ title, label, summary, children, actions }: ProgressHeaderProps) {
  return (
    <header className="flex items-start gap-row">
      {summary.total > 0 && (
        <ProgressRing size={56} value={summary.completion} toVerify={summary.to_verify} label={`${label}: ${title}`} />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-row sm:flex-row sm:items-center">
        <div className="min-w-0 flex-1">
          <h1 {...contentLabel(title)} className={cn(pageTitle, '[overflow-wrap:anywhere]')}>
            {title}
          </h1>
          {summary.total > 0 && (
            <p className="mt-tight flex flex-wrap items-center gap-x-row gap-y-tight text-sm text-muted-foreground">
              {children}
            </p>
          )}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-tight sm:justify-end">{actions}</div>}
      </div>
    </header>
  )
}

const dueTag =
  'inline-flex h-5 items-center whitespace-nowrap rounded-sm px-1.5 text-xs text-foreground ring-1 ring-inset ring-destructive/60'

/** Review state of a set of points: due first, then fading, then answers still missing. */
export function ReviewChips({
  due,
  atRisk,
  toVerify,
}: {
  due: number
  atRisk: number
  toVerify: boolean
}): JSX.Element | null {
  const { t } = useTranslation()
  if (due === 0 && atRisk === 0 && !toVerify) return null
  return (
    <span className="inline-flex flex-wrap items-center gap-x-row gap-y-tight text-xs text-muted-foreground">
      {due > 0 && (
        <span data-review="due" className={dueTag}>
          {t('{{count}} due for review', { count: due })}
        </span>
      )}
      {atRisk > 0 && <span data-review="at_risk">{t('{{count}} at risk', { count: atRisk })}</span>}
      {toVerify && <span data-review="to_verify">{t('To verify')}</span>}
    </span>
  )
}

export const statusLabel: Record<ProgressStatus, string> = {
  unread: 'Not started',
  in_progress: 'In progress',
  done: 'Done',
}

const reviewLabel: Record<ReviewStatus, string> = {
  none: 'Not answered yet',
  on_track: 'On track',
  at_risk: 'At risk of fading',
  due: 'Due for review',
}

export function PointReview({ review }: { review: ReviewStatus }) {
  const { t } = useTranslation()
  return (
    <span data-review={review} className={review === 'due' ? dueTag : 'text-xs text-muted-foreground'}>
      {t(reviewLabel[review])}
    </span>
  )
}

/** The notes workbench address of one note. */
export function noteHref(taskId: string): string {
  return `/html-notes?note=${encodeURIComponent(taskId)}`
}

/** What stands in for a progress view while it loads, fails, or finds nothing at that address. */
export function ProgressNotice({
  loading,
  error,
  notFound,
  notFoundText,
  onRetry,
}: {
  loading: boolean
  error: string | null
  notFound: boolean
  notFoundText: string
  onRetry: () => void
}): JSX.Element | null {
  const { t } = useTranslation()
  if (loading) return <p className="text-sm text-muted-foreground">{t('Loading progress...')}</p>
  if (notFound) return <p className="text-sm text-muted-foreground">{notFoundText}</p>
  if (error) {
    return (
      <div role="alert" className="flex items-center justify-between gap-row text-sm text-destructive">
        <span className="[overflow-wrap:anywhere]">{explainError(error, t)}</span>
        <Tooltip>
          <button type="button" className={controlButton} onClick={onRetry}>
            {t('Retry')}
          </button>
        </Tooltip>
      </div>
    )
  }
  return null
}
