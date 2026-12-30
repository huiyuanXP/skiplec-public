import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { controlPrimaryButton, controlQuietButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import type { ReviewGrade } from '../../services/api'

export const GRADES = [
  { grade: 'again', key: '1', label: 'Again', tone: 'bg-foreground/25' },
  { grade: 'hard', key: '2', label: 'Hard', tone: 'bg-foreground/45' },
  { grade: 'good', key: '3', label: 'Good', tone: 'bg-foreground/70' },
  { grade: 'easy', key: '4', label: 'Easy', tone: 'bg-foreground' },
] as const

interface ReviewSummaryProps {
  counts: Record<ReviewGrade, number>
  onRestart: () => void
}

export function ReviewSummary({ counts, onRestart }: ReviewSummaryProps) {
  const { t } = useTranslation()
  const summary = useRef<HTMLDivElement>(null)
  const graded = Object.values(counts).reduce((sum, count) => sum + count, 0)

  useEffect(() => {
    summary.current?.focus()
  }, [])

  return (
    <div
      ref={summary}
      tabIndex={-1}
      role="status"
      className="mx-auto flex w-full max-w-md flex-col items-center gap-block py-section text-center focus:outline-none"
    >
      <div>
        <h2 className="font-serif text-xl font-medium">{t('Session complete')}</h2>
        <p className="mt-tight text-sm text-muted-foreground">{t('You reviewed {{count}} cards.', { count: graded })}</p>
      </div>
      <div className="w-full">
        {graded > 0 && (
          <div aria-hidden="true" className="mb-row flex h-2 overflow-hidden rounded-full">
            {GRADES.map(({ grade, tone }) => counts[grade] > 0 && (
              <span key={grade} className={tone} style={{ flex: counts[grade] }} />
            ))}
          </div>
        )}
        <dl className="grid grid-cols-4 gap-tight" aria-label={t('Grade distribution')}>
          {GRADES.map(({ grade, label, tone }) => (
            <div key={grade}>
              <dt className="flex items-center justify-center gap-tight text-xs text-muted-foreground">
                <span aria-hidden="true" className={cn('size-2.5 rounded-sm', tone)} />
                {t(label)}
              </dt>
              <dd className="mt-tight font-medium tabular-nums">{counts[grade]}</dd>
            </div>
          ))}
        </dl>
      </div>
      <div className="flex flex-wrap justify-center gap-row">
        <Tooltip>
          <button type="button" className={controlPrimaryButton} onClick={onRestart}>
            {t('Start another session')}
          </button>
        </Tooltip>
        <Tooltip>
          <Link to="/knowledge" className={controlQuietButton}>{t('Back to knowledge')}</Link>
        </Tooltip>
      </div>
    </div>
  )
}
