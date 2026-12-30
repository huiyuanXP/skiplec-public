import { useTranslation } from 'react-i18next'
import { focusRing } from '../../components/ui/controls'
import { cn } from '../../lib/utils'
import type { AdminDailyOverviewResponse } from '../../services/api/adminApi'
import { formatInteger, formatSpend } from './adminFormat'

export type WorkflowStatusFilter = 'all' | 'completed' | 'failed' | 'in_progress' | 'cancelled'

export function AdminSummary({
  summary,
  statusFilter,
  onStatusFilterChange,
}: {
  summary: AdminDailyOverviewResponse['summary']
  statusFilter: WorkflowStatusFilter
  onStatusFilterChange: (status: WorkflowStatusFilter) => void
}) {
  const { t } = useTranslation()
  // Failed comes first so problems sit at the left edge of the bar and the filters.
  const statuses: { value: WorkflowStatusFilter; label: string; count: number; color: string }[] = [
    { value: 'failed', label: t('Failed'), count: summary.failed_workflows, color: 'bg-[oklch(var(--destructive-text))]' },
    { value: 'in_progress', label: t('Running'), count: summary.in_progress_workflows, color: 'bg-foreground/60' },
    { value: 'completed', label: t('Completed'), count: summary.successful_workflows, color: 'bg-foreground/25' },
    { value: 'cancelled', label: t('Cancelled'), count: summary.cancelled_workflows, color: 'bg-foreground/10' },
  ]
  const filters = [
    { value: 'all' as const, label: t('All'), count: summary.total_workflows, color: 'ring-1 ring-foreground/40' },
    ...statuses,
  ]
  const hasWorkflows = summary.total_workflows > 0
  const figures = [
    { label: t('Spend'), value: formatSpend(summary.total_token_spend) },
    { label: t('Task records'), value: formatInteger(summary.total_db_tasks) },
  ]
  if (hasWorkflows) {
    figures.unshift({ label: t('Success rate'), value: `${summary.workflow_success_rate.toFixed(2)}%` })
  }

  return (
    <section className="flex flex-col gap-row">
      {hasWorkflows && (
        <div aria-hidden="true" className="flex h-2 overflow-hidden rounded-full bg-foreground/[0.06]">
          {statuses.map((status) => (
            <div key={status.value} className={status.color} style={{ flexGrow: status.count }} />
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-row">
        {hasWorkflows && (
          <div role="group" aria-label={t('Status')} className="flex flex-wrap gap-tight">
            {filters.map((filter) => (
              <button
                key={filter.value}
                type="button"
                aria-pressed={statusFilter === filter.value}
                onClick={() => onStatusFilterChange(filter.value)}
                className={cn(
                  'inline-flex h-10 items-center gap-2 rounded-md px-2 text-sm text-foreground/70 transition-colors hover:bg-foreground/[0.06] hover:text-foreground aria-pressed:bg-foreground/[0.08] aria-pressed:text-foreground',
                  focusRing,
                )}
              >
                <span aria-hidden="true" className={cn('size-2 rounded-full', filter.color)} />
                {filter.label}
                <span
                  className={cn(
                    'text-xl tabular-nums',
                    filter.value === 'failed' && filter.count > 0 ? 'text-destructive' : 'text-foreground',
                  )}
                >
                  {formatInteger(filter.count)}
                </span>
              </button>
            ))}
          </div>
        )}

        <dl className="flex flex-wrap gap-x-block gap-y-tight text-sm">
          {figures.map((figure) => (
            <div key={figure.label} className="flex items-baseline gap-2">
              <dt className="text-muted-foreground">{figure.label}</dt>
              <dd className="tabular-nums text-foreground">{figure.value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  )
}
