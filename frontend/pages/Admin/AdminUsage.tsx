import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import { focusRing, rowList } from '../../components/ui/controls'
import { cn } from '../../lib/utils'
import type { AdminActiveUserItem, AdminModelBreakdownItem, AdminTokenBreakdownItem } from '../../services/api/adminApi'
import { formatInteger, formatSpend, taskTypeName } from './adminFormat'

const MODEL_LIMIT = 8

interface UsageRow {
  name: string
  lang?: string
  detail?: string
  tokens: number
  cost: number
}

function UsageList({
  title,
  rows,
  max,
  footnote,
}: {
  title: string
  rows: UsageRow[]
  max: number
  footnote?: string
}) {
  const { t } = useTranslation()
  if (!rows.length) return null

  return (
    <div className="flex min-w-0 flex-col gap-tight">
      <h2 className="font-serif text-lg font-medium">{title}</h2>
      <ul className={rowList}>
        {rows.map((row) => (
          <li key={row.name} className="flex flex-col gap-tight py-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-row text-sm">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span lang={row.lang}>{row.name}</span>
                {row.detail && <span className="ml-2 text-xs text-muted-foreground">{row.detail}</span>}
              </span>
              <span className="tabular-nums text-muted-foreground">
                {t('{{tokens}} tokens · {{spend}} spend', {
                  tokens: formatInteger(row.tokens),
                  spend: formatSpend(row.cost),
                })}
              </span>
            </div>
            <div aria-hidden="true" className="h-1 rounded-full bg-foreground/[0.06]">
              <div
                className="h-1 rounded-full bg-foreground/60"
                style={{ width: max > 0 ? `${(row.tokens / max) * 100}%` : 0 }}
              />
            </div>
          </li>
        ))}
      </ul>
      {footnote && <p className="text-xs text-muted-foreground">{footnote}</p>}
    </div>
  )
}

function ActiveUsers({ users, onSelectUser }: { users: AdminActiveUserItem[]; onSelectUser: (name: string) => void }) {
  const { t } = useTranslation()
  if (!users.length) return null
  const numberCell = 'p-2 text-right tabular-nums text-muted-foreground'

  return (
    <div className="flex min-w-0 flex-col gap-tight">
      <h2 className="font-serif text-lg font-medium">{t('Active users')}</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-border text-xs text-muted-foreground">
            <tr>
              <th scope="col" className="p-2 text-left font-medium">
                {t('User')}
              </th>
              {[t('Tasks'), t('Successful'), t('Failed'), t('Running'), t('Spend')].map((label) => (
                <th key={label} scope="col" className="p-2 text-right font-medium">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className={rowList}>
            {users.map((user) => (
              // Clicks and Enter on the name button bubble to this row handler.
              <tr
                key={user.username}
                onClick={() => onSelectUser(user.username)}
                className="cursor-pointer transition-colors hover:bg-foreground/[0.04]"
              >
                <td className="p-2">
                  <button
                    {...contentLabel(user.username)}
                    type="button"
                    className={cn('rounded-sm text-left font-sans text-foreground', focusRing)}
                  >
                    {user.username}
                  </button>
                </td>
                <td className={numberCell}>{user.workflow_count}</td>
                <td className={numberCell}>{user.successful_workflows}</td>
                <td className={cn(numberCell, user.failed_workflows > 0 && 'text-destructive')}>
                  {user.failed_workflows}
                </td>
                <td className={numberCell}>{user.in_progress_workflows}</td>
                <td className={numberCell}>{formatSpend(user.total_token_spend)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function AdminUsage({
  stages,
  models,
  activeUsers,
  onSelectUser,
}: {
  stages: AdminTokenBreakdownItem[]
  models: AdminModelBreakdownItem[]
  activeUsers: AdminActiveUserItem[]
  onSelectUser: (username: string) => void
}) {
  const { t } = useTranslation()
  const hidden = models.length - MODEL_LIMIT

  return (
    <section className="flex flex-col gap-block">
      <div className="grid items-start gap-block lg:grid-cols-2">
        <UsageList
          title={t('By stage')}
          max={Math.max(0, ...stages.map((item) => item.total_tokens))}
          rows={stages.map((item) => ({
            name: taskTypeName(item.task_type, t),
            tokens: item.total_tokens,
            cost: item.total_cost,
          }))}
        />
        <UsageList
          title={t('By model')}
          max={Math.max(0, ...models.map((item) => item.total_tokens))}
          rows={models.slice(0, MODEL_LIMIT).map((item) => ({
            name: item.model,
            ...contentLabel(item.model),
            detail: t('Tasks {{count}}', { count: item.task_count }),
            tokens: item.total_tokens,
            cost: item.total_cost,
          }))}
          footnote={hidden > 0 ? t('More models {{count}}', { count: hidden }) : undefined}
        />
      </div>
      <ActiveUsers users={activeUsers} onSelectUser={onSelectUser} />
    </section>
  )
}
