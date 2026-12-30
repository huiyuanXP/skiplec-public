import { useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import type { ReviewStats } from '../../services/api'

const LEVEL_CLASSES = ['bg-foreground/[0.07]', 'bg-foreground/20', 'bg-foreground/35', 'bg-foreground/55', 'bg-foreground/80']

function level(count: number): number {
  if (count <= 0) return 0
  if (count === 1) return 1
  if (count <= 3) return 2
  if (count <= 6) return 3
  return 4
}

function weekdayIndex(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay()
}

/** The last year of daily review counts as a week grid, with a screen-reader table of every day. */
export function ReviewHeatmap({ stats }: { stats: ReviewStats }): JSX.Element {
  const { t } = useTranslation()
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const viewport = scroll.current
    if (viewport) viewport.scrollLeft = viewport.scrollWidth
  }, [stats.today])

  const leading = stats.days.length > 0 ? weekdayIndex(stats.days[0].date) : 0
  const slots: Array<ReviewStats['days'][number] | null> = [
    ...Array.from({ length: leading }, () => null),
    ...stats.days,
  ]
  const label = t('Daily reviews over the last year')

  return (
    <figure aria-label={label} className="flex flex-col gap-2">
      <div ref={scroll} className="overflow-x-auto pb-tight">
        <div
          aria-hidden="true"
          className="grid w-max grid-flow-col gap-0.5"
          style={{ gridTemplateRows: 'repeat(7, 0.75rem)' }}
        >
          {slots.map((day, index) => (
            <span
              key={day?.date ?? `blank-${index}`}
              title={day ? t('{{date}}: {{count}} reviews', { date: day.date, count: day.count }) : undefined}
              className={cn('size-3 rounded-sm', day ? LEVEL_CLASSES[level(day.count)] : 'bg-transparent')}
            />
          ))}
        </div>
      </div>
      <div aria-hidden="true" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span>{t('Less')}</span>
        {LEVEL_CLASSES.map((tone) => (
          <span key={tone} className={cn('size-3 rounded-sm', tone)} />
        ))}
        <span>{t('More')}</span>
      </div>
      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">{t('Date')}</th>
            <th scope="col">{t('Reviews')}</th>
          </tr>
        </thead>
        <tbody>
          {stats.days.map((day) => (
            <tr key={day.date}>
              <td>{day.date}</td>
              <td>{day.count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  )
}
