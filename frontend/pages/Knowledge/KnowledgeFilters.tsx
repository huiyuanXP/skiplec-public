import { useTranslation } from 'react-i18next'
import { Search } from 'lucide-react'
import { ProgressRing } from '@/components/ui/ProgressRing'
import { Tooltip } from '@/components/ui/Tooltip'
import { controlChip, controlField, controlFieldInner, controlFieldShell, controlQuietButton, controlSegmentButton, controlSegmentTrack } from '@/components/ui/controls'
import { contentLabel } from '@/lib/contentLabel'
import { cn } from '@/lib/utils'
import { KNOWLEDGE_KIND_LABELS } from '../../components/KnowledgePointFormDialog'
import type { CourseOption } from './pointMenu'
import type { MasteryBand, PointFilters } from './useKnowledgePoints'

const KIND_LABELS = { all: 'All', ...KNOWLEDGE_KIND_LABELS }
const BAND_LABELS: Record<MasteryBand, string> = {
  all: 'All',
  new: 'Not started',
  learning: 'Learning',
  mastered: 'Mastered',
}
const BAND_RINGS = { new: 0, learning: 0.5, mastered: 1 }

interface FilterGroupProps<T extends string> {
  label: string
  labels: Record<T, string>
  value: T
  onChange: (value: T) => void
  rings?: Partial<Record<T, number>>
}

function FilterGroup<T extends string>({ label, labels, value, onChange, rings }: FilterGroupProps<T>): JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="group" aria-label={label} className={cn(controlSegmentTrack, 'max-w-full overflow-x-auto max-sm:w-full')}>
      {(Object.keys(labels) as T[]).map((key) => {
        const ring = rings?.[key]
        return (
          <Tooltip key={key}>
            <button
              type="button"
              className={cn(controlSegmentButton, 'shrink-0 whitespace-nowrap max-sm:grow [&_svg]:size-[14px]')}
              aria-pressed={key === value}
              onClick={() => onChange(key)}
            >
              {ring !== undefined && (
                <div className="flex" aria-hidden="true">
                  <ProgressRing value={ring} label={t(labels[key])} size={14} showValue={false} />
                </div>
              )}
              {t(labels[key])}
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}

interface KnowledgeFiltersProps {
  filters: PointFilters
  total: number
  error: string | null
  courses: readonly CourseOption[] | null
  coursesFailed: boolean
  onChange: (changes: Partial<PointFilters>) => void
  onClear: () => void
}

/** The search row, course picker and filter row above the points table. */
export function KnowledgeFilters({
  filters,
  total,
  error,
  courses,
  coursesFailed,
  onChange,
  onClear,
}: KnowledgeFiltersProps): JSX.Element {
  const { t } = useTranslation()
  const hasFilters = Boolean(
    filters.q.trim() || filters.kind !== 'all' || filters.band !== 'all' || filters.due || filters.course !== 'all',
  )
  const currentCourse = filters.course
  const courseOptions: Array<{ value: string; label: string; user?: boolean }> =
    coursesFailed || courses === null
      ? [
          {
            value: currentCourse,
            label:
              currentCourse === 'all'
                ? t('All courses')
                : currentCourse === 'none'
                  ? t('No course')
                  : currentCourse,
          },
        ]
      : [
          { value: 'all', label: t('All courses') },
          { value: 'none', label: t('No course') },
          ...courses.map((course) => ({ value: course.id, label: course.name, user: true })),
          ...(currentCourse !== 'all' && currentCourse !== 'none' && !courses.some((course) => course.id === currentCourse)
            ? [{ value: currentCourse, label: t('Deleted course') }]
            : []),
        ]

  return (
    <div className="space-y-row">
      <div className="flex items-center gap-tight">
        <div className={cn(controlFieldShell, 'h-9 min-w-0 flex-1 px-3')}>
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            className={controlFieldInner}
            {...contentLabel(filters.q)}
            value={filters.q}
            placeholder={t('Search term or definition')}
            aria-label={t('Search term or definition')}
            onChange={(event) => onChange({ q: event.target.value })}
          />
        </div>
        <select
          aria-label={t('Course')}
          className={cn(controlField, 'h-9 w-auto max-w-48 shrink-0')}
          value={currentCourse}
          onChange={(event) => onChange({ course: event.target.value })}
        >
          {courseOptions.map((option) => (
            <option key={option.value} value={option.value} {...(option.user ? contentLabel(option.label) : {})}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-row">
        <FilterGroup label={t('Kind')} labels={KIND_LABELS} value={filters.kind} onChange={(kind) => onChange({ kind })} />
        <FilterGroup
          label={t('Mastery')}
          labels={BAND_LABELS}
          rings={BAND_RINGS}
          value={filters.band}
          onChange={(band) => onChange({ band })}
        />
        <Tooltip>
          <button
            type="button"
            className={cn(controlChip, 'aria-pressed:bg-foreground aria-pressed:text-background')}
            aria-pressed={filters.due}
            onClick={() => onChange({ due: !filters.due })}
          >
            {t('Due for review')}
          </button>
        </Tooltip>
        {(total > 0 || !error) && (
          <div className="ml-auto flex items-center gap-tight">
            <span className="text-xs text-muted-foreground" aria-live="polite">
              {t('{{count}} knowledge points', { count: total })}
            </span>
            {hasFilters && (
              <Tooltip>
                <button type="button" className={cn(controlQuietButton, 'h-7 px-2 text-xs')} onClick={onClear}>
                  {t('Clear filters')}
                </button>
              </Tooltip>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
